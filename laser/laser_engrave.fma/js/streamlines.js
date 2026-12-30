/*
 * streamlines.js - hatch a picture with lines that follow it.
 *
 * Instead of straight scan lines, the burn is drawn as long curves that run
 * along the picture's edges and along lines of equal tone, the way an engraver
 * hatches. Dark areas get lines close together, light areas lines far apart;
 * every line is burned at one S. Two standard pieces:
 *
 *  1. A direction for every point: the smoothed structure tensor of the
 *     picture (which way the tone changes least). Where the picture is flat
 *     there is no direction to find, so a little of a chosen angle is mixed in
 *     and flat areas are hatched at that angle.
 *  2. Evenly spaced streamlines (Jobard and Lefer, 1997): follow the direction
 *     from a starting point both ways until the line leaves the picture, runs
 *     into a tone too light to draw, or comes too close to a line already
 *     there; then start new lines beside it, one spacing away. The spacing at
 *     a point is the closest spacing divided by the tone there.
 *
 * Lengths in here are in pixels of the tone grid (1/lpi), x to the right and
 * y UP from the picture's lower-left corner; pixel (row r, column c) has its
 * centre at (c + 0.5, rows - r - 0.5).
 *
 * No DOM in here, so it runs under node for tests.
 */
(function (root) {
    "use strict";

    var node = typeof module !== "undefined" && module.exports;
    var Layers = node ? require("./layers.js") : root.LaserLayers;
    var Raster = node ? require("./raster.js") : root.LaserRaster;

    // Value of a rows x cols array at (x, y), between the four nearest pixel centres.
    function sample(a, rows, cols, x, y) {
        var fx = Math.max(0, Math.min(cols - 1, x - 0.5)), fy = Math.max(0, Math.min(rows - 1, rows - y - 0.5));
        var x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(cols - 1, x0 + 1), y1 = Math.min(rows - 1, y0 + 1);
        var ax = fx - x0, ay = fy - y0;
        return (a[y0 * cols + x0] * (1 - ax) + a[y0 * cols + x1] * ax) * (1 - ay) + (a[y1 * cols + x0] * (1 - ax) + a[y1 * cols + x1] * ax) * ay;
    }

    /*
     * The direction field of a picture.
     * dark: Float32Array(rows*cols), 0..1, row 0 = top.
     * o: { smooth  how far (pixels) an edge's direction carries into its surroundings
     *      deg     the angle (degrees from +X) flat areas are hatched at
     *      bias    how much of that angle is mixed in, as a share of the picture's average edge strength }
     * Returns the tensor { E, F, G, rows, cols }; use dirAt() to read a direction from it.
     */
    function field(dark, rows, cols, o) {
        var b = Layers.boxBlur(dark, rows, cols, 1);
        var n = rows * cols, E = new Float32Array(n), F = new Float32Array(n), G = new Float32Array(n);
        var r, c, i, sum = 0;
        for (r = 0; r < rows; r++) {
            for (c = 0; c < cols; c++) {
                var gx = (b[r * cols + Math.min(cols - 1, c + 1)] - b[r * cols + Math.max(0, c - 1)]) / 2;
                var gy = (b[Math.max(0, r - 1) * cols + c] - b[Math.min(rows - 1, r + 1) * cols + c]) / 2; // y is up: the row above
                i = r * cols + c;
                E[i] = gx * gx; F[i] = gx * gy; G[i] = gy * gy;
                sum += E[i] + G[i];
            }
        }
        var R = Math.max(1, Math.round(o.smooth / 2));
        E = Layers.boxBlur(Layers.boxBlur(E, rows, cols, R), rows, cols, R);
        F = Layers.boxBlur(Layers.boxBlur(F, rows, cols, R), rows, cols, R);
        G = Layers.boxBlur(Layers.boxBlur(G, rows, cols, R), rows, cols, R);
        // The chosen angle, as the tensor of a tone that changes straight across it.
        var t = Raster.turnOf(o.deg), e = (o.bias === undefined ? 0.05 : o.bias) * (sum / n) + 1e-12;
        for (i = 0; i < n; i++) {
            E[i] += e * t.sin * t.sin; F[i] -= e * t.sin * t.cos; G[i] += e * t.cos * t.cos;
        }
        return { E: E, F: F, G: G, rows: rows, cols: cols };
    }

    // Unit direction along which the tone changes least at (x, y). Its sign means nothing.
    function dirAt(f, x, y) {
        var E = sample(f.E, f.rows, f.cols, x, y), F = sample(f.F, f.rows, f.cols, x, y), G = sample(f.G, f.rows, f.cols, x, y);
        var a = 0.5 * Math.atan2(2 * F, E - G);     // the way the tone changes most
        return [-Math.sin(a), Math.cos(a)];
    }

    /*
     * Place the lines.
     * tone: Float32Array(rows*cols), 0 = leave bare .. 1 = darkest, row 0 = top.
     * f:    field() of the picture the lines should follow (same grid).
     * o: { gap     widest spacing between lines, pixels. Tones too light for it are not drawn.
     *      close   closest spacing, pixels (default 1: the grid's own line spacing)
     *      minLen  shortest line kept, pixels }
     * Returns [ [x0, y0, x1, y1, ...], ... ]: each line a flat list of points, in pixels.
     */
    function place(tone, f, rows, cols, o) {
        var close = o.close || 1, gap = Math.max(close, o.gap), minLen = o.minLen === undefined ? 3 : o.minLen;
        var h = 0.5 * close;                    // step along a line
        var TEST = 0.6;                         // a line stops this share of the spacing short of another
        var MAXPTS = 20000;
        var CELL = 2 * close, gc = Math.ceil(cols / CELL) + 1, gr = Math.ceil(rows / CELL) + 1;
        var cells = new Array(gc * gr);         // each: flat [x, y, line, index, ...]
        var dead = {};
        var lines = [], nextId = 1;

        function sep(x, y) {
            var t = sample(tone, rows, cols, x, y);
            if (t <= 0) return Infinity;
            var d = close / t;
            return d > gap ? Infinity : Math.max(close, d);
        }
        function put(x, y, line, idx) {
            var k = Math.floor(y / CELL) * gc + Math.floor(x / CELL);
            (cells[k] || (cells[k] = [])).push(x, y, line, idx);
        }
        // Is any point of a live line within r of (x, y)? Points of `line` within `lag` steps of idx do not count.
        function near(x, y, r, line, idx, lag) {
            var c0 = Math.max(0, Math.floor((x - r) / CELL)), c1 = Math.min(gc - 1, Math.floor((x + r) / CELL));
            var r0 = Math.max(0, Math.floor((y - r) / CELL)), r1 = Math.min(gr - 1, Math.floor((y + r) / CELL));
            var r2 = r * r;
            for (var cy = r0; cy <= r1; cy++) {
                for (var cx = c0; cx <= c1; cx++) {
                    var a = cells[cy * gc + cx];
                    if (!a) continue;
                    for (var i = 0; i < a.length; i += 4) {
                        var dx = a[i] - x, dy = a[i + 1] - y;
                        if (dx * dx + dy * dy >= r2) continue;
                        if (a[i + 2] === line) { if (Math.abs(a[i + 3] - idx) < lag) continue; } else if (dead[a[i + 2]]) continue;
                        return true;
                    }
                }
            }
            return false;
        }
        function inside(x, y) { return x >= 0 && x <= cols && y >= 0 && y <= rows; }

        // Follow the field one way from (x, y). Returns the points after the start, flat.
        function grow(x, y, sign, id) {
            var out = [], d = dirAt(f, x, y), px = d[0] * sign, py = d[1] * sign, idx = 0;
            for (;;) {
                d = dirAt(f, x, y);
                if (d[0] * px + d[1] * py < 0) { d[0] = -d[0]; d[1] = -d[1]; }
                var m = dirAt(f, x + (d[0] * h) / 2, y + (d[1] * h) / 2);
                if (m[0] * d[0] + m[1] * d[1] < 0) { m[0] = -m[0]; m[1] = -m[1]; }
                var nx = x + m[0] * h, ny = y + m[1] * h;
                if (!inside(nx, ny)) break;
                var s = sep(nx, ny);
                if (s === Infinity) break;
                idx += sign;
                var r = TEST * s;
                if (near(nx, ny, r, id, idx, Math.ceil((3 * r) / h) + 2)) break;
                put(nx, ny, id, idx);
                out.push(nx, ny);
                x = nx; y = ny; px = m[0]; py = m[1];
                if (out.length > MAXPTS) break;
            }
            return out;
        }
        // A whole line through (x, y), or null if it came out too short.
        function trace(x, y) {
            var id = nextId++;
            put(x, y, id, 0);
            var fwd = grow(x, y, 1, id), back = grow(x, y, -1, id);
            var pts = [];
            for (var i = back.length - 2; i >= 0; i -= 2) pts.push(back[i], back[i + 1]);
            pts.push(x, y);
            for (i = 0; i < fwd.length; i++) pts.push(fwd[i]);
            if ((pts.length / 2 - 1) * h < minLen) { dead[id] = true; return null; }
            return pts;
        }
        function free(x, y) {
            if (!inside(x, y)) return false;
            var s = sep(x, y);
            return s !== Infinity && !near(x, y, 0.9 * s, -1, 0, 0);
        }

        // Starting points to fall back on: a lattice, darkest first, so every dark patch gets lines.
        // (One to a pixel: a coarser lattice steps over lines a pixel or two wide.)
        var lattice = [], step = close;
        for (var y0 = step / 2; y0 < rows; y0 += step) {
            for (var x0 = step / 2; x0 < cols; x0 += step) lattice.push([sample(tone, rows, cols, x0, y0), x0, y0]);
        }
        lattice.sort(function (a, b) { return b[0] - a[0] || a[2] - b[2] || a[1] - b[1]; });
        var li = 0, queue = [], qi = 0;
        for (;;) {
            if (qi >= queue.length) {
                var got = null;
                while (li < lattice.length && !got) {
                    var c = lattice[li++];
                    if (free(c[1], c[2])) got = trace(c[1], c[2]);
                }
                if (!got) break;
                lines.push(got);
                queue.push(got);
            }
            // New lines beside this one, a spacing away on either side.
            var L = queue[qi++], along = 0;
            for (var i = 0; i + 3 < L.length; i += 2) {
                var x = L[i], y = L[i + 1], s = sep(x, y);
                if (s === Infinity) continue;
                along += h;
                if (along < s) continue;
                along = 0;
                var tx = L[i + 2] - x, ty = L[i + 3] - y, tl = Math.hypot(tx, ty) || 1;
                for (var side = -1; side <= 1; side += 2) {
                    var sx = x - (side * ty * s) / tl, sy = y + (side * tx * s) / tl;
                    if (!free(sx, sy)) continue;
                    var nl = trace(sx, sy);
                    if (nl) { lines.push(nl); queue.push(nl); }
                }
            }
        }
        return lines;
    }

    // Drop the points of a line that lie within tol of the straight run between their neighbours.
    function simplify(p, tol) {
        var n = p.length / 2;
        if (n < 3) return p.slice();
        var keep = new Uint8Array(n), stack = [0, n - 1];
        keep[0] = keep[n - 1] = 1;
        while (stack.length) {
            var b = stack.pop(), a = stack.pop();
            var ax = p[2 * a], ay = p[2 * a + 1], dx = p[2 * b] - ax, dy = p[2 * b + 1] - ay, len = Math.hypot(dx, dy);
            var worst = -1, wd = tol;
            for (var i = a + 1; i < b; i++) {
                var ex = p[2 * i] - ax, ey = p[2 * i + 1] - ay;
                var d = len ? Math.abs(ex * dy - ey * dx) / len : Math.hypot(ex, ey);
                if (d > wd) { wd = d; worst = i; }
            }
            if (worst > 0) { keep[worst] = 1; stack.push(a, worst, worst, b); }
        }
        var out = [];
        for (i = 0; i < n; i++) if (keep[i]) out.push(p[2 * i], p[2 * i + 1]);
        return out;
    }

    // Put the lines in an order, each the way round, that keeps the moves between them short:
    // always go on to the nearest end of a line not yet burned.
    function order(lines) {
        var left = lines.slice(), out = [], x = 0, y = 0;
        while (left.length) {
            var best = 0, flip = false, bd = Infinity;
            for (var i = 0; i < left.length; i++) {
                var p = left[i], n = p.length;
                var d0 = (p[0] - x) * (p[0] - x) + (p[1] - y) * (p[1] - y);
                var d1 = (p[n - 2] - x) * (p[n - 2] - x) + (p[n - 1] - y) * (p[n - 1] - y);
                if (d0 < bd) { bd = d0; best = i; flip = false; }
                if (d1 < bd) { bd = d1; best = i; flip = true; }
            }
            var q = left[best];
            left[best] = left[left.length - 1];
            left.pop();
            if (flip) {
                var rev = [];
                for (var k = q.length - 2; k >= 0; k -= 2) rev.push(q[k], q[k + 1]);
                q = rev;
            }
            out.push(q);
            x = q[q.length - 2]; y = q[q.length - 1];
        }
        return out;
    }

    /*
     * The G-code of a set of lines, as a pass body for LaserRaster.program().
     * lines: from place() (pixels). o: { lpi, x, y (in: the picture's lower-left corner), feed (in/min), s }
     * The head goes to the start of each line on a G0 with S0 and burns along it at S o.s.
     * There is no run-up: pulses are tied to distance, so a line burns evenly from a standing start.
     */
    function body(lines, rows, cols, o) {
        var out = [], px = 1 / o.lpi, vps = o.feed / 60;
        var seconds = 0, inches = 0, count = 0, lx = null, ly = null;
        var t = { xmin: Infinity, xmax: -Infinity, ymin: Infinity, ymax: -Infinity };
        lines.forEach(function (p) {
            var last = null, len = 0, moves = 0;
            for (var i = 0; i < p.length; i += 2) {
                var X = o.x + p[i] * px, Y = o.y + p[i + 1] * px;
                var at = "X" + X.toFixed(4) + " Y" + Y.toFixed(4);
                if (at === last) continue;
                if (last === null) {
                    out.push("G0 " + at + " S0");
                    if (lx !== null) seconds += Raster.strokeSeconds(Math.hypot(X - lx, Y - ly), vps, 6.0);
                } else {
                    out.push("G1 " + at + " S" + o.s + " F" + o.feed);
                    len += Math.hypot(X - lx, Y - ly);
                    moves++;
                }
                last = at; lx = X; ly = Y;
                t.xmin = Math.min(t.xmin, X); t.xmax = Math.max(t.xmax, X); t.ymin = Math.min(t.ymin, Y); t.ymax = Math.max(t.ymax, Y);
            }
            if (!moves) { out.pop(); return; }
            inches += len;
            seconds += Raster.strokeSeconds(len, vps, 6.0) + 0.1;
            count++;
        });
        var box = { xmin: o.x, xmax: o.x + cols * px, ymin: o.y, ymax: o.y + rows * px };
        return { out: out, lines: count, seconds: seconds, burnInches: inches, box: box, travel: count ? t : box };
    }

    /*
     * Everything at once. tone and guide are rows x cols at o.lpi; the lines are placed by
     * `tone` and follow `guide` (the whole picture, when tone is only what a shading burn left).
     * o: { lpi, deg, smooth (in), gap (in), bias }
     * Returns the lines in pixels, simplified and in burning order.
     */
    function hatch(tone, guide, rows, cols, o) {
        var f = field(guide, rows, cols, { smooth: o.smooth * o.lpi, deg: o.deg, bias: o.bias });
        var lines = place(tone, f, rows, cols, { gap: o.gap * o.lpi, minLen: o.minLen === undefined ? 3 : o.minLen * o.lpi });
        return order(lines.map(function (p) { return simplify(p, 0.1); }));
    }

    var api = { field: field, dirAt: dirAt, place: place, simplify: simplify, order: order, body: body, hatch: hatch, sample: sample };
    if (node) module.exports = api;
    else root.LaserStreamlines = api;
})(this);
