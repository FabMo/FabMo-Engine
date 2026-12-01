/*
 * Power-event log — a record of Pi supply dips and restarts that survives
 * a reboot.
 *
 * The throttle flags in the system snapshot (vcgencmd get_throttled) latch
 * only since boot. A dip that reboots the Pi, or one followed by the operator
 * power cycling the tool, is gone by the time anyone pulls a diagnostic
 * bundle. This module writes two kinds of line to a small file in the log
 * directory, which /log/bundle zips along with everything else:
 *
 *   engine_start  one per engine start: boot id, uptime and the throttle
 *                 flags at that moment. A new boot id means the Pi itself
 *                 restarted; the same boot id means only the engine did.
 *   undervoltage  the Pi's under-voltage alarm came on.
 *
 * The alarm is the kernel's own (hwmon "rpi_volt", in0_lcrit_alarm), read
 * from sysfs every couple of seconds: no process is spawned while a job
 * runs. vcgencmd is run once at start and once per logged dip, for the full
 * flag word.
 *
 * Every line carries uptime and boot id as well as the clock time, because
 * a Pi without a network can have the wrong date.
 *
 * Best-effort throughout: nothing here may throw into, or hold up, the
 * engine. On a machine with no rpi_volt sensor only engine_start is logged.
 */
"use strict";

var fs = require("fs");
var os = require("os");
var path = require("path");
var execFile = require("child_process").execFile;
var log = require("./log").logger("power");

var EVENT_FILE = "power-events.log";
var MAX_FILE_BYTES = 256 * 1024; // rotate to .1 past this
var RING_SIZE = 50;
var SAMPLE_MS = 2000; // the kernel refreshes the alarm about this often
var MIN_WRITE_GAP_MS = 10000; // a flapping supply must not become a disk-write storm
var HWMON_ROOT = "/sys/class/hwmon";
var BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";
var VCGENCMD_TIMEOUT_MS = 5000;

var timer = null;
var alarmFile = null;
var lastAlarm = null;
var lastWriteAt = 0;
var suppressed = 0;
var dipsSinceStart = 0;
var recent = [];
var startedAt = Date.now();
var bootId = null;
var logDir = null; // test override; normally the engine log directory

function eventPath() {
    try {
        return path.join(logDir || require("./config").getDataDir("log"), EVENT_FILE);
    } catch (e) {
        return null;
    }
}

function readBootId() {
    try {
        return fs.readFileSync(BOOT_ID_FILE, "utf8").trim();
    } catch (e) {
        return null;
    }
}

// Find the under-voltage alarm file of the hwmon device named "rpi_volt".
function findAlarmFile(root) {
    try {
        var dirs = fs.readdirSync(root);
        for (var i = 0; i < dirs.length; i++) {
            var dir = path.join(root, dirs[i]);
            try {
                if (fs.readFileSync(path.join(dir, "name"), "utf8").trim() === "rpi_volt") {
                    var file = path.join(dir, "in0_lcrit_alarm");
                    fs.accessSync(file, fs.constants.R_OK);
                    return file;
                }
            } catch (e) {
                /* not this one */
            }
        }
    } catch (e) {
        /* no hwmon here (not a Pi) */
    }
    return null;
}

// Keep the event in memory at once (so the order is the order things happened),
// then write its line when the throttle flags have been read.
function recordEvent(entry) {
    recent.push(entry);
    if (recent.length > RING_SIZE) recent.shift();
    readThrottled(function (flags) {
        entry.throttled = flags;
        writeLine(entry);
    });
}

function writeLine(entry) {
    var file = eventPath();
    if (!file) return;
    try {
        try {
            if (fs.statSync(file).size > MAX_FILE_BYTES) {
                fs.renameSync(file, file + ".1");
            }
        } catch (e) {
            /* no file yet */
        }
        fs.appendFile(file, JSON.stringify(entry) + "\n", function () {});
    } catch (e) {
        /* diagnostics must never break the engine */
    }
}

