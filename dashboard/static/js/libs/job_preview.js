// Top-down toolpath preview for a job, shown on hover in job lists.
//
// The engine renders one SVG per job file in the background when the job is
// submitted (routes/jobs.js analyzeJobBounds -> job_previews.js) and serves
// it at GET /job/:id/preview; a file that has none yet gets one on first
// request while the machine is idle. This file holds both halves:
//
//   svg()    - draws a toolpath polyline ([x, y, z, cut] points, work
//              coordinates) as SVG. The engine calls it with the full
//              toolpath; nothing in the browser computes a path.
//   attach() - shows that image in a small popover while the pointer is
//              over a row.
//
// Used by:
//   - job_previews.js (engine, rendering)
//   - job_manager.fma (history table and recent cards)
//   - sb4.fma Console Jobs card (recent and full history)

(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.JobPreview = factory();
})(typeof self !== "undefined" ? self : this, function () {
    "use strict";

    var COLORS = {
        cut: "#1f5f8b", // feed moves at or below Z zero
        air: "#8fb4cc", // feed moves above Z zero (lead-ins, ramps in air)
        rapid: "#c9ced2", // rapid / jog moves
        origin: "#c0392b",
        frame: "#ffffff",
    };

    function hasPath(bounds) {
        return !!(bounds && Array.isArray(bounds.path) && bounds.path.length >= 2);
    }

    function fmt(v) {
        return (Math.round(v * 100) / 100).toString();
    }

    // Build SVG markup for a toolpath, or null when there is nothing to see
    // from above. bounds: { path: [[x, y, z, cut], ...] }.
    // opts:
    //   width, height - drawing size in px (default 220 x 170)
    //   simplifyPx    - drop points closer than this (px) to the last one
    //                   kept; 0 keeps everything
    function svg(bounds, opts) {
        if (!hasPath(bounds)) return null;
        opts = opts || {};
        var W = opts.width || 220;
        var H = opts.height || 170;
        var tol = opts.simplifyPx || 0;
        var PAD = Math.round(Math.min(W, H) * 0.05);
        var path = bounds.path;

        var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (var i = 0; i < path.length; i++) {
            var p = path[i];
            if (p[0] < minX) minX = p[0];
            if (p[0] > maxX) maxX = p[0];
            if (p[1] < minY) minY = p[1];
            if (p[1] > maxY) maxY = p[1];
        }
        var spanX = maxX - minX;
        var spanY = maxY - minY;
        // No XY extent at all (a single plunge, a Z-only file).
        if (!(spanX > 0) && !(spanY > 0)) return null;
        var scale = Math.min((W - 2 * PAD) / (spanX || 1e-9), (H - 2 * PAD) / (spanY || 1e-9));
        var offX = (W - spanX * scale) / 2;
        var offY = (H - spanY * scale) / 2;
        // Machine Y is up; SVG Y is down.
        function px(x) { return offX + (x - minX) * scale; }
        function py(y) { return H - offY - (y - minY) * scale; }
        function n(v) { return (Math.round(v * 10) / 10).toString(); }

        // Each kind of move becomes one <path> made of runs: a run is a
        // stretch of consecutive moves of that kind.
        var d = { rapid: "", air: "", cut: "" };
        var plunges = []; // drilled holes: straight down into the material and back up
        var seenPlunge = {};
        var runKind = null;
        var lastX = 0, lastY = 0; // last point written for the current run
        var pendX = null, pendY = null; // newest point of the run, not yet written

        function flush() {
            if (runKind && pendX !== null) d[runKind] += "L" + n(pendX) + " " + n(pendY);
            pendX = pendY = null;
        }

        for (var k = 1; k < path.length; k++) {
            var a = path[k - 1];
            var b = path[k];
            var ax = px(a[0]), ay = py(a[1]), bx = px(b[0]), by = py(b[1]);
            if (a[0] === b[0] && a[1] === b[1]) {
                // A plunge that comes straight back up is a drilled hole; a
                // plunge followed by XY cutting is just the start of a cut.
                var after = path[k + 1];
                var drilled = !after || (after[0] === b[0] && after[1] === b[1]);
                if (drilled && b[3] && b[2] < a[2] && b[2] <= 0) {
                    var key = n(bx) + "," + n(by);
                    if (!seenPlunge[key] && plunges.length < 2000) {
                        seenPlunge[key] = true;
                        plunges.push(key);
                    }
                }
                continue; // no XY travel: nothing to draw as a line
            }
            var kind = !b[3] ? "rapid" : Math.max(a[2], b[2]) > 0 ? "air" : "cut";
            if (kind !== runKind) {
                flush();
                runKind = kind;
                d[kind] += "M" + n(ax) + " " + n(ay);
                lastX = ax;
                lastY = ay;
            }
            if (Math.abs(bx - lastX) >= tol || Math.abs(by - lastY) >= tol) {
                d[kind] += "L" + n(bx) + " " + n(by);
                lastX = bx;
                lastY = by;
                pendX = pendY = null;
            } else {
                pendX = bx;
                pendY = by;
            }
        }
        flush();
        if (!d.rapid && !d.air && !d.cut && !plunges.length) return null;

        // Stroke widths scale with the drawing so a larger render looks the
        // same when it is displayed smaller.
        var u = Math.min(W, H) / 170;
        var out = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H +
            '" viewBox="0 0 ' + W + " " + H + '">' +
            '<rect width="' + W + '" height="' + H + '" fill="' + COLORS.frame + '"/>';
        if (d.rapid) {
            out += '<path d="' + d.rapid + '" fill="none" stroke="' + COLORS.rapid +
                '" stroke-width="' + n(0.8 * u) + '" stroke-dasharray="' + n(3 * u) + " " + n(2 * u) + '"/>';
        }
        if (d.air) {
            out += '<path d="' + d.air + '" fill="none" stroke="' + COLORS.air +
                '" stroke-width="' + n(1 * u) + '" stroke-linecap="round" stroke-linejoin="round"/>';
        }
        if (d.cut) {
            out += '<path d="' + d.cut + '" fill="none" stroke="' + COLORS.cut +
                '" stroke-width="' + n(1.3 * u) + '" stroke-linecap="round" stroke-linejoin="round"/>';
        }
        if (plunges.length) {
            out += '<g fill="' + COLORS.cut + '">';
            for (var h = 0; h < plunges.length; h++) {
                var c = plunges[h].split(",");
                out += '<circle cx="' + c[0] + '" cy="' + c[1] + '" r="' + n(1.8 * u) + '"/>';
            }
            out += "</g>";
        }
        // Work origin, when it falls inside the drawn area.
        if (minX <= 0 && maxX >= 0 && minY <= 0 && maxY >= 0) {
            var ox = px(0);
            var oy = py(0);
            var arm = 5 * u;
            out += '<path d="M' + n(ox - arm) + " " + n(oy) + "h" + n(2 * arm) + "M" + n(ox) + " " + n(oy - arm) +
                "v" + n(2 * arm) + '" stroke="' + COLORS.origin + '" stroke-width="' + n(1 * u) + '"/>';
        }
        out += "</svg>";
        return out;
    }

    // "12.5 x 8.25" - the XY extent of the toolpath, in the file's units.
    function sizeLabel(bounds) {
        if (!bounds || !bounds.min || !bounds.max) return "";
        var w = bounds.max.x - bounds.min.x;
        var h = bounds.max.y - bounds.min.y;
        if (!isFinite(w) || !isFinite(h)) return "";
        return fmt(w) + " × " + fmt(h);
    }

    var tip = null;

    function ensureTip(doc) {
        if (tip && tip.ownerDocument === doc) return tip;
        tip = doc.createElement("div");
        tip.className = "job-preview-tip";
        tip.style.cssText =
            "position:fixed;z-index:100000;display:none;pointer-events:none;" +
            "background:#fff;border:1px solid #b8c8d4;border-radius:6px;" +
            "box-shadow:0 4px 14px rgba(0,0,0,0.25);padding:6px 6px 4px;" +
            "font:12px/1.3 sans-serif;color:#555;text-align:center;";
        doc.body.appendChild(tip);
        return tip;
    }

    function hide() {
        if (tip) tip.style.display = "none";
    }

    // Place the tip beside the row: to its right when there is room, else to
    // its left, else below; always kept inside the viewport.
    function place(el, row) {
        var win = el.ownerDocument.defaultView;
        var r = row.getBoundingClientRect();
        var tw = el.offsetWidth;
        var th = el.offsetHeight;
        var vw = win.innerWidth;
        var vh = win.innerHeight;
        var GAP = 8;
        var left, top;
        if (r.right + GAP + tw <= vw) {
            left = r.right + GAP;
            top = r.top + r.height / 2 - th / 2;
        } else if (r.left - GAP - tw >= 0) {
            left = r.left - GAP - tw;
            top = r.top + r.height / 2 - th / 2;
        } else {
            left = r.left + r.width / 2 - tw / 2;
            top = r.bottom + GAP + th <= vh ? r.bottom + GAP : r.top - GAP - th;
        }
        left = Math.max(4, Math.min(left, vw - tw - 4));
        top = Math.max(4, Math.min(top, vh - th - 4));
        el.style.left = left + "px";
        el.style.top = top + "px";
    }

    var DISPLAY_W = 220;
    var DISPLAY_H = 170;
    // Job ids whose preview request came back empty (no preview yet, or
    // nothing to draw), with the time, so a list isn't re-asked on every
    // pass of the pointer.
    var missing = {};
    var RETRY_MS = 30000;

    function previewURL(id) {
        return "/job/" + encodeURIComponent(id) + "/preview";
    }

    // Wire hover previews for rows inside `container`.
    //   selector - CSS selector for a row
    //   getJob   - function (rowElement) -> the job object (needs _id;
    //              bounds, if present, supplies the size caption)
    // Rows may be re-rendered freely; the listeners are delegated.
    function attach(container, selector, getJob) {
        if (!container) return;
        var current = null;

        function clear() {
            current = null;
            hide();
        }

        container.addEventListener("mouseover", function (e) {
            var row = e.target.closest ? e.target.closest(selector) : null;
            if (!row || !container.contains(row) || row === current) return;
            current = row;
            hide();
            var job = null;
            try {
                job = getJob(row);
            } catch (err) {
                job = null;
            }
            if (!job || job._id === undefined || job._id === null) return;
            var id = String(job._id);
            if (missing[id] && Date.now() - missing[id] < RETRY_MS) return;
            var doc = row.ownerDocument;
            var img = doc.createElement("img");
            img.width = DISPLAY_W;
            img.height = DISPLAY_H;
            img.style.display = "block";
            img.onload = function () {
                delete missing[id];
                if (current !== row) return; // pointer has moved on
                var el = ensureTip(doc);
                el.innerHTML = "";
                el.appendChild(img);
                var label = sizeLabel(job.bounds);
                if (label) {
                    var cap = doc.createElement("div");
                    cap.style.marginTop = "2px";
                    cap.textContent = label;
                    el.appendChild(cap);
                }
                el.style.display = "block";
                place(el, row);
            };
            img.onerror = function () {
                missing[id] = Date.now();
            };
            img.src = previewURL(id);
        });
        container.addEventListener("mouseout", function (e) {
            if (!current) return;
            var to = e.relatedTarget;
            if (to && current.contains(to)) return;
            clear();
        });
        // A click usually acts on the row (run, delete, re-run): get out of
        // the way, and don't linger over a row that is about to be redrawn.
        container.addEventListener("mousedown", clear);
    }

    return { svg: svg, sizeLabel: sizeLabel, hasPath: hasPath, hide: hide, attach: attach, previewURL: previewURL };
});
