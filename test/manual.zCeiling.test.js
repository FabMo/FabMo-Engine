/*
 * Keypad Z soft limit: only a ceiling, at table-base Z 0, and only when an
 * input is defined as the Z limit switch and the homing macros have set
 * table-base Z from it (&ZTABLEBASESET). Never a lower limit.
 */
"use strict";

jest.mock("../config", () => ({
    machine: {
        _cache: {
            manual: { xy_speed: 2, z_fast_speed: 1 },
            softlimits_on: true,
            units: "in",
            envelope: { xmin: 0, xmax: 24, ymin: 0, ymax: 18, zmin: -6, zmax: 8.5 },
            di5type: "z_limit",
        },
    },
    opensbp: { _cache: { tempVariables: { ZTABLEBASESET: "true" } } },
    // work zero 3.2 below the homed top
    driver: { _cache: {}, get: (k) => (k === "g55z" ? -3.2 : 0) },
}));

var config = require("../config");
var ManualDriver = require("../runtime/manual/driver");

function margin(dir, pos) {
    var fake = { driver: { status: { posz: 1.0 } } };
    return ManualDriver.prototype._getMargin.call(fake, "Z", dir, pos);
}

describe("keypad Z ceiling", function () {
    afterEach(function () {
        config.machine._cache.di5type = "z_limit";
        config.opensbp._cache.tempVariables = { ZTABLEBASESET: "true" };
    });

    test("upward margin is the distance to table-base Z 0, not envelope zmax", function () {
        expect(margin(+1)).toBeCloseTo(2.2, 6); // ceiling is work 3.2, tool at 1.0
        expect(margin(+1, 3.0)).toBeCloseTo(0.2, 6);
    });

    test("at or above the ceiling there is no upward margin", function () {
        expect(margin(+1, 3.2)).toBe(0);
        expect(margin(+1, 3.5)).toBe(0);
    });

    test("downward is never limited", function () {
        expect(margin(-1)).toBe(Infinity);
        expect(margin(-1, -50)).toBe(Infinity);
    });

    test("no limit until table-base Z has been set from the switch", function () {
        config.opensbp._cache.tempVariables = {};
        expect(margin(+1, 3.5)).toBe(Infinity);
        config.opensbp._cache.tempVariables = { ZTABLEBASESET: "false" };
        expect(margin(+1, 3.5)).toBe(Infinity);
    });

    test("no limit on a machine with no input defined as the Z limit switch", function () {
        config.machine._cache.di5type = "none";
        expect(margin(+1, 3.5)).toBe(Infinity);
    });
});
