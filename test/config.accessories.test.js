// Machine tab > Accessories: which of the A and B axes carries which rotary
// accessory (machine.a_axis_use / b_axis_use).
var A = require("../dashboard/apps/configuration.fma/js/accessories.js");

describe("fitting rotary accessories", function () {
    var none = { a: "auto", b: "auto" };

    test("the first one fitted goes on B", function () {
        expect(A.turnOn(none, "indexer")).toEqual({ a: "auto", b: "indexer" });
        expect(A.turnOn(none, "knife")).toEqual({ a: "auto", b: "knife" });
    });

    test("with an indexer and a knife, the second goes on A", function () {
        var u = A.turnOn(A.turnOn(none, "indexer"), "knife");
        expect(u).toEqual({ a: "knife", b: "indexer" });
        expect(A.axisOf(u, "knife")).toBe("a");
        expect(A.axisOf(u, "indexer")).toBe("b");
    });

    test("fitting one that is already fitted changes nothing", function () {
        var u = { a: "indexer", b: "auto" };
        expect(A.turnOn(u, "indexer")).toEqual(u);
    });

    test("moving one to the other's axis swaps them", function () {
        var u = A.setAxis({ a: "knife", b: "indexer" }, "knife", "b");
        expect(u).toEqual({ a: "indexer", b: "knife" });
        expect(A.setAxis({ a: "auto", b: "indexer" }, "indexer", "a")).toEqual({ a: "indexer", b: "auto" });
    });

    test("a 5-axis head takes both axes, and gives them up to an indexer or knife", function () {
        var five = A.turnOn({ a: "knife", b: "indexer" }, "five_axis");
        expect(five).toEqual({ a: "five_axis", b: "five_axis" });
        expect(A.axisOf(five, "five_axis")).toBe("ab");
        expect(A.axisOf(five, "indexer")).toBe(null);
        expect(A.turnOn(five, "indexer")).toEqual({ a: "auto", b: "indexer" });
    });

    test("taking one off frees its axis", function () {
        expect(A.turnOff({ a: "knife", b: "indexer" }, "indexer")).toEqual({ a: "knife", b: "auto" });
        expect(A.turnOff({ a: "five_axis", b: "five_axis" }, "five_axis")).toEqual(none);
    });

    test("unknown stored values read as nothing stated", function () {
        expect(A.clean({ a: "bogus" })).toEqual(none);
        expect(A.clean(undefined)).toEqual(none);
    });
});

describe("ready or needs setup", function () {
    test("ready when its axis is switched on as rotary", function () {
        var u = { a: "auto", b: "indexer" };
        expect(A.ready(u, { bam: 1 }, "indexer")).toBe(true);
        expect(A.ready(u, { bam: 0 }, "indexer")).toBe(false);
        expect(A.ready(u, { bam: 2 }, "indexer")).toBe(false); // linear
        expect(A.checks(u, { bam: 0 }, "indexer")).toEqual([{ axis: "b", ok: false }]);
    });
    test("a 5-axis head needs both", function () {
        var u = { a: "five_axis", b: "five_axis" };
        expect(A.ready(u, { aam: 1, bam: 0 }, "five_axis")).toBe(false);
        expect(A.ready(u, { aam: 1, bam: 1 }, "five_axis")).toBe(true);
    });
    test("nothing fitted is never ready", function () {
        expect(A.ready({ a: "auto", b: "auto" }, { aam: 1, bam: 1 }, "knife")).toBe(false);
    });
});
