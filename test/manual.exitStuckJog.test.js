/*
 * Keypad dead after a driver fault during a jog (12/11/2026, field log).
 *
 * Sequence from the G2 flight log: a driver fault input (in15) tripped during
 * a velocity jog and G2 held. The operator closed the keypad and quit; the
 * engine flushed the hold and killed the job. G2 then reported stat:10 (jog)
 * with hold:0 and nothing moving, and stayed there: the M30 was accepted but
 * no stat:4 came. The exit watchdog only knew stat:3 and stat:6, gave up, and
 * left the keypad's stream open. Every later keypad open was refused with
 * "stream still active from previous session" until the engine was restarted.
 *
 * Under test:
 *  - the watchdog tells a lingering jog cycle to stop and re-sends the M30;
 *  - when nothing ends the cycle and G2 is not moving, it closes the cycle on
 *    the engine side (G2.abandonCycle) so the runtime gets its stream back;
 *  - it does not do that while G2 reports motion.
 */
"use strict";

var EventEmitter = require("events").EventEmitter;
var g2 = require("../g2");
var ManualDriver = require("../runtime/manual/driver");

function makeFakeDriver(stat) {
    var d = new EventEmitter();
    d.STAT_STOP = g2.STAT_STOP;
    d.STAT_END = g2.STAT_END;
    d.STAT_RUNNING = g2.STAT_RUNNING;
    d.STAT_HOLDING = g2.STAT_HOLDING;
    d.STAT_PROBE = g2.STAT_PROBE;
    d.STAT_HOMING = g2.STAT_HOMING;
    d.STAT_JOG = g2.STAT_JOG;
    d.status = { stat: stat };
    d.written = [];
    d._write = function (s) {
        d.written.push(s);
    };
    d.abandonCycle = jest.fn();
    return d;
}

describe("manual exit watchdog", function () {
    beforeEach(function () {
        jest.useFakeTimers();
    });
    afterEach(function () {
        jest.useRealTimers();
    });

    test("a jog cycle that lingers after exit is told to stop and sent M30 again", function () {
        var d = makeFakeDriver(g2.STAT_JOG);
        ManualDriver.prototype._startExitWatchdog.call({ driver: d });
        jest.advanceTimersByTime(1000);
        expect(d.written.join("")).toContain('"jgvx":0');
        expect(d.written).toContain("M30\n");
        expect(d.abandonCycle).not.toHaveBeenCalled();
    });

    test("the watchdog stops once the cycle ends", function () {
        var d = makeFakeDriver(g2.STAT_JOG);
        ManualDriver.prototype._startExitWatchdog.call({ driver: d });
        jest.advanceTimersByTime(1000);
        d.status.stat = g2.STAT_END;
        d.emit("stat", g2.STAT_END);
        var count = d.written.length;
        jest.advanceTimersByTime(20000);
        expect(d.written.length).toBe(count);
        expect(d.abandonCycle).not.toHaveBeenCalled();
    });

    test("a cycle stuck at stat:10 is closed on the engine side", function () {
        var d = makeFakeDriver(g2.STAT_JOG);
        ManualDriver.prototype._startExitWatchdog.call({ driver: d });
        jest.advanceTimersByTime(20000);
        expect(d.abandonCycle).toHaveBeenCalledTimes(1);
        expect(d.listenerCount("stat")).toBe(0);
    });

    test("a cycle that G2 reports as moving is not closed", function () {
        var d = makeFakeDriver(g2.STAT_RUNNING);
        ManualDriver.prototype._startExitWatchdog.call({ driver: d });
        jest.advanceTimersByTime(20000);
        expect(d.abandonCycle).not.toHaveBeenCalled();
    });
});

describe("G2.abandonCycle", function () {
    function makeDriver(stat) {
        var d = new g2.G2();
        d.status.stat = stat;
        d.connected = true;
        d._write = function () {};
        d.sendMore = function () {};
        return d;
    }

    test("resolves the cycle and leaves the driver ready for a new one", async function () {
        var d = makeDriver(g2.STAT_JOG);
        d._createCycleContext();
        var ended = false;
        d.context.then(function () {
            ended = true;
        });
        d.quit_pending = true;
        expect(d.abandonCycle("test")).toBe(true);
        await new Promise(function (resolve) {
            setImmediate(resolve);
        });
        expect(ended).toBe(true);
        expect(d.context).toBeNull();
        expect(d.quit_pending).toBe(false);
        expect(d.status.stat).toBe(g2.STAT_JOG); // what G2 said is not rewritten
        expect(function () {
            d._createCycleContext();
        }).not.toThrow();
    });

    test("does nothing when no cycle is open", function () {
        var d = makeDriver(g2.STAT_END);
        expect(d.abandonCycle("test")).toBe(false);
    });
});
