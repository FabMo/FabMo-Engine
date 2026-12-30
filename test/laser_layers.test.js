// Laser Engrave app: the split of a picture into a raised shading burn and an
// in-focus detail burn (laser/laser_engrave.fma/js/layers.js), and the Z moves
// a file with several passes makes (js/raster.js).
const L = require("../laser/laser_engrave.fma/js/layers.js");
const R = require("../laser/laser_engrave.fma/js/raster.js");

// A picture with a soft ramp, a hard edge, a thin dark line and a light spot in a dark field.
function picture(rows, cols) {
    const d = new Float32Array(rows * cols);
    for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
            let v = x / (cols - 1);                 // ramp, light to dark
            if (y > rows * 0.6) v = x < cols / 2 ? 0.1 : 0.8; // hard edge
            if (y === 10) v = 1;                    // thin dark line
            if (Math.abs(y - 60) < 2 && Math.abs(x - 70) < 2) v = 0; // light spot in the dark
            d[y * cols + x] = v;
        }
    }
    return d;
}

const ROWS = 90, COLS = 110, OPTS = { lpi: 100, shadeLpi: 50, spot: 0.05, share: 0.4 };

describe("laser layers", () => {
    const dark = picture(ROWS, COLS);
    const s = L.split(dark, ROWS, COLS, OPTS);

    test("the shading grid is the detail grid in whole blocks, from the lower-left corner", () => {
        expect(s.block).toBe(2);
        expect(s.shadeLpi).toBe(50);
        expect(s.shadeRows).toBe(45);
        expect(s.shadeCols).toBe(55);
        const odd = L.split(picture(91, 111), 91, 111, OPTS);
        expect(odd.shadeRows).toBe(46);
        expect(odd.shadeCols).toBe(56);
    });

    test("shading and detail together give back the picture", () => {
        const shadeTone = Float32Array.from(s.shade, (v) => v * s.share);
        const both = L.combine(shadeTone, s.detail, ROWS, COLS, s.block);
        let worst = 0;
        for (let i = 0; i < dark.length; i++) worst = Math.max(worst, Math.abs(both[i] - dark[i]));
        expect(worst).toBeLessThan(1e-5);
    });

    test("shading never asks for more than its share, and layers stay in range", () => {
        for (const v of s.shade) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
        for (const v of s.detail) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
    });

    test("the wide spot never darkens a point more than the picture is there", () => {
        // Smear the shading as the spot would: every point gets the DARKEST shading
        // asked for anywhere within half a spot width. Even that must not pass the picture.
        const tone = L.spread(Float32Array.from(s.shade, (v) => v * s.share), ROWS, COLS, s.block);
        const r = Math.ceil((OPTS.spot * OPTS.lpi) / 2);
        for (let y = 0; y < ROWS; y++) {
            for (let x = 0; x < COLS; x++) {
                let m = 0;
                for (let j = Math.max(0, y - r); j <= Math.min(ROWS - 1, y + r); j++) {
                    for (let i = Math.max(0, x - r); i <= Math.min(COLS - 1, x + r); i++) m = Math.max(m, tone[j * COLS + i]);
                }
                expect(m).toBeLessThanOrEqual(dark[y * COLS + x] + 1e-6);
            }
        }
    });

    test("a thin dark line is left to the detail burn; a wide dark area is shared", () => {
        const g = (y, x) => s.shade[(s.shadeRows - 1 - Math.floor((ROWS - 1 - y) / s.block)) * s.shadeCols + Math.floor(x / s.block)];
        expect(g(10, 5)).toBeLessThan(0.2);                    // the line crosses the light end of the ramp
        expect(s.detail[10 * COLS + 5]).toBeGreaterThan(0.9);
        expect(g(80, 90)).toBeCloseTo(1, 5);                   // inside the wide 0.8 area: full share
        expect(s.detail[80 * COLS + 90]).toBeCloseTo((0.8 - 0.4) / 0.6, 4);
    });
});

describe("laser program with several passes", () => {
    const q = R.quantize(Float32Array.from([1, 0.5, 0, 1]), 2, 2, 3, false);
    const pass = (z, x) => ({ q, rows: 2, cols: 2, lpi: 100, x, y: 0, smin: 20, smax: 100, levels: 3, z, label: "p" });
    const opts = { feed: 360, scan: "X", overscan: 0.1, name: "t", endZ: -1 };

    test("Z moves with the beam off, before the pass it belongs to, and returns at the end", () => {
        const b = R.program([pass(-0.8, 0), pass(-1, 0)], opts);
        const lines = b.gcode.trim().split("\n");
        const zs = lines.map((l, i) => [l, i]).filter(([l]) => /^G0 Z/.test(l));
        expect(zs.map(([l]) => l)).toEqual(["G0 Z-0.8000 S0", "G0 Z-1.0000 S0"]);
        for (const [, i] of zs) expect(lines[i - 1]).toBe("S0");
        expect(lines.some((l) => /^G1 .*Z/.test(l))).toBe(false);
        expect(lines.slice(-3)).toEqual(["S0", "M5", "T0 M6"]);     // already back at endZ: no extra move
        const up = R.program([pass(-1, 0), pass(-0.8, 1)], opts);
        expect(up.gcode.trim().split("\n").slice(-4)).toEqual(["S0", "G0 Z-1.0000 S0", "M5", "T0 M6"]);
        expect(up.travel).toEqual({ xmin: -0.1, xmax: 1.12, ymin: 0, ymax: 0.02 });
        expect(up.gcodeLines).toBe(up.gcode.trim().split("\n").length);
    });

    test("one pass with no Z leaves Z alone", () => {
        const b = R.toGcode(q, 2, 2, { lpi: 100, x: 0, y: 0, feed: 360, smin: 20, smax: 100, levels: 3, scan: "X", overscan: 0.1 });
        expect(/Z/.test(b.gcode.replace(/\(.*\)/g, ""))).toBe(false);
    });
});

