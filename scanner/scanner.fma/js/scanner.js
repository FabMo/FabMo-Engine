/* 3D Scanner app — thin client over scand (scanner daemon, port 3150). */
/* global FabMoDashboard, ScanViewer */

// Inside the dashboard the app is served by the engine; while developing it
// can also be opened straight from scand at http://<host>:3150/app/.
var STANDALONE = location.port === "3150";
var fabmo;
try {
    fabmo = STANDALONE ? null : new FabMoDashboard();
} catch (e) {
    fabmo = null;
}
if (!fabmo) {
    // standalone page: show messages in the status line (no alert())
    fabmo = { notify: function (level, msg) {
        console.log(level + ": " + msg);
        var el = document.getElementById("op-status");
        if (el && (level === "error" || level === "warning")) {
            el.textContent = msg;
            el.className = "statusline err";
        }
    } };
}
var BASE = STANDALONE ? location.origin : "http://" + location.hostname + ":3150";
document.getElementById("daemon-url").textContent = BASE;

var $ = function (id) { return document.getElementById(id); };

function api(method, path, body) {
    return fetch(BASE + path, {
        method: method,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
        return r.json().then(function (j) {
            if (!r.ok) { throw new Error(j.error || ("HTTP " + r.status)); }
            return j;
        });
    });
}

// ---------------------------------------------------------------- settings

var NUM_KEYS = ["part_zmax_in", "scan_step_mm", "survey_z_in", "safe_z_in",
    "clearance_in", "cam_z_at_zero_in", "laser_output", "diff_threshold",
    "lane_width_mm"];
var LIST_KEYS = ["survey_region_in", "headings_deg"];
var BOOL_KEYS = ["use_laser", "use_pan", "pan_prompt", "surface_smooth_strong"];
var settings = {};

function settingsToUI() {
    NUM_KEYS.forEach(function (k) { $("s-" + k).value = settings[k]; });
    LIST_KEYS.forEach(function (k) { $("s-" + k).value = settings[k].join(", "); });
    BOOL_KEYS.forEach(function (k) { $("s-" + k).checked = !!settings[k]; });
}

function settingsFromUI() {
    var out = {};
    NUM_KEYS.forEach(function (k) {
        var v = parseFloat($("s-" + k).value);
        if (!isNaN(v)) { out[k] = v; }
    });
    LIST_KEYS.forEach(function (k) {
        var parts = $("s-" + k).value.split(",").map(parseFloat);
        if (parts.length && parts.every(function (v) { return !isNaN(v); })) {
            out[k] = parts;
        }
    });
    BOOL_KEYS.forEach(function (k) { out[k] = $("s-" + k).checked; });
    return out;
}

function saveSettings() {
    api("POST", "/settings", settingsFromUI()).then(function (s) {
        settings = s;
        settingsToUI();
        fabmo.notify("info", "Scanner settings saved");
    }).catch(function (e) { fabmo.notify("error", e.message); });
}

$("btn-savesettings").onclick = saveSettings;
BOOL_KEYS.forEach(function (k) {
    $("s-" + k).onchange = function () {
        var body = {}; body[k] = $("s-" + k).checked;
        api("POST", "/settings", body).then(function (s) { settings = s; });
    };
});

// ---------------------------------------------------------------- table map

var mapShown = null;   // which artifact the <img> currently shows

function showMap(path) {
    var img = $("mapimg");
    mapShown = path;
    if (!path) {
        img.style.display = "none";
        $("map-empty").style.display = "block";
        return;
    }
    img.onload = function () {
        $("map-empty").style.display = "none";
        img.style.display = "block";
        drawOverlay();
    };
    img.onerror = function () { mapShown = null; };
    img.src = BASE + "/artifact/" + path + "?t=" + Date.now();
}

function refreshMap(haveRef, lastLocate) {
    var want = lastLocate ? "locate/overlay.png" : (haveRef ? "reference/mosaic.png" : null);
    if (want !== mapShown) { showMap(want); }
}

// machine inches -> displayed-canvas px, using the survey region
function toPx(x, y, cw, ch) {
    var r = settings.survey_region_in || [0, 0, 24, 18];
    return [
        (x - r[0]) / (r[2] - r[0]) * cw,
        (r[3] - y) / (r[3] - r[1]) * ch,
    ];
}

var lastPlan = null;

function drawOverlay() {
    var img = $("mapimg"), cv = $("mapcanvas");
    if (img.style.display === "none") { cv.width = 0; return; }
    cv.width = img.clientWidth; cv.height = img.clientHeight;
    var ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, cv.width, cv.height);
    var bb = bboxFromUI();
    if (bb) {
        var a = toPx(bb[0], bb[3], cv.width, cv.height);
        var b = toPx(bb[2], bb[1], cv.width, cv.height);
        ctx.strokeStyle = "rgba(255,120,40,0.9)";
        ctx.lineWidth = 2;
        ctx.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
    }
    if (lastPlan && lastPlan.passes) {
        ctx.strokeStyle = "rgba(60,110,165,0.8)";
        ctx.lineWidth = 1;
        lastPlan.passes.forEach(function (p) {
            var pts = p.points;
            var s = toPx(pts[0].x, pts[0].y, cv.width, cv.height);
            var e = toPx(pts[pts.length - 1].x, pts[pts.length - 1].y, cv.width, cv.height);
            ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(e[0], e[1]); ctx.stroke();
            ctx.fillStyle = "rgba(60,110,165,0.9)";
            ctx.beginPath(); ctx.arc(s[0], s[1], 2.5, 0, 7); ctx.fill();
        });
    }
}
window.addEventListener("resize", drawOverlay);

// ---------------------------------------------------------------- bbox

