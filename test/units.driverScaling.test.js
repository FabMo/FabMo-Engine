/*
 * Unit handling at the engine/G2 boundary.
 *
 * G2 converts some settings itself when it is in inches, and never converts
 * values for a rotary axis. The engine has to agree on both points: who
 * converts, and whether the number is a length at all.
 */
"use strict";

var u = require("../util");

describe("util.driverLengthScale", function () {
    test("no scaling when the config and G2 are in the same units", function () {
        expect(u.driverLengthScale("in", "in")).toBe(1);
        expect(u.driverLengthScale("mm", "mm")).toBe(1);
    });

    test("inch config to a G2 in mm is multiplied by 25.4", function () {
        expect(u.driverLengthScale("in", "mm")).toBe(25.4);
    });

    test("mm config to a G2 in inches is divided by 25.4", function () {
        expect(u.driverLengthScale("mm", "in")).toBeCloseTo(1 / 25.4, 12);
    });

    test("G2 units not known yet are taken as mm (its power-up mode)", function () {
        expect(u.driverLengthScale("in", undefined)).toBe(25.4);
        expect(u.driverLengthScale("mm", undefined)).toBe(1);
    });

    // The physical limit G2 ends up with must not depend on which mode it was
    // in when the value arrived. G2 multiplies an incoming length by 25.4 when
    // in inches and takes it as mm otherwise.
    test("a 96.5 in limit reaches G2 as 2451.1 mm in either mode", function () {
        ["in", "mm", undefined].forEach(function (driverUnits) {
            var sent = 96.5 * u.driverLengthScale("in", driverUnits);
            var storedMm = driverUnits === "in" ? sent * 25.4 : sent;
            expect(storedMm).toBeCloseTo(2451.1, 6);
        });
    });
});

describe("util.isLinearAxisMode", function () {
    test("only mode 2 is a length", function () {
        expect(u.isLinearAxisMode(2)).toBe(true);
        expect(u.isLinearAxisMode("2")).toBe(true);
    });

    test("disabled, rotary and radius modes are never converted", function () {
        [0, 1, 3, "1", undefined, null].forEach(function (mode) {
            expect(u.isLinearAxisMode(mode)).toBe(false);
        });
    });
});
