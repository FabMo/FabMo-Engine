// Laser Engrave app: dots thinned for their spread, and files too long for one call
// (laser/laser_engrave.fma/js/raster.js).
const R = require("../laser/laser_engrave.fma/js/raster.js");

describe("laser dot spread", () => {
    test("the built-in curves start bare, end at all dots and never get lighter", () => {
        [60, 100, 125, 150, 200, 300].forEach((lpi) => {
            const c = R.dotCurve(lpi);
            expect(c[0]).toEqual([0, 0]);
            expect(c[c.length - 1][0]).toBe(1);
            for (let i = 1; i < c.length; i++) {
                expect(c[i][0]).toBeGreaterThan(c[i - 1][0]);
                expect(c[i][1]).toBeGreaterThanOrEqual(c[i - 1][1]);
            }
        });
    });

    test("between 100 and 200 lines/in the curve lies between the two measured ones", () => {
        const a = R.dotCurve(100), b = R.dotCurve(200), m = R.dotCurve(150);
        m.forEach((p) => {
            const lo = Math.min(R.curveAt(a, p[0]), R.curveAt(b, p[0])), hi = Math.max(R.curveAt(a, p[0]), R.curveAt(b, p[0]));
            expect(p[1]).toBeGreaterThanOrEqual(lo - 1e-9);
            expect(p[1]).toBeLessThanOrEqual(hi + 1e-9);
        });
    });

    test("thinned dots burn as dark as the picture asks, by the curve", () => {
        const c = R.dotCurve(100), top = c[c.length - 1][1];
        const dark = Float32Array.from([0, 0.05, 0.2, 0.4, 0.6, 0.8, 0.95, 1]);
        const dots = R.dotTone(dark, c);
        expect(dots[0]).toBe(0);
        expect(dots[dots.length - 1]).toBe(1);
        for (let i = 0; i < dark.length; i++) {
            expect(R.curveAt(c, dots[i])).toBeCloseTo(dark[i] * top, 3);
            if (i) expect(dots[i]).toBeGreaterThan(dots[i - 1]);
        }
        // the middle tones get fewer dots than their share: that is the correction
        expect(dots[3]).toBeLessThan(0.4);
        expect(dots[4]).toBeLessThan(0.6);
    });

    test("a typed strip is read, put in order and kept from getting lighter", () => {
        const c = R.parseCurve("50:71, 9:12 20=28 30:45 40:64 60:60 100:80");
        expect(c).toEqual([[0, 0], [0.09, 0.12], [0.2, 0.28], [0.3, 0.45], [0.4, 0.64], [0.5, 0.71], [0.6, 0.71], [1, 0.8]]);
        expect(R.parseCurve(R.curveText(R.dotCurve(200)))).toEqual(R.dotCurve(200).map((p) => [p[0], Math.round(p[1] * 100) / 100]));
        expect(R.parseCurve("")).toBeNull();
        expect(R.parseCurve("nothing here")).toBeNull();
        expect(R.parseCurve("0:0")).toBeNull();
    });

    test("a strip that stops short of all dots is carried flat to the end, and black is still every dot", () => {
        const c = R.parseCurve("10:12 50:70");
        expect(c[c.length - 1]).toEqual([1, 0.7]);
        const dots = R.dotTone(Float32Array.from([0.5, 1]), c);
        expect(dots[0]).toBeLessThan(0.5);
        expect(dots[1]).toBe(1);
    });
});

describe("laser big files", () => {
    test("a picture of several hundred thousand lines of G-code builds (4 x 6 in at 150 lines/in failed on 2026-12-31)", () => {
        const rows = 900, cols = 600, dark = new Float32Array(rows * cols);
        for (let i = 0; i < dark.length; i++) dark[i] = (i % 7) / 12 + ((i * 31) % 11) / 30;
        const q = R.quantize(dark, rows, cols, 2, true);
        const b = R.toGcode(q, rows, cols, { lpi: 150, x: 0, y: 0, feed: 120, smin: 400, smax: 400, levels: 2, scan: "Y", overscan: 0.15 });
        expect(b.gcodeLines).toBeGreaterThan(130000);
        expect(b.lines).toBe(cols);
        expect(b.gcode.endsWith("S0\nM5\nT0 M6\n")).toBe(true);
    });
});