function bboxFromUI() {
    var v = ["bb-x0", "bb-y0", "bb-x1", "bb-y1"].map(function (id) {
        return parseFloat($(id).value);
    });
    if (v.some(isNaN) || v[0] >= v[2] || v[1] >= v[3]) { return null; }
    return v;
}

function bboxToUI(bb) {
    ["bb-x0", "bb-y0", "bb-x1", "bb-y1"].forEach(function (id, i) {
        $(id).value = bb[i].toFixed(2);
    });
    drawOverlay();
}

["bb-x0", "bb-y0", "bb-x1", "bb-y1"].forEach(function (id) {
    $(id).onchange = drawOverlay;
});

// ---------------------------------------------------------------- actions

function startOp(path, body, label) {
    api("POST", path, body || {}).then(function () {
        $("op-status").textContent = label + " started…";
        $("op-status").className = "statusline";
    }).catch(function (e) { fabmo.notify("error", e.message); });
}

$("btn-reference").onclick = function () {
    startOp("/reference", {}, "Reference capture");
};
$("btn-locate").onclick = function () { startOp("/locate", {}, "Part search"); };
$("btn-scan").onclick = function () {
    var bb = bboxFromUI();
    if (!bb) { return fabmo.notify("warning", "Set a valid bounding box first (Find Part or type one in)."); }
    api("POST", "/settings", settingsFromUI()).then(function (s) {
        settings = s;
        startOp("/scan", { bbox_in: bb }, "Scan");
    });
};
$("btn-dryrun").onclick = function () {
    var bb = bboxFromUI();
    if (!bb) { return fabmo.notify("warning", "Set a valid bounding box first."); }
    api("POST", "/settings", settingsFromUI()).then(function (s) {
        settings = s;
        return api("POST", "/scan", { bbox_in: bb, dry_run: true });
    }).then(function (p) {
        lastPlan = p;
        $("plansummary").textContent =
            "Plan: " + p.n_passes + " passes, " + p.n_frames + " frames, " +
            "pass Z " + p.z_pass_in + "\" (safe Z " + p.safe_z_in + "\"), headings " +
            p.passes.map(function (x) { return x.heading_deg; })
                .filter(function (v, i, a) { return a.indexOf(v) === i; }).join("/") + "°";
        drawOverlay();
    }).catch(function (e) { fabmo.notify("error", e.message); });
};
$("btn-abort").onclick = function () { api("POST", "/abort"); };
$("btn-confirm").onclick = function () { api("POST", "/confirm"); };

// ---------------------------------------------------------------- sweep

var SEC_PER_STOP = 1.7;   // single-job sweep, 0.8 s + 0.6 s dwells (measured 1.8 s at 0.9 + 0.7)

var panInfo = { manual: false, heading: 0, index_deg: 45 };   // from /status

$("sw-headat").onchange = function () {
    var v = parseFloat($("sw-headat").value);
    if (isNaN(v)) { return; }
    api("POST", "/settings", { pan_heading_deg: v }).then(function (s) {
        settings = s;
        panInfo.heading = v;
        sweepEstimate();
    });
};

function parseHeadings() {
    var v = $("sw-headings").value.split(/[ ,;]+/).filter(function (x) { return x !== ""; })
        .map(parseFloat);
    return v.length ? v : [0];
}

function isMulti(hs) {
    return hs.length > 1 || hs.some(function (h) { return Math.abs(h) > 0.05; });
}

function sweepParams() {
    var hs = parseHeadings();
    var p = {
        axis: $("sw-axis").value,
        start: parseFloat($("sw-start").value),
        end: parseFloat($("sw-end").value),
        step: parseFloat($("sw-step").value),
        rows: parseInt($("sw-rows").value, 10) || 1,
        row_spacing: parseFloat($("sw-rowsp").value) || 0,
        row_start: parseFloat($("sw-row0").value) || 0,
    };
    p.mode = $("sw-mode").value;
    if (p.mode === "continuous") {
        p.speed = parseFloat($("sw-speed").value);
        p.two_pass = $("sw-twopass").checked;
        p.detail = $("sw-detail").value;
        if ($("sw-texture").value) { p.texture = true; p.texture_quality = $("sw-texture").value; }
        if ($("sw-cross").value) {
            p.cross = true;
            p.cross_heading = 90;
            p.cross_headings = $("sw-cross").value === "4" ? [90, 180, -90] : [90];
        }
    }
    if (isMulti(hs)) {
        p.mode = "stops";                 // multi-heading scans are stop-and-go
        delete p.speed;
        delete p.two_pass;
        delete p.detail;
        delete p.texture;
        delete p.texture_quality;
        delete p.cross;
        delete p.cross_heading;
        p.headings = hs;
        p.length = parseFloat($("sw-length").value);
        p.rows = 1;
    }
    var name = $("sw-name").value.trim();
    if (name) { p.session = name; }
    return p;
}

