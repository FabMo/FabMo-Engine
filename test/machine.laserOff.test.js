/*
 * Laser PWM output (G2 output 15) shut-off.
 *
 * A laser left on over a stopped head burns one spot. The engine turns the
 * output off on a pause/feedhold, a quit and the return to idle - but only on
 * machines with machine.features.laser on, and with a write that is not held
 * back by the driver's pause_flag (queued commands wait out a feedhold).
 */
"use strict";

const config = require("../config");
const machine = require("../machine");
const Machine = machine.private_Machine;
const G2 = require("../g2").G2;

function withFeatures(features) {
    config.machine = {
        get: function (key) {
            return key === "features" ? features : undefined;
        },
    };
}

describe("Machine.laserOff", function () {
    var saved;
    beforeEach(function () {
        saved = config.machine;
    });
    afterEach(function () {
        config.machine = saved;
    });

    test("sends out15:0 immediately on a laser machine", function () {
        withFeatures({ laser: true });
        var sent = [];
        var m = { driver: { commandNow: function (c) { sent.push(c); return true; } } };
        Machine.prototype.laserOff.call(m, "paused");
        expect(sent).toEqual([{ out15: 0 }]);
    });

    test("sends nothing when the laser feature is off or missing", function () {
        var sent = [];
        var m = { driver: { commandNow: function (c) { sent.push(c); return true; } } };
        withFeatures({ laser: false });
        Machine.prototype.laserOff.call(m, "paused");
        withFeatures(undefined);
        Machine.prototype.laserOff.call(m, "paused");
        expect(sent).toEqual([]);
    });

    test("does not throw with no driver", function () {
        withFeatures({ laser: true });
        expect(function () {
            Machine.prototype.laserOff.call({ driver: null }, "quit");
        }).not.toThrow();
    });
});

describe("G2.commandNow", function () {
    function fakeDriver(over) {
        var d = {
            connected: true,
            pause_flag: true, // a feedhold is in effect
            _serialPort: { isOpen: true },
            _ignored_responses: 0,
            written: [],
            _write: function (s) { this.written.push(s); },
        };
        return Object.assign(d, over || {});
    }

    test("writes during a feedhold and counts the reply as ignored", function () {
        var d = fakeDriver();
        expect(G2.prototype.commandNow.call(d, { out15: 0 })).toBe(true);
        expect(d.written).toEqual(['{"out15":0}\n']);
        expect(d._ignored_responses).toBe(1);
    });

    test("sends nothing and reports it when disconnected", function () {
        var d = fakeDriver({ connected: false });
        expect(G2.prototype.commandNow.call(d, { out15: 0 })).toBe(false);
        expect(d.written).toEqual([]);
        expect(d._ignored_responses).toBe(0);
    });
});
