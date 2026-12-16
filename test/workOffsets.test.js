// SC command: working coordinates = a base (table base, the user zero or a
// table entry) plus added offsets. runtime/work_offsets.js holds the rules.
var W = require("../runtime/work_offsets");

function v(x, y, z, a, b, c) {
    return { x: x || 0, y: y || 0, z: z || 0, a: a || 0, b: b || 0, c: c || 0 };
}

// A tool with a user zero, an indexer (2) and a second spindle (3).
function tool() {
    return W.normalize({
        base: 1,
        added: [],
        user: v(1, 2, 3),
        offsets: [
            Object.assign({ code: 2, name: "Indexer" }, v(40, 10, -2)),
            Object.assign({ code: 3, name: "Second spindle" }, v(5, 0, 0.5)),
        ],
    });
}

describe("what G2 is given", function () {
    test("SC,0 is table base; SC,1 is the user zero; SC,2 is that entry from table base", function () {
        expect(W.total(W.select(tool(), 0))).toEqual(v(0, 0, 0));
        expect(W.total(W.select(tool(), 1))).toEqual(v(1, 2, 3));
        expect(W.total(W.select(tool(), 2))).toEqual(v(40, 10, -2));
    });

    test("SC,3,1 adds to whatever is in force, SC,3,0 takes it off", function () {
        var onUser = W.select(tool(), 3, 1);
        expect(W.total(onUser)).toEqual(v(6, 2, 3.5));
        expect(W.total(W.select(onUser, 3, 0))).toEqual(v(1, 2, 3));

        var onIndexer = W.select(W.select(tool(), 2), 3, 1);
        expect(W.total(onIndexer)).toEqual(v(45, 10, -1.5));
    });

    test("adding twice, or taking off what is not on, changes nothing", function () {
        var once = W.select(tool(), 3, 1);
        expect(W.select(once, 3, 1)).toEqual(once);
        expect(W.select(tool(), 3, 0)).toEqual(tool());
    });

    test("a plain SC drops the added offsets", function () {
        var c = W.select(W.select(tool(), 3, 1), 2);
        expect(c.added).toEqual([]);
        expect(W.total(c)).toEqual(v(40, 10, -2));
    });

    test("the user zero is still there after working somewhere else", function () {
        var c = W.select(W.select(W.select(tool(), 2), 0), 1);
        expect(W.total(c)).toEqual(v(1, 2, 3));
    });
});