function sweepEstimate() {
    var p = sweepParams();
    var multi = !!p.headings;
    Array.prototype.forEach.call(document.querySelectorAll(".single-only"), function (el) {
        el.style.display = multi ? "none" : "";
    });
    Array.prototype.forEach.call(document.querySelectorAll(".multi-only"), function (el) {
        el.style.display = multi ? "" : "none";
    });
    var cont = !multi && p.mode === "continuous";
    Array.prototype.forEach.call(document.querySelectorAll(".cont-only"), function (el) {
        el.style.display = cont ? "" : "none";
    });
    if (cont) {
        if ([p.start, p.end].some(isNaN) || p.end <= p.start || !(p.speed > 0 && p.speed <= 2)) {
            $("sw-estimate").textContent = "Set From < To and a speed up to 2 in/s.";
            return null;
        }
        if (p.rows < 1 || p.rows > 20 || (p.rows > 1 && p.row_spacing <= 0)) {
            $("sw-estimate").textContent = "Rows: 1 to 20, with a row spacing above 0.";
            return null;
        }
        var A = p.axis.toUpperCase(), sg = function (v) { return (v >= 0 ? "+" : "") + v; };
        var OA = p.axis === "y" ? "X" : "Y";
        var tmove = (((p.end - p.start + 0.6) / p.speed + 3) * (p.two_pass ? 2 : 1) + 4) * p.rows;
        var lstep = p.detail === "standard" ? 0.04 : 0.01;  // processed lines: 0.04 in default
        var nfr = (p.end - p.start) / lstep * p.rows *
            (p.detail === "best" ? Math.max(1, 0.01 * 62 / p.speed) : 1);  // every frame is read
        var tproc = nfr * (p.two_pass ? 0.12 : 0.06) + 8;
        var rowtxt = "";
        if (p.cross) {
            // every direction covers the same area (continuous.cross_layout)
            var nd = p.cross_headings.length + 1, sp = p.row_spacing;
            var len = p.end - p.start, wid = p.rows > 1 && sp > 0 ? p.rows * sp : len;
            var nx = p.rows > 1 && sp > 0 ? Math.max(1, Math.ceil(len / sp - 1e-6)) : 1;
            var inY = len * p.rows, inX = wid * nx;                 // inches of sweep per direction
            var swY = nd === 4 ? 2 : 1, swX = nd === 4 ? 2 : 1;
            var laser = ((len + 0.6) / p.speed + 7) * p.rows * swY + ((wid + 0.6) / p.speed + 7) * nx * swX;
            if (p.two_pass) { laser *= 2; }
            var hi = p.texture_quality === "high";
            var photo = !p.texture ? 0 :
                ((len + 0.6) / (hi ? 0.06 : 0.2) + 8) * p.rows +                    // first direction
                ((len + 0.6) / 0.2 + 8) * p.rows * (swY - 1) + ((wid + 0.6) / 0.2 + 8) * nx * swX;
            var gb = !p.texture ? 0 : inY * (hi ? 0.17 : 0.045) + (inY * (swY - 1) + inX * swX) * 0.045;
            $("sw-estimate").textContent = "Scan from " + nd + " directions" +
                (p.two_pass ? " (laser-off pass too)" : "") + ": " + p.rows + " row" +
                (p.rows > 1 ? "s" : "") + " along Y from " + sg(p.start) + " to " + sg(p.end) +
                " in" + (p.rows > 1 ? " (" + sp + " in apart, first at X " + sg(p.row_start) + ")" : "") +
                ". Then a prompt to turn the camera head to +90° (clockwise from above) and the same area is swept as " +
                nx + " row" + (nx > 1 ? "s" : "") + " of " + (+wid.toFixed(2)) + " in along X" +
                (nd === 4 ? "; then the same again at 180° (along Y) and -90° (along X)" : "") +
                ". ~" + Math.round((laser + photo) / 60) + " min of motion" +
                (p.texture ? " (" + Math.round(photo / 60) + " min of it photo passes" +
                    (hi ? ", 4K in the first direction only" : "") + "; ~" + (+gb.toFixed(1)) + " GB of photos)" : "") +
                " + processing, plus your turns of the head. Axis is not used. " +
                "Needs about 3 in of extra travel around the area; the scan checks before it moves.";
            return p;
        }
        if (p.rows > 1) {
            var lastRow = p.row_start + (p.rows - 1) * p.row_spacing;
            rowtxt = " " + p.rows + " rows at " + OA + " " + sg(p.row_start) + " … " +
                sg(+lastRow.toFixed(3)) + " in.";
        } else if (p.row_start) {
            rowtxt = " Row at " + OA + " " + sg(p.row_start) + " in.";
        }
        var thigh = p.texture_quality === "high";          // 4K photo pass at 0.06 in/s
        var ttex = p.texture ? ((p.end - p.start + 0.6) / (thigh ? 0.06 : 0.2) + 8) * p.rows : 0;
        $("sw-estimate").textContent = "Continuous" +
            (p.two_pass ? ", two passes (laser off, then on): head moves " : ": laser on, head moves ") + A + " from " + sg(p.start) +
            " to " + sg(p.end) + " in at " + p.speed + " in/s, relative to the current position." +
            rowtxt + (p.texture ? " A photo pass with the laser off is made first (~" + Math.round(ttex) +
                " s" + (thigh ? ", 4K, ~" + Math.round((p.end - p.start) * p.rows * 0.17 * 10) / 10 + " GB of photos" : "") +
                "); the preview is painted with it." : "") +
            " ~" + Math.round(tmove) + " s of motion + ~" + Math.round(tproc + (p.texture ? (thigh ? 150 : 70) : 0)) +
            " s processing. Head returns to its start; laser is switched off at the end.";
        return p;
    }
    if (multi) {
        var hs = p.headings;
        if (panInfo.manual) {
            var ix = panInfo.index_deg || 45;
            if (hs.some(isNaN) || hs.some(function (h) {
                return Math.abs(h) > 180 || Math.abs(h / ix - Math.round(h / ix)) > 1e-6;
            })) {
                $("sw-estimate").textContent = "Headings must be multiples of " + ix +
                    "° within ±180° (the head's detents).";
                return null;
            }
        } else if (hs.some(isNaN) || hs.some(function (h) { return Math.abs(h) > 95; })) {
            $("sw-estimate").textContent = "Headings must be numbers within ±95°.";
            return null;
        }
        if (!(p.length > 0) || !(p.step > 0)) {
            $("sw-estimate").textContent = "Set a positive length and step (inches).";
            return null;
        }
        var nm = (Math.round(p.length / p.step) + 1) * hs.length;
        var tm = nm * SEC_PER_STOP + hs.length * 6;
        if (panInfo.manual) {
            var turns = hs.filter(function (h) { return Math.abs(h - panInfo.heading) > 0.01; }).length;
            $("sw-estimate").textContent = "Multi-heading scan at " +
                hs.slice().sort(function (a, b) { return a - b; }).join("°, ") + "°: at each heading the " +
                "head sweeps " + p.length + " in across the spot where the laser line is now, " +
                "moving diagonally as needed: " + nm + " stops, ~" + (tm / 60).toFixed(1) +
                " min of motion, relative to the current position. The machine stops " + turns +
                " time" + (turns === 1 ? "" : "s") + " and asks you to turn the head by hand " +
                "(it is at " + panInfo.heading + "° now), then goes on when you press Done. " +
                "Head returns to its start X/Y; laser is switched off at the end.";
            return p;
        }
        $("sw-estimate").textContent = "Multi-heading scan at B " +
            hs.slice().sort(function (a, b) { return a - b; }).join("°, ") + "°: at each heading the " +
            "head sweeps " + p.length + " in across the spot where the laser line is now, " +
            "turning B and moving diagonally as needed: " + nm + " stops, ~" +
            (tm / 60).toFixed(1) + " min, relative to the current position. Head returns to " +
            "its start and B 0; laser is switched off at the end.";
        return p;
    }
    if ([p.start, p.end, p.step].some(isNaN) || p.step <= 0 || p.end <= p.start) {
        $("sw-estimate").textContent = "Set From < To and a positive step (inches).";
        return null;
    }
    if (p.rows < 1 || p.rows > 20 || (p.rows > 1 && p.row_spacing <= 0)) {
        $("sw-estimate").textContent = "Rows 1–20, with a positive row spacing for more than one.";
        return null;
    }
    var n = (Math.round((p.end - p.start) / p.step) + 1) * p.rows;
    var t = n * SEC_PER_STOP + (p.rows - 1) * 4;
    var A = p.axis.toUpperCase(), O = p.axis === "y" ? "X" : "Y";
    var sg = function (v) { return (v >= 0 ? "+" : "") + v; };
    var txt = "Moves " + A + " from " + sg(p.start) + " to " + sg(p.end) + " in";
    if (p.rows > 1) {
        var last = p.row_start + (p.rows - 1) * p.row_spacing;
        txt += ", " + p.rows + " rows at " + O + " " + sg(p.row_start) + " … " + sg(+last.toFixed(3)) +
            " in";
    } else if (p.row_start) {
        txt += " at " + O + " " + sg(p.row_start) + " in";
    }
    $("sw-estimate").textContent = txt + ", relative to the current position: " + n +
        " stops, ~" + (t < 90 ? Math.round(t) + " s" : (t / 60).toFixed(1) + " min") +
        ". Head returns to its start; laser is switched off at the end.";
    return p;
}
["sw-axis", "sw-start", "sw-end", "sw-step", "sw-cross", "sw-detail", "sw-texture", "sw-rows", "sw-rowsp", "sw-row0",
    "sw-headings", "sw-length", "sw-mode", "sw-speed", "sw-twopass"].forEach(function (id) {
    $(id).oninput = sweepEstimate;
    $(id).onchange = sweepEstimate;
});
sweepEstimate();

