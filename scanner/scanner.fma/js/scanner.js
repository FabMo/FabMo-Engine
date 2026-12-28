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

// Only the settings this page has a control for; the rest of the daemon's
// settings (data/scanner.json) are left as they are.
var BOOL_KEYS = ["surface_smooth_strong"];
var settings = {};

function settingsToUI() {
    BOOL_KEYS.forEach(function (k) { $("s-" + k).checked = !!settings[k]; });
    $("sw-mount").value = settings.mount === "side" ? "side" : settings.mount === "rotary" ? "rotary" : "table";
    $("sw-view").value = settings.side_view === "y" ? "y" : "x";
    sweepMode();
}

BOOL_KEYS.forEach(function (k) {
    $("s-" + k).onchange = function () {
        var body = {}; body[k] = $("s-" + k).checked;
        api("POST", "/settings", body).then(function (s) { settings = s; });
    };
});

// ---------------------------------------------------------------- actions

function startOp(path, body, label) {
    api("POST", path, body || {}).then(function () {
        $("op-status").textContent = label + " started…";
        $("op-status").className = "statusline";
    }).catch(function (e) { fabmo.notify("error", e.message); });
}

$("btn-abort").onclick = function () { api("POST", "/abort"); };
$("btn-confirm").onclick = function () { api("POST", "/confirm"); };

// ---------------------------------------------------------------- sweep

var panInfo = { manual: false, heading: 0, index_deg: 45 };   // from /status

var MAX_ROW_SPACING = 3;   // inches one row reliably covers across the sweep

// Sweeps are always continuous. The operator puts the laser line on the
// low corner of the area; rows are laid out from the width so that none is
// wider than MAX_ROW_SPACING, the first one half a row in from that corner.
function sweepParams() {
    if ($("sw-mount").value === "rotary") {
        // the part turns on the indexer under a parked head (rotary.py)
        var rp = { mount: "rotary", mode: "rotary",
            stations: parseInt($("sw-rot-n").value, 10), y_step: parseFloat($("sw-rot-step").value),
            dark: $("sw-rot-dark").checked, texture: !!$("sw-texture").value };
        if ($("sw-rot-focus").checked) { rp.focus = true; }
        var rn = $("sw-name").value.trim();
        if (rn) { rp.session = rn; }
        return rp;
    }
    var width = parseFloat($("sw-width").value);
    var rows = width > 0 ? Math.max(1, Math.ceil(width / MAX_ROW_SPACING - 1e-6)) : 1;
    var spacing = width > 0 ? +(width / rows).toFixed(3) : 0;
    var side = $("sw-mount").value === "side";
    var p = {
        mode: "continuous",
        axis: side ? "z" : $("sw-axis").value,
        start: 0,
        end: parseFloat($("sw-dist").value),
        step: 0.1,                        // stop-and-go only; the daemon still expects a number
        width: width,
        rows: rows,
        row_spacing: spacing,
        row_start: +(spacing / 2).toFixed(3),
        speed: parseFloat($("sw-speed").value),
        two_pass: $("sw-twopass").checked,
        dark_pass: $("sw-darkpass").checked,
        detail: $("sw-detail").value,
    };
    if (side) {
        // beside the machine: up in Z, rows step along the axis across the view
        p.mount = "side";
        p.view_axis = $("sw-view").value;
        p.row_axis = p.view_axis === "x" ? "y" : "x";
    } else {
        if ($("sw-texture").value) { p.texture = true; p.texture_quality = $("sw-texture").value; }
        if ($("sw-cross").value) {
            p.cross = true;
            p.cross_heading = 90;
            p.cross_headings = $("sw-cross").value === "4" ? [90, 180, -90] : [90];
        }
    }
    var name = $("sw-name").value.trim();
    if (name) { p.session = name; }
    return p;
}

// The panel follows where the object is: on the table (head looks down,
// sweep along X or Y) or beside the machine (head on its side, sweep up Z).
var sideScanReady = false;     // from /status: can the daemon run a side scan yet
var rotaryReady = false;       // from /status: has the indexer's axis been measured

function sweepSideBlocked() {
    return ($("sw-mount").value === "side" && !sideScanReady) ||
        ($("sw-mount").value === "rotary" && !rotaryReady);
}

function sweepMode() {
    var side = $("sw-mount").value === "side", rot = $("sw-mount").value === "rotary";
    Array.prototype.forEach.call(document.querySelectorAll(".table-only"), function (el) {
        el.style.display = side || rot ? "none" : "";
    });
    Array.prototype.forEach.call(document.querySelectorAll(".side-only"), function (el) {
        el.style.display = side ? "" : "none";
    });
    Array.prototype.forEach.call(document.querySelectorAll(".rotary-only"), function (el) {
        el.style.display = rot ? "" : "none";
    });
    // on the indexer: positions along the part instead of an area, the
    // texture is one more turn, and none of the sweep settings apply
    $("sw-texture-row").style.display = side ? "none" : "";
    $("sw-dist").parentNode.parentNode.style.display = rot ? "none" : "";
    $("sw-detail").parentNode.parentNode.parentNode.style.display = rot ? "none" : "";
    var hi = $("sw-texture").querySelector('option[value="high"]');
    if (hi) { hi.disabled = rot; if (rot && $("sw-texture").value === "high") { $("sw-texture").value = "standard"; } }
    // Directions and Axis share a row with nothing else in side mode
    $("sw-axis").parentNode.style.display = side ? "none" : "";
    $("sw-dist-label").textContent = side ? "Height (in)" : "Length (in)";
    $("sw-sidenote").style.display = $("sw-mount").value === "side" && !sideScanReady ? "" : "none";
    $("sw-rotnote").style.display = rot && !rotaryReady ? "" : "none";
    $("btn-sweep").textContent = rot ? "Start Rotary Scan" : "Start Sweep";
    document.querySelector("#sw-estimate").parentNode.querySelector("h2").textContent = rot ? "Rotary scan" : "Line sweep";
    $("btn-sweep").disabled = $("btn-sweep").disabled || sweepSideBlocked();
    sweepEstimate();
}

["sw-mount", "sw-view"].forEach(function (id) {
    $(id).onchange = function () {
        hideSweepConfirm();
        sweepMode();
        // the mounting position is the machine's, not this browser's: keep it in the daemon
        api("POST", "/settings", { mount: $("sw-mount").value, side_view: $("sw-view").value })
            .then(function (s) { settings = s; }).catch(function () {});
    };
});

function fmtTime(sec) {
    return sec < 90 ? Math.round(sec) + " s" : Math.round(sec / 60) + " min";
}

var sweepPlace = "";       // where to put the head and what gets covered, for the confirmation

// The description lives in the panel's "i" popover; when the numbers are
// not usable the reason is shown in the panel itself, so Start is never
// refused silently.
function sweepEstimate() {
    var p = sweepDescribe();
    $("sw-error").textContent = p ? "" : $("sw-estimate").textContent;
    $("sw-error").style.display = p ? "none" : "";
    askSpace(p);
    return p;
}

// Disk space the scan will need: the daemon works it out from the request
// (space.py), asked again when a setting changes; what is free comes with
// /status, so the line also follows scans being deleted.
var spaceNeed = null, spaceKey = "", spaceTimer = null;

function askSpace(p) {
    var key = p ? JSON.stringify(p) : "";
    if (key === spaceKey) { return; }
    spaceKey = key;
    spaceNeed = null;
    clearTimeout(spaceTimer);
    showSpace();
    if (!p) { return; }
    spaceTimer = setTimeout(function () {
        api("POST", "/sweep/size", p).then(function (r) {
            if (key !== spaceKey) { return; }          // settings changed meanwhile
            spaceNeed = r;
            showSpace();
        }).catch(function () {});                      // an older scand: no line
    }, 300);
}

// "ok" | "tight" (may be stopped before it is finished) | "no" (cannot fit) | "" (not known)
function spaceVerdict() {
    if (!spaceNeed || !spaceNeed.high) { return ""; }
    var left = spaceFree() - spaceNeed.reserve;
    return spaceNeed.low > left ? "no" : spaceNeed.high > left ? "tight" : "ok";
}

function spaceFree() {
    return storageInfo && storageInfo.pi ? storageInfo.pi.free : spaceNeed.free;
}

function sizeText(n) { return n < 1e8 ? Math.ceil(n / 1e6) + " MB" : gb(n); }

function spaceText() {
    var v = spaceVerdict();
    return "Needs about " + sizeText(spaceNeed.low) + " to " + sizeText(spaceNeed.high) + " of disk space, " +
        sizeText(spaceFree()) + " free." +
        (v === "no" ? " Not enough room: delete scans, or scan a smaller area." :
         v === "tight" ? " It may not fit: the scan is stopped when only " + sizeText(spaceNeed.reserve) +
            " is left." : "");
}

// The warning in the Start popup; also called while that is open, as the
// answer to a setting changed just before Start may come after it.
function confirmSpace() {
    var v = spaceVerdict(), low = v === "tight" || v === "no";
    $("sw-confirm-space").textContent = low ? "Low on disk space. " + spaceText() : "";
    $("sw-confirm-space").style.display = low ? "" : "none";
    $("sw-confirm-go").textContent = low ? "Move the machine anyway" : "Move the machine";
}

function showSpace() {
    var v = spaceVerdict(), el = $("sw-space");
    if (pendingSweep) { confirmSpace(); }
    el.style.display = v ? "" : "none";
    if (!v) { return; }
    var text = spaceText(), cls = v === "ok" ? "hint" : v === "tight" ? "calnote" : "statusline err";
    if (el.textContent !== text) { el.textContent = text; }
    if (el.className !== cls) { el.className = cls; }
}

