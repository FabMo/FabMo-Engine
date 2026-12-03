/*
 * StepLadder — Up/Down arrow stepping for the keypad fixed-distance fields
 * (dashboard/static/js/libs/stepladder.js).
 */

/* eslint-env jest */

var StepLadder = require("../dashboard/static/js/libs/stepladder");

var IN = StepLadder.ladderFor("xy", "in");

describe("step", function () {
    test("walks the whole ladder up and back down", function () {
        var v = IN[0];
        var seen = [v];
        for (var i = 0; i < IN.length + 2; i++) {
            v = StepLadder.step(v, 1, IN);
            seen.push(v);
        }
        expect(seen.slice(0, IN.length)).toEqual(IN);
        expect(v).toBe(IN[IN.length - 1]); // Up stops at the top

        for (i = 0; i < IN.length + 2; i++) {
            v = StepLadder.step(v, -1, IN);
        }
        expect(v).toBe(IN[0]); // Down stops at the bottom
    });

    test("a typed off-ladder value goes to the neighbouring rung", function () {
        expect(StepLadder.step(0.03, 1, IN)).toBe(0.05);
        expect(StepLadder.step(0.03, -1, IN)).toBe(0.01);
        expect(StepLadder.step("0.125", 1, IN)).toBe(0.5);
        expect(StepLadder.step("0.125", -1, IN)).toBe(0.1);
    });

    test("a rung that picked up float noise still counts as that rung", function () {
        expect(StepLadder.step(0.1 + 1e-12, 1, IN)).toBe(0.5);
        expect(StepLadder.step(0.1 - 1e-12, -1, IN)).toBe(0.05);
        expect(StepLadder.step(0.30000000000000004 - 0.2, 1, IN)).toBe(0.5);
    });

    test("Up never grows a value past the top rung", function () {
        expect(StepLadder.step(1, 1, IN)).toBe(1);
        expect(StepLadder.step(3, 1, IN)).toBe(3); // typed large value left alone
        expect(StepLadder.step(3, -1, IN)).toBe(1); // Down brings it onto the ladder
    });

    test("below the bottom rung: Up goes to the bottom, Down too", function () {
        expect(StepLadder.step(0.0002, 1, IN)).toBe(0.001);
        expect(StepLadder.step(0.0002, -1, IN)).toBe(0.001);
    });

    test("blank, junk, zero and negative go to the smallest rung", function () {
        ["", "abc", 0, -0.5, null, undefined, NaN].forEach(function (bad) {
            expect(StepLadder.step(bad, 1, IN)).toBe(IN[0]);
            expect(StepLadder.step(bad, -1, IN)).toBe(IN[0]);
        });
    });
});

describe("ladderFor", function () {
    test("inch and mm ladders differ; unknown unit means inches", function () {
        expect(StepLadder.ladderFor("xy", "mm")[0]).toBe(0.01);
        expect(StepLadder.ladderFor("xy", "in")[0]).toBe(0.001);
        expect(StepLadder.ladderFor("xy", "??")).toBe(StepLadder.ladderFor("xy", "in"));
    });

    test("Z tops out lower than XY in inches", function () {
        var z = StepLadder.ladderFor("z", "in");
        expect(z[z.length - 1]).toBeLessThan(IN[IN.length - 1]);
    });

    test("ABC is degrees unless the axes are linear with no rotary", function () {
        var deg = StepLadder.LADDERS.degrees;
        expect(StepLadder.ladderFor("abc", "in", [1, 0, 0])).toBe(deg); // rotary A
        expect(StepLadder.ladderFor("abc", "mm", ["1", "2", "0"])).toBe(deg); // mixed
        expect(StepLadder.ladderFor("abc", "in", [0, 0, 0])).toBe(deg); // all disabled
        expect(StepLadder.ladderFor("abc", "in", undefined)).toBe(deg); // modes unknown
        expect(StepLadder.ladderFor("abc", "in", [2, 0, 0])).toBe(StepLadder.ladderFor("xy", "in"));
        expect(StepLadder.ladderFor("abc", "mm", ["2", "2", 0])).toBe(StepLadder.ladderFor("xy", "mm"));
    });

    test("every ladder is ascending and positive", function () {
        var all = [
            StepLadder.LADDERS.xy.in,
            StepLadder.LADDERS.xy.mm,
            StepLadder.LADDERS.z.in,
            StepLadder.LADDERS.z.mm,
            StepLadder.LADDERS.degrees,
        ];
        all.forEach(function (ladder) {
            expect(ladder[0]).toBeGreaterThan(0);
            for (var i = 1; i < ladder.length; i++) {
                expect(ladder[i]).toBeGreaterThan(ladder[i - 1]);
            }
        });
    });
});