// Inline confirmation: window.confirm() is silently ignored (returns false)
// inside the dashboard's sandboxed app iframe.
var pendingSweep = null;

function hideSweepConfirm() {
    pendingSweep = null;
    $("sw-confirm").style.display = "none";
}

$("btn-sweep").onclick = function () {
    var p = sweepEstimate();
    if (!p) { return; }
    var n = Math.round((p.end - p.start) / p.step) + 1;
    pendingSweep = p;
    $("sw-confirm-msg").textContent = "Start this " + (p.mode === "continuous" ? "continuous " : "") +
        (p.headings ? "multi-heading " :
        (p.rows > 1 ? p.rows + "-row " : "")) +
        "sweep? " + $("sw-estimate").textContent.split(", relative")[0] +
        ", relative to where the head is now. " +
        "Make sure the head clears the part over the whole area and keep hands clear.";
    $("sw-confirm").style.display = "block";
};
$("sw-confirm-go").onclick = function () {
    var p = pendingSweep;
    hideSweepConfirm();
    if (p) { startOp("/sweep", p, "Sweep"); }
};
$("sw-confirm-cancel").onclick = hideSweepConfirm;
["sw-axis", "sw-start", "sw-end", "sw-step", "sw-name", "sw-rows", "sw-rowsp", "sw-row0",
    "sw-headings", "sw-length", "sw-mode", "sw-speed", "sw-twopass"].forEach(function (id) {
    $(id).addEventListener("input", hideSweepConfirm);   // parameters changed: re-confirm
});

// ---------------------------------------------------------------- sessions

var sessions = [];
var selected = null;

function fmt(v, d) { return (v === undefined || v === null) ? "–" : v.toFixed(d); }

function sessionMeta(s) {
    var bits = [];
    if (s.created) { bits.push(s.created.replace(/:\d\d$/, "")); }
    var st = s.stats;
    if (st) {
        bits.push(Math.round(st.n_points / 1000) + "k pts");
        if (st.detail && st.detail !== "standard") { bits.push(st.detail); }
        if (st.smooth === "strong") { bits.push("stronger smoothing"); }
        if (st.too_large_for) { bits.push("too large for " + st.too_large_for + " here"); }
        if (st.top) { bits.push("top " + fmt(st.top.height_mm, 2) + " mm"); }
    } else if (s.kind === "sweep") {
        bits.push(s.complete === false ? "incomplete" : "not processed");
    } else {
        bits.push((s.kind || "scan") + ", " + (s.frames || 0) + " frames");
    }
    return bits.join(" · ");
}

