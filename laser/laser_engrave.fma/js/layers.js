/*
 * layers.js - split a picture into a shading layer and a detail layer.
 *
 * The shading layer is burned first with the head raised, so the beam is out
 * of focus: a wide, soft spot that can only draw smooth tone. The detail layer
 * is burned afterwards in focus, on top, and carries what the shading could
 * not: edges, texture and the darkest tones.
 *
 * A burn can only darken. So the shading layer is kept at or below the picture
 * everywhere the wide spot can reach: it is the lightest value nearby, then
 * smoothed. What it leaves undone goes to the detail layer.
 *
 * How the two burns add up is ASSUMED here, not measured: the light left after
 * both is the product of the light each leaves alone,
 *     (1 - picture) = (1 - shading) * (1 - detail).
 * Burn a focused test strip over a shaded patch to check it on a material.
 *
 * No DOM in here, so it runs under node for tests.
 */
(function (root) {
    "use strict";

    // Lightest value within r pixels (square window), done as rows then columns.
    function minFilter(src, rows, cols, r) {
        if (r <= 0) return Float32Array.from(src);
        var tmp = new Float32Array(rows * cols), out = new Float32Array(rows * cols);
        var y, x, k, m;
        for (y = 0; y < rows; y++) {
            for (x = 0; x < cols; x++) {
                m = Infinity;
                for (k = Math.max(0, x - r); k <= Math.min(cols - 1, x + r); k++) m = Math.min(m, src[y * cols + k]);
                tmp[y * cols + x] = m;
            }
        }
        for (y = 0; y < rows; y++) {
            for (x = 0; x < cols; x++) {
                m = Infinity;
                for (k = Math.max(0, y - r); k <= Math.min(rows - 1, y + r); k++) m = Math.min(m, tmp[k * cols + x]);
                out[y * cols + x] = m;
            }
        }
        return out;
    }

    // Average over a square of radius r pixels; at the edges, over the part that is inside the picture.
    function boxBlur(src, rows, cols, r) {
        if (r <= 0) return Float32Array.from(src);
        var tmp = new Float32Array(rows * cols), out = new Float32Array(rows * cols);
        var y, x, k, a, b, sum;
        for (y = 0; y < rows; y++) {
            for (x = 0; x < cols; x++) {
                a = Math.max(0, x - r); b = Math.min(cols - 1, x + r); sum = 0;
                for (k = a; k <= b; k++) sum += src[y * cols + k];
                tmp[y * cols + x] = sum / (b - a + 1);
            }
        }
        for (y = 0; y < rows; y++) {
            for (x = 0; x < cols; x++) {
                a = Math.max(0, y - r); b = Math.min(rows - 1, y + r); sum = 0;
                for (k = a; k <= b; k++) sum += tmp[k * cols + x];
                out[y * cols + x] = sum / (b - a + 1);
            }
        }
        return out;
    }

    // The shading grid: square cells of `block` detail pixels, counted from the picture's
    // lower-left corner (where the burn is placed), so both passes line up exactly there.
    function grid(rows, cols, block) {
        var g = { block: block, rows: Math.ceil(rows / block), cols: Math.ceil(cols / block) };
        // index of the shading cell that detail pixel (y from the top, x) falls in
        g.cell = function (y, x) {
            return (g.rows - 1 - Math.floor((rows - 1 - y) / block)) * g.cols + Math.floor(x / block);
        };
        return g;
    }

    // Average of the detail-grid values in each shading cell.
    function toGrid(src, rows, cols, g) {
        var sum = new Float32Array(g.rows * g.cols), n = new Float32Array(g.rows * g.cols);
        for (var y = 0; y < rows; y++) {
            for (var x = 0; x < cols; x++) {
                var c = g.cell(y, x);
                sum[c] += src[y * cols + x];
                n[c]++;
            }
        }
        for (var i = 0; i < sum.length; i++) sum[i] = n[i] ? sum[i] / n[i] : 0;
        return sum;
    }

    /*
     * dark: Float32Array(rows*cols), 0 = bare .. 1 = darkest, at the detail pass's resolution.
     * o: { lpi       detail lines/in (the grid `dark` is on)
     *      shadeLpi  shading lines/in wanted (coarser is fine: the spot is wide)
     *      spot      width of the out-of-focus spot, inches
     *      share     darkest tone the shading pass is asked for, 0..0.9 of full darkness }
     * Returns { shade, shadeRows, shadeCols   0..1, where 1 = `share` of full darkness, on the shading grid
     *           shadeLpi                      lines/in of the shading grid: lpi over a whole number
     *           detail                        0..1 on the detail grid
     *           block, share, reach }         reach: pixels the shading was held back from lighter areas
     */
    function split(dark, rows, cols, o) {
        var share = Math.max(0, Math.min(0.9, o.share));
        var block = Math.max(1, Math.round(o.lpi / Math.max(1, o.shadeLpi)));
        var g = grid(rows, cols, block);
        var spotPx = o.spot * o.lpi;
        // The tone asked for at a point is smeared by three things: the smoothing
        // here, the coarser shading grid, and the spot itself (half its width each
        // way). Taking the lightest value over all of that reach first means none
        // of them can put more shading on a point than the picture has there.
        var soften = Math.floor(spotPx / 4);
        // (Two blocks, not one: a hatch at an angle reads the shading between neighbouring cells.)
        var reach = Math.ceil(spotPx / 2) + 2 * soften + 2 * block;
        var low = minFilter(dark, rows, cols, reach);
        var smooth = boxBlur(boxBlur(low, rows, cols, soften), rows, cols, soften);
        var i;
        for (i = 0; i < smooth.length; i++) smooth[i] = Math.min(smooth[i], share);
        var coarse = toGrid(smooth, rows, cols, g);
        var shade = new Float32Array(coarse.length);
        for (i = 0; i < coarse.length; i++) shade[i] = share > 0 ? Math.min(1, coarse[i] / share) : 0;
        // What the detail pass still has to add, given what the shading pass is asked for at each point.
        var detail = new Float32Array(rows * cols);
        for (var y = 0; y < rows; y++) {
            for (var x = 0; x < cols; x++) {
                var s = coarse[g.cell(y, x)];
                detail[y * cols + x] = Math.max(0, Math.min(1, (dark[y * cols + x] - s) / (1 - s)));
            }
        }
        return {
            shade: shade, shadeRows: g.rows, shadeCols: g.cols, shadeLpi: o.lpi / block,
            detail: detail, block: block, share: share, reach: reach,
        };
    }

    // The tone both burns are expected to leave, on the detail grid (for the preview).
    // shadeTone is on the shading grid, in full-darkness units (0..share).
    function combine(shadeTone, detailTone, rows, cols, block) {
        var g = grid(rows, cols, block);
        var out = new Float32Array(rows * cols);
        for (var y = 0; y < rows; y++) {
            for (var x = 0; x < cols; x++) {
                out[y * cols + x] = 1 - (1 - shadeTone[g.cell(y, x)]) * (1 - detailTone[y * cols + x]);
            }
        }
        return out;
    }

    // A shading-grid picture spread back onto the detail grid (for the preview).
    function spread(shadeTone, rows, cols, block) {
        var g = grid(rows, cols, block);
        var out = new Float32Array(rows * cols);
        for (var y = 0; y < rows; y++) for (var x = 0; x < cols; x++) out[y * cols + x] = shadeTone[g.cell(y, x)];
        return out;
    }

    var api = { minFilter: minFilter, boxBlur: boxBlur, split: split, combine: combine, spread: spread };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else root.LaserLayers = api;
})(this);