// Full throttle flag word, e.g. "0x50005"; null where vcgencmd is missing.
function readThrottled(callback) {
    try {
        execFile("vcgencmd", ["get_throttled"], { timeout: VCGENCMD_TIMEOUT_MS }, function (err, stdout) {
            var m = /throttled=(0x[0-9a-fA-F]+)/.exec(stdout || "");
            callback(m ? m[1] : null);
        });
    } catch (e) {
        callback(null);
    }
}

function baseEntry(event) {
    return {
        ts: new Date().toISOString(),
        event: event,
        boot_id: bootId,
        uptime_s: Math.round(os.uptime()),
    };
}

// Act on one reading of the alarm ("0" / "1"). Logs the rising edge only;
// the alarm clearing is not an event worth a disk write.
function handleSample(raw, now) {
    var alarm = String(raw).trim() === "1";
    var rising = alarm && lastAlarm === false;
    var firstAndSet = alarm && lastAlarm === null; // already low when we started watching
    lastAlarm = alarm;
    if (!rising && !firstAndSet) {
        return;
    }
    dipsSinceStart++;
    if (now - lastWriteAt < MIN_WRITE_GAP_MS) {
        suppressed++;
        return;
    }
    lastWriteAt = now;
    var entry = baseEntry("undervoltage");
    if (suppressed) {
        entry.more_since_last = suppressed; // dips seen but not written, since the previous line
        suppressed = 0;
    }
    log.warn("Pi under-voltage detected (power supply or cable): " + JSON.stringify(entry));
    recordEvent(entry);
}

function sample() {
    if (!alarmFile) return;
    fs.readFile(alarmFile, "utf8", function (err, data) {
        if (err) return;
        try {
            handleSample(data, Date.now());
        } catch (e) {
            /* diagnostics must never break the engine */
        }
    });
}

// Begin logging. Safe to call more than once.
//   options (tests only): { logDir, hwmonRoot, sampleMs, noStartLine }
function start(options) {
    options = options || {};
    try {
        if (timer) return;
        logDir = options.logDir || null;
        bootId = readBootId();
        startedAt = Date.now();
        if (!options.noStartLine) {
            recordEvent(baseEntry("engine_start"));
        }
        alarmFile = findAlarmFile(options.hwmonRoot || HWMON_ROOT);
        if (!alarmFile) {
            log.debug("No rpi_volt under-voltage sensor found; logging engine starts only.");
            return;
        }
        timer = setInterval(sample, options.sampleMs || SAMPLE_MS);
        if (timer.unref) timer.unref();
    } catch (e) {
        log.debug("Power log not started: " + e.message);
    }
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

// Human-readable summary for the diagnostic bundle.
function summary() {
    var lines = [];
    lines.push("Pi power events since engine start (" + new Date(startedAt).toISOString() + ")");
    lines.push("Boot id: " + (bootId || "unknown") + "   (changes each time the Pi itself restarts)");
    lines.push("Under-voltage sensor: " + (alarmFile ? "watching " + alarmFile : "not found - engine starts only"));
    lines.push("Under-voltage dips seen since engine start: " + dipsSinceStart);
    lines.push("");
    lines.push("Recent events (newest last, max " + RING_SIZE + "):");
    if (!recent.length) lines.push("  (none)");
    recent.forEach(function (r) {
        lines.push("  " + JSON.stringify(r));
    });
    lines.push("");
    lines.push("History across restarts and reboots: " + EVENT_FILE + " in this bundle.");
    lines.push("A run of engine_start lines with different boot ids is a run of Pi restarts.");
    return lines.join("\n") + "\n";
}

// Test hook.
function _reset() {
    stop();
    alarmFile = null;
    lastAlarm = null;
    lastWriteAt = 0;
    suppressed = 0;
    dipsSinceStart = 0;
    recent = [];
    logDir = null;
}

module.exports = {
    start: start,
    stop: stop,
    summary: summary,
    recent: function () {
        return recent.slice();
    },
    _handleSample: handleSample,
    _findAlarmFile: findAlarmFile,
    _reset: _reset,
};
