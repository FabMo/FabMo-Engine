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

    /*
     * Dot spread. A burned dot is wider than the space it is given, so dots darken the wood
     * by more than their share of the points: 50% dots measured about 70 to 75% dark. A
     * curve is what a strip of dot densities measured: [[share of points with a dot,
     * darkness], ...], both 0..1, from [0, 0] up to all dots.
     * Measured 2026-12-31 on light plywood, module on "I", in focus, 120 in/min, scan along Y
     * (laser/calibration/2026-12-31_shading_and_dots_plywood.md):
     *   100 lines/in at S600: all eleven points measured.
     *   200 lines/in at S300: 9 to 50% measured; the 100% point is from the darkest parts of
     *                         a picture, and nothing between was measured.
     */
    var DOT_CURVES = {
        100: [[0, 0], [0.09, 0.094], [0.19, 0.247], [0.29, 0.408], [0.40, 0.545], [0.50, 0.748], [0.60, 0.773], [0.71, 0.844], [0.81, 0.882], [0.91, 0.921], [1, 0.957]],
        200: [[0, 0], [0.09, 0.115], [0.20, 0.28], [0.30, 0.451], [0.40, 0.643], [0.50, 0.709], [1, 0.80]],
    };

    // Darkness a curve gives for a share of dots (straight lines between its points).
    function curveAt(curve, dots) {
        for (var i = 1; i < curve.length; i++) {
            if (dots <= curve[i][0]) {
                var w = curve[i][0] - curve[i - 1][0];
                return w > 0 ? curve[i - 1][1] + ((curve[i][1] - curve[i - 1][1]) * (dots - curve[i - 1][0])) / w : curve[i][1];
            }
        }
        return curve[curve.length - 1][1];
    }

    // A curve made fit to use: sorted, starting at [0, 0], ending at all dots, never getting lighter.
    function tidyCurve(points) {
        var c = points.filter(function (p) { return p[0] > 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1; })
            .sort(function (a, b) { return a[0] - b[0]; });
        var out = [[0, 0]], top = 0;
        c.forEach(function (p) {
            top = Math.max(top, p[1]);
            if (p[0] > out[out.length - 1][0]) out.push([p[0], top]);
        });
        if (out.length < 2 || top <= 0) return null;
        if (out[out.length - 1][0] < 1) out.push([1, top]);
        return out;
    }

    // The built-in curve for a line spacing: the measured one at or beyond 100 and 200
    // lines/in, a blend of the two between them (a guess: nothing was measured there).
    function dotCurve(lpi) {
        if (lpi <= 100) return DOT_CURVES[100];
        if (lpi >= 200) return DOT_CURVES[200];
        var t = (lpi - 100) / 100, out = [];
        for (var k = 0; k <= 10; k++) {
            out.push([k / 10, (1 - t) * curveAt(DOT_CURVES[100], k / 10) + t * curveAt(DOT_CURVES[200], k / 10)]);
        }
        return out;
    }

    // A strip typed in as "dots:dark" pairs in percent, e.g. "10:12 20:28 30:45 ... 100:80".
    // Returns a curve, or null if there is nothing usable in the text.
    function parseCurve(text) {
        var pts = [], re = /(\d+(?:\.\d+)?)\s*[:=]\s*(\d+(?:\.\d+)?)/g, m;
        while ((m = re.exec(String(text || "")))) pts.push([parseFloat(m[1]) / 100, parseFloat(m[2]) / 100]);
        return pts.length ? tidyCurve(pts) : null;
    }

    function curveText(curve) {
        return curve.slice(1).map(function (p) { return Math.round(p[0] * 100) + ":" + Math.round(p[1] * 100); }).join(" ");
    }

    // The share of dots to ask for at each point so that it burns as dark as the picture says.
    // The picture's black is the darkest the dots reach (all dots), not 100%.
    function dotTone(dark, curve) {
        var top = curve[curve.length - 1][1], out = new Float32Array(dark.length);
        for (var n = 0; n < dark.length; n++) {
            var d = Math.max(0, Math.min(1, dark[n])) * top, v = 1;
            for (var i = 1; i < curve.length; i++) {
                if (d <= curve[i][1]) {
                    var h = curve[i][1] - curve[i - 1][1];
                    v = h > 0 ? curve[i - 1][0] + ((curve[i][0] - curve[i - 1][0]) * (d - curve[i - 1][1])) / h : curve[i - 1][0];
                    break;
                }
            }
            // black is always every dot, even where the curve is flat at its top
            out[n] = dark[n] >= 1 ? 1 : v;
        }
        return out;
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
     * The scan lines of one pass, without a file header or footer.
     * opts: { lpi, x, y, feed (in/min), smin, smax, levels, scan: "X"|"Y", overscan (in) }
     * q:    levels from quantize(), rows x cols, row 0 = top of picture
     * The picture's lower-left corner lands at (x, y) and it is the same way up for either scan axis.
     * opts.turn: a grid from turned(). Then q is on that grid, its rows are the scan lines, and
     *            the lines run at the grid's angle; scan is not used.
     */
    function scanLines(q, rows, cols, opts) {
        var px = 1 / opts.lpi;
        var sv = sTable(opts.levels, opts.smin, opts.smax);
        var turn = opts.turn;
        var scanY = !turn && opts.scan === "Y";
        var U = scanY ? "Y" : "X";
        var V = scanY ? "X" : "Y";
        var u0 = turn ? turn.u0 : scanY ? opts.y : opts.x;
        var v0 = turn ? turn.v0 : scanY ? opts.x : opts.y;
        // where the head goes for a point u along the line, on the line at v
        function pos(u, v, both) {
            if (turn) {
                return "X" + (opts.x + u * turn.cos - v * turn.sin).toFixed(4) + " Y" + (opts.y + u * turn.sin + v * turn.cos).toFixed(4);
            }
            return U + u.toFixed(4) + (both ? " " + V + v.toFixed(4) : "");
        }
        var nlines = scanY ? cols : rows;
        var n = scanY ? rows : cols;
        var over = opts.overscan;
        var feed = opts.feed;
        // level at (line i, k) with k counted in the + direction of the scan axis
        function at(i, k) {
            return scanY ? q[(rows - 1 - k) * cols + i] : q[(rows - 1 - i) * cols + k];
        }
        var out = [];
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
                out.push("G0 " + pos(ua - over, v, true) + " S0");
                if (over > 0) out.push("G1 " + pos(ua, v) + " S0 F" + feed);
                for (j = 0; j < runs.length; j++) {
                    out.push("G1 " + pos(u0 + runs[j][1] * px, v) + " S" + sv[runs[j][2]] + " F" + feed);
                }
                if (over > 0) out.push("G1 " + pos(ub + over, v) + " S0");
            } else {
                ua = u0 + last * px; ub = u0 + first * px;
                out.push("G0 " + pos(ua + over, v, true) + " S0");
                if (over > 0) out.push("G1 " + pos(ua, v) + " S0 F" + feed);
                for (j = runs.length - 1; j >= 0; j--) {
                    out.push("G1 " + pos(u0 + runs[j][0] * px, v) + " S" + sv[runs[j][2]] + " F" + feed);
                }
                if (over > 0) out.push("G1 " + pos(ub - over, v) + " S0");
            }
            var len = (last - first) * px;
            burnInches += len;
            seconds += strokeSeconds(len + 2 * over, vps, 6.0) + 0.25;
            lines++;
        }
        var w = turn ? turn.width : cols * px, h = turn ? turn.height : rows * px;
        // Run-up past the ends lies along the lines. On a turned grid a line can also end
        // up to a cell past the picture's edge.
        var ox = turn ? over * Math.abs(turn.cos) + px : scanY ? 0 : over;
        var oy = turn ? over * Math.abs(turn.sin) + px : scanY ? over : 0;
        return {
            out: out,
            lines: lines,
            seconds: seconds,
            burnInches: burnInches,
            box: { xmin: opts.x, xmax: opts.x + w, ymin: opts.y, ymax: opts.y + h },
            travel: { xmin: opts.x - ox, xmax: opts.x + w + ox, ymin: opts.y - oy, ymax: opts.y + h + oy },
        };
    }

    // Turn by a whole number of degrees; exact at the quarter turns.
    function turnOf(deg) {
        var d = ((Math.round(deg) % 360) + 360) % 360;
        if (d % 90 === 0) return { deg: d, cos: [1, 0, -1, 0][d / 90], sin: [0, 1, 0, -1][d / 90] };
        return { deg: d, cos: Math.cos((d * Math.PI) / 180), sin: Math.sin((d * Math.PI) / 180) };
    }

    /*
     * A picture sampled again on a grid of square cells, 1/lpi on a side, whose rows lie at
     * `deg` degrees from +X (counter-clockwise): the scan lines of a hatch at that angle.
     * dark: Float32Array(rows*cols) at srcLpi, row 0 = top; the grid is measured from the
     *       picture's lower-left corner and covers all of it.
     * Returns { dark, mask (1 where the cell's centre is on the picture), rows, cols, lpi,
     *           deg, cos, sin, u0, v0, kmin, imin, width, height }  row 0 = the line furthest along +v.
     */
    function turned(dark, rows, cols, srcLpi, lpi, deg) {
        var t = turnOf(deg);
        var W = cols / srcLpi, H = rows / srcLpi, p = 1 / lpi;
        var us = [0, W * t.cos, H * t.sin, W * t.cos + H * t.sin];
        var vs = [0, -W * t.sin, H * t.cos, -W * t.sin + H * t.cos];
        var kmin = Math.floor(Math.min.apply(null, us) / p + 1e-9), kmax = Math.ceil(Math.max.apply(null, us) / p - 1e-9);
        var imin = Math.floor(Math.min.apply(null, vs) / p + 1e-9), imax = Math.ceil(Math.max.apply(null, vs) / p - 1e-9);
        var gc = Math.max(1, kmax - kmin), gr = Math.max(1, imax - imin);
        var out = new Float32Array(gr * gc), mask = new Uint8Array(gr * gc);
        for (var i = 0; i < gr; i++) {
            var v = (imin + i + 0.5) * p;
            for (var k = 0; k < gc; k++) {
                var u = (kmin + k + 0.5) * p;
                var X = u * t.cos - v * t.sin, Y = u * t.sin + v * t.cos;
                if (X < 0 || X > W || Y < 0 || Y > H) continue;
                // between the four nearest picture pixels
                var fx = Math.max(0, Math.min(cols - 1, X * srcLpi - 0.5)), fy = Math.max(0, Math.min(rows - 1, (H - Y) * srcLpi - 0.5));
                var x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(cols - 1, x0 + 1), y1 = Math.min(rows - 1, y0 + 1);
                var ax = fx - x0, ay = fy - y0;
                var idx = (gr - 1 - i) * gc + k;
                out[idx] = (dark[y0 * cols + x0] * (1 - ax) + dark[y0 * cols + x1] * ax) * (1 - ay) +
                    (dark[y1 * cols + x0] * (1 - ax) + dark[y1 * cols + x1] * ax) * ay;
                mask[idx] = 1;
            }
        }
        return {
            dark: out, mask: mask, rows: gr, cols: gc, lpi: lpi, deg: t.deg, cos: t.cos, sin: t.sin,
            u0: kmin * p, v0: (imin + 0.5) * p, kmin: kmin, imin: imin, width: W, height: H,
        };
    }

    // Dots spread by dithering can land outside the picture on a turned grid: take them off.
    function maskOff(q, mask) {
        for (var i = 0; i < q.length; i++) if (!mask[i]) q[i] = 0;
        return q;
    }

    // Level of a turned grid's cell under the point (X, Y), measured from the picture's lower-left corner.
    function turnedAt(q, g, X, Y) {
        var k = Math.floor((X * g.cos + Y * g.sin) * g.lpi) - g.kmin;
        var i = Math.floor((-X * g.sin + Y * g.cos) * g.lpi) - g.imin;
        if (k < 0 || k >= g.cols || i < 0 || i >= g.rows) return 0;
        return q[(g.rows - 1 - i) * g.cols + k];
    }

    function passNote(p, rows, cols, opts) {
        var px = 1 / p.lpi;
        if (p.turn) {
            return p.turn.width.toFixed(3) + " x " + p.turn.height.toFixed(3) + " in, " + p.lpi + " lines/in, M4, lines at " +
                p.turn.deg + " deg from X, F" + opts.feed + ", S" + p.smin + "-" + p.smax;
        }
        return cols + " x " + rows + " px, " + (cols * px).toFixed(3) + " x " + (rows * px).toFixed(3) + " in, " + p.lpi +
            " lines/in, M4, scan along " + ((p.scan || opts.scan) === "Y" ? "Y" : "X") + ", F" + opts.feed + ", S" + p.smin + "-" + p.smax;
    }

    /*
     * A whole file: one or more passes, each optionally at its own Z.
     * passes: [{ q, rows, cols, lpi, x, y, smin, smax, levels, z, label, scan, turn }]
     *         z (in, absolute) is where Z goes before the pass; leave it out and Z is not moved.
     *         scan: this pass's scan axis if not opts.scan. turn: a grid from turned(), for lines at an angle.
     *         A pass that is not scan lines gives { body, note, z, label } instead: body is what
     *         scanLines() returns, made elsewhere (LaserStreamlines.body), and note describes it.
     * opts:   { feed, scan, overscan, name, endZ }  endZ: where Z is left at the end (optional).
     * Z only ever moves on a G0 with S0, so the beam is off while it does.
     */
    function program(passes, opts) {
        var out = [];
        out.push("(Laser Engrave: " + (opts.name || "picture") + ")");
        var single = passes.length === 1 && passes[0].z === undefined && !passes[0].turn && !passes[0].body;
        if (single) out.push("(" + passNote(passes[0], passes[0].rows, passes[0].cols, opts) + ")");
        out.push("(Run T5 M6 on its own BEFORE this file: M4 only fires on moves planned with tool 5 already current)");
        out.push("G20");
        out.push("G90");
        out.push("M4 S0");
        var res = { lines: 0, seconds: 0, burnInches: 0, passes: [], travel: null, box: null, width: 0, height: 0 };
        function grow(key, t) {
            if (!res[key]) { res[key] = { xmin: t.xmin, xmax: t.xmax, ymin: t.ymin, ymax: t.ymax }; return; }
            res[key].xmin = Math.min(res[key].xmin, t.xmin); res[key].xmax = Math.max(res[key].xmax, t.xmax);
            res[key].ymin = Math.min(res[key].ymin, t.ymin); res[key].ymax = Math.max(res[key].ymax, t.ymax);
        }
        var lastZ;
        passes.forEach(function (p, n) {
            var r = p.body || scanLines(p.q, p.rows, p.cols, {
                lpi: p.lpi, x: p.x, y: p.y, smin: p.smin, smax: p.smax, levels: p.levels,
                feed: opts.feed, scan: p.scan || opts.scan, overscan: opts.overscan, turn: p.turn,
            });
            if (!single) {
                out.push("(Pass " + (n + 1) + " of " + passes.length + (p.label ? ", " + p.label : "") + ": " +
                    (p.note || passNote(p, p.rows, p.cols, opts)) + (p.z !== undefined ? ", Z" + p.z.toFixed(4) : "") + ")");
            }
            if (r.lines && p.z !== undefined && p.z !== lastZ) {
                out.push("S0");
                out.push("G0 Z" + p.z.toFixed(4) + " S0");
                lastZ = p.z;
                res.seconds += 2;
            }
            // (not push.apply: a big picture has more lines than a call can take arguments)
            for (var k = 0; k < r.out.length; k++) out.push(r.out[k]);
            res.lines += r.lines;
            res.seconds += r.seconds;
            res.burnInches += r.burnInches;
            res.passes.push({ label: p.label, z: p.z, lines: r.lines, seconds: r.seconds });
            grow("travel", r.travel);
            grow("box", r.box);
        });
        out.push("S0");
        if (opts.endZ !== undefined && lastZ !== undefined && lastZ !== opts.endZ) out.push("G0 Z" + opts.endZ.toFixed(4) + " S0");
        out.push("M5");
        out.push("T0 M6");
        res.width = res.box.xmax - res.box.xmin;
        res.height = res.box.ymax - res.box.ymin;
        res.gcode = out.join("\n") + "\n";
        res.gcodeLines = out.length;
        return res;
    }

    // One pass, Z not moved. opts as for scanLines plus { name }.
    function toGcode(q, rows, cols, opts) {
        return program([{
            q: q, rows: rows, cols: cols, lpi: opts.lpi, x: opts.x, y: opts.y,
            smin: opts.smin, smax: opts.smax, levels: opts.levels,
        }], { feed: opts.feed, scan: opts.scan, overscan: opts.overscan, name: opts.name });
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

    var api = { quantize: quantize, sTable: sTable, toGcode: toGcode, program: program, scanLines: scanLines, turned: turned, turnedAt: turnedAt, maskOff: maskOff, turnOf: turnOf, stripDark: stripDark, maxS: maxS, dotCurve: dotCurve, parseCurve: parseCurve, curveText: curveText, dotTone: dotTone, curveAt: curveAt, strokeSeconds: strokeSeconds };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else root.LaserRaster = api;
})(this);