function sweepDescribe() {
    var p = sweepParams();
    if (p.mount === "rotary") {
        if (!(p.stations >= 1 && p.stations <= 8) || !(p.y_step >= 0.5 && p.y_step <= 4)) {
            $("sw-estimate").textContent = "Set 1 to 8 positions, 0.5 to 4 in apart.";
            return null;
        }
        var turns = 1 + (p.dark ? 1 : 0) + (p.texture ? 1 : 0);
        sweepPlace = "Part in the chuck, clear to turn all the way round. Camera head at the quarter turn " +
            "the indexer was measured with, so the laser line lies along the part, and parked so the line " +
            "runs along the top of the part with its middle over the first stretch to scan (nearest Y0). " +
            "The scan covers about " + (+(5 + (p.stations - 1) * p.y_step).toFixed(1)) + " in of the part toward +Y" +
            (p.stations > 1 ? ": " + p.stations + " positions, " + p.y_step + " in apart" : "") + ". ";
        $("sw-estimate").textContent = sweepPlace + (p.focus ? "First the head goes up to the Z limit switch and " +
            "comes down in steps to where it is now, never lower, to find the height at which the part is " +
            "sharp (about 3 min); it stays at that height. " : "") + "At each position the part makes " + turns + " slow turn" +
            (turns > 1 ? "s" : "") + " (laser" + (p.dark ? ", long exposure for dark surfaces" : "") +
            (p.texture ? ", photos with the laser off" : "") + "). About " +
            fmtTime(p.stations * turns * 78 + 20) + " of motion and " +
            fmtTime(p.stations * (150 + (p.dark ? 110 : 0) + (p.texture ? 120 : 0)) + 60) +
            " of processing. The head returns to the first position and the laser is switched off at the end.";
        return p;
    }
    if (!(p.end > 0) || !(p.width > 0) || !(p.speed > 0 && p.speed <= 2)) {
        $("sw-estimate").textContent = "Set a " + (p.mount === "side" ? "height" : "length") +
            " and width above 0 and a speed up to 2 in/s.";
        return null;
    }
    if (p.rows > 20) {
        $("sw-estimate").textContent = "Width can be at most " + 20 * MAX_ROW_SPACING + " in (20 rows).";
        return null;
    }
    var A = p.axis.toUpperCase(), OA = p.axis === "y" ? "X" : "Y";
    var len = p.end, sp = p.row_spacing, hi = p.texture_quality === "high";
    var place = "Place the head so the middle of the laser line is on the corner of the area nearest X0, Y0. " +
        "The scan covers " + len + " in toward +" + A + " and " + p.width + " in toward +" + OA + ": " +
        (p.rows > 1 ? p.rows + " rows, " + sp + " in apart" : "1 row") + ". ";
    if (p.mount === "side") {
        var RA = p.row_axis.toUpperCase();
        place = "Head fitted on its side, facing " + p.view_axis.toUpperCase() +
            "− toward the object. Place it so the middle of the laser line is on the lowest corner of the " +
            "area to scan: lowest Z, and the end nearest " + RA + "0. The scan covers " + len +
            " in upward (+Z) and " + p.width + " in toward +" + RA + ": " +
            (p.rows > 1 ? p.rows + " rows, " + sp + " in apart" : "1 row") + ". ";
    }
    sweepPlace = place;
    var lstep = (p.detail === "standard" || p.detail === "averaged") ? 0.04 : 0.01;  // processed lines: 0.04 in default
    var perFrame = ((p.detail === "best" || p.detail === "averaged") ? Math.max(1, lstep * 62 / p.speed) : 1) * (p.two_pass ? 0.12 : 0.06);
    if (p.cross) {
        // every direction covers the same area (continuous.cross_layout)
        var nd = p.cross_headings.length + 1;
        var wid = p.rows > 1 ? p.width : len;
        var nx = p.rows > 1 ? Math.max(1, Math.ceil(len / sp - 1e-6)) : 1;
        var inY = len * p.rows, inX = wid * nx;                 // inches of sweep per direction
        var sw = nd === 4 ? 2 : 1;
        var laser = (((len + 0.6) / p.speed + 7) * p.rows + ((wid + 0.6) / p.speed + 7) * nx) * sw;
        if (p.two_pass) { laser *= 2; }
        var photo = !p.texture ? 0 :
            ((len + 0.6) / (hi ? 0.06 : 0.2) + 8) * p.rows +                    // first direction
            ((len + 0.6) / 0.2 + 8) * p.rows * (sw - 1) + ((wid + 0.6) / 0.2 + 8) * nx * sw;
        var gb = !p.texture ? 0 : inY * (hi ? 0.17 : 0.045) + (inY * (sw - 1) + inX * sw) * 0.045;
        $("sw-estimate").textContent = place + "After the first direction you are asked to turn the camera head " +
            (nd === 4 ? "a quarter turn three times (+90°, 180°, -90°)" : "to +90° (clockwise from above)") +
            " and the same area is swept again each time. About " + fmtTime(laser + photo) + " of motion" +
            (p.texture ? " (" + fmtTime(photo) + " of it photo passes" +
                (hi ? ", 4K in the first direction only" : "") + "; ~" + (+gb.toFixed(1)) + " GB of photos)" : "") +
            " plus processing and your turns of the head. Needs about 3 in of extra travel around the area; " +
            "the scan checks before it moves." +
            (p.rows === 1 ? " With a single row the turned sweeps cover the length, not the width." : "");
        return p;
    }
    var dark = p.dark_pass && p.mount !== "side";
    var tmove = (((len + 0.6) / p.speed + 3) * ((p.two_pass ? 2 : 1) + (dark ? 1 : 0)) + 4) * p.rows +
        (dark ? 4 : 0);
    var tproc = len / lstep * p.rows * perFrame * (dark ? 1.4 : 1) + 8 + (p.texture ? (hi ? 150 : 70) : 0);
    var ttex = p.texture ? ((len + 0.6) / (hi ? 0.06 : 0.2) + 8) * p.rows : 0;
    $("sw-estimate").textContent = place +
        (p.two_pass ? "Each row is swept twice (laser off, then on). " : "") +
        (dark ? "Each row is swept again at a long exposure for dark surfaces. " : "") +
        (p.texture ? "A photo pass with the laser off is made first (" + fmtTime(ttex) +
            (hi ? ", 4K, ~" + Math.round(len * p.rows * 0.17 * 10) / 10 + " GB of photos" : "") + "). " : "") +
        "About " + fmtTime(tmove) + " of motion and " + fmtTime(tproc) +
        " of processing. The head returns to its start and the laser is switched off at the end.";
    return p;
}
["sw-axis", "sw-dist", "sw-cross", "sw-detail", "sw-texture", "sw-width",
    "sw-speed", "sw-twopass", "sw-darkpass", "sw-rot-n", "sw-rot-step", "sw-rot-dark", "sw-rot-focus"].forEach(function (id) {
    $(id).oninput = sweepEstimate;
    $(id).onchange = sweepEstimate;
});
sweepEstimate();

// Inline confirmation: window.confirm() is silently ignored (returns false)
// inside the dashboard's sandboxed app iframe.
var pendingSweep = null;

function hideSweepConfirm() {
    pendingSweep = null;
    $("sw-confirm").className = "overlay";
}

$("btn-sweep").onclick = function () {
    var p = sweepEstimate();
    if (!p) { return; }
    if (spaceVerdict() === "no") { fabmo.notify("error", spaceText()); return; }
    pendingSweep = p;
    confirmSpace();
    // a popup over the page: where the head must be, then what the scan does
    var all = $("sw-estimate").textContent, cut = sweepPlace.indexOf("The scan covers");
    $("sw-confirm-place").textContent = sweepPlace.slice(0, cut).trim();
    $("sw-confirm-what").textContent = (sweepPlace.slice(cut) + all.slice(sweepPlace.length)).trim() +
        (settings.z_probe === false || p.mount === "rotary" ? "" : " Before it starts, the head goes up to the Z limit switch and " +
         "back to the height it is at now, to check that height.");
    $("sw-confirm").className = "overlay show";
};
$("sw-confirm").onclick = function (e) { if (e.target === $("sw-confirm")) { hideSweepConfirm(); } };
document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && pendingSweep) { hideSweepConfirm(); }
});
$("sw-confirm-go").onclick = function () {
    var p = pendingSweep;
    hideSweepConfirm();
    if (p) { startOp("/sweep", p, "Sweep"); }
};
$("sw-confirm-cancel").onclick = hideSweepConfirm;
["sw-axis", "sw-dist", "sw-name", "sw-width", "sw-cross", "sw-detail", "sw-texture",
    "sw-speed", "sw-twopass", "sw-darkpass", "sw-rot-n", "sw-rot-step", "sw-rot-dark", "sw-rot-focus"].forEach(function (id) {
    $(id).addEventListener("input", hideSweepConfirm);   // parameters changed: re-confirm
});

// ---------------------------------------------------------------- sessions

var sessions = [];
var selected = null;      // the scan shown in the 3D preview
var expanded = null;      // the scan whose card is open in the list

function fmt(v, d) { return (v === undefined || v === null) ? "–" : v.toFixed(d); }

// The list shows only name and date (plus a note while a scan has no
// result yet); the numbers are on the selected row.
function sessionMeta(s) {
    var bits = [];
    if (s.created) { bits.push(s.created.replace(/:\d\d$/, "")); }
    if (!s.stats) { bits.push(s.complete === false ? "incomplete" : "not processed"); }
    if (s.where === "usb") { bits.push("on the USB stick"); }
    return bits.join("\n");
}

function sessionDetail(s) {
    var bits = [], st = s.stats;
    if (!st) { return ""; }
    bits.push(Math.round(st.n_points / 1000) + "k pts");
    if (st.detail && st.detail !== "standard") { bits.push(st.detail); }
    if (st.smooth === "strong") { bits.push("stronger smoothing"); }
    if (st.too_large_for) { bits.push("too large for " + st.too_large_for + " here"); }
    if (st.top) { bits.push("top " + fmt(st.top.height_mm, 2) + " mm"); }
    return bits.join(" · ");
}