describe("refused", function () {
    test("an offset that is not set up", function () {
        expect(function () {
            W.select(tool(), 7);
        }).toThrow(/no offset 7/);
        expect(function () {
            W.select(tool(), 7, 1);
        }).toThrow(/no offset 7/);
    });
    test("adding table base or the user zero", function () {
        expect(function () {
            W.select(tool(), 1, 1);
        }).toThrow(/not an offset/);
    });
    test("adding the entry that is already the base", function () {
        expect(function () {
            W.select(W.select(tool(), 2), 2, 1);
        }).toThrow(/already/);
    });
    test("no number, or a second value that is not 0 or 1", function () {
        expect(function () {
            W.select(tool(), undefined);
        }).toThrow();
        expect(function () {
            W.select(tool(), 3, 2);
        }).toThrow(/1 \(add/);
    });
});

describe("zeroing goes to the base in force", function () {
    test("in SC,1 it is the user zero", function () {
        var c = W.settle(tool(), v(9, 2, 3));
        expect(c.base).toBe(1);
        expect(c.user).toEqual(v(9, 2, 3));
    });

    test("with the second spindle on, the offset is left alone and the base moves", function () {
        // Second spindle centred in a hole, X and Y zeroed there: G55 is the
        // machine position of the hole as that spindle sees it.
        var c = W.settle(W.select(tool(), 3, 1), v(25, 12, 3.5));
        expect(c.added).toEqual([3]);
        expect(c.user).toEqual(v(20, 12, 3));
        expect(W.total(c)).toEqual(v(25, 12, 3.5));
        // Back to the main spindle: its zero is the same hole, less the offset.
        expect(W.total(W.select(c, 3, 0))).toEqual(v(20, 12, 3));
    });

    test("on the indexer it moves the indexer, and the set-up position is kept", function () {
        var c = W.settle(W.select(tool(), 2), v(42, 10, -1));
        expect(c.base).toBe(2);
        expect(c.offsets[0].current).toEqual(v(42, 10, -1));
        expect(c.offsets[0].x).toBe(40);
        expect(c.user).toEqual(v(1, 2, 3));
        // ...and comes back when the indexer is selected again
        expect(W.total(W.select(W.select(c, 1), 2))).toEqual(v(42, 10, -1));
    });

    test("in SC,0 it becomes the user zero: you are now in SC,1", function () {
        var c = W.settle(W.select(tool(), 0), v(0, 0, -4));
        expect(c.base).toBe(1);
        expect(c.user).toEqual(v(0, 0, -4));
    });

    test("nothing zeroed, nothing changed", function () {
        var c = W.select(W.select(tool(), 2), 3, 1);
        expect(W.settle(c, W.total(c))).toEqual(c);
        var atBase = W.select(tool(), 0);
        expect(W.settle(atBase, v(0, 0, 0))).toEqual(atBase);
    });
});

describe("stored settings", function () {
    test("nothing stored reads as the user zero with no offsets", function () {
        expect(W.normalize(undefined)).toEqual({ base: 1, added: [], user: v(), offsets: [] });
    });

    test("codes 0 and 1, repeats and entries no longer in the table are dropped", function () {
        var c = W.normalize({
            base: 9,
            added: { 0: 3, 1: 3, 2: 8 },
            offsets: { 0: { code: 1, x: 5 }, 1: { code: 3, x: "5" }, 2: { code: 3, x: 6 } },
        });
        expect(c.base).toBe(1);
        expect(c.added).toEqual([3]);
        expect(c.offsets.length).toBe(1);
        expect(c.offsets[0].x).toBe(5);
    });

    test("a change of units converts lengths and leaves a rotary axis in degrees", function () {
        var c = tool();
        c.offsets[0].a = 90;
        c.offsets[0].b = 2;
        var mm = W.convert(c, 25.4, { a: false, b: true });
        expect(mm.user).toEqual(v(25.4, 50.8, 76.2));
        expect(mm.offsets[0].x).toBe(1016);
        expect(mm.offsets[0].a).toBe(90);
        expect(mm.offsets[0].b).toBe(50.8);
    });
});

describe("accessories", function () {
    test("a fitted indexer is offset 2 and a knife offset 3, each with its way of being called", function () {
        var c = W.ensureAccessories(undefined, { indexer: true, knife: true });
        expect(c.offsets.map(function (e) { return [e.code, e.accessory, e.applies]; })).toEqual([
            [2, "indexer", "base"],
            [3, "knife", "add"],
        ]);
    });

    test("the knife is 3 with no indexer fitted, so a macro can count on it", function () {
        var c = W.ensureAccessories(undefined, { knife: true });
        expect(c.offsets[0].code).toBe(3);
    });

    test("fitting again, or taking one off, loses nothing", function () {
        var c = W.ensureAccessories(undefined, { indexer: true });
        c.offsets[0].x = 40;
        var again = W.ensureAccessories(c, { indexer: true });
        expect(again.offsets.length).toBe(1);
        expect(again.offsets[0].x).toBe(40);
        expect(W.ensureAccessories(again, {}).offsets[0].x).toBe(40);
    });
});

describe("a settings save", function () {
    test("sending only the table leaves what is in force alone", function () {
        var c = W.select(W.select(tool(), 2), 3, 1);
        var table = c.offsets.map(function (e) {
            return { code: e.code, name: e.name, x: e.x, y: e.y, z: e.z };
        });
        table[1].x = 6;
        var m = W.merge(c, { offsets: table });
        expect(m.base).toBe(2);
        expect(m.added).toEqual([3]);
        expect(m.user).toEqual(v(1, 2, 3));
        expect(W.total(m)).toEqual(v(46, 10, -1.5));
    });

    test("an entry moved by zeroing stays moved unless its set-up values change", function () {
        var c = W.settle(W.select(tool(), 2), v(42, 10, -1));
        var table = c.offsets.map(function (e) {
            return { code: e.code, x: e.x, y: e.y, z: e.z };
        });
        expect(W.merge(c, { offsets: table }).offsets[0].current).toEqual(v(42, 10, -1));
        table[0].x = 39;
        expect(W.merge(c, { offsets: table }).offsets[0].current).toBe(null);
    });

    test("posting current: null puts an entry back where it was set up", function () {
        var c = W.settle(W.select(tool(), 2), v(42, 10, -1));
        var m = W.merge(c, { offsets: [{ code: 2, x: 40, y: 10, z: -2, current: null }] });
        expect(W.total(m)).toEqual(v(40, 10, -2));
    });

    test("what is shown: base, added and their names", function () {
        var c = W.select(W.select(tool(), 2), 3, 1);
        expect(W.describe(c)).toEqual({
            base: 2,
            added: [3],
            names: { 2: { name: "Indexer", accessory: "" }, 3: { name: "Second spindle", accessory: "" } },
        });
        expect(W.describe(W.select(tool(), 1))).toEqual({ base: 1, added: [], names: {} });
    });
});
