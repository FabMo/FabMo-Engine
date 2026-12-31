#!/usr/bin/env node
/* Shaded picture, second form: the shading burn is only used for tones it can deliver on this
 * wood, and its S comes from a measured table instead of an even spread.
 *   - L.split (app's layers.js) still finds the smooth tone the wide spot may carry.
 *   - Below `floor` that tone is dropped (no shading there); the dots carry it instead.
 *   - Above it, S is read from `table` (darkness -> S, measured raised, at this feed and spacing).
 *   - The detail dots are worked out from what the shading is then expected to leave.
 * Shading is on the picture's own grid (100 lines/in), where the table was measured.
 *   build_shaded2.js dark.f32 rows cols out.nc '{"x":..,"y":..}'                                  */
var fs = require("fs");
var APP = __dirname + "/../laser_engrave.fma/js/";
var R = require(APP + "raster.js"), L = require(APP + "layers.js");
var a = process.argv, rows = +a[3], cols = +a[4], out = a[5];
var s = Object.assign({ lpi: 100, spot: 0.04, share: 0.75, lift: 0.9, floor: 0.33,
    table: [[0.33, 130], [0.47, 140], [0.68, 150], [0.78, 160]],   // 2026-12-31 sweep, Z0.9, F120, 100 lpi
    smax: 600, feed: 120, overscan: 0.15, scan: "Y", zf: 0, name: "picture" }, JSON.parse(a[6]));
var buf = fs.readFileSync(a[2]), dark = new Float32Array(buf.buffer, buf.byteOffset, rows * cols);
var split = L.split(dark, rows, cols, { lpi: s.lpi, shadeLpi: s.lpi, spot: s.spot, share: s.share });
if (split.block !== 1) throw new Error("shading grid is not the picture's grid");
var T = s.table, S0 = T[0][1], S1 = T[T.length - 1][1], LEVELS = S1 - S0 + 2;   // level k burns at S0 + k - 1
function sFor(d) {
    for (var i = 1; i < T.length; i++) if (d <= T[i][0]) return T[i - 1][1] + (T[i][1] - T[i - 1][1]) * (d - T[i - 1][0]) / (T[i][0] - T[i - 1][0]);
    return S1;
}
var q = new Int16Array(rows * cols), given = new Float32Array(rows * cols), detail = new Float32Array(rows * cols), shaded = 0;
for (var i = 0; i < q.length; i++) {
    var c = split.shade[i] * split.share;                 // tone the wide spot may carry here
    if (c >= s.floor) { q[i] = Math.round(sFor(c)) - S0 + 1; given[i] = c; shaded++; }
    detail[i] = Math.max(0, Math.min(1, (dark[i] - given[i]) / (1 - given[i])));
}
var sp = { q: q, rows: rows, cols: cols, lpi: s.lpi, x: s.x, y: s.y, smin: S0, smax: S1, levels: LEVELS, scan: s.scan,
    label: "shading, raised " + s.lift + " in", z: s.zf + s.lift };
var dq = R.quantize(detail, rows, cols, 2, true);
var dp = { q: dq, rows: rows, cols: cols, lpi: s.lpi, x: s.x, y: s.y, smin: s.smax, smax: s.smax, levels: 2, scan: s.scan,
    label: "detail, in focus", z: s.zf };
var b = R.program([sp, dp], { feed: s.feed, scan: s.scan, overscan: s.overscan, name: s.name, endZ: s.zf });
// The form that has fired on this machine: no comment or bare S0 once M4 is on, Z as a slow G1.
var lines = b.gcode.split("\n"), on = false, kept = [];
lines.forEach(function (l, n) {
    if (/^M4/.test(l)) on = true;
    if (on && l.charAt(0) === "(") return;
    if (l === "S0" && n < lines.length - 6) return;
    var m = /^G0 Z(-?[\d.]+) S0$/.exec(l);
    kept.push(m ? "G1 Z" + m[1] + " S0 F30" : l);
});
fs.writeFileSync(out, kept.join("\n"));
function pgm(file, tone) {
    var px = Buffer.alloc(rows * cols); for (var i = 0; i < rows * cols; i++) px[i] = Math.round(255 * (1 - Math.max(0, Math.min(1, tone[i]))));
    fs.writeFileSync(file, Buffer.concat([Buffer.from("P5\n" + cols + " " + rows + "\n255\n"), px]));
}
var res = new Float32Array(rows * cols), dots = 0;
for (i = 0; i < res.length; i++) { res[i] = 1 - (1 - given[i]) * (1 - (dq[i] ? 1 : 0)); dots += dq[i] ? 1 : 0; }
var base = out.replace(/\.nc$/, "");
pgm(base + "_result.pgm", res); pgm(base + "_shading.pgm", given); pgm(base + "_detail.pgm", Float32Array.from(dq, function (v) { return v ? 1 : 0; }));
console.log(JSON.stringify({ lines: kept.length, scanLines: b.lines, seconds: Math.round(b.seconds),
    passes: b.passes.map(function (p) { return [p.label, p.lines, Math.round(p.seconds)]; }), travel: b.travel,
    shadedShare: +(shaded / q.length).toFixed(3), dotShare: +(dots / q.length).toFixed(3) }));
