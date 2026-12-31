#!/usr/bin/env node
/* Dot-density strips at several powers: one row per S, patches of Floyd-Steinberg dots at
 * 10%..100% density along +X, lightest first; rows stack along +Y; scan lines along Y; in focus.
 *   dot_wedge2.js out.nc '{"x":..,"y":..,"lpi":200,"s":[300,450]}'                          */
var fs = require("fs");
var R = require(__dirname + "/../laser_engrave.fma/js/raster.js");
var s = Object.assign({ lpi: 200, patch: 0.3, gap: 0.05, steps: 10, s: [300, 450], feed: 120, overscan: 0.15 }, JSON.parse(process.argv[3]));
var n = Math.round(s.patch * s.lpi), g = Math.round(s.gap * s.lpi), cols = s.steps * n + (s.steps - 1) * g, rows = n;
var q = new Int16Array(rows * cols), counts = [];
for (var k = 0; k < s.steps; k++) {
    var tone = new Float32Array(n * n).fill((k + 1) / s.steps), pq = R.quantize(tone, n, n, 2, true), c = 0;
    for (var r = 0; r < n; r++) for (var x = 0; x < n; x++) { q[r * cols + k * (n + g) + x] = pq[r * n + x]; c += pq[r * n + x] ? 1 : 0; }
    counts.push(Math.round(100 * c / (n * n)));
}
var passes = s.s.map(function (S, i) {
    return { q: q, rows: rows, cols: cols, lpi: s.lpi, x: s.x, y: s.y + i * (s.patch + s.gap), smin: S, smax: S, levels: 2, label: "S" + S };
});
var b = R.program(passes, { feed: s.feed, scan: "Y", overscan: s.overscan, name: "dot density strips " + s.lpi + " lpi, S " + s.s.join(",") });
var on = false, kept = b.gcode.split("\n").filter(function (l) { if (/^M4/.test(l)) on = true; return !(on && l.charAt(0) === "("); });
fs.writeFileSync(process.argv[2], kept.join("\n"));
console.log(JSON.stringify({ lines: kept.length, scanLines: b.lines, seconds: Math.round(b.seconds), travel: b.travel, dotPercent: counts }));
