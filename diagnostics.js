/*
 * diagnostics.js
 *
 * System-level diagnostic capture for G2 disconnect investigation.
 *
 * The engine's own log tells us what the software saw; the questions that
 * actually diagnose a USB latch-up live below it: did the kernel log a USB
 * disconnect/re-enumeration or dwc/xhci error? Was the Pi flagging
 * undervoltage or throttling (the prime suspect for G2 brownouts)? Did the
 * device node come back? This module shells out for that context and writes
 * it alongside the fabmo-g2-disconnect-* log dumps so one bundle tells the
 * whole story.
 *
 * All commands are best-effort with short timeouts: a diagnostic capture
 * must never hang or crash the thing it is diagnosing.
 */

var exec = require("child_process").exec;
var fs = require("fs");
var path = require("path");
var async = require("async");
var log = require("./log").logger("diagnostics");

var CMD_TIMEOUT_MS = 10000;

// Kernel log lines that repeat without end on a tool whose wifi chip is in trouble
// (brcmfmac scan failures, one pair a second). They carry no information after the first
// and they push everything else out of a 200-line tail.
var DMESG_NOISE = "brcmf_run_escan: error|brcmf_cfg80211_scan: scan error";

// The commands captured in a snapshot, in display order.
var SNAPSHOT_COMMANDS = [
    { title: "Date / uptime", cmd: "date -u '+%Y-%m-%d %H:%M:%S UTC'; uptime" },
    { title: "Throttle flags (vcgencmd get_throttled)", cmd: "vcgencmd get_throttled" },
    {
        // The throttle flags above reset at boot. The kernel logs each dip itself, and the
        // journal keeps earlier boots, so this is the history a reboot would otherwise erase.
        title: "Under-voltage events in the kernel journal (last 30 days, all boots)",
        cmd: "journalctl _TRANSPORT=kernel --no-pager -o short-iso --since '-30 days' -g 'undervoltage|under-voltage|voltage normalised' 2>&1 | tail -n 60",
    },
    { title: "Recent boots (journal)", cmd: "journalctl --list-boots --no-pager 2>&1 | tail -n 20" },
    { title: "Core temperature", cmd: "vcgencmd measure_temp" },
    { title: "Core voltage", cmd: "vcgencmd measure_volts core" },
    { title: "USB devices (lsusb)", cmd: "lsusb" },
    { title: "G2 device nodes", cmd: "ls -la /dev/fabmo* /dev/ttyACM* 2>&1" },
    { title: "Disk usage", cmd: "df -h / /opt 2>/dev/null" },
    { title: "Disk inodes", cmd: "df -ih / 2>/dev/null" },
    { title: "Memory", cmd: "free -h 2>/dev/null" },
    { title: "Out-of-memory / killed-process events", cmd: "(dmesg --ctime 2>/dev/null || dmesg) | grep -iE 'out of memory|killed process|oom-kill' | tail -n 15 || echo '(none)'" },
    {
        title: "Engine service health",
        cmd: "systemctl status fabmo --no-pager 2>/dev/null | head -n 8; echo \"NRestarts=$(systemctl show -p NRestarts --value fabmo 2>/dev/null)\"",
    },
    {
        title: "Runtime storage dirs (/opt/fabmo)",
        cmd: "echo \"files on disk: $(ls /opt/fabmo/files 2>/dev/null | wc -l)\"; du -sh /opt/fabmo/files /opt/fabmo/db /opt/fabmo/log 2>/dev/null",
    },
    {
        title: "Config JSON integrity",
        cmd: "for f in /opt/fabmo/config/*.json; do if node -e \"JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))\" \"$f\" 2>/dev/null; then echo \"OK   ${f##*/}\"; else echo \"BAD  ${f##*/}\"; fi; done",
    },
    {
        // USB, serial and network-link events, picked out of the whole kernel log. On a tool
        // whose wifi chip is misbehaving the plain tail below can be nothing but scan errors,
        // and these are the lines that say whether a device or a link actually dropped.
        title: "USB / serial / network link events (kernel log, last 80)",
        cmd: "(dmesg --ctime 2>/dev/null || dmesg) | grep -iE 'usb [0-9]|usb[0-9]|xhci|cdc_acm|ttyACM|ttyUSB|eth[0-9].*link|link is (up|down)|carrier|wlan[0-9]|tailscale' | tail -n 80",
    },
    {
        // The Broadcom wifi driver can log a scan error every second for hours. Counted here,
        // and left out of the tail below, so the tail still shows everything else.
        title: "Repeating wifi scan errors in the kernel log (count; left out of the tail below)",
        cmd: "(dmesg 2>/dev/null) | grep -cE '" + DMESG_NOISE + "'",
    },
    {
        title: "Kernel log tail (dmesg)",
        cmd: "(dmesg --ctime 2>/dev/null || dmesg) | grep -vE '" + DMESG_NOISE + "' | tail -n 200",
    },
];

// Decode the vcgencmd get_throttled bitmask into English. The sticky bits
// (16-19) are the gold for after-the-fact diagnosis: they latch since boot.
var THROTTLE_BITS = {
    0: "under-voltage detected NOW",
    1: "arm frequency capped NOW",
    2: "currently throttled NOW",
    3: "soft temperature limit active NOW",
    16: "under-voltage has occurred since boot",
    17: "arm frequency capping has occurred since boot",
    18: "throttling has occurred since boot",
    19: "soft temperature limit has occurred since boot",
};

