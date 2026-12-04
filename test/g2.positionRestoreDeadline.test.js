/*
 * Position restore (setMachinePosition) at engine start and after a reconnect
 * waits for the controller to report the end of the cycle (stat:4).
 *
 * A controller that is sitting in a feedhold, or in a jog cycle that never
 * ended, never reports it. Startup then waited forever at this step: the
 * dashboard stayed on the startup page and nobody could see the machine or
 * quit the hold (field machine, 12/3/2026). The wait now has a deadline.
 *
 * The restore is not written to a busy controller at all: G2 keeps G28.3
 * lines sent during a cycle and applies them when the cycle ends, at
 * wherever the axes are by then. And when it gives up, the caller is told.
 */
"use strict";

var g2 = require("../g2");

var POS = { x: 1, y: 2, z: 3, a: 0, b: 0, c: 0 };

function makeDriver(stat) {
    var d = new g2.G2();
    d.status.unit = "in";
    d.status.stat = stat;
    d._axisModes = function () {
        return {};
    };
    return d;
}

// A driver that really writes (to a list), so the line allowance is used up.
function makeWritingDriver(stat) {
    var d = makeDriver(stat);
    d.connected = true;
    d.written = [];
    d._write = function (s, cb) {
        d.written.push(s);
        cb && cb();
    };
    return d;
}

function wait(ms) {
    return new Promise(function (resolve) {
        setTimeout(resolve, ms);
    });
}

describe("setMachinePosition deadline (fake timers)", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    test("a controller stuck in a jog cycle is sent nothing, and the caller gets an error", () => {
        var d = makeWritingDriver(10); // stuck in a jog cycle
        var results = [];
        d.setMachinePosition(POS, function (err) {
            results.push(err);
        });
        expect(d.context).toBeNull();

        jest.advanceTimersByTime(g2.POSITION_RESTORE_DEADLINE_MS - 1);
        expect(results.length).toBe(0);

        jest.advanceTimersByTime(1);
        expect(results.length).toBe(1);
        expect(results[0]).toBeInstanceOf(Error);
        expect(d.written).toEqual([]);
        expect(d.context).toBeNull();
        expect(d.gcode_queue.getLength()).toBe(0);
        expect(d.listenerCount("stat")).toBe(0);
    });

    test("a holding controller is sent nothing, and a later end of cycle does not call back twice", async () => {
        var d = makeWritingDriver(g2.STAT_HOLDING);
        d.pause_flag = true;
        var results = [];
        d.setMachinePosition(POS, function (err) {
            results.push(err);
        });
        jest.advanceTimersByTime(g2.POSITION_RESTORE_DEADLINE_MS);
        expect(results.length).toBe(1);
        expect(results[0]).toBeInstanceOf(Error);
        expect(d.written).toEqual([]);

        d.pause_flag = false;
        d.emit("stat", g2.STAT_END); // e.g. the user quits the hold
        for (var i = 0; i < 10; i++) {
            await Promise.resolve();
        }
        expect(results.length).toBe(1);
        expect(d.context).toBeNull();
    });

    test("calls back once, without an error or a wait, when the cycle ends normally", async () => {
        var d = makeDriver(g2.STAT_STOP);
        var results = [];
        d.setMachinePosition(POS, function (err) {
            results.push(err);
        });
        expect(d.context).not.toBeNull();
        d.emit("stat", g2.STAT_END);
        for (var i = 0; i < 10; i++) {
            await Promise.resolve();
        }
        expect(results).toEqual([null]);

        // The deadline must not fire a second callback later
        jest.advanceTimersByTime(g2.POSITION_RESTORE_DEADLINE_MS * 2);
        expect(results.length).toBe(1);
    });
});

describe("setMachinePosition deadline (real timers)", () => {
    var saved;
    beforeEach(() => {
        saved = global.CUR_RUNTIME;
        global.CUR_RUNTIME = "[IdleRuntime]";
    });
    afterEach(() => {
        global.CUR_RUNTIME = saved;
    });

    test("a busy controller that becomes idle before the deadline gets the restore", async () => {
        var d = makeWritingDriver(10);
        var results = [];
        d.setMachinePosition(POS, function (err) {
            results.push(err);
        });
        await wait(50);
        expect(d.written).toEqual([]);

        d.status.stat = g2.STAT_STOP;
        d.emit("stat", g2.STAT_STOP); // the jog ended
        await wait(50);
        expect(d.written.join("")).toContain("G28.3 x");
        d.emit("stat", g2.STAT_END);
        await wait(20);
        expect(results).toEqual([null]);
    });

    test("lines written but never acknowledged do not use up the next cycle's allowance", async () => {
        var d = makeWritingDriver(g2.STAT_STOP);
        var results = [];
        d.setMachinePosition(POS, function (err) {
            results.push(err);
        });
        await wait(50);
        expect(d.written.length).toBe(4); // the allowance, all unacknowledged
        expect(d.lines_to_send).toBe(0);

        await wait(g2.POSITION_RESTORE_DEADLINE_MS);
        expect(results.length).toBe(1);
        expect(results[0]).toBeInstanceOf(Error);
        expect(d.context).toBeNull();
        expect(d.gcode_queue.getLength()).toBe(0);
        expect(d.lines_to_send).toBe(4);
        expect(d._gcode_unacked).toBe(0);
    }, 15000);
});
