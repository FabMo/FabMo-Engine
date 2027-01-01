/*
 * The design card's own arithmetic (dashboard/apps/ai_chat.fma/js/design_card.js):
 * the piece as heights, from the service's outline picture and the program's
 * cuts, and the few words that say what kinds of cut there are. No browser.
 */
var card = require("../dashboard/apps/ai_chat.fma/js/design_card.js").DesignCard;

// An outline picture: material (shade 205) inside `inside(x, y)`, white
// outside, each pixel the share of it that is material (soft edges, as a
// drawing program makes them).
function picture(w, h, inside) {
    var rgba = new Uint8Array(w * h * 4);
    for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
            var share = 0;
            for (var k = 0; k < 16; k++) {
                share += inside(x + ((k % 4) + 0.5) / 4, y + (Math.floor(k / 4) + 0.5) / 4) ? 1 / 16 : 0;
            }
            var v = Math.round(255 - share * 50);
            var i = (y * w + x) * 4;
            rgba[i] = rgba[i + 1] = rgba[i + 2] = v;
            rgba[i + 3] = 255;
        }
    }
    return rgba;
}

function ring(cx, cy, r, n) {
    var p = [];
    for (var i = 0; i <= n; i++) {
        p.push(cx + r * Math.cos((i / n) * 2 * Math.PI), cy + r * Math.sin((i / n) * 2 * Math.PI));
    }
    return p;
}

// A 20" disc cut from a 24 x 24 x 0.75 sheet with a 1/4" bit, drawn at 5
// pixels an inch with a 10 pixel margin; a 0.3" deep slot across its middle.
function disc() {
    var k = 5;
    var size = 24 * k + 20;
    var at = function (v) {
        return 10 + v * k;
    };
    return {
        w: size,
        h: size,
        rgba: picture(size, size, function (x, y) {
            return Math.hypot(x - at(12), y - at(12)) <= 10 * k;
        }),
        ev: {
            units: "in",
            stock: { w: 24, h: 24, t: 0.75 },
            tools: [{ number: 1, name: '1/4" endmill' }],
            operations: [
                { name: "slot", tool: 1, depth: 0.3, paths: [[8, 15, 16, 15]] },
                { name: "disc outer profile", tool: 1, depth: 0.75, paths: [ring(12, 12, 10.125, 180)] },
            ],
        },
    };
}

