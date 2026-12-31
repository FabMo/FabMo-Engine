#!/usr/bin/env node
/* Dot-density strip: patches of Floyd-Steinberg dots at 10%..100% density, in focus, one S.
 * Patches run along +X, lightest first; scan lines along Y. Uses the app's raster.js.
 *   dot_wedge.js out.nc '{"x":..,"y":..}'                                                  */
var fs = require("fs");
var R = require(__dirname + "/../laser_engrave.fma/js/raster.js");
var s = Object.assign({ lpi: 100, patch: 0.3, gap: 0.05, steps: 10, smax: 600, feed: 120, overscan: 0.15 }, JSON.parse(process.argv[3]));
var n = Math.round(s.patch * s.lpi), g = Math.round(s.gap * s.lpi), cols = s.steps * n + (s.steps - 1) * g, rows = n;
var q = new Int16Array(rows * cols), counts = [];
for (var k = 0; k < s.steps; k++) {
    var tone = new Float32Array(n * n).fill((k + 1) / s.steps), pq = R.quantize(tone, n, n, 2, true), c = 0;
    for (var r = 0; r < n; r++) for (var x = 0; x < n; x++) { q[r * cols + k * (n + g) + x] = pq[r * n + x]; c += pq[r * n + x] ? 1 : 0; }
    counts.push(Math.round(100 * c / (n * n)));
}
var b = R.toGcode(q, rows, cols, { lpi: s.lpi, x: s.x, y: s.y, feed: s.feed, smin: s.smax, smax: s.smax, levels: 2, scan: "Y", overscan: s.overscan, name: "dot density strip 10-100%" });
fs.writeFileSync(process.argv[2], b.gcode);
console.log(JSON.stringify({ lines: b.gcodeLines, scanLines: b.lines, seconds: Math.round(b.seconds), travel: b.travel, dotPercent: counts }));
