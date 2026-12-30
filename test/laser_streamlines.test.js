// Laser Engrave app: hatching with lines that follow the picture
// (laser/laser_engrave.fma/js/streamlines.js).
const S = require("../laser/laser_engrave.fma/js/streamlines.js");
const R = require("../laser/laser_engrave.fma/js/raster.js");

const ROWS = 120, COLS = 160, OPTS = { lpi: 100, deg: 0, smooth: 0.1, gap: 0.08 };
function picture(fn) {
    const d = new Float32Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) d[r * COLS + c] = fn(c + 0.5, ROWS - r - 0.5);
    return d;
}
function lengthOf(lines) {
    let len = 0;
    for (const p of lines) for (let i = 2; i < p.length; i += 2) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
    return len;
}

describe("laser streamlines", () => {
    test.each([0.25, 0.5, 1])("an even tone of %f gets that share of the area in lines, at the hatch angle", (t) => {
        const d = picture(() => t);
        const lines = S.hatch(d, d, ROWS, COLS, OPTS);
        // line length x closest spacing (1 px) = area x tone
        expect(lengthOf(lines) / (ROWS * COLS * t)).toBeGreaterThan(0.9);
        expect(lengthOf(lines) / (ROWS * COLS * t)).toBeLessThan(1.1);
        for (const p of lines) {
            expect(Math.abs(p[p.length - 1] - p[1])).toBeLessThan(0.5);        // flat picture, angle 0: level lines
            for (let i = 0; i < p.length; i += 2) {
                expect(p[i]).toBeGreaterThanOrEqual(0); expect(p[i]).toBeLessThanOrEqual(COLS);
                expect(p[i + 1]).toBeGreaterThanOrEqual(0); expect(p[i + 1]).toBeLessThanOrEqual(ROWS);
            }
        }
    });

    test("flat areas follow the hatch angle given", () => {
        const d = picture(() => 0.5);
        const lines = S.hatch(d, d, ROWS, COLS, Object.assign({}, OPTS, { deg: 30 }));
        const t = R.turnOf(30);
        for (const p of lines) {
            const dx = p[p.length - 2] - p[0], dy = p[p.length - 1] - p[1], len = Math.hypot(dx, dy);
            expect(Math.abs(dx * t.sin - dy * t.cos) / len).toBeLessThan(0.02);
        }
    });

    test("no line comes much closer to another than the tone allows", () => {
        const d = picture(() => 0.25);                  // spacing 4 px
        const lines = S.place(d, S.field(d, ROWS, COLS, { smooth: 10, deg: 0 }), ROWS, COLS, { gap: 8 });
        const ys = lines.map((p) => p[1]).sort((a, b) => a - b);
        for (let i = 1; i < ys.length; i++) expect(ys[i] - ys[i - 1]).toBeGreaterThan(0.6 * 4 - 0.01);
    });

    test("lines run along an edge, not across it, and are closer together on its dark side", () => {
        // light on the left, dark on the right, edge straight up the middle; the hatch angle is ACROSS the edge
        const d = picture((x) => (x < COLS / 2 ? 0.2 : 0.8));
        const f = S.field(d, ROWS, COLS, { smooth: 10, deg: 0 });
        const at = S.dirAt(f, COLS / 2, ROWS / 2);
        expect(Math.abs(at[1])).toBeGreaterThan(0.99);  // straight up
        const lines = S.hatch(d, d, ROWS, COLS, OPTS);
        let left = 0, right = 0, crossing = 0;
        for (const p of lines) {
            for (let i = 2; i < p.length; i += 2) {
                const len = Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
                if ((p[i] + p[i - 2]) / 2 < COLS / 2) left += len; else right += len;
                if ((p[i] - COLS / 2) * (p[i - 2] - COLS / 2) < 0) crossing++;
            }
        }
        expect(right / left).toBeGreaterThan(3);
        expect(right / left).toBeLessThan(5);           // 0.8 against 0.2
        expect(crossing).toBeLessThanOrEqual(lines.length * 0.05);
    });

    test("a line one pixel wide on white is drawn", () => {
        const d = picture((x, y) => (Math.abs(y - 60) < 0.6 ? 1 : 0));
        const lines = S.hatch(d, d, ROWS, COLS, OPTS);
        expect(lines.length).toBeGreaterThanOrEqual(1);
        expect(lengthOf(lines)).toBeGreaterThan(COLS * 0.9);
        for (const p of lines) for (let i = 1; i < p.length; i += 2) expect(Math.abs(p[i] - 60)).toBeLessThan(1.5);
    });

    test("white, and tones too light for the widest gap, get no lines", () => {
        expect(S.hatch(picture(() => 0), picture(() => 0), ROWS, COLS, OPTS)).toEqual([]);
        const faint = picture(() => 0.1);               // would need lines 10 px apart; the widest gap is 8
        expect(S.hatch(faint, faint, ROWS, COLS, OPTS)).toEqual([]);
    });

    test("the same picture gives the same lines", () => {
        const d = picture((x, y) => 0.5 + 0.4 * Math.sin(x / 9) * Math.cos(y / 7));
        expect(S.hatch(d, d, ROWS, COLS, OPTS)).toEqual(S.hatch(d, d, ROWS, COLS, OPTS));
    });

    test("the file burns only along the lines, goes between them with the beam off, and stays on the picture", () => {
        const d = picture((x, y) => (Math.hypot(x - 80, y - 60) < 40 ? 0.7 : 0.2));
        const lines = S.hatch(d, d, ROWS, COLS, OPTS);
        const body = S.body(lines, ROWS, COLS, { lpi: 100, x: 10, y: 20, feed: 120, s: 600 });
        expect(body.lines).toBe(lines.length);
        expect(body.out.filter((l) => /^G0 /.test(l)).length).toBe(lines.length);
        for (const l of body.out) {
            expect(l).toMatch(/^(G0 X-?[\d.]+ Y-?[\d.]+ S0|G1 X-?[\d.]+ Y-?[\d.]+ S600 F120)$/);
            const x = +/X(-?[\d.]+)/.exec(l)[1], y = +/Y(-?[\d.]+)/.exec(l)[1];
            expect(x).toBeGreaterThanOrEqual(10); expect(x).toBeLessThanOrEqual(10 + COLS / 100);
            expect(y).toBeGreaterThanOrEqual(20); expect(y).toBeLessThanOrEqual(20 + ROWS / 100);
        }
        expect(body.burnInches).toBeCloseTo(lengthOf(lines) / 100, 1);
        // as one pass of a file, with a Z of its own
        const b = R.program([{ body, note: "lines", label: "detail", z: -1 }], { feed: 120, scan: "X", overscan: 0.15, name: "t", endZ: -1 });
        const g = b.gcode.trim().split("\n");
        expect(g.slice(0, 8)).toEqual(expect.arrayContaining(["G20", "G90", "M4 S0", "G0 Z-1.0000 S0"]));
        expect(g.slice(-3)).toEqual(["S0", "M5", "T0 M6"]);
        expect(b.lines).toBe(lines.length);
        expect(b.width).toBeCloseTo(1.6, 6);
    });

    test("ordering leaves less travel between lines than the order they were found in", () => {
        const d = picture((x, y) => 0.5 + 0.4 * Math.sin(x / 9) * Math.cos(y / 7));
        const raw = S.place(d, S.field(d, ROWS, COLS, { smooth: 10, deg: 0 }), ROWS, COLS, { gap: 8 });
        const hops = (ls) => ls.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - ls[i][ls[i].length - 2], p[1] - ls[i][ls[i].length - 1]), 0);
        const sorted = S.order(raw);
        expect(sorted.length).toBe(raw.length);
        expect(hops(sorted)).toBeLessThan(hops(raw) * 0.5);
    });
});