function renderSessions() {
    var box = $("sessions");
    box.innerHTML = "";
    if (!sessions.length) {
        box.innerHTML = '<div class="hint">No scans yet.</div>';
        return;
    }
    sessions.forEach(function (s) {
        var row = document.createElement("div");
        row.className = "srow" + (selected === s.session ? " sel" : "");
        var art = BASE + "/artifact/scans/" + encodeURIComponent(s.session) + "/";
        row.innerHTML = '<div class="nm"></div><div class="meta"></div>' +
            '<div class="acts">' +
            (s.stats ? '<a href="' + BASE + "/export/stl?session=" + encodeURIComponent(s.session) +
                '" download title="Closed solid of the part (mm), base 2 mm below the table">STL</a>' +
                '<a href="' + BASE + "/export/stl?crop=all&session=" + encodeURIComponent(s.session) +
                '" download title="Closed solid of the whole scanned area">STL (all)</a>' +
                '<a href="' + art + 'cloud.ply" download title="Raw point cloud (mm)">PLY</a>' : "") +
            (s.kind === "sweep" || s.stats ?
                '<button class="small" data-act="process">Re-process</button>' : "") +
            ((s.kind === "continuous" || s.kind === "cross") && s.stats ?
                '<select class="small" data-act="detail" title="Process this scan again from its ' +
                'stored frames at another detail. Standard: a line about every millimetre, 1 mm ' +
                'surface. Fine: a line every 0.25 mm, 0.25 mm surface. Best: as Fine, with the ' +
                'frames in between averaged in and the surface smoothed (edges kept). No machine ' +
                'motion; Fine and Best take several minutes and make large files.">' +
                ["standard", "fine", "best"].map(function (dv) {
                    return '<option value="' + dv + '"' +
                        ((s.stats.detail || "standard") === dv ? " selected" : "") + '>' +
                        dv.charAt(0).toUpperCase() + dv.slice(1) + '</option>';
                }).join("") + '</select>' : "") +
            (s.stats && s.stats.texture && !s.stats.texture.error ?
                '<a href="' + BASE + "/export/obj?session=" + encodeURIComponent(s.session) +
                '" download title="Textured mesh (mm): model.obj, model.mtl and texture.jpg in one zip">OBJ</a>' +
                '<a href="' + art + 'texture.jpg" target="_blank" title="Overhead photo-mosaic of the part (' +
                s.stats.texture.texel_mm + ' mm per pixel)">Photo</a>' : "") +
            (s.kind === "continuous" && s.stats ?
                '<button class="small" data-act="texture" title="Sweep the scan again with the laser ' +
                'off, as a photo pass, and map the colours onto the surface (textured OBJ, overhead ' +
                'photo). The part must not have moved since the scan. The machine moves.">' +
                (s.stats.texture ? "Redo texture" : "Add texture") + '</button>' : "") +
            ((s.kind === "sweep" || s.kind === "continuous") && s.stats && !s.stats.registration ?
                '<button class="small" data-act="fillgaps" title="Sweep again what the scan is ' +
                'missing and merge it in: first any stretches the camera gave no frames for ' +
                '(camera drop-out, continuous scans), otherwise the positions where the part ' +
                'has holes (stop-and-go). The machine moves.">' +
                'Fill gaps</button>' : "") +
            "</div>";
        row.querySelector(".nm").textContent = s.session;
        row.querySelector(".meta").textContent = sessionMeta(s);
        var dsel = row.querySelector('select[data-act="detail"]');
        if (dsel) {
            dsel.onclick = function (e) { e.stopPropagation(); };
            dsel.onchange = function (e) {
                e.stopPropagation();
                startOp("/process", { session: s.session, detail: dsel.value },
                    "Re-processing " + s.session + " at " + dsel.value + " detail");
            };
        }
        row.onclick = function (e) {
            if (e.target.tagName === "A" || e.target.tagName === "SELECT" ||
                e.target.tagName === "OPTION") { return; }
            if (e.target.dataset && e.target.dataset.act === "process") {
                e.stopPropagation();
                var pb = { session: s.session };
                if (e.target.dataset.detail) { pb.detail = e.target.dataset.detail; }
                startOp("/process", pb, "Re-processing " + s.session +
                    (pb.detail ? " at " + pb.detail + " detail" : ""));
                return;
            }
            if (e.target.dataset && e.target.dataset.act === "texture") {
                e.stopPropagation();
                var tb = e.target, tlabel = tb.textContent;
                if (tb.dataset.armed !== "1") {       // two-step, as for Fill gaps
                    tb.dataset.armed = "1";
                    tb.textContent = "Machine will move — confirm";
                    tb.className = "small danger";
                    setTimeout(function () {
                        tb.dataset.armed = "";
                        tb.textContent = tlabel;
                        tb.className = "small";
                    }, 6000);
                    return;
                }
                startOp("/texture", { session: s.session, texture_quality: $("sw-texture").value || "standard" },
                    "Photo pass for " + s.session + ($("sw-texture").value === "high" ? " (high detail, 4K)" : ""));
                return;
            }
            if (e.target.dataset && e.target.dataset.act === "fillgaps") {
                e.stopPropagation();
                var btn = e.target;
                if (btn.dataset.armed !== "1") {      // two-step: confirm() is blocked in the dashboard
                    btn.dataset.armed = "1";
                    btn.textContent = "Machine will move — confirm";
                    btn.className = "small danger";
                    setTimeout(function () {
                        btn.dataset.armed = "";
                        btn.textContent = "Fill gaps";
                        btn.className = "small";
                    }, 6000);
                    return;
                }
                startOp("/fillgaps", { session: s.session }, "Filling gaps in " + s.session);
                return;
            }
            selectSession(s);
        };
        box.appendChild(row);
    });
}

function refreshSessions(thenSelect) {
    return api("GET", "/sessions").then(function (list) {
        sessions = list;
        renderSessions();
        if (thenSelect) {
            var s = list.filter(function (x) { return x.session === thenSelect; })[0];
            if (s) { selectSession(s); }
        } else if (!selected) {
            var first = list.filter(function (x) {
                return QS.session ? x.session === QS.session : x.stats;
            })[0];
            if (first) { selectSession(first); }
        }
    }).catch(function () {
        $("sessions").innerHTML = '<div class="hint">Daemon unreachable.</div>';
    });
}

