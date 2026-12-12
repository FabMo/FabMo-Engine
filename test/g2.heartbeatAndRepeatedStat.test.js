/*
 * The G2 heartbeat, and status reports that only repeat a stat.
 *
 * Two faults seen on a bench board in Dec 2026:
 *
 *  1. A full status report requested just as a cycle started came back saying
 *     stat:4 (END) -- G2 had not yet run the cycle's first g-codes. The driver
 *     took it as the end of the cycle and tore the run down while its g-code
 *     still went to G2 and ran unwatched.
 *
 *  2. The heartbeat (a {sr:null} probe every 5 s of silence) had been switched
 *     off since May 2026, so a silent controller went unnoticed. Its reply is a
 *     full status report; if it only repeats the stat we already have, it must
 *     not re-run any stat handling.
 */
"use strict";

var g2 = require("../g2");

function makeDriver(stat) {
    var d = new g2.G2();
    d.status.stat = stat;
    d.connected = true;
    d.written = [];
    d._write = function (s) {
        d.written.push(s);
    };
    d.sendMore = function () {};
    d.stats = [];
    d.on("stat", function (s) {
        d.stats.push(s);
    });
    return d;
}
function tick() {
    return new Promise(function (resolve) {
        setImmediate(resolve);
    });
}
var FULL = function (stat) {
    return { r: { sr: { stat: stat, hold: 0, posx: 0 } }, f: [1, 0, 10] };
};

describe("a repeated stat:4 at the start of a cycle", function () {
    test("a requested report that still says stat:4 does not end the cycle", async function () {
        var d = makeDriver(g2.STAT_END);
        d._createCycleContext();
        d.onMessage(FULL(g2.STAT_END));
        await tick();
        expect(d.context).not.toBeNull();
    });

    test("the cycle still ends on the real stat:4 that follows its work", async function () {
        var d = makeDriver(g2.STAT_END);
        d._createCycleContext();
        d.onMessage(FULL(g2.STAT_END)); // ignored
        d.onMessage({ sr: { stat: g2.STAT_STOP } }); // the cycle begins
        d.onMessage({ sr: { stat: g2.STAT_END } }); // and ends
        await tick();
        expect(d.context).toBeNull();
    });

    test("an empty cycle (stream already ended) still ends on a repeated stat:4", async function () {
        var d = makeDriver(g2.STAT_END);
        d._createCycleContext();
        d._streamDone = true;
        d.onMessage(FULL(g2.STAT_END));
        await tick();
        expect(d.context).toBeNull();
    });

    test("a report G2 sent by itself with stat:4 always counts", async function () {
        var d = makeDriver(g2.STAT_END);
        d._createCycleContext();
        d.onMessage({ sr: { stat: g2.STAT_END } });
        await tick();
        expect(d.context).toBeNull();
    });
});

describe("the heartbeat's reply", function () {
    test("repeating the stat we have: status is refreshed, nothing else happens", function () {
        var d = makeDriver(g2.STAT_HOLDING);
        d.quit_pending = true; // a repeated stat:6 here used to mean "send the kill again"
        d.status.in5 = 1;
        var statuses = 0;
        d.on("status", function () {
            statuses += 1;
        });
        jest.useFakeTimers();
        d.onMessage({ r: { sr: { stat: g2.STAT_HOLDING, hold: 10, in5: 0 } }, f: [1, 0, 10] }, true);
        jest.advanceTimersByTime(200);
        jest.useRealTimers();
        expect(d.status.in5).toBe(0); // corrected
        expect(statuses).toBe(1); // listeners still get the status
        expect(d.stats).toEqual([]); // but no stat event
        expect(d.written).toEqual([]); // and no kill command
    });

    test("showing a stat we missed is handled in full", function () {
        var d = makeDriver(g2.STAT_RUNNING);
        d.onMessage({ r: { sr: { stat: g2.STAT_STOP, hold: 0 } }, f: [1, 0, 10] }, true);
        expect(d.stats).toEqual([g2.STAT_STOP]);
    });

    test("any other requested report still repeats its stat as an event", function () {
        // The OpenSBP runtime relies on this to get a fresh stat:3 when it asks for one
        var d = makeDriver(g2.STAT_STOP);
        d.onMessage(FULL(g2.STAT_STOP), false);
        expect(d.stats).toEqual([g2.STAT_STOP]);
    });
});

describe("recognising the heartbeat's reply in the data stream", function () {
    test("a report G2 sent by itself does not use up the pending probe", function () {
        var d = makeDriver(g2.STAT_STOP);
        var seen = [];
        d.onMessage = function (obj, heartbeat) {
            seen.push(!!heartbeat);
        };
        d._silentProbePending = true;
        d.onData(Buffer.from('{"sr":{"posx":1}}\n'));
        expect(d._silentProbePending).toBe(true);
        d.onData(Buffer.from('{"r":{"sr":{"stat":3}},"f":[1,0,10]}\n'));
        expect(d._silentProbePending).toBe(false);
        expect(seen).toEqual([false, true]);
    });
});

describe("the heartbeat leaves a trace in the flight log", function () {
    var log = require("../log");
    function notes() {
        return log.getFlightLog().records.filter(function (r) {
            return r.dir === "note";
        });
    }

    test("a probe and its reply are noted, as one record", function () {
        var d = makeDriver(g2.STAT_END);
        d._serialPort = { isOpen: true, write: function () {} };
        d._sendSilentProbe();
        expect(notes().pop().data).toMatch(/probe sent, no reply yet/);
        var count = notes().length;
        d.onData(Buffer.from('{"r":{"sr":{"stat":4}},"f":[1,0,10]}\n'));
        expect(notes().length).toBe(count); // the reply rewrites the same note
        expect(notes().pop().data).toMatch(/last probe answered in \d+ ms \(1 probes answered/);
    });

    test("a timeout is noted separately and says the port is being closed", function () {
        var d = makeDriver(g2.STAT_END);
        d._serialPort = { isOpen: true, write: function () {}, close: function () {} };
        d._sendSilentProbe();
        d._onStatusPollTimeout();
        var last = notes().pop();
        expect(last.tag).toBe("heartbeat-timeout");
        expect(last.data).toMatch(/closing the port/);
    });
});