describe("laser hatch at an angle", () => {
    // 1 x 0.8 in picture at 100 px/in, white but for a dark square 0.2 in on a side
    // whose lower-left corner is 0.5 in right and 0.3 in up from the picture's.
    const ROWS = 80, COLS = 100, LPI = 100, X0 = 4, Y0 = 7;
    const dark = new Float32Array(ROWS * COLS);
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) {
        const X = (x + 0.5) / LPI, Y = (ROWS - y - 0.5) / LPI;
        if (X > 0.5 && X < 0.7 && Y > 0.3 && Y < 0.5) dark[y * COLS + x] = 1;
    }
    // burning moves of a file: [{x0, y0, x1, y1}] in machine coordinates
    function burns(gcode) {
        const out = [];
        let x = 0, y = 0;
        for (const line of gcode.split("\n")) {
            const mx = /X(-?[\d.]+)/.exec(line), my = /Y(-?[\d.]+)/.exec(line), ms = /S(\d+)/.exec(line);
            if (!/^G[01] /.test(line)) continue;
            const nx = mx ? parseFloat(mx[1]) : x, ny = my ? parseFloat(my[1]) : y;
            if (/^G1 /.test(line) && ms && +ms[1] > 0) out.push({ x0: x, y0: y, x1: nx, y1: ny });
            x = nx; y = ny;
        }
        return out;
    }
    function file(deg) {
        const g = R.turned(dark, ROWS, COLS, LPI, LPI, deg);
        const q = R.maskOff(R.quantize(g.dark, g.rows, g.cols, 2, false), g.mask);
        return R.program([{ q, rows: g.rows, cols: g.cols, lpi: LPI, x: X0, y: Y0, smin: 100, smax: 100, levels: 2, turn: g }],
            { feed: 120, scan: "X", overscan: 0.1, name: "t" });
    }

    test.each([30, 90, 135, 0, 171])("at %i degrees the burn lands on the dark square, along lines at that angle", (deg) => {
        const b = file(deg);
        const moves = burns(b.gcode);
        expect(moves.length).toBeGreaterThan(15);           // about 20 lines cross a 0.2 in square
        let length = 0;
        const t = R.turnOf(deg);
        for (const m of moves) {
            for (const [x, y] of [[m.x0, m.y0], [m.x1, m.y1]]) {   // within a pixel and a half of the square
                expect(x - X0).toBeGreaterThan(0.5 - 0.015); expect(x - X0).toBeLessThan(0.7 + 0.015);
                expect(y - Y0).toBeGreaterThan(0.3 - 0.015); expect(y - Y0).toBeLessThan(0.5 + 0.015);
            }
            const len = Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
            length += len;
            // the move runs along the hatch direction, one way or the other
            expect(Math.abs((m.x1 - m.x0) * t.sin - (m.y1 - m.y0) * t.cos)).toBeLessThan(2e-4);
        }
        // burned length x line spacing = the square's area, near enough
        expect(length / LPI).toBeGreaterThan(0.04 * 0.85);
        expect(length / LPI).toBeLessThan(0.04 * 1.15);
        // nothing leaves the stated travel
        for (const line of b.gcode.split("\n")) {
            const mx = /X(-?[\d.]+)/.exec(line), my = /Y(-?[\d.]+)/.exec(line);
            if (mx) { expect(+mx[1]).toBeGreaterThanOrEqual(b.travel.xmin - 1e-9); expect(+mx[1]).toBeLessThanOrEqual(b.travel.xmax + 1e-9); }
            if (my) { expect(+my[1]).toBeGreaterThanOrEqual(b.travel.ymin - 1e-9); expect(+my[1]).toBeLessThanOrEqual(b.travel.ymax + 1e-9); }
        }
        expect(b.width).toBeCloseTo(1, 6);
        expect(b.height).toBeCloseTo(0.8, 6);
    });

    test("dither dots never land off the picture on a turned grid", () => {
        const grey = new Float32Array(ROWS * COLS).fill(0.5);
        const g = R.turned(grey, ROWS, COLS, LPI, LPI, 30);
        const q = R.maskOff(R.quantize(g.dark, g.rows, g.cols, 2, true), g.mask);
        let on = 0, inside = 0;
        for (let i = 0; i < q.length; i++) { if (q[i]) { on++; expect(g.mask[i]).toBe(1); } inside += g.mask[i]; }
        expect(inside).toBeGreaterThan(ROWS * COLS * 0.97);     // the grid covers the picture once
        expect(inside).toBeLessThan(ROWS * COLS * 1.03);
        expect(on / inside).toBeGreaterThan(0.45);
        expect(on / inside).toBeLessThan(0.55);
    });
});