// ---------------------------------------------------------------- viewer

var viewer = null;
// optional deep link: ?session=<name>&mode=points|surface&view=iso|top|front|side
var QS = {};
location.search.replace(/^\?/, "").split("&").forEach(function (kv) {
    var p = kv.split("=");
    if (p[0]) { QS[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || ""); }
});

function getBin(url) {
    return fetch(url).then(function (r) {
        if (!r.ok) { throw new Error("HTTP " + r.status + " for " + url); }
        return r.arrayBuffer();
    }).then(function (b) { return new Float32Array(b); });
}

// ---------------------------------------------------------------- cut a copy

var copySession = null;

function copyText(c) {
    return "Blank " + c.blank_in.x.toFixed(2) + " × " + c.blank_in.y.toFixed(2) + " in, at least " +
        c.blank_in.z_min.toFixed(2) + " in thick · " + c.passes + " lines, " +
        c.length_in.toFixed(0) + " in of cutting, ~" + Math.round(c.minutes) + " min · " +
        c.surface.filled_pct.toFixed(1) + "% of the area had no scan data and was filled in" +
        (c.flattened_pct > 0.05 ? " · " + c.flattened_pct.toFixed(0) + "% cut flat at max depth" : "");
}

function showCopy(s) {
    copySession = s && s.stats ? s.session : null;
    $("cp-for").textContent = copySession ? "Scan: " + copySession : "Select a processed scan above.";
    $("cp-go").disabled = !copySession;
    var c = s && s.copy;
    $("cp-result").textContent = c ? copyText(c) + " (made " + c.created + ")" : "";
    $("cp-dl").style.display = c ? "" : "none";
    $("cp-queue").style.display = c && !STANDALONE ? "" : "none";
    if (c) { $("cp-dl").href = BASE + "/copy/file?session=" + encodeURIComponent(s.session); }
}

// The cut file's tool-tip path, drawn over the scan in the 3D viewer.
// The viewer shows at most this many points of a scan (the daemon thins the
// cloud evenly); the surface, the downloads and the numbers are not affected.
var VIEW_MAX_POINTS = 3000000;

function loadToolpath(s) {
    var c = s && s.copy;
    $("v-path-wrap").style.display = c ? "" : "none";
    if (!viewer) { return; }
    if (!c) { viewer.setToolpath(null); return; }
    getBin(BASE + "/artifact/scans/" + encodeURIComponent(s.session) + "/copy_path.bin?t=" +
        encodeURIComponent(c.created || "")).then(function (pts) {
        if (selected !== s.session || !viewer) { return; }
        viewer.setToolpath(pts);
        viewer.showToolpath($("v-path").className === "on");
    }).catch(function () { $("v-path-wrap").style.display = "none"; });
}

$("v-path").onclick = function () {
    var on = $("v-path").className !== "on";
    $("v-path").className = on ? "on" : "";
    if (viewer) { viewer.showToolpath(on); }
};

$("cp-go").onclick = function () {
    if (!copySession) { return; }
    var session = copySession, num = function (id) { return parseFloat($(id).value); };
    $("cp-go").disabled = true;
    $("cp-result").textContent = "Generating…";
    api("POST", "/copy", { session: session, params: {
        bit_diameter: num("cp-bit"), stepover_pct: num("cp-stepover"), max_depth: num("cp-depth"),
        roughing_depth: num("cp-rough"), feed_rate: num("cp-feed"), plunge_rate: num("cp-plunge"),
        safe_z: num("cp-safez"), spindle_speed: num("cp-rpm"), margin: num("cp-margin"),
        scale: num("cp-scale") } }).then(function (c) {
        sessions.forEach(function (s) { if (s.session === session) { s.copy = c; } });
        if (copySession === session) { showCopy({ session: session, stats: true, copy: c }); }
        if (selected === session) { loadToolpath({ session: session, copy: c }); }
    }).catch(function (e) {
        $("cp-result").textContent = "Could not generate: " + e.message;
    }).then(function () { $("cp-go").disabled = !copySession; });
};

$("cp-queue").onclick = function () {
    if (!copySession) { return; }
    var session = copySession;
    fetch(BASE + "/copy/file?session=" + encodeURIComponent(session)).then(function (r) {
        if (!r.ok) { throw new Error("no cut file"); }
        return r.text();
    }).then(function (text) {
        fabmo.submitJob({ file: text, filename: session + "_copy.sbp", name: "Copy of " + session,
            description: "Ball-nose raster copy of scan " + session }, { stayHere: true },
            function (err) {
                if (err) { fabmo.notify("error", "Could not add the job: " + (err.message || err)); }
                else { fabmo.notify("success", "Added to the job queue (not started)"); }
            });
    }).catch(function (e) { fabmo.notify("error", e.message); });
};

