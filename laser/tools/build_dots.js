#!/usr/bin/env node
/* Dots only, in focus, with the measured dot curve: each point's wanted darkness is turned into
 * the dot density that measured that dark on this wood, then dithered. Uses the app's raster.js.
 *   build_dots.js dark.f32 rows cols out.nc '{"x":..,"y":..}'                                    */
var fs = require("fs");
var R = require(__dirname + "/../laser_engrave.fma/js/raster.js");
var a = process.argv, rows = +a[3], cols = +a[4];
var s = Object.assign({ lpi: 100, smax: 600, feed: 120, overscan: 0.15, name: "picture",
    // 2026-12-31 strip, S600 F120 100 lpi: [share of points with a dot, measured darkness]
    curve: [[0, 0], [0.09, 0.094], [0.19, 0.247], [0.29, 0.408], [0.40, 0.545], [0.50, 0.748], [0.60, 0.773], [0.71, 0.844], [0.81, 0.882], [0.91, 0.921], [1, 0.957]] }, JSON.parse(a[5 + 1]));
var buf = fs.readFileSync(a[2]), dark = new Float32Array(buf.buffer, buf.byteOffset, rows * cols);
var C = s.curve, top = C[C.length - 1][1];
function dotsFor(d) {                       // d: wanted darkness, 0..top
    for (var i = 1; i < C.length; i++) if (d <= C[i][1]) return C[i - 1][0] + (C[i][0] - C[i - 1][0]) * (d - C[i - 1][1]) / (C[i][1] - C[i - 1][1]);
    return 1;
}
var dens = new Float32Array(rows * cols), before = 0, after = 0;
for (var i = 0; i < dens.length; i++) { dens[i] = dotsFor(dark[i] * top); before += dark[i]; after += dens[i]; }   // picture black = darkest the dots reach
var q = R.quantize(dens, rows, cols, 2, true);
var b = R.toGcode(q, rows, cols, { lpi: s.lpi, x: s.x, y: s.y, feed: s.feed, smin: s.smax, smax: s.smax, levels: 2, scan: "Y", overscan: s.overscan, name: s.name });
fs.writeFileSync(a[5], b.gcode);
var px = Buffer.alloc(rows * cols); for (i = 0; i < q.length; i++) px[i] = q[i] ? 0 : 255;
fs.writeFileSync(a[5].replace(/\.nc$/, "_dots.pgm"), Buffer.concat([Buffer.from("P5\n" + cols + " " + rows + "\n255\n"), px]));
console.log(JSON.stringify({ lines: b.gcodeLines, scanLines: b.lines, seconds: Math.round(b.seconds), travel: b.travel,
    dotShareUncorrected: +(before / dens.length).toFixed(3), dotShareCorrected: +(after / dens.length).toFixed(3) }));
