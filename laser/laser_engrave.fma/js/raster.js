/*
 * raster.js - picture -> raster G-code for the FabMo-G2 laser toolhead
 * (sbv300 laser firmware: tool 5, M4 motion-synced pulses, PWM on output 15).
 *
 * No DOM in here, so it runs under node for tests.
 *
 * What the firmware needs (found on the machine, Dec 2026):
 *  - M4, not M3. In M3 an S word on a move never reaches the pin.
 *  - In M4 the S word is pulse density: darkness per distance, not per time.
 *    The beam is off whenever the head is not on a G1/G2/G3 move.
 *  - M4 only fires on moves planned while tool 5 is ALREADY the current tool,
 *    so T5 M6 must be run on its own before this file is sent. The file
 *    therefore has no T5 in it. It does end with T0 M6, so the router's M3
 *    goes back to the spindle.
 */
(function (root) {
    "use strict";

    // dark: Float32Array(rows*cols), 0 = leave bare, 1 = darkest. Row 0 is the TOP of the picture.
    // Returns Int16Array of levels 0..levels-1.
    function quantize(dark, rows, cols, levels, dither) {
        var q = new Int16Array(rows * cols);
        var top = levels - 1;
        if (!dither) {
            for (var i = 0; i < q.length; i++) {
                q[i] = Math.max(0, Math.min(top, Math.round(dark[i] * top)));
            }
            return q;
        }
        // Floyd-Steinberg down to bare / darkest only
        var buf = Float32Array.from(dark);
        for (var r = 0; r < rows; r++) {
            for (var c = 0; c < cols; c++) {
                var k = r * cols + c;
                var on = buf[k] >= 0.5 ? 1 : 0;
                var err = buf[k] - on;
                q[k] = on ? top : 0;
                if (c + 1 < cols) buf[k + 1] += (err * 7) / 16;
                if (r + 1 < rows) {
                    if (c > 0) buf[k + cols - 1] += (err * 3) / 16;
                    buf[k + cols] += (err * 5) / 16;
                    if (c + 1 < cols) buf[k + cols + 1] += err / 16;
                }
            }
        }
        return q;
    }

    function sTable(levels, smin, smax) {
        var t = [0];
        for (var k = 1; k < levels; k++) {
            t.push(levels > 2 ? Math.round(smin + ((smax - smin) * (k - 1)) / (levels - 2)) : Math.round(smax));
        }
        return t;
    }

    // Seconds for one straight move of d inches at feed v (in/s), starting and ending at rest.
    // accel is a fit to this machine (3.3 in strokes at F360 took about 1.5 s): ~6 in/s^2.
    function strokeSeconds(d, v, accel) {
        if (d <= 0) return 0;
        return (v * v) / accel < d ? d / v + v / accel : 2 * Math.sqrt(d / accel);
    }

    /*
     * opts: { lpi, x, y, feed (in/min), smin, smax, levels, scan: "X"|"Y", overscan (in), name }
     * q:    levels from quantize(), rows x cols, row 0 = top of picture
     * The picture's lower-left corner lands at (x, y) and it is the same way up for either scan axis.
     */
    function toGcode(q, rows, cols, opts) {
        var px = 1 / opts.lpi;
        var sv = sTable(opts.levels, opts.smin, opts.smax);
        var scanY = opts.scan === "Y";
        var U = scanY ? "Y" : "X";
        var V = scanY ? "X" : "Y";
        var u0 = scanY ? opts.y : opts.x;
        var v0 = scanY ? opts.x : opts.y;
        var nlines = scanY ? cols : rows;
        var n = scanY ? rows : cols;
        var over = opts.overscan;
        var feed = opts.feed;
        // level at (line i, k) with k counted in the + direction of the scan axis
        function at(i, k) {
            return scanY ? q[(rows - 1 - k) * cols + i] : q[(rows - 1 - i) * cols + k];
        }
        var out = [];
        out.push("(Laser Engrave: " + (opts.name || "picture") + ")");
        out.push("(" + cols + " x " + rows + " px, " + (cols * px).toFixed(3) + " x " + (rows * px).toFixed(3) +
            " in, " + opts.lpi + " lines/in, M4, scan along " + U + ", F" + feed + ", S" + opts.smin + "-" + opts.smax + ")");
        out.push("(Run T5 M6 on its own BEFORE this file: M4 only fires on moves planned with tool 5 already current)");
        out.push("G20");
        out.push("G90");
        out.push("M4 S0");
        var lines = 0, seconds = 0, burnInches = 0;
        var vps = feed / 60;
        for (var i = 0; i < nlines; i++) {
            var first = -1, last = -1;
            for (var k = 0; k < n; k++) {
                if (at(i, k) > 0) { if (first < 0) first = k; last = k + 1; }
            }
            if (first < 0) continue;
            var v = v0 + i * px;
            var runs = [];
            var start = first;
            for (var c = first + 1; c <= last; c++) {
                if (c === last || at(i, c) !== at(i, start)) { runs.push([start, c, at(i, start)]); start = c; }
            }
            var j, ua, ub;
            if (lines % 2 === 0) {
                ua = u0 + first * px; ub = u0 + last * px;
                out.push("G0 " + U + (ua - over).toFixed(4) + " " + V + v.toFixed(4) + " S0");
                if (over > 0) out.push("G1 " + U + ua.toFixed(4) + " S0 F" + feed);
                for (j = 0; j < runs.length; j++) {
                    out.push("G1 " + U + (u0 + runs[j][1] * px).toFixed(4) + " S" + sv[runs[j][2]] + " F" + feed);
                }
                if (over > 0) out.push("G1 " + U + (ub + over).toFixed(4) + " S0");
            } else {
                ua = u0 + last * px; ub = u0 + first * px;
                out.push("G0 " + U + (ua + over).toFixed(4) + " " + V + v.toFixed(4) + " S0");
                if (over > 0) out.push("G1 " + U + ua.toFixed(4) + " S0 F" + feed);
                for (j = runs.length - 1; j >= 0; j--) {
                    out.push("G1 " + U + (u0 + runs[j][0] * px).toFixed(4) + " S" + sv[runs[j][2]] + " F" + feed);
                }
                if (over > 0) out.push("G1 " + U + (ub - over).toFixed(4) + " S0");
            }
            var len = (last - first) * px;
            burnInches += len;
            seconds += strokeSeconds(len + 2 * over, vps, 6.0) + 0.25;
            lines++;
        }
        out.push("S0");
        out.push("M5");
        out.push("T0 M6");
        var ox = scanY ? 0 : over, oy = scanY ? over : 0;
        return {
            gcode: out.join("\n") + "\n",
            lines: lines,
            gcodeLines: out.length,
            seconds: seconds,
            burnInches: burnInches,
            width: cols * px,
            height: rows * px,
            travel: { xmin: opts.x - ox, xmax: opts.x + cols * px + ox, ymin: opts.y - oy, ymax: opts.y + rows * px + oy },
        };
    }

    // Darkness test strip: `patches` filled squares, lightest first, along the scan axis.
    // Highest S whose pulses still have gaps between them at this feed.
// Pulses per mm = S (th2mxp 1000 at th2mxs 1000); each lasts pulseUs. Above
// 100% duty the pulses overlap, and on 2026-12-29 that left the beam stuck on.
// The limit keeps 10% clear.
function maxS(feedInPerMin, pulseUs) {
    var mmPerSec = (feedInPerMin * 25.4) / 60;
    return Math.floor(0.9 / (mmPerSec * (pulseUs || 25) * 1e-6));
}

function stripDark(patches, patchIn, lpi, scan) {
        var pw = Math.round(patchIn * lpi);
        var gap = Math.max(1, Math.round(0.05 * lpi));
        var along = patches * pw + (patches - 1) * gap;
        var rows = scan === "Y" ? along : pw;
        var cols = scan === "Y" ? pw : along;
        var dark = new Float32Array(rows * cols);
        for (var p = 0; p < patches; p++) {
            var a = p * (pw + gap);
            for (var k = a; k < a + pw; k++) {
                for (var t = 0; t < pw; t++) {
                    // along X: lightest at low X. along Y: lightest at low Y (the bottom rows).
                    var idx = scan === "Y" ? (rows - 1 - k) * cols + t : t * cols + k;
                    dark[idx] = (p + 1) / patches;
                }
            }
        }
        return { dark: dark, rows: rows, cols: cols, levels: patches + 1 };
    }

    var api = { quantize: quantize, sTable: sTable, toGcode: toGcode, stripDark: stripDark, maxS: maxS, strokeSeconds: strokeSeconds };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else root.LaserRaster = api;
})(this);