function selectSession(s) {
    selected = s.session;
    renderSessions();
    showCopy(s);
    if (!s.stats) {
        $("v-path-wrap").style.display = "none";
        $("v-empty").textContent = s.kind === "sweep" ?
            "This scan hasn't been processed — use Re-process." :
            "No 3D data for this session (orbit scans aren't triangulated yet).";
        $("v-empty").style.display = "flex";
        return;
    }
    $("v-empty").textContent = "Loading " + s.session + "…";
    $("v-empty").style.display = "flex";
    var art = BASE + "/artifact/scans/" + encodeURIComponent(s.session) + "/";
    var bust = "?t=" + encodeURIComponent(s.stats.processed || "");
    Promise.all([
        getBin(art + "points.bin" + bust + "&max=" + VIEW_MAX_POINTS),
        s.stats.surface ? getBin(art + "surface.bin" + bust) : Promise.resolve(null),
    ]).then(function (res) {
        if (selected !== s.session) { return; }
        if (!viewer) {
            viewer = new ScanViewer($("viewer"), { onPick: showPicks });
        }
        if (QS.mode && !viewer.data) {
            var mb = $("v-mode").querySelector('[data-mode="' + QS.mode + '"]');
            if (mb) { mb.onclick(); }
        }
        var tx = s.stats.texture;
        viewer.load({ points: res[0], surface: res[1], meta: s.stats,
            texture: tx && !tx.error ? { url: art + "texture.jpg" + bust, info: tx,
                walls: tx.walls ? { jpg: art + "walls.jpg" + bust, bin: art + "walls.bin" + bust,
                    step: tx.walls.step || 1 }
                    : null } : null });
        $("v-color").style.display = viewer.hasPhoto() ? "" : "none";
        loadToolpath(s);
        if (QS.view) { viewer.view(QS.view); QS.view = null; }
        $("v-empty").style.display = "none";
        $("v-title").textContent = s.session;
        showInfo(s);
        showLegend();
    }).catch(function (e) {
        $("v-empty").textContent = "Couldn't load scan: " + e.message;
    });
}

function showInfo(s) {
    var st = s.stats, t = st.top, lines = [];
    lines.push("<b>" + st.n_points.toLocaleString() + "</b> points from " + st.n_shots +
        " shots · table rms " + fmt(st.table.rms_mm, 2) + " mm");
    if (t) {
        var ex = t.extent_mm, dx = ex.x[1] - ex.x[0], dy = ex.y[1] - ex.y[0];
        lines.push("Top <b>" + fmt(t.height_mm, 2) + " mm</b> (" + fmt(t.height_mm / 25.4, 3) +
            " in) · flat to " + fmt(t.rms_mm, 2) + " mm rms");
        lines.push("Top extent " + fmt(dx, 1) + " × " + fmt(dy, 1) + " mm (" +
            fmt(dx / 25.4, 2) + " × " + fmt(dy / 25.4, 2) + " in, along X × Y)");
    }
    if (st.registration) {
        lines.push(st.registration.map(function (h) {
            if (h.reference) { return "B" + Math.round(h.b) + "° ref"; }
            if (!h.aligned) { return "B" + Math.round(h.b) + "° not aligned"; }
            return "B" + Math.round(h.b) + "° aligned " + fmt(h.rms_before, 1) + "→" +
                fmt(h.rms_after, 2) + " mm";
        }).join(" · "));
    }
    $("v-info").innerHTML = lines.join("<br>");
    $("v-info").style.display = "block";
}

function showLegend() {
    if (viewer.hasPhoto() && viewer.colorMode === "photo") {    // colours are the photo's
        $("v-legend").style.display = "none";
        return;
    }
    var l = viewer.legend();
    $("v-legend-bar").style.background = l.gradient;
    $("v-legend-min").textContent = l.min.toFixed(1) + " mm";
    $("v-legend-max").textContent = l.max.toFixed(1) + " mm";
    $("v-legend").style.display = "block";
}

function showPicks(picks) {
    var el = $("v-pick");
    if (!picks.length) { el.style.display = "none"; return; }
    var f = function (p) {
        return "X " + p.x.toFixed(1) + "  Y " + p.y.toFixed(1) + "  <b>Z " + p.z.toFixed(2) + "</b>";
    };
    var html = "A: " + f(picks[0]);
    if (picks.length === 2) {
        var a = picks[0], b = picks[1];
        var d = a.distanceTo(b), dz = b.z - a.z;
        var dxy = Math.hypot(b.x - a.x, b.y - a.y);
        html += "<br>B: " + f(b) + "<br>distance <b>" + d.toFixed(2) + " mm</b> (" +
            (d / 25.4).toFixed(3) + " in)<br>ΔXY " + dxy.toFixed(2) + " mm · ΔZ " +
            dz.toFixed(2) + " mm";
    }
    html += '<br><button class="small" id="v-pick-clear">clear</button>';
    el.innerHTML = html;
    el.style.display = "block";
    el.style.pointerEvents = "auto";
    $("v-pick-clear").onclick = function () { viewer.clearPicks(); };
}

// ---------------------------------------------------------------- live sweep

var live = { session: null, from: 0, busy: false };

function pollLive(st) {
    var L = st.live;
    if (!(st.state === "busy" && st.op === "sweep" && L && L.session)) { return; }
    if (live.busy) { return; }                     // previous fetch still running
    if (L.session !== live.session) {              // a new sweep started
        live = { session: L.session, from: 0, busy: false };
        if (!viewer) { viewer = new ScanViewer($("viewer"), { onPick: showPicks }); }
        viewer.startLive(Math.max(50000, L.total * 4000));
        selected = null;
        renderSessions();
        $("v-empty").style.display = "none";
        $("v-title").textContent = L.session + " (scanning…)";
        $("v-legend").style.display = "none";
    }
    if (L.shots_done <= live.from) { return; }
    live.busy = true;
    fetch(BASE + "/live/points?from=" + live.from).then(function (r) {
        if (!r.ok) { throw new Error("HTTP " + r.status); }
        var done = parseInt(r.headers.get("X-Shots-Done"), 10);
        var npts = parseInt(r.headers.get("X-Points"), 10);
        var rgb = r.headers.get("X-Rgb") === "1";
        return r.arrayBuffer().then(function (b) {
            // with a photo pass made first: xyz floats, then one RGB byte triple per point
            if (rgb && !isNaN(npts) && b.byteLength >= npts * 15) {
                return [new Float32Array(b, 0, npts * 3), done, new Uint8Array(b, npts * 12, npts * 3)];
            }
            return [new Float32Array(b, 0, Math.floor(b.byteLength / 12) * 3), done, null];
        });
    }).then(function (res) {
        if (live.session !== L.session || !viewer || !viewer.live) { return; }
        viewer.appendLive(res[0], res[2]);
        if (!isNaN(res[1])) { live.from = res[1]; }
        $("v-info").innerHTML = "<b>Scanning</b> · " + live.from + " / " + L.total +
            " lines · " + viewer.live.n.toLocaleString() + " points<br>" +
            (res[2] ? "painted from the photo pass · " : "") +
            "heights provisional until the scan finishes";
        $("v-info").style.display = "block";
        if (viewer.live.painted) { $("v-legend").style.display = "none"; } else { showLegend(); }
    }).catch(function () { /* next poll retries */ }).then(function () {
        live.busy = false;
    });
}