function decodeThrottled(output) {
    var m = /throttled=0x([0-9a-fA-F]+)/.exec(output || "");
    if (!m) {
        return null;
    }
    var value = parseInt(m[1], 16);
    if (value === 0) {
        return "0x0 — no undervoltage or throttling since boot";
    }
    var meanings = [];
    Object.keys(THROTTLE_BITS).forEach(function (bit) {
        // eslint-disable-next-line no-bitwise
        if (value & (1 << bit)) {
            meanings.push(THROTTLE_BITS[bit]);
        }
    });
    return "0x" + m[1] + " — " + meanings.join("; ");
}

// Capture engine-internal state that shell commands can't see: the current
// machine status (state, the die/info reason, current job) and the files-DB
// vs disk consistency summary. db/machine are required lazily to avoid a
// circular require at module load. Best-effort — never throws; always calls
// back with a text blob.
function captureEngineState(callback) {
    var lines = [];

    lines.push("===== Engine / machine status =====");
    try {
        var machine = require("./machine").machine;
        if (machine && machine.status) {
            var s = machine.status;
            lines.push("state: " + s.state);
            if (s.info) {
                lines.push("info: " + JSON.stringify(s.info));
            }
            lines.push("current job: " + (s.job ? (s.job.name || "?") + " (id " + s.job._id + ")" : "none"));
        } else {
            lines.push("(machine status unavailable)");
        }
    } catch (e) {
        lines.push("[error] " + e.message);
    }
    lines.push("");

    lines.push("===== Files DB vs disk consistency =====");
    var db;
    try {
        db = require("./db");
    } catch (e) {
        db = null;
    }
    if (!db || typeof db.getStorageDiagnostics !== "function") {
        lines.push("(storage diagnostics unavailable)");
        lines.push("");
        return callback(lines.join("\n"));
    }
    try {
        db.getStorageDiagnostics(function (st) {
            lines.push("file records in DB:      " + st.recordCount);
            lines.push("files on disk:           " + (st.filesOnDisk === null ? "unknown" : st.filesOnDisk));
            lines.push("sum of record sizes:     " + st.sizeSumBytes + " bytes (maxStorage " + st.maxStorageBytes + ")");
            lines.push(
                "records MISSING on disk: " + st.missingCount +
                (st.missingCount ? "   <-- DANGLING: preview/edit/run of these will fail" : "")
            );
            (st.missingSamples || []).forEach(function (p) {
                lines.push("   missing: " + p);
            });
            if (st.error) {
                lines.push("[storage diag error] " + st.error);
            }
            lines.push("");
            callback(lines.join("\n"));
        });
    } catch (e) {
        lines.push("[error] " + e.message);
        lines.push("");
        callback(lines.join("\n"));
    }
}

// Capture a system snapshot as a single text blob. Never fails: commands
// that error are recorded with their error text.
function captureSystemSnapshot(callback) {
    var engineVersion = "unknown";
    try {
        engineVersion = JSON.parse(fs.readFileSync(path.join(__dirname, "version.json"), "utf8")).number;
    } catch (e) {
        engineVersion = "dev/unknown";
    }
    var lines = [
        "FabMo G2 diagnostic system snapshot",
        "Engine version: " + engineVersion,
        "Captured (engine clock): " + new Date().toISOString(),
        "",
    ];
    async.eachSeries(
        SNAPSHOT_COMMANDS,
        function (entry, cb) {
            exec(entry.cmd, { timeout: CMD_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, function (err, stdout, stderr) {
                lines.push("===== " + entry.title + " =====");
                if (stdout && stdout.trim()) {
                    lines.push(stdout.trim());
                }
                if (stderr && stderr.trim()) {
                    lines.push("[stderr] " + stderr.trim());
                }
                if (err && !(stdout && stdout.trim())) {
                    lines.push("[error] " + err.message);
                }
                if (entry.cmd.indexOf("get_throttled") !== -1) {
                    var decoded = decodeThrottled(stdout);
                    if (decoded) {
                        lines.push("Decoded: " + decoded);
                    }
                }
                lines.push("");
                cb();
            });
        },
        function () {
            // Append engine-internal state (status + files/DB consistency),
            // which shell commands can't see.
            captureEngineState(function (engineText) {
                lines.push(engineText);
                callback(null, lines.join("\n"));
            });
        }
    );
}

// Write a full disconnect diagnostic: the system snapshot text plus the
// flight recording (recent G2 traffic), both named fabmo-<source>-<ts>-*
// so rotation and the /log/bundle download pick them up. Best-effort.
// Kernel messages for a USB disconnect can trail the serial-close event by
// a moment — settle briefly so the dmesg tail includes them.
var CAPTURE_SETTLE_MS = 2000;

function saveDisconnectDiagnostics(source, callback) {
    callback = callback || function () {};
    var logModule = require("./log");
    var ts = Date.now();
    setTimeout(function () {
    captureSystemSnapshot(function (err, text) {
        var dir;
        try {
            dir = require("./config").getDataDir("log");
        } catch (e) {
            return callback(e);
        }
        var sysFile = path.join(dir, "fabmo-" + source + "-" + ts + "-system.txt");
        fs.writeFile(sysFile, text, function (writeErr) {
            if (writeErr) {
                log.error("Could not write system snapshot: " + writeErr.message);
            } else {
                log.info("System snapshot saved to " + sysFile);
            }
            logModule.saveCurrentFlightLog(source, function () {
                callback(null);
            });
        });
    });
    }, CAPTURE_SETTLE_MS);
}

module.exports.captureSystemSnapshot = captureSystemSnapshot;
module.exports.saveDisconnectDiagnostics = saveDisconnectDiagnostics;
module.exports._decodeThrottled = decodeThrottled;