function renderSessions() {
    var box = $("sessions");
    box.innerHTML = "";
    $("scan-filter").style.display = sessions.length ? "" : "none";
    if (!sessions.length) {
        box.innerHTML = '<div class="hint">No scans yet.</div>';
        return;
    }
    var q = $("scan-filter").value.trim().toLowerCase();
    var shown = sessions.filter(function (s) { return !q || s.session.toLowerCase().indexOf(q) !== -1; });
    if (!shown.length) {
        box.innerHTML = '<div class="hint">No scan names contain "' + q.replace(/[&<>"]/g, "") + '".</div>';
        return;
    }
    shown.forEach(function (s) {
        var row = document.createElement("div");
        var open = expanded === s.session;
        row.className = "srow" + (selected === s.session ? " sel" : "") + (open ? " open" : "");
        var art = BASE + "/artifact/scans/" + encodeURIComponent(s.session) + "/";
        var isCont = s.kind === "continuous" || s.kind === "cross";
        var hasTex = s.stats && s.stats.texture && !s.stats.texture.error;
        var rotTex = !!(s.stats && s.stats.rotary && s.stats.rotary.texture);
        var isRot = !!(s.stats && s.stats.rotary);
        var canReproc = s.kind === "sweep" || s.stats;
        var canTexture = s.kind === "continuous" && s.stats && s.stats.mount !== "side";
        var canFill = (s.kind === "sweep" || s.kind === "continuous") && s.stats && !s.stats.registration;
        // holes with the same surface all round: dark print/paint (gaps.dark_holes)
        var dh = s.stats && s.stats.dark_holes;
        var canDark = !!(dh && dh.can_add);
        var darkSuggest = canDark && dh.suggest;
        var group = function (label, html) {
            return html ? '<div class="sgroup"><span class="glabel">' + label + '</span>' + html + '</div>' : "";
        };
        row.innerHTML = '<div class="shead"><img class="thumb" loading="lazy" alt="">' +
            '<div class="stext"><div class="nm"></div><div class="meta"></div></div>' +
            '<span class="chev">' + (open ? "\u25be" : "\u25b8") + '</span></div>' +
            '<div class="sbody">' +
            '<div class="meta detail"></div>' +
            (s.stats ? '<div class="sgroup"><button class="small primary" data-act="load" title="Show this ' +
                'scan in the 3D preview and make it the one Cut a copy works on.">' +
                (selected === s.session ? "Reload" : "Load") + '</button></div>' : "") +
            group("Download", (s.stats ? '<a href="' + BASE + "/export/stl?session=" + encodeURIComponent(s.session) +
                '" download title="Closed solid of the part (mm), base 2 mm below the table">STL</a>' +
                (isRot ? "" : '<a href="' + BASE + "/export/stl?crop=all&session=" + encodeURIComponent(s.session) +
                '" download title="Closed solid of the whole scanned area">STL (all)</a>') +
                '<a href="' + art + 'cloud.ply" download title="Raw point cloud (mm)">PLY</a>' : "") +
                (rotTex ? '<a href="' + BASE + "/export/obj?session=" + encodeURIComponent(s.session) +
                '" download title="Textured mesh (mm): model.obj, model.mtl and texture.jpg in one zip">OBJ</a>' +
                '<a href="' + art + 'texture.jpg" target="_blank" title="The part\'s surface unrolled: length across, one turn down">Photo</a>' : "") +
                (hasTex ? '<a href="' + BASE + "/export/obj?session=" + encodeURIComponent(s.session) +
                '" download title="Textured mesh (mm): model.obj, model.mtl and texture.jpg in one zip">OBJ</a>' +
                '<a href="' + art + 'texture.jpg" target="_blank" title="Overhead photo-mosaic of the part (' +
                s.stats.texture.texel_mm + ' mm per pixel)">Photo</a>' : "")) +
            group("Process again", (canReproc ? '<button class="small" data-act="process">Re-process</button>' : "") +
                (isCont && s.stats ? '<select class="small" data-act="detail" title="Process this scan again from its ' +
                'stored frames at another detail. Standard: a line about every millimetre, 1 mm ' +
                'surface. Averaged: as Standard, with the frames in between averaged in (less noise, ' +
                'same size, several times the time). Fine: a line every 0.25 mm, 0.25 mm surface. Best: as Fine, with the ' +
                'frames in between averaged in and the surface smoothed (edges kept). No machine ' +
                'motion; Fine and Best take several minutes and make large files.">' +
                ["standard", "averaged", "fine", "best"].map(function (dv) {
                    return '<option value="' + dv + '"' +
                        ((s.stats.detail || "standard") === dv ? " selected" : "") + '>' +
                        dv.charAt(0).toUpperCase() + dv.slice(1) + '</option>';
                }).join("") + '</select>' : "")) +
            group("Scan again (machine moves)", (canTexture ? '<button class="small" data-act="texture" title="Sweep the scan again with the laser ' +
                'off, as a photo pass, and map the colours onto the surface (textured OBJ, overhead ' +
                'photo). The part must not have moved since the scan. The machine moves.">' +
                (s.stats.texture ? "Redo texture" : "Add texture") + '</button>' : "") +
                (canFill ? '<button class="small" data-act="fillgaps" title="Sweep again what the scan is ' +
                'missing and merge it in: first any stretches the camera gave no frames for ' +
                '(camera drop-out, continuous scans), otherwise the positions where the part ' +
                'has holes (stop-and-go). The machine moves.">' +
                'Fill gaps</button>' : "") +
                (canDark ? '<button class="small' + (darkSuggest ? " primary" : "") + '" data-act="darkpass" ' +
                'data-cls="small' + (darkSuggest ? " primary" : "") + '" title="Sweep the same rows again with ' +
                'the camera at a long exposure and fill in what the scan could not see: black print, dark ' +
                'paint or plastic, glossy print. Light surfaces keep the first sweep. The part must not have moved since ' +
                'the scan. Shiny surfaces (glossy print, metal) send the laser away from the camera; ' +
                'the long exposure recovers some of them, a matte spray all of them. The machine moves.' + (dh.blobs ? " This scan: " + Math.round(dh.area_mm2) +
                " mm² in " + dh.blobs + " holes with the same surface all round." : "") + '">Dark pass</button>' : "")) +
            (darkSuggest ? '<div class="meta">' + Math.round(dh.area_mm2) + ' mm² of the surface returned ' +
                'no laser light: dark or shiny surfaces. Dark pass sweeps it again at a long exposure (shiny ones may need a matte spray).</div>' : "") +
            group("Storage", (s.where === "usb" ?
                '<button class="small" data-act="move" data-to="pi" title="Copy this scan back to the ' +
                'scanner\'s own storage and take it off the USB stick.">Move to the scanner</button>' :
                (storageInfo && storageInfo.usb ? '<button class="small" data-act="move" data-to="usb" ' +
                'title="Move this scan, with its camera frames, to the USB stick. It can still be opened, ' +
                'downloaded and processed again while the stick is in.">Move to the USB stick</button>' : "")) +
                '<button class="small" data-act="delete" title="Delete this scan for good: camera photos, ' +
                '3D model, edits and cut file. Download what you want to keep first.">' +
                deleteLabel(s) + '</button>') +
            (!s.stats && !canReproc ? '<div class="meta">Nothing to download or process for this scan.</div>' : "") +
            "</div>";
        row.querySelector(".nm").textContent = s.session;
        row.querySelector(".meta").textContent = sessionMeta(s);
        row.querySelector(".detail").textContent = sessionDetail(s);
        // the height map every processed scan already has, as the picture (a few kB)
        var th = row.querySelector(".thumb");
        th.onerror = function () { th.style.visibility = "hidden"; };
        th.src = art + "heightmap.png" + (s.stats && s.stats.processed ? "?t=" + encodeURIComponent(s.stats.processed) : "");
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
            if (e.target.dataset && e.target.dataset.act === "load") {
                e.stopPropagation();
                selectSession(s);
                return;
            }
            if (e.target.dataset && e.target.dataset.act === "process") {
                e.stopPropagation();
                var pb = { session: s.session };
                if (e.target.dataset.detail) { pb.detail = e.target.dataset.detail; }
                startOp("/process", pb, "Re-processing " + s.session +
                    (pb.detail ? " at " + pb.detail + " detail" : ""));
                return;
            }
            if (e.target.dataset && e.target.dataset.act === "move") {
                e.stopPropagation();
                startOp("/storage/move", { session: s.session, to: e.target.dataset.to },
                    "Moving " + s.session);
                return;
            }
            if (e.target.dataset && e.target.dataset.act === "delete") {
                e.stopPropagation();
                var xb = e.target;
                if (!xb.dataset.armed) {              // two-step, as for Fill gaps
                    xb.dataset.armed = Date.now();
                    xb.textContent = deleteLabel(s) + " for good — confirm";
                    xb.className = "small danger";
                    setTimeout(function () {
                        xb.dataset.armed = "";
                        xb.textContent = deleteLabel(s);
                        xb.className = "small";
                    }, 6000);
                    return;
                }
                if (Date.now() - xb.dataset.armed < 600) { return; }    // a double click is not a yes
                xb.disabled = true;
                deleteScan(s.session);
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
            if (e.target.dataset && e.target.dataset.act === "darkpass") {
                e.stopPropagation();
                var db = e.target;
                if (db.dataset.armed !== "1") {       // two-step, as for Fill gaps
                    db.dataset.armed = "1";
                    db.textContent = "Machine will move — confirm";
                    db.className = "small danger";
                    setTimeout(function () {
                        db.dataset.armed = "";
                        db.textContent = "Dark pass";
                        db.className = db.dataset.cls;
                    }, 6000);
                    return;
                }
                startOp("/darkpass", { session: s.session }, "Dark-surfaces pass for " + s.session);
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
            // the card's header opens or closes it; the scan is shown by its Load button
            if (e.target.closest && e.target.closest(".sbody")) { return; }
            expanded = expanded === s.session ? null : s.session;
            renderSessions();
            if (expanded) { fetchSize(s); }
        };
        box.appendChild(row);
    });
}

$("scan-filter").oninput = renderSessions;

// The room a scan takes, asked for when its card is opened (the daemon adds
// up tens of thousands of photos) and shown on its Delete button.
var scanBytes = {};

function deleteLabel(s) {
    var n = scanBytes[s.session];
    return "Delete" + (n === undefined ? "" : " (" + (n < 1e8 ? Math.ceil(n / 1e6) + " MB" : gb(n)) + ")");
}

function fetchSize(s) {
    api("GET", "/storage/size?session=" + encodeURIComponent(s.session)).then(function (r) {
        scanBytes[s.session] = r.bytes;
        Array.prototype.forEach.call(document.querySelectorAll('#sessions [data-act="delete"]'), function (b) {
            if (expanded === s.session && b.closest(".srow.open") && !b.dataset.armed) {
                b.textContent = deleteLabel(s);
            }
        });
    }).catch(function () {});          // an older scand: the button just has no size
}

var deletePending = false;             // a small scan is gone between two polls: refresh anyway

function deleteScan(session) {
    api("POST", "/storage/delete", { session: session }).then(function () {
        $("op-status").textContent = "Deleting " + session + "…";
        $("op-status").className = "statusline";
        deletePending = true;
        delete scanBytes[session];
        sessions = sessions.filter(function (x) { return x.session !== session; });
        if (expanded === session) { expanded = null; }
        if (selected === session) {    // it was in the 3D preview: empty that
            selected = null;
            showCopy(null);
            trimLoaded(null);
            $("v-path-wrap").style.display = "none";
            $("v-title").textContent = "";
            $("v-empty").textContent = session + " was deleted.";
            $("v-empty").style.display = "flex";
        }
        renderSessions();
    }).catch(function (e) {
        fabmo.notify("error", e.message);
        renderSessions();
    });
}

function refreshSessions(thenSelect) {
    return api("GET", "/sessions").then(function (list) {
        // newest first by date, whatever the names are; undated ones last
        sessions = list.slice().sort(function (a, b) {
            return (b.created || "").localeCompare(a.created || "") || b.session.localeCompare(a.session);
        });
        renderSessions();
        if (thenSelect) {
            var s = list.filter(function (x) { return x.session === thenSelect; })[0];
            if (s) { selectSession(s); }
        } else if (!selected && QS.session) {
            // nothing is shown until asked for: the Load button, or ?session=<name> in the URL
            var first = list.filter(function (x) { return x.session === QS.session; })[0];
            if (first) { selectSession(first); }
        }
    }).catch(function () {
        $("sessions").innerHTML = '<div class="hint">Daemon unreachable.</div>';
    });
}

// ---------------------------------------------------------------- storage

// Where scans are kept (/status "storage"): the scanner's own storage, or
// the USB stick set up for scans. Drawn again only when something changed.
var storageInfo = null, storageKey = "";

function gb(n) { return (n / 1e9).toFixed(n < 10e9 ? 1 : 0) + " GB"; }
function esc(t) { return String(t).replace(/[&<>"]/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

function showStorage(sg, busy) {
    if (!sg) { return; }
    var here = sessions.filter(function (s) { return s.where !== "usb"; }).length;
    var key = JSON.stringify([sg.usb && [sg.usb.mount, gb(sg.usb.free), sg.usb.writable],
        (sg.other_drives || []).map(function (d) { return d.mount; }), gb(sg.pi.free), here, busy]);
    var had = storageInfo && storageInfo.usb ? storageInfo.usb.mount : "";
    storageInfo = sg;
    if (key === storageKey) { return; }
    storageKey = key;
    var now = sg.usb ? sg.usb.mount : "";
    if (now !== had) { refreshSessions(); }     // the stick's scans come and go with it
    var box = $("storage"), html, dis = busy ? " disabled" : "";
    if (sg.usb) {
        html = "Finished scans go to the USB stick <b>" + esc(sg.usb.label) + "</b> (" + gb(sg.usb.free) +
            " free)." + (sg.usb.writable ? "" : " <b>It cannot be written to.</b>") +
            '<div class="btnrow"><button class="small" id="st-eject"' + dis + ' title="Finish writing and ' +
            'release the stick. Wait for the message before unplugging it.">Eject</button>' +
            (here ? '<button class="small" id="st-all"' + dis + ' title="Move every scan that is on the ' +
            'scanner\'s own storage to the stick, camera frames included.">Move all ' + here +
            " scans here to the stick</button>" : "") + "</div>";
    } else if ((sg.other_drives || []).length) {
        html = "Scans are kept on the scanner (" + gb(sg.pi.free) + " free)." +
            sg.other_drives.map(function (d, i) {
                return '<div class="btnrow"><button class="small" data-use="' + i + '"' +
                    (d.writable ? "" : " disabled") + ' title="Makes a FabMo-Scans folder on the stick. ' +
                    'From then on a finished scan is moved to it whenever it is plugged in.">Keep scans on ' +
                    "the USB stick " + esc(d.label) + " (" + gb(d.free) + " free)</button></div>";
            }).join("");
    } else {
        html = "Scans are kept on the scanner (" + gb(sg.pi.free) + " free). Plug in a USB stick to keep them on it instead.";
    }
    box.innerHTML = html;
    Array.prototype.forEach.call(box.querySelectorAll("[data-use]"), function (b) {
        b.onclick = function () {
            api("POST", "/storage/use", { mount: sg.other_drives[+b.dataset.use].mount })
                .then(function () { storageKey = ""; })
                .catch(function (e) { fabmo.notify("error", e.message); });
        };
    });
    if ($("st-eject")) {
        $("st-eject").onclick = function () {
            api("POST", "/storage/eject").then(function (r) {
                fabmo.notify(r.ejected ? "success" : "warning", r.message);
                $("op-status").textContent = r.message;
                storageKey = "";
            }).catch(function (e) { fabmo.notify("error", e.message); });
        };
    }
    if ($("st-all")) {
        $("st-all").onclick = function () {
            startOp("/storage/move", { all: true, to: "usb" }, "Moving scans to the USB stick");
        };
    }
    renderSessions();                           // the Move buttons follow the stick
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

/* The viewer's copy of a scan's cloud. Asked for as uint16 steps from the
   cloud's corner (scand viewcache.quantized_points: a quarter of the
   float32 download); an older scand ignores q=16 and sends float32. */
function getPoints(url) {
    return fetch(url + "&q=16").then(function (r) {
        if (!r.ok) { throw new Error("HTTP " + r.status + " for " + url); }
        var o = r.headers.get("X-Q-Origin"), st = parseFloat(r.headers.get("X-Q-Step"));
        return r.arrayBuffer().then(function (b) {
            if (!o || !(st > 0)) { return new Float32Array(b); }
            o = o.split(",").map(parseFloat);
            var q = new Uint16Array(b), out = new Float32Array(q.length);
            for (var i = 0; i < q.length; i += 3) {
                out[i] = o[0] + q[i] * st;
                out[i + 1] = o[1] + q[i + 1] * st;
                out[i + 2] = o[2] + q[i + 2] * st;
            }
            return out;
        });
    });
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
    $("cp-for").textContent = copySession ? "Scan: " + copySession : "Load a processed scan from the list above.";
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
        trimLoaded(null);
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
    // the surface is shown as soon as it is here (it is the smaller
    // download); the cloud follows and is added when it arrives. A scan
    // with no surface, or a points view asked for in the link, waits for both.
    var ptsP = getPoints(art + "points.bin" + bust + "&max=" + VIEW_MAX_POINTS);
    var surfFirst = s.stats.surface && QS.mode !== "points";
    ptsP.catch(function () {});            // reported below when it matters
    Promise.all([
        surfFirst ? Promise.resolve(null) : ptsP,
        s.stats.surface ? getBin(art + "surface.bin" + bust) : Promise.resolve(null),
        s.stats.rotary ? getBin(art + "radius.bin" + bust) : Promise.resolve(null),
    ]).then(function (res) {
        if (selected !== s.session) { return; }
        if (surfFirst) {
            ptsP.then(function (p) {
                if (selected === s.session && viewer) { viewer.setPoints(p); }
            }, function (e) {
                if (selected === s.session) { $("v-title").textContent = s.session + " (points: " + e.message + ")"; }
            });
        }
        if (!viewer) {
            viewer = new ScanViewer($("viewer"), { onPick: showPicks });
        }
        if (QS.mode && !viewer.data) {
            var mb = $("v-mode").querySelector('[data-mode="' + QS.mode + '"]');
            if (mb) { mb.onclick(); }
        }
        var tx = s.stats.texture;
        viewer.load({ points: res[0], surface: res[1], meta: s.stats,
            rotary: res[2] ? { grid: res[2], info: s.stats.rotary,
                texUrl: s.stats.rotary.texture ? art + "texture.jpg" + bust : null } : null,
            texture: tx && !tx.error ? { url: art + "texture.jpg" + bust, info: tx,
                walls: tx.walls ? { jpg: art + "walls.jpg" + bust, bin: art + "walls.bin" + bust,
                    step: tx.walls.step || 1 }
                    : null } : null });
        $("v-color").style.display = viewer.hasPhoto() ? "" : "none";
        trimLoaded(s);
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
    // a scan of an object beside the machine has no table: say how it was seen instead
    if (st.rotary) {
        lines.push("<b>" + st.n_points.toLocaleString() + "</b> points · rotary scan, " +
            st.rotary.turns + " turn" + (st.rotary.turns === 1 ? "" : "s") +
            (st.rotary.stations > 1 ? " at " + st.rotary.stations + " places along the part" : ""));
        lines.push("Length " + fmt(st.rotary.length_mm, 1) + " mm (" + fmt(st.rotary.length_mm / 25.4, 2) +
            " in) · radius up to " + fmt(st.rotary.radius_max_mm, 1) + " mm");
        $("v-info").innerHTML = lines.join("<br>");
        $("v-info").style.display = "block";
        return;
    }
    lines.push("<b>" + st.n_points.toLocaleString() + "</b> points from " + st.n_shots + " shots · " +
        (st.table ? "table rms " + fmt(st.table.rms_mm, 2) + " mm" :
         "side scan" + (st.view ? ", camera looking along " + (st.view.sign > 0 ? "+" : "−") +
             st.view.axis.toUpperCase() : "")));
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
    var lm = viewer.data && viewer.data.meta;
    $("v-legend-title").textContent = lm && lm.rotary ? "height (axis at " + fmt(lm.rotary.lift_mm, 1) + " mm)" :
        lm && lm.mount === "side" ? "depth toward the camera" : "height above table";
    var l = viewer.legend();
    $("v-legend-bar").style.background = l.gradient;
    $("v-legend-min").textContent = l.min.toFixed(1) + " mm";
    $("v-legend-max").textContent = l.max.toFixed(1) + " mm";
    $("v-legend").style.display = "block";
}

function showPicks(picks) {
    var el = $("v-pick");
    if (editTool === "section") { secPicked(picks); }
    if (!picks.length) { el.style.display = "none"; return; }
    var f = function (p) {
        return "X " + p.x.toFixed(1) + "  Y " + p.y.toFixed(1) + "  <b>Z " + p.z.toFixed(2) + "</b>";
    };
    var html = "A: " + f(picks[0]);
    if (picks.length >= 2) {
        var a = picks[0], b = picks[1];
        var d = a.distanceTo(b), dz = b.z - a.z;
        var dxy = Math.hypot(b.x - a.x, b.y - a.y);
        html += "<br>B: " + f(b) + "<br>distance <b>" + d.toFixed(2) + " mm</b> (" +
            (d / 25.4).toFixed(3) + " in)<br>ΔXY " + dxy.toFixed(2) + " mm · ΔZ " +
            dz.toFixed(2) + " mm";
    }
    if (picks.length === 3) { html += "<br>C: " + f(picks[2]); }
    var last = picks[picks.length - 1];
    html += '<br><button class="small" id="v-pick-clear">clear</button>' +
        (last.cloud && selected ? ' <button class="small" id="v-pick-frame" title="Show the camera frame ' +
        'whose laser line measured the last point picked, with the line the processing finds in it, ' +
        'and step through the frames either side.">Camera frame</button>' : "");
    el.innerHTML = html;
    el.style.display = "block";
    el.style.pointerEvents = "auto";
    $("v-pick-clear").onclick = function () { viewer.clearPicks(); };
    if ($("v-pick-frame")) { $("v-pick-frame").onclick = function () { frameOpen(selected, last.cloud); }; }
}

// ---------------------------------------------------------------- camera frame of a point

// The frame a picked point was measured in (daemon: frames.py), in a
// dialog: the line the processing finds drawn on it, the point marked,
// and the frames either side one key press away.
var frameAt = null;         // {session, info (of the frame shown), pick (the located frame's info)}

function frameUrl() {
    var f = frameAt, u = BASE + "/frame/image?session=" + encodeURIComponent(f.session) + "&i=" + f.info.index +
        "&overlay=" + ($("fr-overlay").checked ? 1 : 0) + "&gain=" + $("fr-gain").value;
    // the mark only on the frame the point was found in
    if (f.pick && f.pick.index === f.info.index && $("fr-mark").checked) {
        u += "&mx=" + f.pick.pixel[0] + "&my=" + f.pick.pixel[1];
    }
    return u;
}

function frameShow() {
    var f = frameAt, n = f.info;
    $("fr-img").src = frameUrl();
    $("fr-full").href = frameUrl();
    var isPick = f.pick && f.pick.index === n.index;
    $("fr-cap").innerHTML = "<b>" + n.file.replace(/[&<>]/g, "") + "</b> · frame " + n.index + " of " + n.frames +
        " · row " + (n.row + 1) + " of " + n.rows + " · head at X " + n.pose.x.toFixed(3) + " Y " + n.pose.y.toFixed(3) +
        " in<br>" + (n.used ? "Used by the processing" : "Not used by the processing") + " (" + n.detail +
        " detail: every " + n.every + (n.every === 1 ? "st" : "th") + " frame)" +
        (isPick ? " · <b>the picked point is in this frame</b> at pixel " + f.pick.pixel[0].toFixed(0) + ", " +
            f.pick.pixel[1].toFixed(1) + (f.pick.match_mm > 0.05 ? " (nearest point of its line is " +
            f.pick.match_mm.toFixed(2) + " mm away)" : "") : "") +
        (n.exists ? "" : "<br><b>This frame's file is not there.</b>");
    $("fr-back").disabled = !f.pick || isPick;
}

function frameGo(i) {
    if (!frameAt || i === frameAt.info.index) { return; }
    api("GET", "/frame/info?session=" + encodeURIComponent(frameAt.session) + "&i=" + i).then(function (n) {
        frameAt.info = n;
        frameShow();
    }).catch(function (e) { $("fr-cap").textContent = e.message; });
}

function frameZoom() {
    var on = $("fr-zoom").checked, img = $("fr-img"), box = $("fr-box");
    img.style.width = on ? "auto" : "100%";
    img.style.maxWidth = on ? "none" : "100%";
    if (on && frameAt && frameAt.pick) {        // centre the picked point (or the line) in the box
        var centre = function () {
            box.scrollLeft = frameAt.pick.pixel[0] - box.clientWidth / 2;
            box.scrollTop = frameAt.pick.pixel[1] - box.clientHeight / 2;
        };
        if (img.complete) { centre(); } else { img.onload = function () { img.onload = null; centre(); }; }
    }
}

function frameOpen(session, cloud) {
    $("fr-overlay-box").className = "overlay show";
    $("fr-cap").textContent = "Finding the camera frame…";
    $("fr-img").removeAttribute("src");
    frameAt = null;
    api("GET", "/frame/locate?session=" + encodeURIComponent(session) + "&x=" + cloud[0] + "&y=" + cloud[1] +
        "&z=" + cloud[2]).then(function (r) {
        frameAt = { session: session, info: r, pick: r };
        frameShow();
        frameZoom();
    }).catch(function (e) { $("fr-cap").textContent = e.message; });
}

function frameClose() { $("fr-overlay-box").className = "overlay"; frameAt = null; }

$("fr-close").onclick = frameClose;
$("fr-overlay-box").onclick = function (e) { if (e.target === $("fr-overlay-box")) { frameClose(); } };
$("fr-prev").onclick = function () { if (frameAt) { frameGo(frameAt.info.prev); } };
$("fr-next").onclick = function () { if (frameAt) { frameGo(frameAt.info.next); } };
$("fr-prev-used").onclick = function () { if (frameAt) { frameGo(frameAt.info.prev_used); } };
$("fr-next-used").onclick = function () { if (frameAt) { frameGo(frameAt.info.next_used); } };
$("fr-back").onclick = function () { if (frameAt && frameAt.pick) { frameGo(frameAt.pick.index); } };
["fr-overlay", "fr-mark", "fr-gain"].forEach(function (id) {
    $(id).onchange = function () { if (frameAt) { frameShow(); } };
});
$("fr-zoom").onchange = frameZoom;
document.addEventListener("keydown", function (e) {
    if (!frameAt || e.target.tagName === "INPUT" || e.target.tagName === "SELECT") { return; }
    if (e.key === "Escape") { frameClose(); }
    if (e.key === "ArrowLeft") { frameGo(e.shiftKey ? frameAt.info.prev_used : frameAt.info.prev); e.preventDefault(); }
    if (e.key === "ArrowRight") { frameGo(e.shiftKey ? frameAt.info.next_used : frameAt.info.next); e.preventDefault(); }
});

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
        trimLoaded(null);                          // a new scan: nothing hidden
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

// ---------------------------------------------------------------- model tools

// Edits of the loaded scan's model, kept with the scan by the daemon (POST
// /edit, edits.json) and applied by the viewer and the STL export; nothing
// is changed in the scan itself, so each can be taken back.
//   Reorient        rotate about the vertical, then pitch about X
//   Discard below   a horizontal plane in Z; what is under it is left out
//                   (the table, or a support the part stood on). It cuts
//                   the model as it is turned, whichever was set first.
// While either tool is open the viewer shows its reference grid.
var editScan = null;          // the loaded scan's entry (sessions[]) the tools work on
var editTool = null;          // "orient" | "trim" | null: the open tool

function editsSaved() { return (editScan && editScan.edits) || {}; }
function trimSaved() {
    var z = editsSaved().below_mm;
    return z === undefined || z === null ? null : z;
}
function orientSaved() {
    return { rot: editsSaved().rotate_deg || 0, pitch: editsSaved().pitch_deg || 0 };
}

// A side scan's "below" is "behind": its depth runs toward the camera.
function editSide() { return !!(editScan && editScan.stats && editScan.stats.mount === "side"); }

function trimLoaded(s) {       // a scan was put in the viewer (or the viewer emptied)
    editScan = s && s.stats ? s : null;
    $("v-tools").style.display = editScan ? "" : "none";
    editClose();
}

function editClose() {         // leave the open tool: back to what is saved for the scan
    editTool = null;
    $("v-trim-panel").style.display = "none";
    $("v-orient-panel").style.display = "none";
    $("v-section-panel").style.display = "none";
    $("v-section").className = "";
    $("v-retouch-panel").style.display = "none";
    $("v-retouch").className = editScan && editScan.retouch ? "on" : "";
    var z = trimSaved(), o = orientSaved(), turned = !!(o.rot || o.pitch);
    $("v-trim").className = z !== null ? "on" : "";
    var word = editSide() ? "behind" : "below";
    // The buttons keep their width whether or not an edit is saved (a saved one
    // is shown by the highlight, its value in the tooltip): a label that grew
    // re-flowed the toolbar and pushed the other controls about.
    $("v-trim").textContent = "Discard " + word + "…";
    $("v-trim").title = z !== null ?
        "Discarding everything " + word + " " + z.toFixed(1) + " mm. Click to change or remove." :
        "Discard everything " + word + " a plane: trims away the table, a backdrop, or a support";
    $("v-trim-title").textContent = "Discard " + word + " plane";
    $("v-orient").className = turned ? "on" : "";
    $("v-orient").title = turned ?
        "Rotated " + o.rot + "°, pitched " + o.pitch + "°. Click to change." :
        "Turn and tilt the model, for a part that was scanned lying at an angle";
    if (viewer) {
        viewer.setBrush(null);
        viewer.maxPicks = 2;
        viewer.setSection(null, null);
        viewer.showRefGrid(false);
        viewer.setOrient(o.rot, o.pitch);
        viewer.setTrim(z, false);
    }
}

function editOpen(tool) {
    if (!editScan || !viewer || !viewer.data) { return false; }
    if (editTool === tool) { editClose(); return false; }
    editClose();
    editTool = tool;
    $("v-" + tool + "-panel").style.display = "";
    viewer.showRefGrid(true);
    return true;
}

function editStore(patch, noteId) {
    var s = editScan;
    patch.session = s.session;
    api("POST", "/edit", patch).then(function (r) {
        s.edits = r.edits;
        if (editScan === s) { editClose(); }
    }).catch(function (e) {
        $(noteId).textContent = "Could not save: " + e.message;
    });
}

// ---- reorient

function orientShow(rot, pitch) {
    rot = Math.max(-180, Math.min(180, rot || 0));
    pitch = Math.max(-90, Math.min(90, pitch || 0));
    $("v-rot").value = rot;
    $("v-rot-slider").value = rot;
    $("v-pitch").value = pitch;
    $("v-pitch-slider").value = pitch;
    viewer.setOrient(rot, pitch);
    var o = orientSaved(), same = Math.abs(o.rot - rot) < 0.01 && Math.abs(o.pitch - pitch) < 0.01;
    $("v-orient-note").textContent = same ? (rot || pitch ? "Saved for this scan." : "") :
        "Not saved yet." + (trimSaved() !== null ?
            " The discard plane stays at " + trimSaved().toFixed(1) + " mm: check it after turning." : "");
}

$("v-orient").onclick = function () {
    if (editOpen("orient")) { orientShow(orientSaved().rot, orientSaved().pitch); }
};
[["v-rot", "v-rot-slider"], ["v-pitch", "v-pitch-slider"]].forEach(function (pair) {
    $(pair[1]).oninput = function () {
        $(pair[0]).value = $(pair[1]).value;
        orientShow(parseFloat($("v-rot").value), parseFloat($("v-pitch").value));
    };
    $(pair[0]).onchange = function () {
        orientShow(parseFloat($("v-rot").value), parseFloat($("v-pitch").value));
    };
});
$("v-orient-zero").onclick = function () { orientShow(0, 0); };
$("v-orient-cancel").onclick = editClose;
$("v-orient-save").onclick = function () {
    editStore({ rotate_deg: parseFloat($("v-rot").value) || 0,
        pitch_deg: parseFloat($("v-pitch").value) || 0 }, "v-orient-note");
};

// ---- discard below plane

function trimShow(z) {         // the plane moved, in the tool
    $("v-trim-z").value = z.toFixed(1);
    $("v-trim-slider").value = z;
    $("v-trim-in").textContent = "(" + (z / 25.4).toFixed(3) +
        (editSide() ? " in toward the camera)" : " in above the table)");
    viewer.setTrim(z, true);
    var saved = trimSaved();
    $("v-trim-note").textContent = saved === null ? "Not saved yet: the whole scan is still exported." :
        Math.abs(saved - z) < 0.05 ? "Saved for this scan." :
        "Saved height is " + saved.toFixed(1) + " mm; this one is not saved yet.";
}

$("v-trim").onclick = function () {
    if (!editOpen("trim")) { return; }
    var r = viewer.heightRange(), lo = Math.floor(r[0] * 10) / 10, hi = Math.ceil(r[1] * 10) / 10;
    $("v-trim-slider").min = $("v-trim-z").min = lo;
    $("v-trim-slider").max = $("v-trim-z").max = hi;
    $("v-trim-clear").style.display = trimSaved() !== null ? "" : "none";
    // start at the saved height, or just above the table
    trimShow(trimSaved() !== null ? trimSaved() : Math.min(hi, 1.0));
};
$("v-trim-slider").oninput = function () { trimShow(parseFloat($("v-trim-slider").value)); };
$("v-trim-z").onchange = function () {
    var z = parseFloat($("v-trim-z").value);
    if (!isNaN(z)) { trimShow(z); }
};
$("v-trim-cancel").onclick = editClose;
$("v-trim-save").onclick = function () {
    var z = parseFloat($("v-trim-z").value);
    if (!isNaN(z)) { editStore({ below_mm: z }, "v-trim-note"); }
};
$("v-trim-clear").onclick = function () { editStore({ below_mm: null }, "v-trim-note"); };

// ---- cross-section vectors (scand /section, section.py)
// The plane is shown in the viewer while it is set; Make section asks the
// daemon for the lines where it cuts the surface (with the saved edits: the
// model as shown), draws them, and offers section.dxf.

function secPlane() {          // the plane as set in the tool -> spec for /section, or null
    var kind = $("v-sec-kind").value, v = parseFloat($("v-sec-val").value);
    var P = viewer ? viewer.picks : [];
    if (kind === "x" || kind === "y" || kind === "z") {
        return isNaN(v) ? null : { kind: kind, value: v };
    }
    if (kind === "points") {
        return P.length === 3 ? { kind: "points", points: P.map(function (q) { return [q.x, q.y, q.z]; }) } : null;
    }
    return P.length ? { kind: "parallel", axis: $("v-sec-axis").value, point: [P[0].x, P[0].y, P[0].z] } : null;
}

function secShowPlane() {      // draw where the plane is (no lines until Make section)
    var sp = secPlane(), n = null, p = null;
    if (sp && sp.kind !== "points") {
        var ax = sp.kind === "parallel" ? sp.axis : sp.kind;
        n = [ax === "x" ? 1 : 0, ax === "y" ? 1 : 0, ax === "z" ? 1 : 0];
        p = sp.kind === "parallel" ? sp.point : [ax === "x" ? sp.value : 0, ax === "y" ? sp.value : 0,
            ax === "z" ? sp.value : 0];
    } else if (sp) {
        var a = sp.points[0], b = sp.points[1], c = sp.points[2];
        var u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
        p = a;
        if (!Math.hypot(n[0], n[1], n[2])) { n = null; }
    }
    viewer.setSection(null, n ? { n: n, p: p } : null);
    $("v-sec-dxf").style.display = "none";
}

function secKind() {           // the plane kind changed: set up the inputs for it
    var kind = $("v-sec-kind").value, b = viewer.shownBounds();
    var picked = kind === "points" || kind === "parallel";
    $("v-sec-valwrap").style.display = picked ? "none" : "";
    $("v-sec-axiswrap").style.display = kind === "parallel" ? "" : "none";
    viewer.maxPicks = kind === "points" ? 3 : 2;
    if (!picked) {
        var i = { x: 0, y: 1, z: 2 }[kind];
        var lo = Math.floor(b.min[i] * 10) / 10, hi = Math.ceil(b.max[i] * 10) / 10;
        if (kind === "z") { lo = Math.max(lo, 0); }
        $("v-sec-slider").min = $("v-sec-val").min = lo;
        $("v-sec-slider").max = $("v-sec-val").max = hi;
        $("v-sec-vallabel").textContent = kind === "z" ? "Height" : kind.toUpperCase() + " at";
        // an outline starts just above the discard plane (or the table); a profile mid-scan
        var start = kind === "z" ? Math.min(hi, (trimSaved() !== null ? trimSaved() : 0) + 1.0) :
            Math.round((lo + hi) / 2 * 10) / 10;
        secValue(start);
    }
    $("v-sec-note").textContent = kind === "points" ? "Click three points on the model." :
        kind === "parallel" ? "Click a point on the model." : "";
    secShowPlane();
}

function secValue(v) {
    $("v-sec-val").value = v.toFixed(1);
    $("v-sec-slider").value = v;
    $("v-sec-in").textContent = "(" + (v / 25.4).toFixed(3) + " in)";
    secShowPlane();
}

function secPicked(picks) {   // a point was picked (or the picks cleared) with the tool open
    var kind = $("v-sec-kind").value;
    if (kind === "points") {
        $("v-sec-note").textContent = picks.length === 3 ? "Plane through A, B and C." :
            "Click " + (3 - picks.length) + " more point" + (picks.length === 2 ? "" : "s") + " on the model.";
    } else if (kind === "parallel") {
        $("v-sec-note").textContent = picks.length ? "Plane through A." : "Click a point on the model.";
    }
    secShowPlane();
}

$("v-section").onclick = function () {
    if (!editOpen("section")) { return; }
    $("v-section").className = "on";
    secKind();
};
$("v-sec-kind").onchange = secKind;
$("v-sec-axis").onchange = secShowPlane;
$("v-sec-slider").oninput = function () { secValue(parseFloat($("v-sec-slider").value)); };
$("v-sec-val").onchange = function () {
    var v = parseFloat($("v-sec-val").value);
    if (!isNaN(v)) { secValue(v); }
};
$("v-sec-cancel").onclick = editClose;
$("v-sec-go").onclick = function () {
    var sp = secPlane(), s = editScan;
    if (!sp) { $("v-sec-note").textContent = "Set the plane first."; return; }
    $("v-sec-go").disabled = true;
    $("v-sec-note").textContent = "Cutting…";
    api("POST", "/section", { session: s.session, plane: sp, units: $("v-sec-units").value })
        .then(function (r) {
            if (editScan !== s || editTool !== "section") { return; }
            secShowPlane();
            viewer.setSection(r.overlay, null);
            var u = r.units === "in" ? " in" : " mm", d = r.units === "in" ? 3 : 1;
            $("v-sec-note").textContent = r.lines + (r.lines === 1 ? " line" : " lines") +
                (r.closed ? " (" + r.closed + " closed)" : "") + ", " +
                r.size[0].toFixed(d) + " × " + r.size[1].toFixed(d) + u +
                ". The DXF's lower-left corner is 0,0.";
            var a = $("v-sec-dxf");
            a.href = BASE + "/artifact/" + r.file + "?t=" + Date.now();
            a.setAttribute("download", s.session + "_section.dxf");
            a.style.display = "";
        }).catch(function (e) {
            $("v-sec-note").textContent = "Could not make the section: " + e.message;
        }).then(function () { $("v-sec-go").disabled = false; });
};

// ---- retouch brushes (scand /retouch, retouch.py)
// Heal / Clone copy from a source spot (Alt-click) with a fixed offset, as a
// photo editor's clone brush; Smooth and Fill need no source. Each stroke
// goes to the daemon when the button is let go; it sends back the changed
// heights and photo, which are patched into the view. Strokes are kept
// beside the scan (never changing it): Undo, Remove all.

var rt = { tool: "heal", busy: false, source: null };

function rtOpts() {
    var size = parseFloat($("v-rt-size").value), soft = parseFloat($("v-rt-soft").value) / 100,
        str = parseFloat($("v-rt-str").value) / 100;
    $("v-rt-size-v").textContent = size.toFixed(1) + " mm";
    $("v-rt-soft-v").textContent = Math.round(soft * 100) + "%";
    $("v-rt-str-v").textContent = Math.round(str * 100) + "%";
    return { size: size, softness: soft, strength: str };
}

function rtNote(text) {
    var n = editScan && editScan.retouch ? editScan.retouch : 0;
    $("v-rt-note").textContent = (text ? text + " " : "") +
        (n ? n + (n === 1 ? " stroke" : " strokes") + " on this scan." : "");
    $("v-rt-undo").disabled = $("v-rt-clear").disabled = !n || rt.busy;
}

function rtBrush() {           // tell the viewer about the brush as set now
    var o = rtOpts(), needs = rt.tool === "heal" || rt.tool === "clone";
    viewer.setBrush({ radius: o.size / 2, softness: o.softness, needsSource: needs,
        onStroke: rtStroke, onSource: rtSource });
    $("v-rt-src").style.display = needs ? "" : "none";
    if (needs && !viewer.brush.source) {
        rtNote("Alt-click (or Pick source) the spot to copy from, then paint.");
    } else {
        rtNote(rt.tool === "smooth" ? "Paint over noise or lumps." :
            rt.tool === "fill" ? "Paint over spikes, specks or small holes." : "Paint where it should go.");
    }
}

$("v-rt-src").onclick = function () {
    if (!viewer || !viewer.brush) { return; }
    viewer.brush.pickSource = true;
    rtNote("Click the spot to copy from.");
};

function rtSource(p) {
    rtNote(p ? "Source set. Paint where it should go: the source follows the brush." :
        "Alt-click the spot to copy from first.");
}

function b64floats(s) {
    var bin = atob(s), buf = new ArrayBuffer(bin.length), u8 = new Uint8Array(buf);
    for (var i = 0; i < bin.length; i++) { u8[i] = bin.charCodeAt(i); }
    return new Float32Array(buf);
}

function rtStroke(pts, offset) {
    var s = editScan, o = rtOpts();
    if (!s || rt.busy) { return; }
    var st = { tool: rt.tool, size_mm: o.size, softness: o.softness, strength: o.strength, pts: pts };
    if (offset) { st.off = offset; }
    rt.busy = true;
    rtNote("Applying…");
    var err = "";
    api("POST", "/retouch", { session: s.session, op: "stroke", stroke: st }).then(function (r) {
        s.retouch = r.strokes;
        if (editScan !== s || !viewer) { return; }
        if (r.surface) {
            var p = r.surface;
            viewer.patchSurface(p.r0, p.r1, p.c0, p.c1, b64floats(p.data));
        }
        if (r.texture) {
            var img = new Image();
            img.onload = function () { viewer.patchPhoto(r.texture.top, r.texture.left, img); viewer.rebuild(); };
            img.src = "data:image/png;base64," + r.texture.png;
        }
        viewer.rebuild();
    }).catch(function (e) {
        err = "Could not apply: " + e.message + ".";
    }).then(function () { rt.busy = false; rtNote(err); });
}

function rtReload(s) {         // after undo / remove all: the surface and photo again, same view
    var art = BASE + "/artifact/scans/" + encodeURIComponent(s.session) + "/";
    var bust = "?t=" + encodeURIComponent(s.stats.processed || "") + "&r=" + Date.now();
    return getBin(art + "surface.bin" + bust).then(function (g) {
        if (editScan !== s || !viewer || !viewer.data) { return; }
        viewer.data.surface = g;
        var tx = viewer.data.texture;
        if (tx) { viewer._loadPhoto(Object.assign({}, tx, { url: art + "texture.jpg" + bust })); }
        viewer.rebuild();
    });
}

function rtUndo(clear) {
    var s = editScan;
    if (!s || rt.busy) { return; }
    rt.busy = true;
    rtNote(clear ? "Removing…" : "Undoing…");
    api("POST", "/retouch", { session: s.session, op: clear ? "clear" : "undo" }).then(function (r) {
        s.retouch = r.strokes;
        return rtReload(s);
    }).catch(function (e) {
        rtNote("Could not " + (clear ? "remove" : "undo") + ": " + e.message + ".");
    }).then(function () { rt.busy = false; rtNote(""); });
}

$("v-retouch").onclick = function () {
    if (!editOpen("retouch")) { return; }
    $("v-retouch").className = "on";
    viewer.refGridOn && viewer.showRefGrid(false);
    rtBrush();
};
Array.prototype.forEach.call($("v-rt-tools").querySelectorAll("button"), function (b) {
    b.onclick = function () {
        rt.tool = b.getAttribute("data-tool");
        Array.prototype.forEach.call($("v-rt-tools").querySelectorAll("button"), function (x) {
            x.className = x === b ? "on" : "";
        });
        rtBrush();
    };
});
["v-rt-size", "v-rt-soft", "v-rt-str"].forEach(function (id) {
    $(id).oninput = function () {
        var o = rtOpts();
        if (viewer && viewer.brush) {
            viewer.brush.radius = o.size / 2;
            viewer.brush.softness = o.softness;
            viewer._brushDraw(viewer.brush.hover || null);
        }
    };
});
rtOpts();
$("v-rt-undo").onclick = function () { rtUndo(false); };
$("v-rt-clear").onclick = function () { rtUndo(true); };
$("v-rt-close").onclick = editClose;

// ---------------------------------------------------------------- calibration

// A scan needs three calibrations (camera lens, camera position, laser
// line: scand's calibrate.py). Until all exist, Start Sweep is replaced by
// a Calibrate button with a note; the Calibrate button at the top is always
// there. The dialog runs the three steps on the printed checkerboard.
var CAL_STEPS = ["lens", "mount", "laser"];
var CAL_KEY = { lens: "camera", mount: "mount", laser: "laser" };    // names in /status
var calState = null;
var calOpen = false;
var calSquareSet = false;      // the square size has been filled in from the daemon once
var calRunning = null;         // the step this page saw running last
var calNote = {};              // step -> {text, err}: how its last run here ended

function calEl(step, part) { return $("cal-" + step + (part ? "-" + part : "")); }

function showCalibration(cal, st) {
    calState = cal;
    st = st || {};
    // beside the machine the head's orientation is assumed from the mount:
    // the lens and laser steps are enough there (ready_side)
    var ready = !!cal.ready;
    // (on the indexer the calibration that counts is the axis: rotaryReady)
    var canScan = $("sw-mount").value === "side" ? !!(cal.ready_side || cal.ready) : ready;
    $("btn-sweep").style.display = canScan ? "" : "none";
    $("btn-sweep-cal").style.display = canScan ? "none" : "";
    $("sw-calnote").style.display = canScan ? "none" : "";
    if (!canScan) { hideSweepConfirm(); }

    var busy = st.state === "busy";
    var running = busy && /^cal_/.test(st.op || "") ? st.op.slice(4) : null;
    // a step that was running a moment ago has just ended: keep how it ended
    if (calRunning && calRunning !== running) {
        calNote[calRunning] = st.error ? { text: st.error, err: true } :
            { text: st.message === "aborted" ? "Stopped." : (st.message || ""), err: false };
    }
    if (running) { delete calNote[running]; }
    calRunning = running;

    var detail = cal.detail || {};
    if (!calSquareSet && cal.square_mm) {
        $("cal-square").value = cal.square_mm;
        calSquareSet = true;
    }
    var missing = 0;
    CAL_STEPS.forEach(function (step, i) {
        var d = detail[CAL_KEY[step]] || { done: !!cal[CAL_KEY[step]] };
        if (!d.done) { missing++; }
        var again = d.done && (d.stale || d.grade === "poor");
        calEl(step).className = "calstep" + (d.done ? (again ? " check" : " done") : "") +
            (running === step ? " active" : "");
        calEl(step, "result").textContent = !d.done ? "" :
            [d.summary, d.when ? "made " + d.when : ""].filter(Boolean).join(" · ") +
            (d.grade === "poor" ? ". The result is poor: run this step again." :
             d.stale ? ". An earlier step has been redone since: run this one again." : "");
        // the steps build on each other
        var prereq = i === 0 || CAL_STEPS.slice(0, i).every(function (s) { return cal[CAL_KEY[s]]; });
        var btn = calEl(step).querySelector("[data-cal]"), stop = calEl(step).querySelector("[data-calstop]");
        btn.disabled = busy || !prereq;
        btn.title = !prereq ? "Do the steps above first" : busy && !running ? "The scanner is busy" : "";
        if (btn.dataset.armed !== "1") { btn.textContent = d.done ? "Run again" : btn.dataset.label; }
        btn.style.display = running === step ? "none" : "";
        stop.style.display = running === step && step !== "laser" ? "" : "none";
        var pr = st.progress || { done: 0, total: 0 };
        calEl(step, "progress").style.display = running === step && pr.total ? "block" : "none";
        calEl(step, "progress").firstChild.style.width =
            (pr.total ? 100 * pr.done / pr.total : 0).toFixed(1) + "%";
        var line = calEl(step, "status");
        if (running === step) {
            line.textContent = st.phase || "Starting…";
            line.className = "statusline";
        } else {
            line.textContent = calNote[step] ? calNote[step].text : "";
            line.className = "statusline" + (calNote[step] && calNote[step].err ? " err" : "");
        }
    });
    alignShow(st, busy);
    $("cal-summary").textContent = ready ? "The scanner is calibrated." :
        missing === 3 ? "The scanner has not been calibrated yet." :
        missing + " of 3 calibration steps still to do.";
}

// Laser alignment: a live reading of how level the laser's line is in the
// picture while the laser is turned in its holder (scand's laser_align job).
var alignNote = null;          // {text, err}: how the last run here ended
var alignWas = false;

function alignShow(st, busy) {
    var running = busy && st.op === "laser_align";
    if (alignWas && !running) {
        alignNote = st.error ? { text: st.error, err: true } :
            { text: st.message === "aborted" ? "Stopped; laser off." : (st.message || ""), err: false };
    }
    if (running) { alignNote = null; }
    alignWas = running;
    $("cal-align").className = "calstep" + (running ? " active" : "");
    $("cal-align-start").style.display = running ? "none" : "";
    $("cal-align-start").disabled = busy;
    $("cal-align-stop").style.display = running ? "" : "none";
    $("cal-align-read").style.display = running ? "flex" : "none";
    var line = $("cal-align-status");
    line.textContent = running ? (st.phase || "Starting…") : alignNote ? alignNote.text : "";
    line.className = "statusline" + (!running && alignNote && alignNote.err ? " err" : "");
    if (!running) { return; }
    var r = st.laser_align, big = $("cal-align-angle");
    if (!r) {
        big.className = "alignbig none";
        big.textContent = "no line";
        $("cal-align-detail").textContent = "The laser line was not found in the picture.";
        return;
    }
    big.className = "alignbig " + (r.grade === "good" ? "good" : r.grade === "ok" ? "ok" : "");
    big.textContent = (r.angle_deg >= 0 ? "+" : "−") + Math.abs(r.angle_deg).toFixed(2) + "°";
    var px = Math.abs(r.rise_px), bits = [];
    bits.push(r.grade === "good" ? "Level." : px < 0.5 ? "Nearly level." :
        "Right end " + px.toFixed(px < 10 ? 1 : 0) + " px " + (r.rise_px > 0 ? "lower" : "higher") +
        " than the left.");
    bits.push("Line " + Math.round(100 * r.row_frac) + "% of the way down the picture, straight to " +
        r.rms_px.toFixed(1) + " px.");
    bits.push("Brightness " + Math.round(r.signal) +
        (r.clipped > 0.02 ? ", too bright: " + Math.round(100 * r.clipped) + "% of the line is saturated." : "."));
    if (r.coverage < 0.6) { bits.push("Seen across only " + Math.round(100 * r.coverage) + "% of the width."); }
    $("cal-align-detail").textContent = bits.join(" ");
}

$("cal-align-start").onclick = function () {
    alignNote = null;
    api("POST", "/calibrate/align", {}).then(function () { alignWas = true; poll(); }).catch(function (e) {
        alignNote = { text: e.message, err: true };
        alignShow({}, false);
    });
};
$("cal-align-stop").onclick = function () { api("POST", "/abort"); };

function calStart(step, btn) {
    var body = {};
    if (step === "lens") {
        body.square_mm = parseFloat($("cal-square").value);
        if (!(body.square_mm > 0)) {
            calNote[step] = { text: "Enter the size of the checkerboard's squares first.", err: true };
            return showCalibration(calState, {});
        }
    } else if (btn.dataset.armed !== "1") {
        // two clicks before the machine moves (confirm() is blocked in the dashboard)
        btn.dataset.armed = "1";
        btn.textContent = "Machine will move — confirm";
        btn.className = "danger";
        setTimeout(function () {
            btn.dataset.armed = "";
            btn.className = "primary";
            btn.textContent = btn.dataset.label;
        }, 6000);
        return;
    }
    btn.dataset.armed = "";
    btn.className = "primary";
    delete calNote[step];
    api("POST", "/calibrate/" + step, body).then(function () {
        calRunning = step;
        poll();
    }).catch(function (e) {
        calNote[step] = { text: e.message, err: true };
        showCalibration(calState, {});
    });
}

Array.prototype.forEach.call(document.querySelectorAll("[data-cal]"), function (btn) {
    btn.onclick = function () { calStart(btn.dataset.cal, btn); };
});
Array.prototype.forEach.call(document.querySelectorAll("[data-calstop]"), function (btn) {
    btn.onclick = function () { api("POST", "/abort"); };
});

// The camera picture in the dialog: one request at a time, about one a
// second, only while the dialog is open.
function calPreview() {
    if (!calOpen) { return; }
    var img = new Image();
    img.onload = function () {
        $("cal-preview").src = img.src;
        $("cal-preview-msg").style.display = "none";
        setTimeout(calPreview, 700);
    };
    img.onerror = function () {
        $("cal-preview-msg").textContent = "No picture from the camera right now.";
        $("cal-preview-msg").style.display = "flex";
        setTimeout(calPreview, 3000);
    };
    img.src = BASE + "/calibrate/preview.jpg?t=" + Date.now();
}

function openCalibration() {
    $("cal-overlay").className = "overlay show";
    if (!calOpen) { calOpen = true; calPreview(); }
}
function closeCalibration() {
    $("cal-overlay").className = "overlay";
    calOpen = false;
}

// ---- laser line check: laser on, the line's brightness / clipping / width live
var lcOpen = false;
function lcPoll() {
    if (!lcOpen) { return; }
    api("GET", "/linecheck").then(function (r) {
        if (!lcOpen) { return; }
        var m = r.reading;
        if (m) {
            $("lc-read").textContent = m.text;
            $("lc-read").style.color = m.verdict === "good" ? "var(--t-ok, #2e9e5b)" :
                (m.verdict === "low" ? "" : "var(--t-err, #d9534f)");
            $("lc-detail").textContent = m.verdict === "none" ? "" :
                "Brightness " + m.peak + " of 255 (most of the line between " + m.peak_lo + " and " + m.peak_hi +
                "); " + Math.round(100 * m.clipped) + "% clipped; line " + m.width_px + " px wide; found across " +
                Math.round(100 * m.found) + "% of the picture.";
            var img = new Image();
            img.onload = function () { $("lc-img").src = img.src; };
            img.src = BASE + "/linecheck.jpg?t=" + Date.now();
        } else if (!r.running) {
            $("lc-read").textContent = "The laser is off (the check ended).";
            $("lc-read").style.color = "";
        }
        setTimeout(lcPoll, 500);
    }).catch(function () { setTimeout(lcPoll, 1500); });
}
function lcStart() {
    $("lc-overlay").className = "overlay show";
    $("lc-read").textContent = "Switching the laser on…";
    $("lc-read").style.color = "";
    $("lc-detail").textContent = "";
    api("POST", "/linecheck", {}).then(function () {
        if (!lcOpen) { lcOpen = true; lcPoll(); }
    }).catch(function (e) { $("lc-read").textContent = "Cannot start: " + e.message; });
}
function lcStop() {
    $("lc-overlay").className = "overlay";
    if (lcOpen) { lcOpen = false; api("POST", "/abort", {}).catch(function () {}); }
}
$("btn-linecheck").onclick = lcStart;
$("lc-close").onclick = lcStop;
$("lc-overlay").onclick = function (e) { if (e.target === $("lc-overlay")) { lcStop(); } };

// ---- find focus: the head height where the laser line is sharpest
var fcOpen = false, fcRunning = false, fcShown = null;
function fcPlot(f) {
    var cv = $("fc-plot"), g = cv.getContext("2d"), W = cv.width, H = cv.height;
    var pts = (f.stops || []).filter(function (s) { return s.width !== null && s.width !== undefined; });
    cv.style.display = pts.length ? "block" : "none";
    if (!pts.length) { return; }
    var z0 = Infinity, z1 = -Infinity, w1 = 0;
    pts.forEach(function (s) { z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z); w1 = Math.max(w1, s.width); });
    var x = function (z) { return 44 + (W - 60) * (z - z0) / Math.max(1e-6, z1 - z0); };
    var y = function (w) { return H - 26 - (H - 40) * w / (w1 * 1.08); };
    g.fillStyle = "#181a1d"; g.fillRect(0, 0, W, H);
    g.strokeStyle = "#444"; g.beginPath(); g.moveTo(44, 8); g.lineTo(44, H - 26); g.lineTo(W - 12, H - 26); g.stroke();
    g.fillStyle = "#9aa0a8"; g.font = "11px sans-serif";
    g.fillText("line width, " + f.unit, 4, 12);
    g.fillText(w1.toFixed(2), 4, y(w1) + 4); g.fillText("0", 30, H - 24);
    g.fillText("Z " + z0.toFixed(2) + " (lowest)", 44, H - 8);
    g.fillText("Z " + z1.toFixed(2) + " (highest)", W - 110, H - 8);
    pts.forEach(function (s) {
        g.fillStyle = s.stage === "fine" ? "#e8e8e8" : "#6f7780";
        g.beginPath(); g.arc(x(s.z), y(s.width), s.stage === "fine" ? 3 : 2.5, 0, 6.3); g.fill();
    });
    g.strokeStyle = "#2e9e5b"; g.beginPath(); g.moveTo(x(f.z), 8); g.lineTo(x(f.z), H - 26); g.stroke();
}
function fcUpdate(st) {
    if (!fcOpen) { return; }
    var running = st.state === "busy" && st.op === "focus";
    var m = st.machine || {};
    fcZ = m.z === undefined ? null : m.z;
    $("fc-height").textContent = (m.z === undefined ? "" : "Head at Z " + m.z.toFixed(3)) +
        (m.z_below_switch === undefined ? "" : ", " + m.z_below_switch.toFixed(3) + " in below the Z switch") +
        (st.z_ref ? " (height last checked " + st.z_ref.when.slice(11, 16) + ")" : "") + ".";
    $("fc-stop").style.display = running ? "" : "none";
    $("fc-start").disabled = st.state === "busy";
    if (running) {
        var pr = st.progress || {};
        $("fc-read").textContent = st.phase + (pr.total ? "  (" + pr.done + "/" + pr.total + ")" : "");
        $("fc-read").style.color = "";
        var img = new Image();
        img.onload = function () { $("fc-img").src = img.src; $("fc-img").style.display = "block"; };
        img.src = BASE + "/focus.jpg?t=" + Date.now();
    } else if (fcRunning) {             // just ended
        var f = st.last_focus;
        if (st.error) {
            $("fc-read").textContent = "Not found: " + st.error;
            $("fc-read").style.color = "var(--t-err, #d9534f)";
        } else if (st.message === "aborted") {
            $("fc-read").textContent = "Stopped. The laser is off; the head is where it stopped.";
        } else if (f) {
            $("fc-read").textContent = f.text;
            $("fc-read").style.color = f.at_end ? "var(--t-err, #d9534f)" : "var(--t-ok, #2e9e5b)";
        }
    }
    if (!running && st.last_focus && fcShown !== st.last_focus.when) {
        fcShown = st.last_focus.when;
        fcPlot(st.last_focus);
        if (!fcRunning && !$("fc-read").textContent) { $("fc-read").textContent = "Last search: " + st.last_focus.text; }
    }
    fcRunning = running;
}
var fcZ = null;                         // the head's Z at the last status
function fcDown() { return $("fc-dir").value === "down"; }
$("fc-dir").onchange = function () {
    $("fc-floor-box").style.display = fcDown() ? "" : "none";
    $("fc-down-note").style.display = fcDown() ? "" : "none";
    var btn = $("fc-start");
    btn.dataset.armed = ""; btn.textContent = "Start"; btn.className = "primary";
};
function fcStart() {
    var btn = $("fc-start"), body = {};
    if (fcDown()) {
        var floor = parseFloat($("fc-floor").value);
        if (isNaN(floor)) {
            $("fc-read").textContent = "Enter the lowest Z the head may go to."; $("fc-read").style.color = "";
            return;
        }
        if (fcZ !== null && floor > fcZ - 0.2) {
            $("fc-read").textContent = "The lowest Z must be at least 0.2 below where the head is now (Z " +
                fcZ.toFixed(3) + ")."; $("fc-read").style.color = "";
            return;
        }
        body.down_to = floor;
    }
    if (btn.dataset.armed !== "1") {    // two clicks before the machine moves
        btn.dataset.armed = "1";
        btn.textContent = fcDown() ? "Machine will move DOWN to Z " + body.down_to + " at most, laser on — confirm" :
            "Machine will move up, laser on — confirm";
        btn.className = "danger";
        setTimeout(function () { btn.dataset.armed = ""; btn.textContent = "Start"; btn.className = "primary"; }, 6000);
        return;
    }
    btn.dataset.armed = ""; btn.textContent = "Start"; btn.className = "primary";
    $("fc-read").textContent = "Starting…"; $("fc-read").style.color = "";
    api("POST", "/focus", body).then(function () { fcRunning = true; })
        .catch(function (e) { $("fc-read").textContent = "Cannot start: " + e.message; });
}
$("btn-focus").onclick = function () { $("fc-overlay").className = "overlay show"; fcOpen = true; fcShown = null; };
$("fc-close").onclick = function () { $("fc-overlay").className = "overlay"; fcOpen = false; };
$("fc-start").onclick = fcStart;
$("fc-stop").onclick = function () { api("POST", "/abort", {}).catch(function () {}); };

$("btn-calibrate").onclick = openCalibration;
$("btn-sweep-cal").onclick = openCalibration;
$("cal-close").onclick = closeCalibration;
$("cal-overlay").onclick = function (e) { if (e.target === $("cal-overlay")) { closeCalibration(); } };

// ---------------------------------------------------------------- polling

// Nothing is shown at the top while all is well; a note appears there only
// when the scanner service or the machine cannot be reached.
function topAlert(text) {
    $("top-alert").textContent = text || "";
    $("top-alert").style.display = text ? "" : "none";
}

var prevBusy = false;
var prevOp = null;

function poll() {
    api("GET", "/status").then(function (st) {
        var busy = st.state === "busy";
        var m = st.machine || {};
        topAlert(m.state === "unreachable" ? "Machine not reachable" : "");

        showCalibration(st.calibration ||
            { camera: !!st.have_mount_cal, mount: !!st.have_mount_cal, laser: !!st.have_mount_cal,
              ready: !!st.have_mount_cal }, st);     // a daemon from before /status had "calibration"

        sideScanReady = !!(st.capabilities && st.capabilities.side_scan);
        var rr = !!(st.capabilities && st.capabilities.rotary);
        if (rr !== rotaryReady) { rotaryReady = rr; $("sw-rotnote").style.display = $("sw-mount").value === "rotary" && !rr ? "" : "none"; }
        $("sw-sidenote").style.display = sweepSideBlocked() ? "" : "none";
        ["btn-sweep", "sw-confirm-go"].forEach(function (id) {
            $(id).disabled = busy || sweepSideBlocked();
        });
        $("btn-abort").style.display = busy ? "" : "none";

        var pr = st.progress || { done: 0, total: 0 };
        $("progress").style.display = busy && pr.total ? "block" : "none";
        if (pr.total) {
            $("progressbar").style.width = (100 * pr.done / pr.total).toFixed(1) + "%";
        }
        if (busy) {
            $("op-status").textContent = st.phase +
                (pr.total ? "  (" + pr.done + "/" + pr.total + (pr.unit ? " " + pr.unit : "") + ")" : "");
            $("op-status").className = "statusline";
        } else if (st.error) {
            $("op-status").textContent = "Error: " + st.error;
            $("op-status").className = "statusline err";
        } else if (st.message) {
            $("op-status").textContent = st.message;
            $("op-status").className = "statusline";
        }

        showStorage(st.storage, busy);
        showSpace();

        if (st.pan) {
            var changed = st.pan.manual !== panInfo.manual || st.pan.heading !== panInfo.heading;
            panInfo = st.pan;
            if (changed) { sweepEstimate(); }
        }

        var cb = $("confirmbar");
        cb.style.display = st.waiting_confirm ? "flex" : "none";
        if (st.waiting_confirm) { $("confirm-msg").textContent = st.waiting_confirm; }

        if ((prevBusy || deletePending) && !busy) {   // an operation just finished
            deletePending = false;
            var done = st.last_sweep && st.last_sweep.session;
            if (done && (prevOp === "sweep" || prevOp === "process" || prevOp === "fillgaps" || prevOp === "texture" ||
                prevOp === "darkpass")) {
                selected = null;   // reload even if it was already shown
                var dh = st.last_sweep.stats && st.last_sweep.stats.dark_holes;
                if (dh && dh.suggest && dh.can_add) { expanded = done; }   // show the Dark pass button
                refreshSessions(done);
            } else {
                refreshSessions();
            }
        }
        fcUpdate(st);
        prevBusy = busy;
        prevOp = busy ? st.op : prevOp;
        pollLive(st);
    }).catch(function () {
        topAlert("Scanner service not reachable");
        ["btn-sweep", "sw-confirm-go"].forEach(function (id) {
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

// ---------------------------------------------------------------- "i" popovers

// Hovering an "i" button shows its text; clicking keeps it open (touch
// screens have no hover) until the next click anywhere.
Array.prototype.forEach.call(document.querySelectorAll(".infobtn"), function (btn) {
    var pop = $(btn.dataset.info), pinned = false;
    function show(on) {
        pop.className = "infopop" + (on ? " show" : "");
        btn.className = "infobtn" + (on && pinned ? " on" : "");
    }
    btn.onmouseenter = function () { show(true); };
    btn.onmouseleave = function () { if (!pinned) { show(false); } };
    btn.onclick = function (e) {
        e.stopPropagation();
        pinned = !pinned;
        show(pinned);
    };
    document.addEventListener("click", function () {
        if (pinned) { pinned = false; show(false); }
    });
});