Array.prototype.forEach.call($("v-color").querySelectorAll("button"), function (b) {
    b.onclick = function () {
        Array.prototype.forEach.call($("v-color").querySelectorAll("button"), function (x) {
            x.className = x === b ? "on" : "";
        });
        if (viewer) {
            viewer.setColorMode(b.dataset.color);
            showLegend();
        }
    };
});
Array.prototype.forEach.call($("v-mode").querySelectorAll("button"), function (b) {
    b.onclick = function () {
        Array.prototype.forEach.call($("v-mode").querySelectorAll("button"), function (x) {
            x.className = x === b ? "on" : "";
        });
        $("v-psize-wrap").style.display = b.dataset.mode === "points" ? "" : "none";
        if (viewer) { viewer.setMode(b.dataset.mode); }
    };
});
Array.prototype.forEach.call($("v-views").querySelectorAll("button"), function (b) {
    b.onclick = function () { if (viewer) { viewer.view(b.dataset.view); } };
});
$("v-psize").oninput = function () {
    if (viewer) { viewer.setPointSize(parseFloat($("v-psize").value)); }
};

// ---------------------------------------------------------------- polling

function setPill(id, text, cls) {
    var el = $(id);
    el.textContent = text;
    el.className = "pill" + (cls ? " " + cls : "");
}

var prevBusy = false;
var prevOp = null;

function poll() {
    api("GET", "/status").then(function (st) {
        var busy = st.state === "busy";
        setPill("pill-daemon", "daemon: " + (busy ? st.op : "idle"), busy ? "busy" : "ok");
        var m = st.machine || {};
        setPill("pill-machine", "machine: " + m.state,
            m.state === "idle" ? "ok" : m.state === "unreachable" ? "err" : "busy");
        setPill("pill-cal",
            st.have_mount_cal ? "cal: hand-eye" : "cal: nominal mount",
            st.have_mount_cal ? "ok" : "busy");

        ["btn-reference", "btn-locate", "btn-scan", "btn-dryrun", "btn-sweep", "sw-confirm-go"].forEach(function (id) {
            $(id).disabled = busy;
        });
        $("btn-abort").style.display = busy ? "" : "none";

        var pr = st.progress || { done: 0, total: 0 };
        $("progress").style.display = busy && pr.total ? "block" : "none";
        if (pr.total) {
            $("progressbar").style.width = (100 * pr.done / pr.total).toFixed(1) + "%";
        }
        if (busy) {
            $("op-status").textContent = st.phase +
                (pr.total ? "  (" + pr.done + "/" + pr.total + ")" : "");
            $("op-status").className = "statusline";
        } else if (st.error) {
            $("op-status").textContent = "Error: " + st.error;
            $("op-status").className = "statusline err";
        } else if (st.message) {
            $("op-status").textContent = st.message;
            $("op-status").className = "statusline";
        }

        if (st.pan) {
            var changed = st.pan.manual !== panInfo.manual || st.pan.heading !== panInfo.heading;
            panInfo = st.pan;
            Array.prototype.forEach.call(document.querySelectorAll(".manual-only"), function (el) {
                el.style.display = panInfo.manual ? "" : "none";
            });
            if (document.activeElement !== $("sw-headat")) { $("sw-headat").value = panInfo.heading; }
            if (changed) { sweepEstimate(); }
        }

        var cb = $("confirmbar");
        cb.style.display = st.waiting_confirm ? "flex" : "none";
        if (st.waiting_confirm) { $("confirm-msg").textContent = st.waiting_confirm; }

        if (st.last_locate && st.last_locate.found) {
            $("locate-info").textContent = "Part: " +
                st.last_locate.bbox_in.map(function (v) { return v.toFixed(2); }).join(", ") +
                " (in), " + st.last_locate.n_blobs + " blob(s)";
            if (!bboxFromUI()) { bboxToUI(st.last_locate.bbox_in); }
        }

        if (prevBusy && !busy) {   // an operation just finished
            mapShown = null;       // force image reload (cache-bust)
            var done = st.last_sweep && st.last_sweep.session;
            if (done && (prevOp === "sweep" || prevOp === "process" || prevOp === "fillgaps" || prevOp === "texture")) {
                selected = null;   // reload even if it was already shown
                refreshSessions(done);
            } else {
                refreshSessions();
            }
            if (st.last_locate && st.last_locate.found) { bboxToUI(st.last_locate.bbox_in); }
        }
        prevBusy = busy;
        prevOp = busy ? st.op : prevOp;
        pollLive(st);
        refreshMap(st.have_reference, st.last_locate);
    }).catch(function () {
        setPill("pill-daemon", "daemon: unreachable", "err");
        ["btn-reference", "btn-locate", "btn-scan", "btn-dryrun", "btn-sweep", "sw-confirm-go"].forEach(function (id) {
            $(id).disabled = true;
        });
    });
}

api("GET", "/settings").then(function (s) {
    settings = s;
    settingsToUI();
});
refreshSessions();
poll();
setInterval(poll, 1000);