describe("the piece as heights", function () {
    test("a curved edge is an edge, not a row of spikes", function () {
        var d = disc();
        d.ev.operations.shift(); // no slot: a plain disc
        var f = card._pieceHeights(d.rgba, d.w, d.h, d.ev, 200);
        var solid = 0;
        var off = 0;
        for (var i = 0; i < f.solid.length; i++) {
            if (f.solid[i]) {
                solid++;
                off += f.height[i] === 1 ? 0 : 1;
            }
        }
        expect(off).toBe(0); // every bit of material stands at the surface
        // and the outline is the disc: its area, to within the width of a cell at the rim
        var cellsPerInch = (200 / d.w) * 5;
        var area = Math.PI * 100 * cellsPerInch * cellsPerInch;
        expect(Math.abs(solid - area) / area).toBeLessThan(0.02);
    });

    test("the same picture at a finer or coarser grid gives the same piece", function () {
        var d = disc();
        [120, 400].forEach(function (N) {
            var f = card._pieceHeights(d.rgba, d.w, d.h, d.ev, N);
            var tall = 0;
            for (var i = 0; i < f.solid.length; i++) {
                if (f.solid[i] && f.height[i] > 1) {
                    tall++;
                }
            }
            expect(tall).toBe(0);
            expect(f.M).toBe(N);
        });
    });

    test("a pocket the outline does not show is cut in from the program, where it is", function () {
        var d = disc();
        var N = 280;
        var f = card._pieceHeights(d.rgba, d.w, d.h, d.ev, N);
        expect(f.placed).toBe(true);
        var cell = function (x, y) {
            // program inches -> grid cell (the machine's Y runs up the picture)
            var px = 10 + x * 5;
            var py = d.h - (10 + y * 5);
            return Math.floor((py * N) / d.h) * N + Math.floor((px * N) / d.w);
        };
        expect(f.height[cell(12, 15)]).toBeCloseTo(1 - 0.3 / 0.75, 5); // the slot's floor
        expect(f.height[cell(9, 15)]).toBeCloseTo(0.6, 5);
        expect(f.height[cell(12, 15.3)]).toBe(1); // beside it, the surface
        expect(f.height[cell(12, 9)]).toBe(1); // and not mirrored top to bottom
        expect(f.height[cell(6, 15)]).toBe(1); // nor longer than it is
    });

    test("a picture that does not line up with the program gets no pockets, not wrong ones", function () {
        var d = disc();
        // the outline squashed: across and up no longer agree
        var rgba = picture(d.w, d.h, function (x, y) {
            return Math.hypot(x - 70, (y - 70) * 1.4) <= 50;
        });
        var f = card._pieceHeights(rgba, d.w, d.h, d.ev, 200);
        expect(f.placed).toBe(false);
        var off = 0;
        for (var i = 0; i < f.solid.length; i++) {
            off += f.solid[i] && f.height[i] !== 1 ? 1 : 0;
        }
        expect(off).toBe(0);
    });

    test("shades the picture really has are depths; a stray few pixels are not", function () {
        var w = 100;
        var h = 60;
        var rgba = picture(w, h, function (x, y) {
            return x >= 10 && x <= 90 && y >= 10 && y <= 50;
        });
        for (var y = 20; y < 40; y++) {
            for (var x = 30; x < 70; x++) {
                rgba[(y * w + x) * 4] = rgba[(y * w + x) * 4 + 1] = rgba[(y * w + x) * 4 + 2] = 150; // a recess
            }
        }
        rgba[(15 * w + 15) * 4] = rgba[(15 * w + 15) * 4 + 1] = rgba[(15 * w + 15) * 4 + 2] = 20; // one odd pixel
        var ev = {
            units: "in",
            stock: { w: 16, h: 8, t: 1 },
            tools: [],
            operations: [{ depth: 0.5, tool: 1, paths: [] }],
        };
        var f = card._pieceHeights(rgba, w, h, ev, 100);
        expect(f.height[30 * 100 + 50]).toBeCloseTo(0.5, 2); // the recess, at the program's depth
        expect(f.height[12 * 100 + 50]).toBe(1);
        expect(f.height[15 * 100 + 15]).toBeGreaterThan(0.45); // the odd pixel is no pit to the table
    });

    test("an empty picture is said to be empty", function () {
        expect(card._pieceHeights(new Uint8Array(40 * 40 * 4).fill(255), 40, 40, { operations: [] }, 50)).toBeNull();
        expect(card._pieceHeights(new Uint8Array(40 * 40 * 4), 40, 40, { operations: [] }, 50)).toBeNull();
    });
});

describe("the kinds of cut", function () {
    test("thirty-two pockets and five outlines are two lines, not thirty-seven", function () {
        var ops = [];
        for (var i = 0; i < 32; i++) {
            ops.push({ name: "pocket " + i, depth: 0.45, paths: [] });
        }
        for (i = 0; i < 5; i++) {
            ops.push({ name: "profile " + i, depth: 0.75, paths: [] });
        }
        var kinds = card._kindsOfCut({ units: "in", stock: { w: 95, h: 47.5, t: 0.75 }, operations: ops });
        expect(
            kinds.map(function (k) {
                return k.label;
            }),
        ).toEqual(["Cut through (5)", '0.45" deep (32)']);
        expect(kinds[0].ops.length).toBe(5);
        expect(kinds[0].colour).not.toBe(kinds[1].colour);
    });

    test("many depths are kept to a handful", function () {
        var ops = [];
        for (var i = 1; i <= 9; i++) {
            ops.push({ depth: i, paths: [] });
        }
        var kinds = card._kindsOfCut({ units: "mm", stock: { w: 100, h: 100, t: 18 }, operations: ops });
        expect(
            kinds.map(function (k) {
                return k.label;
            }),
        ).toEqual(["9 mm deep", "8 mm deep", "7 mm deep", "6 mm deep", "Other depths (5)"]);
    });

    test("a bit's width is read from its name", function () {
        expect(card._bitWidth('1/4" endmill', "in")).toBe(0.25);
        expect(card._bitWidth('0.125" ball nose', "in")).toBe(0.125);
        expect(card._bitWidth("6mm endmill", "in")).toBeCloseTo(6 / 25.4, 6);
        expect(card._bitWidth('1/8" endmill', "mm")).toBeCloseTo(3.175, 6);
        expect(card._bitWidth("V-bit", "in")).toBe(0.25);
    });
});
