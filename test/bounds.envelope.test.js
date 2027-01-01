// Envelope (soft-limit) pre-check: X/Y against the envelope; Z against its
// ceiling (table-base Z 0) only when a Z limit input is defined and table-base Z was set from it.
var bounds = require("../runtime/bounds");

var ENV = { xmin: 0, xmax: 24, ymin: 0, ymax: 18, zmin: -6, zmax: 0 };
var G55 = { x: 0, y: 0, z: -3.217 };

function job(min, max) {
    return { min: min, max: max };
}

describe("checkAgainstEnvelope", function () {
    test("flags X and Y overruns", function () {
        var r = bounds.checkAgainstEnvelope(job({ x: -1, y: 0, z: 0 }, { x: 10, y: 20, z: 0 }), ENV, G55);
        expect(r.exceeds).toBe(true);
        expect(r.violations.map(function (v) { return v.axis + v.direction; }).sort()).toEqual(["xmin", "ymax"]);
    });

    test("ignores Z above the ceiling unless the ceiling is in force", function () {
        var r = bounds.checkAgainstEnvelope(job({ x: 1, y: 1, z: -0.5 }, { x: 10, y: 10, z: 5 }), ENV, G55);
        expect(r).toEqual({ exceeds: false, violations: [] });
    });

    test("flags Z above the ceiling when it is in force", function () {
        // work 5 with g55z -3.217 is table-base 1.783: above the homed top
        var r = bounds.checkAgainstEnvelope(job({ x: 1, y: 1, z: -0.5 }, { x: 10, y: 10, z: 5 }), ENV, G55, { zCeiling: true });
        expect(r.exceeds).toBe(true);
        expect(r.violations.length).toBe(1);
        expect(r.violations[0].axis + r.violations[0].direction).toBe("zmax");
        expect(r.violations[0].overage).toBeCloseTo(1.783, 3);
    });

    test("a file that reaches the ceiling exactly, or stays under it, passes", function () {
        var at = bounds.checkAgainstEnvelope(job({ x: 1, y: 1, z: -1 }, { x: 10, y: 10, z: 3.217 }), ENV, G55, { zCeiling: true });
        var under = bounds.checkAgainstEnvelope(job({ x: 1, y: 1, z: -1 }, { x: 10, y: 10, z: 1 }), ENV, G55, { zCeiling: true });
        expect(at.exceeds).toBe(false);
        expect(under.exceeds).toBe(false);
    });

    test("never limits how low a file goes", function () {
        var r = bounds.checkAgainstEnvelope(job({ x: 1, y: 1, z: -20 }, { x: 10, y: 10, z: 1 }), ENV, G55, { zCeiling: true });
        expect(r).toEqual({ exceeds: false, violations: [] });
    });
});

describe("zCeilingActive", function () {
    var SWITCH = { di1type: "none", di5type: "z_limit" };
    test("needs a Z limit input and table-base Z set from it", function () {
        expect(bounds.zCeilingActive(SWITCH, { ZTABLEBASESET: "true" })).toBe(true);
        expect(bounds.zCeilingActive(SWITCH, { ZTABLEBASESET: true })).toBe(true);
    });
    test("an input shared by X, Y and Z (Desktops) counts as the Z limit switch", function () {
        expect(bounds.zCeilingActive({ di3type: "xyz_limit" }, { ZTABLEBASESET: "true" })).toBe(true);
    });
    test("off when table-base Z has not been set", function () {
        expect(bounds.zCeilingActive(SWITCH, {})).toBe(false);
        expect(bounds.zCeilingActive(SWITCH, { ZTABLEBASESET: "false" })).toBe(false);
        expect(bounds.zCeilingActive(SWITCH, undefined)).toBe(false);
    });
    test("off on a machine with no Z limit switch, flag or not", function () {
        expect(bounds.zCeilingActive({ di1type: "none", di2type: "x_limit" }, { ZTABLEBASESET: "true" })).toBe(false);
        expect(bounds.zCeilingActive({ di3type: "xy_limit" }, { ZTABLEBASESET: "true" })).toBe(false);
        expect(bounds.zCeilingActive({}, { ZTABLEBASESET: "true" })).toBe(false);
        expect(bounds.zCeilingActive(undefined, { ZTABLEBASESET: "true" })).toBe(false);
    });
});
