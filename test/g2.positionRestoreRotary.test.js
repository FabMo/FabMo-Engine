/*
 * Restoring the saved machine position (instance.json) at engine start and on
 * G2 reconnect.
 *
 * The saved position is G2's "mpo": mm for linear axes, degrees for rotary
 * ones. On an inch machine the restore converted every axis mm -> inches,
 * including rotary A/B/C, which G2 takes as-is. A rotary axis with a non-zero
 * table base position therefore came back divided by 25.4, shifting its work
 * position by ~96% of that value (base A = 21 read 0 before a restart and
 * -20.173 after).
 */
"use strict";

var g2 = require("../g2");

// Run setMachinePosition against a stubbed stream and return the G28.3 lines.
function restoreLines(unit, modes, position) {
    var d = new g2.G2();
    d.status.unit = unit;
    d._axisModes = function () {
        return modes;
    };
    var captured = null;
    d.runStream = function (s) {
        captured = s;
        return Promise.resolve();
    };
    d.setMachinePosition(position);
    var text = "";
    var chunk;
    while ((chunk = captured.read()) !== null) {
        text += chunk.toString();
    }
    return text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.indexOf("G28.3") === 0);
}

var POS = { x: 254, y: 508, z: -25.4, a: 21, b: 10, c: 0 };

describe("positionRestoreScale", () => {
    test("mm machine never scales", () => {
        ["x", "y", "z", "a", "b", "c"].forEach((axis) => {
            expect(g2.positionRestoreScale(axis, "mm", 1)).toBe(1);
            expect(g2.positionRestoreScale(axis, "mm", 2)).toBe(1);
        });
    });

    test("inch machine scales X/Y/Z", () => {
        ["x", "y", "z"].forEach((axis) => {
            expect(g2.positionRestoreScale(axis, "in", undefined)).toBeCloseTo(1 / 25.4, 10);
        });
    });

    test("inch machine leaves rotary and radius A/B/C alone", () => {
        ["a", "b", "c"].forEach((axis) => {
            expect(g2.positionRestoreScale(axis, "in", 1)).toBe(1);
            expect(g2.positionRestoreScale(axis, "in", 3)).toBe(1);
            expect(g2.positionRestoreScale(axis, "in", "1")).toBe(1); // mode stored as a string
        });
    });

    test("inch machine scales A/B/C in linear mode", () => {
        ["a", "b", "c"].forEach((axis) => {
            expect(g2.positionRestoreScale(axis, "in", 2)).toBeCloseTo(1 / 25.4, 10);
            expect(g2.positionRestoreScale(axis, "in", "2")).toBeCloseTo(1 / 25.4, 10);
        });
    });
});

describe("G2.setMachinePosition", () => {
    test("inch machine, rotary A/B: degrees go back unchanged", () => {
        var lines = restoreLines("in", { a: 1, b: 1, c: 1 }, POS);
        expect(lines).toEqual([
            "G28.3 x10.00000",
            "G28.3 y20.00000",
            "G28.3 z-1.00000",
            "G28.3 a21.00000",
            "G28.3 b10.00000",
            "G28.3 c0.00000",
        ]);
    });

    test("inch machine, linear A: converted like X/Y/Z", () => {
        var lines = restoreLines("in", { a: 2, b: 1, c: 1 }, { a: 50.8, b: 10 });
        expect(lines).toEqual(["G28.3 a2.00000", "G28.3 b10.00000"]);
    });

    test("mm machine: nothing is scaled", () => {
        var lines = restoreLines("mm", { a: 1, b: 1, c: 1 }, POS);
        expect(lines).toEqual([
            "G28.3 x254.00000",
            "G28.3 y508.00000",
            "G28.3 z-25.40000",
            "G28.3 a21.00000",
            "G28.3 b10.00000",
            "G28.3 c0.00000",
        ]);
    });
});
