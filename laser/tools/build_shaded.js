#!/usr/bin/env node
/* Shaded picture from the Laser Engrave app's own modules (raster.js, layers.js), without the page:
 * shading burn raised, then detail dots in focus. Same steps as rebuild() in app.js for
 * "shading on, hatch single, angle 0". Writes the .nc and PGM previews (result, shading, detail).
 *   build_shaded.js dark.f32 rows cols out.nc '{"x":..,"y":..,...}'                                  */
var fs = require("fs"), path = require("path");
var APP = __dirname + "/../laser_engrave.fma/js/";
var R = require(APP + "raster.js"), L = require(APP + "layers.js");
var a = process.argv, rows = +a[3], cols = +a[4], out = a[5];
var s = Object.assign({ lpi: 100, shadeLpi: 50, spot: 0.04, share: 0.75, lift: 0.9, shadeSmin: 100, shadeSmax: 160,
    smin: 600, smax: 600, feed: 120, overscan: 0.15, scan: "Y", zf: 0, name: "picture" }, JSON.parse(a[6]));
var buf = fs.readFileSync(a[2]), dark = new Float32Array(buf.buffer, buf.byteOffset, rows * cols);
var split = L.split(dark, rows, cols, { lpi: s.lpi, shadeLpi: s.shadeLpi, spot: s.spot, share: s.share });
var SHADE_LEVELS = 33;
var sp = { q: R.quantize(split.shade, split.shadeRows, split.shadeCols, SHADE_LEVELS, false), rows: split.shadeRows, cols: split.shadeCols,
    lpi: split.shadeLpi, x: s.x, y: s.y, smin: s.shadeSmin, smax: s.shadeSmax, levels: SHADE_LEVELS, scan: s.scan,
    label: "shading, raised " + s.lift + " in", z: s.zf + s.lift };
var shift = (1 / split.shadeLpi - 1 / s.lpi) / 2;
if (s.scan === "Y") sp.x += shift; else sp.y += shift;
var dp = { q: R.quantize(split.detail, rows, cols, 2, true), rows: rows, cols: cols, lpi: s.lpi, x: s.x, y: s.y,
    smin: s.smin, smax: s.smax, levels: 2, scan: s.scan, label: "detail, in focus", z: s.zf };
var b = R.program([sp, dp], { feed: s.feed, scan: s.scan, overscan: s.overscan, name: s.name, endZ: s.zf });
fs.writeFileSync(out, b.gcode);
function pgm(file, tone, r, c) {
    var px = Buffer.alloc(r * c); for (var i = 0; i < r * c; i++) px[i] = Math.round(255 * (1 - Math.max(0, Math.min(1, tone[i]))));
    fs.writeFileSync(file, Buffer.concat([Buffer.from("P5\n" + c + " " + r + "\n255\n"), px]));
}
var block = split.block, res = new Float32Array(rows * cols), det = new Float32Array(rows * cols), sh = new Float32Array(rows * cols);
for (var y = 0; y < rows; y++) for (var x = 0; x < cols; x++) {
    var sy = Math.min(split.shadeRows - 1, Math.floor(y / block)), sx = Math.min(split.shadeCols - 1, Math.floor(x / block));
    var st = split.share * sp.q[sy * split.shadeCols + sx] / (SHADE_LEVELS - 1), dt = dp.q[y * cols + x];
    sh[y * cols + x] = st; det[y * cols + x] = dt; res[y * cols + x] = 1 - (1 - st) * (1 - dt);
}
var base = out.replace(/\.nc$/, "");
pgm(base + "_result.pgm", res, rows, cols); pgm(base + "_shading.pgm", sh, rows, cols); pgm(base + "_detail.pgm", det, rows, cols);
var dots = 0; for (var i = 0; i < dp.q.length; i++) dots += dp.q[i] ? 1 : 0;
console.log(JSON.stringify({ gcodeLines: b.gcodeLines, scanLines: b.lines, seconds: Math.round(b.seconds), passes: b.passes.map(function (p) { return [p.label, p.lines, Math.round(p.seconds)]; }),
    travel: b.travel, shadeGrid: [split.shadeRows, split.shadeCols, split.shadeLpi], reach: split.reach, detailDotShare: +(dots / dp.q.length).toFixed(3) }));
