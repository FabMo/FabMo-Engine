/*
 * Stall log -- notes in the engine log and the G2 flight log when the engine
 * could not get on with its work for a moment.
 *
 * Two different things can hold up G2 traffic from inside the engine:
 *
 *   file threads   Node does file work on a small pool of threads (the size is
 *                  set at the top of server.js), and the G2 serial port reads
 *                  and writes on the same threads. If slow file work (a failing
 *                  SD card, a USB drive that stopped answering) holds all of
 *                  them, nothing is read from or sent to G2 until one is free.
 *   engine blocked Code that does not give up control, such as a long
 *                  "...Sync" file call. Nothing else at all runs meanwhile.
 *
 * Either one, if long enough, also makes the heartbeat in g2.js time out and
 * close the port, which looks like a G2 fault. These notes tell them apart.
 *
 * Every TICK_MS a timer checks how late it is itself (engine blocked), and
 * sends a one-byte read of /dev/zero through the file threads (no disk is
 * touched). The read takes well under a millisecond unless it has to wait for
 * a thread. Only one read is outstanding at a time.
 *
 * A file-thread stall is noted when it passes STALL_MS, not only when it is
 * over: one that never ends would otherwise leave no trace.
 *
 * Best-effort: nothing here may throw into, or hold up, the engine.
 */
"use strict";

var fs = require("fs");
var performance = require("perf_hooks").performance;
var log = require("./log").logger("stall");

var TICK_MS = 100;
var STALL_MS = 250;
var MIN_NOTE_GAP_MS = 10000; // per kind; stalls in between are counted into the next note

var timer = null;
var fd = null;
var buf = Buffer.alloc(1);
var lastTick = 0;
var blockedTotal = 0; // ms the engine itself was blocked, since start
var probe = null; // the read in progress: { sentAt, blockedAtSend, noted }
var kinds = {}; // per kind: { lastNoteAt, missed, worstMissed }

function now() {
    return performance.now();
}

// How late the timer is at this moment: time the engine was blocked that the
// next tick has not counted yet.
function lateBy(t) {
    return Math.max(0, t - lastTick - TICK_MS);
}

// How long the read has waited for a thread. Time the engine was blocked is
// taken off: the read may have been done, with nobody able to notice.
function threadWait(p, t) {
    return t - p.sentAt - (blockedTotal - p.blockedAtSend) - lateBy(t);
}

function write(tag, text) {
    log.warn(text);
    require("./log").flightNote(tag, text);
}

function kindOf(name) {
    return kinds[name] || (kinds[name] = { lastNoteAt: -Infinity, missed: 0, worstMissed: 0 });
}

// True if a note of this kind was written a moment ago
function tooSoon(kind) {
    return now() - kindOf(kind).lastNoteAt < MIN_NOTE_GAP_MS;
}

// Write a note, or only count the stall if it is too soon for another.
function note(kind, ms, text) {
    var k = kindOf(kind);
    if (tooSoon(kind)) {
        k.missed++;
        k.worstMissed = Math.max(k.worstMissed, ms);
        return;
    }
    if (k.missed) {
        text += " (" + k.missed + " more since the last note, longest " + Math.round(k.worstMissed) + " ms)";
    }
    k.lastNoteAt = now();
    k.missed = 0;
    k.worstMissed = 0;
    write("stall-" + kind, text);
}

function sendProbe() {
    var p = { sentAt: now(), blockedAtSend: blockedTotal, noted: false };
    probe = p;
    fs.read(fd, buf, 0, 1, null, function () {
        if (probe !== p) {
            return; // stopped meanwhile
        }
        probe = null;
        var ms = threadWait(p, now());
        if (p.noted) {
            // Its start was written, so its end always is
            write("stall-files", "File threads free again after " + Math.round(ms) + " ms");
        } else if (ms >= STALL_MS) {
            note(
                "files",
                ms,
                "File threads were all busy for " + Math.round(ms) + " ms; G2 traffic waits for them too",
            );
        }
    });
}

function tick() {
    var t = now();
    var late = lateBy(t);
    blockedTotal += late;
    lastTick = t;
    if (late >= STALL_MS) {
        note("engine", late, "Engine was blocked for " + Math.round(late) + " ms; nothing else ran meanwhile");
    }
    if (fd === null) {
        return;
    }
    if (!probe) {
        sendProbe();
    } else if (!probe.noted && !tooSoon("files")) {
        // (If it is too soon, a later tick notes it, or its end is counted.)
        var ms = threadWait(probe, t);
        if (ms >= STALL_MS) {
            probe.noted = true;
            note(
                "files",
                ms,
                "File threads all busy for " + Math.round(ms) + " ms so far; G2 traffic waits for them too",
            );
        }
    }
}

// Begin watching. Safe to call more than once.
function start() {
    if (timer) {
        return;
    }
    try {
        fd = fs.openSync("/dev/zero", "r");
    } catch (e) {
        fd = null; // not Linux: only "engine blocked" is watched
    }
    lastTick = now();
    timer = setInterval(tick, TICK_MS);
    timer.unref();
    log.info("Stall log started (" + (process.env.UV_THREADPOOL_SIZE || 4) + " file threads)");
}

function stop() {
    clearInterval(timer);
    timer = null;
    // The descriptor is left open if a read is still using it
    if (fd !== null && !probe) {
        fs.closeSync(fd);
    }
    fd = null;
    probe = null;
    kinds = {};
}

exports.start = start;
exports.stop = stop;
