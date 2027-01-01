/*
 * A Limit input that is ON while the tool stands still (a program's own PAUSE
 * or DIALOG) is not a limit hit. Only a feedhold -- which is what a switch
 * tripped in motion produces -- makes it one.
 */
"use strict";

const config = require("../config");
const machine = require("../machine");

function fakeMachine(inputs, driverExtra, statusExtra) {
    return {
        overrideLimit: false,
        getLimitsEnabled: function () { return true; },
        status: Object.assign({ inFeedHold: false }, statusExtra),
        driver: Object.assign({ STAT_HOLDING: 6, pause_flag: false, status: Object.assign({ stat: 3 }, inputs) }, driverExtra),
    };
}

describe("standing on a limit switch", function () {
    var previous;
    beforeEach(function () {
        previous = config.machine;
        var actions = { di2ac: "limit", di4ac: "stop" };
        config.machine = { get: function (k) { return actions[k]; } };
    });
    afterEach(function () {
        config.machine = previous;
    });

    test("a limit input that is ON is reported by default", function () {
        expect(machine.private_checkForInterlocks(fakeMachine({ in2: 1 }))).toBe("limit");
    });

    test("it is left out when limits are ignored", function () {
        expect(machine.private_checkForInterlocks(fakeMachine({ in2: 1 }), undefined, true)).toBe("");
    });

    test("a stop input still counts when limits are ignored", function () {
        expect(machine.private_checkForInterlocks(fakeMachine({ in2: 1, in4: 1 }), undefined, true)).toBe("stop");
    });

    test("no feedhold while stopped at a dialog", function () {
        expect(machine.private_feedholdInEffect(fakeMachine({ in2: 1 }))).toBe(false);
    });

    test("G2 holding, a pending hold, or a requested pause is a feedhold", function () {
        expect(machine.private_feedholdInEffect(fakeMachine({ in2: 1, stat: 6 }))).toBe(true);
        expect(machine.private_feedholdInEffect(fakeMachine({ in2: 1 }, { pause_flag: true }))).toBe(true);
        expect(machine.private_feedholdInEffect(fakeMachine({ in2: 1 }, {}, { inFeedHold: true }))).toBe(true);
    });
});
