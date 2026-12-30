/*
 * Laser Engrave - upload a picture, size and place it, burn it.
 *
 * The page only builds G-code (js/raster.js) and drives the normal FabMo run
 * path. What it has to get right, all learned on the machine:
 *
 *  1. Tool 5 is selected in its OWN run before the job is sent. M4 only fires
 *     on moves planned while tool 5 is already current.
 *  2. The picture goes through the job queue. A large program pasted through
 *     the direct-run route is ended by the engine as soon as it starts.
 *  3. While tool 5 is selected any spindle-on command fires the laser, so
 *     tool 0 is put back when the job ends, however it ends. The file also
 *     ends with T0 M6 in case this page is closed while it runs.
 *  4. Z is only moved for shading (js/layers.js) and for test strips at
 *     several heights. The height the head is at when Burn is pressed is taken
 *     as in focus; the file goes up from there and comes back to it.
 */
(function () {
    "use strict";

    var fabmo = new FabMoDashboard();
    var R = window.LaserRaster;
    var L = window.LaserLayers;
    var SHADE_LEVELS = 33;     // bare + 32 steps of S in the shading burn
    var STRIP_PATCH = 0.3, STRIP_GAP = 0.1; // in
    var LASER_TOOL = 5;
    var $ = function (id) { return document.getElementById(id); };

    var DEFAULTS = {
        width: 3, x: 0, y: 0, scan: "Y", lpi: 100, feed: 360, overscan: 0.15,
        smin: 20, smax: 100, levels: 32, gamma: 1, contrast: 1, brightness: 0,
        dither: false, invert: false, patches: 10,
        // Shading out of focus. Starting guesses, not measured: see the README.
        layered: false, lift: 0.2, spot: 0.03, shadeLpi: 50, shadeSmin: 40, shadeSmax: 150, share: 40,
        stripRows: 1, stripStep: 0.08,
        hatch: "single", angle: 0,
    };
    var NUMBERS = ["width", "x", "y", "lpi", "feed", "overscan", "smin", "smax", "levels", "gamma", "contrast", "brightness", "patches",
        "lift", "spot", "shadeLpi", "shadeSmin", "shadeSmax", "share", "stripRows", "stripStep", "angle"];
    var CHECKS = ["dither", "invert", "layered"];
    var STORE = "laser_engrave.settings.v1";

    var image = null;          // HTMLImageElement of the loaded picture
    var imageName = "";
    var mode = "picture";      // or "strip"
    var built = null;          // result of the last build: {gcode, lines, seconds, travel, ...}
    var status = null;         // latest machine status pushed by the dashboard
    var envelope = null;       // machine.envelope, machine units
    var busy = false;          // a burn sequence is in progress
    var stopAsked = false;

    // ---------- settings ----------

    function loadSettings() {
        var s = {};
        try { s = JSON.parse(localStorage.getItem(STORE) || "{}"); } catch (e) { s = {}; }
        var k;
        for (k in DEFAULTS) {
            if (!(k in s)) s[k] = DEFAULTS[k];
        }
        NUMBERS.forEach(function (id) { $(id).value = s[id]; });
        CHECKS.forEach(function (id) { $(id).checked = !!s[id]; });
        $("scan").value = s.scan === "X" ? "X" : "Y";
        $("hatch").value = s.hatch === "cross" ? "cross" : "single";
    }

    function readSettings() {
        var s = {};
        NUMBERS.forEach(function (id) {
            var v = parseFloat($(id).value);
            s[id] = isFinite(v) ? v : DEFAULTS[id];
        });
        CHECKS.forEach(function (id) { s[id] = $(id).checked; });
        s.scan = $("scan").value;
        s.hatch = $("hatch").value;
        s.angle = Math.max(-45, Math.min(45, Math.round(s.angle)));
        s.lpi = Math.max(20, Math.min(400, Math.round(s.lpi)));
        s.levels = Math.max(2, Math.min(64, Math.round(s.levels)));
        s.patches = Math.max(2, Math.min(20, Math.round(s.patches)));
        s.feed = Math.max(10, s.feed);
        s.overscan = Math.max(0, s.overscan);
        s.smin = Math.max(0, Math.min(1000, Math.round(s.smin)));
        s.smax = Math.max(1, Math.min(1000, Math.round(s.smax)));
        s.width = Math.max(0.1, s.width);
        s.lift = Math.max(0, Math.min(2, s.lift));
        s.spot = Math.max(0.005, Math.min(0.5, s.spot));
        s.shadeLpi = Math.max(10, Math.min(s.lpi, Math.round(s.shadeLpi)));
        s.shadeSmin = Math.max(0, Math.min(1000, Math.round(s.shadeSmin)));
        s.shadeSmax = Math.max(1, Math.min(1000, Math.round(s.shadeSmax)));
        s.share = Math.max(5, Math.min(90, s.share));
        s.stripRows = Math.max(1, Math.min(8, Math.round(s.stripRows)));
        s.stripStep = Math.max(0.01, Math.min(1, s.stripStep));
        try { localStorage.setItem(STORE, JSON.stringify(s)); } catch (e) { /* private mode */ }
        return s;
    }

    // ---------- picture -> darkness ----------

    // Returns {dark, rows, cols}; dark is 0 (bare) .. 1 (darkest), row 0 = top.
    function pictureDark(s) {
        var cols = Math.max(1, Math.round(s.width * s.lpi));
        var rows = Math.max(1, Math.round((cols * image.naturalHeight) / image.naturalWidth));
        // Shrink in halves first: one big drawImage step aliases badly on photos.
        var src = image, sw = image.naturalWidth, sh = image.naturalHeight;
        while (sw / 2 >= cols && sh / 2 >= rows) {
            var half = document.createElement("canvas");
            half.width = Math.floor(sw / 2);
            half.height = Math.floor(sh / 2);
            var hc = half.getContext("2d");
            hc.fillStyle = "#fff";
            hc.fillRect(0, 0, half.width, half.height);
            hc.drawImage(src, 0, 0, half.width, half.height);
            src = half; sw = half.width; sh = half.height;
        }
        var cv = document.createElement("canvas");
        cv.width = cols;
        cv.height = rows;
        var ctx = cv.getContext("2d");
        ctx.fillStyle = "#fff";           // transparent areas are white: not burned
        ctx.fillRect(0, 0, cols, rows);
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(src, 0, 0, cols, rows);
        var d = ctx.getImageData(0, 0, cols, rows).data;
        var dark = new Float32Array(rows * cols);
        for (var i = 0; i < dark.length; i++) {
            var lum = (0.2126 * d[4 * i] + 0.7152 * d[4 * i + 1] + 0.0722 * d[4 * i + 2]) / 255;
            lum = (lum - 0.5) * s.contrast + 0.5 + s.brightness;
            lum = Math.max(0, Math.min(1, lum));
            var v = 1 - lum;
            if (s.invert) v = 1 - v;
            dark[i] = Math.pow(v, s.gamma);
        }
        return { dark: dark, rows: rows, cols: cols };
    }

    // ---------- build + preview ----------

    function fmt(n, places) { return Number(n).toFixed(places === undefined ? 2 : places); }

    function duration(sec) {
        var m = Math.floor(sec / 60), s = Math.round(sec % 60);
        return m ? m + " min " + (s < 10 ? "0" : "") + s + " s" : s + " s";
    }

    // tone: Float32Array(rows*cols), 0 = bare wood .. 1 = darkest
    function drawPreview(tone, rows, cols) {
        var cv = $("preview");
        cv.width = cols;
        cv.height = rows;
        var ctx = cv.getContext("2d");
        var img = ctx.createImageData(cols, rows);
        var bare = [217, 185, 138], burnt = [38, 20, 8];
        for (var i = 0; i < tone.length; i++) {
            var t = tone[i];
            img.data[4 * i] = bare[0] + (burnt[0] - bare[0]) * t;
            img.data[4 * i + 1] = bare[1] + (burnt[1] - bare[1]) * t;
            img.data[4 * i + 2] = bare[2] + (burnt[2] - bare[2]) * t;
            img.data[4 * i + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);
        // show small pictures enlarged, never more than 4x
        var scale = Math.max(1, Math.min(4, Math.floor(520 / Math.max(cols, rows))));
        cv.style.width = cols * scale + "px";
    }

    function toneOf(q, levels, scale) {
        var t = new Float32Array(q.length);
        for (var i = 0; i < q.length; i++) t[i] = (q[i] / (levels - 1)) * (scale === undefined ? 1 : scale);
        return t;
    }

    // How a burn's lines lie, from degrees counter-clockwise from +X.
    function dirText(deg) {
        return deg === 0 ? "along X" : deg === 90 ? "along Y" : "at " + deg + "° from X";
    }

    // The head's Z now, in inches: the height taken as in focus. null if not known yet.
    function headZ() {
        if (!status || typeof status.posz !== "number") return null;
        return status.posz * (status.unit === "mm" ? 1 / 25.4 : 1);
    }

    function rebuild() {
        var s = readSettings();
        $("gammaOut").textContent = fmt(s.gamma);
        $("contrastOut").textContent = fmt(s.contrast);
        $("brightnessOut").textContent = fmt(s.brightness);
        $("layeredRows").hidden = !s.layered;
        built = null;
        var layered = mode === "picture" && s.layered;
        var heights = mode === "strip" ? s.stripRows : 1;
        var movesZ = layered || heights > 1;
        $("showRow").hidden = true;
        var z0 = headZ();
        if (mode !== "strip" && !image) {
            $("facts").innerHTML = "";
            $("warn").textContent = "";
            setButtons();
            return;
        }
        var zf = z0 === null ? 0 : z0;   // without a position the file is not usable: blocked below
        var passes = [], src, levels, name, q, sValues, split = null, n;
        if (mode === "strip") {
            src = R.stripDark(s.patches, STRIP_PATCH, s.lpi, s.scan);
            levels = src.levels;
            name = "test strip S" + R.sTable(levels, s.smin, s.smax)[1] + "-" + s.smax + (heights > 1 ? " at " + heights + " heights" : "");
            $("previewTitle").textContent = "Preview: darkness test strip" + (heights > 1 ? " (one of " + heights + ", side by side)" : "");
            q = R.quantize(src.dark, src.rows, src.cols, levels, false);
            for (n = 0; n < heights; n++) {
                var off = n * (STRIP_PATCH + STRIP_GAP);
                var p = {
                    q: q, rows: src.rows, cols: src.cols, lpi: s.lpi, smin: s.smin, smax: s.smax, levels: levels,
                    x: s.x + (s.scan === "Y" ? off : 0), y: s.y + (s.scan === "Y" ? 0 : off),
                    label: n ? "raised " + fmt(n * s.stripStep, 3) + " in" : "in focus",
                };
                if (heights > 1) p.z = zf + n * s.stripStep;
                passes.push(p);
            }
            drawPreview(toneOf(q, levels), src.rows, src.cols);
            sValues = R.sTable(levels, s.smin, s.smax).slice(1).join(", ");
        } else {
            src = pictureDark(s);
            levels = s.dither ? 2 : s.levels;
            name = imageName;
            $("previewTitle").textContent = "Preview";
            $("height").value = fmt(src.rows / s.lpi);
            // Direction of the main burn's lines, degrees from +X, and of a burn crossing it.
            var phi = (((s.scan === "Y" ? 90 : 0) + s.angle) % 180 + 180) % 180;
            var crossPhi = (phi + 90) % 180;
            var cross = s.hatch === "cross";
            // One burn of `tone` (rows x cols at lpi, lower-left at the corner) with its lines at
            // `deg`. Along X or Y the lines are the picture's own rows or columns; at any other
            // angle, or when `turn` is set, the picture is sampled again on a turned grid.
            var burnOf = function (tone, rows, cols, lpi, deg, lv, dither, smin, smax, label, turn) {
                var p = { lpi: lpi, x: s.x, y: s.y, smin: smin, smax: smax, levels: lv, label: label, deg: deg };
                if (!turn && (deg === 0 || deg === 90)) {
                    p.q = R.quantize(tone, rows, cols, lv, dither);
                    p.rows = rows; p.cols = cols; p.scan = deg ? "Y" : "X";
                    p.at = function (X, Y) {
                        var c = Math.max(0, Math.min(cols - 1, Math.floor(X * lpi))), r = Math.max(0, Math.min(rows - 1, Math.floor(Y * lpi)));
                        return p.q[(rows - 1 - r) * cols + c] / (lv - 1);
                    };
                } else {
                    var g = R.turned(tone, rows, cols, lpi, lpi, deg);
                    p.q = R.maskOff(R.quantize(g.dark, g.rows, g.cols, lv, dither), g.mask);
                    p.rows = g.rows; p.cols = g.cols; p.turn = g;
                    p.at = function (X, Y) { return R.turnedAt(p.q, g, X, Y) / (lv - 1); };
                }
                p.scale = 1;
                return p;
            };
            var detailS = levels === 2 ? "S" + s.smax + " dots" : "S" + s.smin + " to S" + s.smax + " in " + (levels - 1) + " steps";
            if (layered) {
                split = L.split(src.dark, src.rows, src.cols, { lpi: s.lpi, shadeLpi: s.shadeLpi, spot: s.spot, share: s.share / 100 });
                var sp = burnOf(split.shade, split.shadeRows, split.shadeCols, split.shadeLpi, cross ? crossPhi : phi,
                    SHADE_LEVELS, false, s.shadeSmin, s.shadeSmax, "shading, raised " + fmt(s.lift, 3) + " in");
                if (!sp.turn) {
                    // A scan line is burned along the low edge of its row of pixels, so a coarse
                    // row sits lower than the fine rows it covers. Move it up by the difference.
                    var shift = (1 / split.shadeLpi - 1 / s.lpi) / 2;
                    if (sp.scan === "Y") sp.x += shift; else sp.y += shift;
                }
                sp.z = zf + s.lift;
                sp.scale = split.share;
                var dp = burnOf(split.detail, src.rows, src.cols, s.lpi, phi, levels, s.dither, s.smin, s.smax, "detail, in focus");
                dp.z = zf;
                passes.push(sp, dp);
                sValues = "shading S" + s.shadeSmin + " to S" + s.shadeSmax + "; detail " + detailS;
            } else if (cross) {
                // Two burns of the whole picture at right angles. Each is asked for the tone that,
                // burned twice, gives the picture's (the light left is the product: see layers.js),
                // so black is burned by both and a light grey is shared between them.
                var half = new Float32Array(src.dark.length);
                for (n = 0; n < half.length; n++) half[n] = 1 - Math.sqrt(1 - src.dark[n]);
                passes.push(burnOf(half, src.rows, src.cols, s.lpi, phi, levels, s.dither, s.smin, s.smax, "first hatch", true));
                passes.push(burnOf(half, src.rows, src.cols, s.lpi, crossPhi, levels, s.dither, s.smin, s.smax, "second hatch", true));
                sValues = detailS + ", twice";
            } else {
                passes.push(burnOf(src.dark, src.rows, src.cols, s.lpi, phi, levels, s.dither, s.smin, s.smax, undefined));
                sValues = detailS;
            }
            // Preview: what the chosen burns leave, on the picture's own grid.
            var show = $("show").value, tone = new Float32Array(src.rows * src.cols);
            $("showRow").hidden = passes.length < 2;
            $("show").options[1].textContent = passes.length > 1 ? "First burn: " + passes[0].label : "First burn";
            $("show").options[2].textContent = passes.length > 1 ? "Second burn: " + passes[1].label : "Second burn";
            var shown = passes.filter(function (p, i) { return passes.length < 2 || show === "result" || (show === "first") === (i === 0); });
            for (var r = 0; r < src.rows; r++) {
                for (var c = 0; c < src.cols; c++) {
                    var X = (c + 0.5) / s.lpi, Y = (src.rows - r - 0.5) / s.lpi, light = 1;
                    for (n = 0; n < shown.length; n++) light *= 1 - shown[n].scale * shown[n].at(X, Y);
                    tone[r * src.cols + c] = 1 - light;
                }
            }
            drawPreview(tone, src.rows, src.cols);
        }
        var b = R.program(passes, { feed: s.feed, scan: s.scan, overscan: s.overscan, name: name, endZ: movesZ ? zf : undefined });
        b.name = name;
        b.movesZ = movesZ;
        b.focusZ = z0;
        b.topZ = movesZ ? zf + (layered ? s.lift : (heights - 1) * s.stripStep) : null;
        built = b;

        var t = b.travel;
        var facts = [
            ["Burned size", fmt(b.width) + " × " + fmt(b.height) + " in" + (mode === "strip" ? "" : " (" + src.cols + " × " + src.rows + " px)")],
            ["Head travel", "X " + fmt(t.xmin) + " to " + fmt(t.xmax) + ", Y " + fmt(t.ymin) + " to " + fmt(t.ymax) + " in"],
            ["Scan lines", b.lines + " " + (mode === "strip" ? "along " + s.scan : passes.map(function (p) { return dirText(p.deg); })
                .filter(function (d, i, a) { return a.indexOf(d) === i; }).join(" and ")) + ", " + b.gcodeLines.toLocaleString() + " lines of G-code"],
            ["Time", "about " + duration(b.seconds)],
            ["S values", sValues],
        ];
        if (layered) {
            facts.push(["Burns", "shading " + dirText(passes[0].deg) + " at " + fmt(split.shadeLpi, 1) + " lines/in (" + b.passes[0].lines + " lines, " +
                duration(b.passes[0].seconds) + "), then detail " + dirText(passes[1].deg) + " at " + s.lpi + " lines/in (" + b.passes[1].lines +
                " lines, " + duration(b.passes[1].seconds) + ")"]);
        } else if (passes.length > 1 && mode !== "strip") {
            facts.push(["Burns", "the whole picture twice: " + dirText(passes[0].deg) + " (" + duration(b.passes[0].seconds) + "), then " +
                dirText(passes[1].deg) + " (" + duration(b.passes[1].seconds) + ")"]);
        }
        if (movesZ && z0 !== null) {
            facts.push(["Z", "in focus at " + fmt(z0, 3) + " in (where the head is now), up to " + fmt(b.topZ, 3) + " in, back to " + fmt(z0, 3) + " in at the end"]);
        }
        $("facts").innerHTML = facts.map(function (f) { return "<dt>" + f[0] + "</dt><dd>" + f[1] + "</dd>"; }).join("");

        var warn = [];
        var limit = R.maxS(s.feed);
        var top = layered ? Math.max(s.smax, s.shadeSmax) : s.smax;
        b.blocked = top > limit;
        if (b.blocked) warn.push("Darkest S " + top + " is too high for " + s.feed + " in/min: above S" + limit +
            " the laser's pulses run together and the beam can stay on. Burn is disabled. Lower the darkest S or the feed rate (slower burns darker).");
        if (movesZ && z0 === null) {
            b.blocked = true;
            warn.push("The head's height is not known yet, so the Z moves cannot be worked out. Burn is disabled.");
        }
        if (s.smin >= s.smax && levels > 2) warn.push("Lightest S is not below darkest S: every grey will burn the same.");
        if (layered && s.shadeSmin >= s.shadeSmax) warn.push("Lightest shading S is not below darkest shading S: every shade will burn the same.");
        if (layered && 1 / split.shadeLpi > s.spot) warn.push("Shading lines are " + fmt(1 / split.shadeLpi, 3) + " in apart, wider than the " +
            fmt(s.spot, 3) + " in spot: expect stripes. Raise the shading resolution or the head.");
        if (layered && b.passes[0].lines === 0) warn.push("The shading burn is empty: no area of the picture is dark over a wide enough patch. Only the detail burn will run.");
        if (b.lines === 0) warn.push("Nothing to burn: the picture is all white at these settings.");
        if (envelope && status) {
            var k = status.unit === "mm" ? 1 / 25.4 : 1; // envelope is in machine units
            if (t.xmin < envelope.xmin * k || t.xmax > envelope.xmax * k || t.ymin < envelope.ymin * k || t.ymax > envelope.ymax * k) {
                warn.push("Head travel goes outside the machine's work area (X " + fmt(envelope.xmin * k) + " to " + fmt(envelope.xmax * k) +
                    ", Y " + fmt(envelope.ymin * k) + " to " + fmt(envelope.ymax * k) + " in).");
            }
        }
        $("warn").textContent = warn.join(" ");
        setButtons();
    }

    var rebuildTimer = null;
    function rebuildSoon() {
        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(rebuild, 150);
    }

    function setButtons() {
        var ready = !!built && built.lines > 0 && !built.blocked;
        var idle = status && status.state === "idle";
        $("download").disabled = !built || built.lines === 0;
        $("burn").disabled = !ready || !idle || busy;
        $("burn").title = !ready ? "" : !idle ? "The machine must be idle" : "";
        $("stripBtn").hidden = mode === "strip";
        $("pictureBtn").hidden = mode !== "strip";
        $("stop").hidden = !busy;
    }

    // ---------- picture loading ----------

    function loadFile(file) {
        if (!file || !/^image\//.test(file.type)) {
            $("picInfo").textContent = "That file is not a picture.";
            return;
        }
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
            image = img;
            imageName = file.name.replace(/\.[^.]+$/, "");
            mode = "picture";
            $("picInfo").textContent = file.name + " — " + img.naturalWidth + " × " + img.naturalHeight + " px";
            rebuild();
        };
        img.onerror = function () { $("picInfo").textContent = "Could not read " + file.name + "."; };
        img.src = url;
    }

    // ---------- machine ----------

    function log(msg) {
        var el = $("log");
        el.textContent += new Date().toTimeString().slice(0, 8) + "  " + msg + "\n";
        el.scrollTop = el.scrollHeight;
    }

    function onStatus(s) {
        status = s;
        var u = s.unit === "mm" ? "mm" : "in";
        $("machine").textContent = s.state + "  ·  X " + fmt(s.posx, 3) + "  Y " + fmt(s.posy, 3) + "  Z " + fmt(s.posz, 3) + " " + u;
        setButtons();
    }

    // Ask G2 which tool is current. /g2/raw is a development route and may not
    // exist on every engine: then the answer is null (unknown), not an error.
    function currentTool(cb) {
        fetch("/g2/raw", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cmd: { tool: null } }),
        }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
            var resp = j && j.data && j.data.response;
            cb(resp && typeof resp.tool === "number" ? resp.tool : null);
        }).catch(function () { cb(null); });
    }

    function checkToolBanner() {
        if (busy) return;
        currentTool(function (tool) { $("toolBanner").hidden = tool !== LASER_TOOL; });
    }

    // Call cb(true) once the machine has been idle for `ms` without a break,
    // cb(false) on a state that needs the operator or after `timeout` ms.
    // Works from pushed status only; a status is requested once at the start.
    function whenSettled(ms, timeout, cb) {
        var t0 = Date.now(), idleSince = null;
        fabmo.requestStatus(function () {});
        var timer = setInterval(function () {
            var st = status && status.state;
            if (st === "idle") {
                idleSince = idleSince || Date.now();
                if (Date.now() - idleSince >= ms) { clearInterval(timer); cb(true); }
            } else {
                idleSince = null;
                if (Date.now() - t0 > timeout) { clearInterval(timer); cb(false); }
            }
        }, 250);
    }

    function runAndSettle(code, cb) {
        fabmo.runGCode(code, function (err) {
            if (err) return cb(false, err);
            // give the run a moment to leave idle before watching for idle again
            setTimeout(function () { whenSettled(3000, 30000, function (ok) { cb(ok); }); }, 700);
        });
    }

    function restoreTool(cb) {
        whenSettled(3000, 60000, function (ok) {
            if (!ok) {
                log("Machine is not idle (" + (status && status.state) + "): tool 0 NOT restored.");
                $("toolBanner").hidden = false;
                return cb && cb(false);
            }
            runAndSettle("M5\nT0 M6\n", function () {
                currentTool(function (tool) {
                    if (tool === LASER_TOOL) {
                        log("Tool 5 is STILL selected.");
                        $("toolBanner").hidden = false;
                        return cb && cb(false);
                    }
                    log(tool === 0 ? "Tool 0 restored." : "Tool 0 requested (could not read it back).");
                    $("toolBanner").hidden = true;
                    cb && cb(true);
                });
            });
        });
    }

    function finish(msg) {
        log(msg);
        restoreTool(function () {
            busy = false;
            $("run").hidden = true;
            setButtons();
        });
    }

    function burn() {
        if (busy || !built || built.blocked) return;
        var job = built;
        if (job.movesZ && (headZ() === null || Math.abs(headZ() - job.focusZ) > 0.002)) {
            $("log").textContent = "";
            return log("Z has moved since Burn was pressed (the file was made for focus at " + fmt(job.focusZ, 3) + " in). Nothing burned: press Burn again.");
        }
        busy = true;
        stopAsked = false;
        $("log").textContent = "";
        $("run").hidden = false;
        $("runBar").value = 0;
        $("runText").textContent = "Selecting the laser tool…";
        setButtons();

        fabmo.getJobsInQueue(function (err, jobs) {
            if (err || !jobs) { busy = false; $("run").hidden = true; setButtons(); return log("Could not read the job queue: " + err); }
            if ((jobs.pending && jobs.pending.length) || (jobs.running && jobs.running.length)) {
                busy = false; $("run").hidden = true; setButtons();
                return log("The job queue is not empty. Clear it in the Job Manager first, so this burn is the job that runs.");
            }
            log("Selecting tool " + LASER_TOOL + " in its own run…");
            runAndSettle("T" + LASER_TOOL + " M6\n", function (ok, err2) {
                if (!ok) return finish("Tool select did not finish" + (err2 ? ": " + err2 : "") + ". Nothing burned.");
                if (stopAsked) return finish("Stopped before the burn started.");
                currentTool(function (tool) {
                    if (tool !== null && tool !== LASER_TOOL) return finish("G2 reports tool " + tool + ", not " + LASER_TOOL + ". Nothing burned.");
                    log(tool === LASER_TOOL ? "G2 reports tool 5." : "Could not read the tool back; carrying on.");
                    var filename = "laser_" + job.name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 40) + ".nc";
                    fabmo.submitJob({
                        file: job.gcode, filename: filename, name: "Laser: " + job.name,
                        description: fmt(job.width) + " x " + fmt(job.height) + " in, " + job.lines + " scan lines" +
                            (job.movesZ ? ", Z " + fmt(job.focusZ, 3) + " to " + fmt(job.topZ, 3) + " in" : ""),
                    }, { stayHere: true }, function (err3) {
                        if (err3) return finish("Could not submit the job: " + err3);
                        if (stopAsked) return finish("Stopped before the burn started. The job is still in the queue: delete it in the Job Manager.");
                        log("Job submitted. Starting…");
                        fabmo.runNext(function (err4) {
                            if (err4) return finish("The job did not start: " + err4 + ". It is still in the queue: delete it in the Job Manager.");
                            watchJob(job);
                        });
                    });
                });
            });
        });
    }

    // Follow the running job from pushed status. Ends when the machine has been
    // idle for 4 s. Quits the job if the laser toolhead goes off while the head
    // is still moving (the head would carry on with no beam).
    function watchJob(job) {
        var t0 = Date.now(), idleSince = null, beamOffSince = null, seenRunning = false, quitSent = false;
        $("runText").textContent = "Burning…";
        var timer = setInterval(function () {
            var s = status || {};
            var st = s.state;
            if (st === "running" || st === "paused") seenRunning = true;
            if (st === "idle") {
                idleSince = idleSince || Date.now();
                if (Date.now() - idleSince >= 4000 && (seenRunning || Date.now() - t0 > 15000)) {
                    clearInterval(timer);
                    var secs = Math.round((Date.now() - t0) / 1000);
                    // A job stopped part-way can leave the head raised. The next burn takes the
                    // head's height as in focus, so say so now.
                    if (job.movesZ && headZ() !== null && Math.abs(headZ() - job.focusZ) > 0.002) {
                        log("Z IS NOT AT THE FOCUS HEIGHT: it is at " + fmt(headZ(), 3) + " in and focus was " + fmt(job.focusZ, 3) +
                            " in. Move Z back to " + fmt(job.focusZ, 3) + " in before burning again.");
                    }
                    return finish(quitSent ? "Burn stopped after " + duration(secs) + "." :
                        seenRunning ? "Burn finished in " + duration(secs) + "." : "The job never started running.");
                }
                return;
            }
            idleSince = null;
            if (s.line && job.gcodeLines) {
                $("runBar").value = Math.min(1, s.line / job.gcodeLines);
                $("runText").textContent = (st === "paused" ? "Paused" : "Burning") + " — line " + s.line + " of " + job.gcodeLines +
                    ", about " + duration(Math.max(0, job.seconds * (1 - s.line / job.gcodeLines))) + " left";
            }
            if (st === "running" && Date.now() - t0 > 5000 && !quitSent) {
                if (!s.spc) {
                    beamOffSince = beamOffSince || Date.now();
                    if (Date.now() - beamOffSince > 2500) {
                        quitSent = true;
                        log("The laser toolhead went off while the head was still moving: stopping the job.");
                        fabmo.stop(function () {});
                    }
                } else {
                    beamOffSince = null;
                }
            }
            if (stopAsked && !quitSent) {
                quitSent = true;
                log("Stop pressed: stopping the job.");
                fabmo.stop(function () {});
            }
        }, 300);
    }

    // ---------- wiring ----------

    function download() {
        rebuild();              // Z moves are worked out from where the head is now
        if (!built) return;
        var a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([built.gcode], { type: "text/plain" }));
        a.download = "laser_" + built.name.replace(/[^A-Za-z0-9_-]+/g, "_") + ".nc";
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    function init() {
        loadSettings();
        NUMBERS.concat(CHECKS, ["scan", "show", "hatch"]).forEach(function (id) {
            if (id === "height") return;
            $(id).addEventListener("input", rebuildSoon);
            $(id).addEventListener("change", rebuildSoon);
        });
        // Height drives width through the picture's proportions.
        $("height").addEventListener("change", function () {
            var h = parseFloat($("height").value);
            if (image && isFinite(h) && h > 0) {
                $("width").value = fmt((h * image.naturalWidth) / image.naturalHeight);
                rebuild();
            }
        });

        var drop = $("drop");
        drop.addEventListener("click", function () { $("file").click(); });
        $("file").addEventListener("change", function () { loadFile($("file").files[0]); });
        ["dragenter", "dragover"].forEach(function (ev) {
            drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add("over"); });
        });
        ["dragleave", "drop"].forEach(function (ev) {
            drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove("over"); });
        });
        drop.addEventListener("drop", function (e) { loadFile(e.dataTransfer.files[0]); });

        $("useHere").addEventListener("click", function () {
            if (!status) return;
            var k = status.unit === "mm" ? 1 / 25.4 : 1;
            $("x").value = fmt(status.posx * k, 3);
            $("y").value = fmt(status.posy * k, 3);
            rebuild();
        });
        $("stripBtn").addEventListener("click", function () { mode = "strip"; rebuild(); });
        $("pictureBtn").addEventListener("click", function () { mode = "picture"; rebuild(); });
        $("download").addEventListener("click", download);

        // No confirm(): the app runs in a sandboxed frame. Inline confirmation instead.
        $("burn").addEventListener("click", function () {
            rebuild();          // Z moves are worked out from where the head is now
            if (!built || built.blocked || built.lines === 0) return;
            var t = built.travel;
            $("confirmText").textContent = "This moves the machine and fires the laser now: " + built.name + ", " +
                fmt(built.width) + " × " + fmt(built.height) + " in, head travel X " + fmt(t.xmin) + " to " + fmt(t.xmax) +
                ", Y " + fmt(t.ymin) + " to " + fmt(t.ymax) + ", about " + duration(built.seconds) + ". " +
                (built.movesZ ? "Z MOVES: the head is taken to be in focus where it is now (" + fmt(built.focusZ, 3) + " in), goes up to " +
                    fmt(built.topZ, 3) + " in and comes back to " + fmt(built.focusZ, 3) + " in at the end." : "Z stays where it is.");
            $("confirm").hidden = false;
        });
        $("confirmNo").addEventListener("click", function () { $("confirm").hidden = true; });
        $("confirmYes").addEventListener("click", function () { $("confirm").hidden = true; burn(); });
        $("stop").addEventListener("click", function () { stopAsked = true; $("runText").textContent = "Stopping…"; });
        $("restoreTool").addEventListener("click", function () {
            if (busy) return;
            busy = true; setButtons();
            restoreTool(function () { busy = false; setButtons(); });
        });

        fabmo.on("status", onStatus);
        fabmo.requestStatus(function (err, s) { if (!err && s) onStatus(s); });
        fabmo.getConfig(function (err, cfg) {
            if (!err && cfg && cfg.machine && cfg.machine.envelope) { envelope = cfg.machine.envelope; rebuildSoon(); }
        });
        checkToolBanner();
        rebuild();
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
})();
