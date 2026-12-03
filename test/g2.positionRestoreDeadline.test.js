/*
 * Position restore (setMachinePosition) at engine start and after a reconnect
 * waits for the controller to report the end of the cycle (stat:4).
 *
 * A controller that is sitting in a feedhold, or in a jog cycle that never
 * ended, never reports it. Startup then waited forever at this step: the
 * dashboard stayed on the startup page and nobody could see the machine or
 * quit the hold (field machine, 12/3/2026). The wait now has a deadline.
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

describe("setMachinePosition deadline", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    test("gives up and calls back when the controller never ends the cycle", () => {
        var d = makeDriver(10); // stuck in a jog cycle
        var calls = 0;
        d.setMachinePosition(POS, function () {
            calls += 1;
        });
        expect(d.context).not.toBeNull();

        jest.advanceTimersByTime(g2.POSITION_RESTORE_DEADLINE_MS - 1);
        expect(calls).toBe(0);

        jest.advanceTimersByTime(1);
        expect(calls).toBe(1);
        // The abandoned cycle must not block the next one
        expect(d.context).toBeNull();
        expect(d._primed).toBe(false);
        expect(d.gcode_queue.getLength()).toBe(0);
    });

    test("calls back once, without waiting, when the cycle ends normally", async () => {
        var d = makeDriver(g2.STAT_STOP);
        var calls = 0;
        d.setMachinePosition(POS, function () {
            calls += 1;
        });
        d.emit("stat", g2.STAT_END);
        // Let the promise chain run
        for (var i = 0; i < 10; i++) {
            await Promise.resolve();
        }
        expect(calls).toBe(1);

        // The deadline must not fire a second callback later
        jest.advanceTimersByTime(g2.POSITION_RESTORE_DEADLINE_MS * 2);
        expect(calls).toBe(1);
    });

    test("a late end of cycle after the deadline does not call back twice", async () => {
        var d = makeDriver(g2.STAT_HOLDING);
        var calls = 0;
        d.setMachinePosition(POS, function () {
            calls += 1;
        });
        jest.advanceTimersByTime(g2.POSITION_RESTORE_DEADLINE_MS);
        expect(calls).toBe(1);

        d.emit("stat", g2.STAT_END); // e.g. the user quits the hold
        for (var i = 0; i < 10; i++) {
            await Promise.resolve();
        }
        expect(calls).toBe(1);
    });
});
