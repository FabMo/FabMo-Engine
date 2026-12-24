/*
 * runtime/planner_model.js
 *
 * Predicts how fast G2 will actually run a file, and reports on it. Nothing
 * here changes a setting or a file.
 *
 * On a file made of many short moves (a 3D finish pass, a raster) the feed
 * rate in the file is only a ceiling. The speed the tool really runs at is
 * decided by the firmware's motion planner from three things: the shape of
 * the path, the jerk settings, and the junction integration time ("jt").
 * A feed set far above what the path can hold buys almost no time; the tool
 * just surges toward it and brakes for the next corner, and that uneven speed
 * can show on the cut surface.
 *
 * The rules modelled are the ones in FabMo-G2-Core (plan_line.cpp,
 * plan_zoid.cpp, canonical_machine.cpp):
 *
 *   corner speed     for each axis, v <= (sqrt(3)/10) * T^2 * jerk / delta,
 *                    T = jt / 1000, delta = change in that axis's share of
 *                    the direction between the two moves
 *   speed change     the length needed to go from v0 to v1 is
 *                    q / (2 sqrt(jerk)) * sqrt(|v1 - v0|) * (v1 + v0)
 *   shortest move    a move may not take less than MIN_BLOCK_MS
 *
 * Checked against the firmware on a bench controller (Dec 2026): 25,000 moves
 * of a 3D finish file, predicted 11.1 minutes, ran in 11.1 minutes.
 *
 * Not modelled, and reported as "not supported" rather than guessed at:
 * arcs (G2/G3), rotary moves, relative (G91) files. Feed override, pauses,
 * tool changes and spindle ramp time are not included in the times.
 *
 *   analyze(gcode, settings) -> report
 *     settings: { units: "in" | "mm",
 *                 jerk_xy, jerk_z,       as in the settings (x 1e6 units/min^3)
 *                 jt,                    junction integration time
 *                 rapid_xy, rapid_z }    jog speeds, units/sec
 *
 * Speeds in the report are units/sec and times are seconds.
 */

var MIN_BLOCK_MS = 2.0; // sbv300: MIN_SEGMENT_MS 1.0, a move is at least two segments
var MIN_BLOCK_MIN = MIN_BLOCK_MS / 60000;
var Q = 2.40281141413; // sqrt(10) / 3^(1/4)
var JUNCTION_MULT = Math.sqrt(3) / 10;
var JERK_MULTIPLIER = 1e6;

// A lower feed is suggested when it costs no more than this much cutting time.
var SUGGEST_TIME_COST = 0.05;
// ...and only when it is at least this much below the feed in the file.
var SUGGEST_MIN_REDUCTION = 0.1;
// Speed steadiness is judged over stretches of cutting path this long (mm).
var WINDOW_MM = 250;

var REPORT_VERSION = 1;

// ---------------------------------------------------------------------------
// Reading the g-code into moves
// ---------------------------------------------------------------------------

// Words that do not interrupt motion: unit and distance mode, plane, feed
// mode, coordinate system selection. Anything else that is not a move (an M
// code, a dwell, an offset change) is treated as a stop, which is the safe
// assumption for a time estimate.
var PASSIVE_G = {
    17: 1,
    18: 1,
    19: 1,
    20: 1,
    21: 1,
    54: 1,
    55: 1,
    56: 1,
    57: 1,
    58: 1,
    59: 1,
    61: 1,
    64: 1,
    90: 1,
    93: 1,
    94: 1,
};

function parseMoves(gcode, unitsToMm) {
    var lines = String(gcode || "").split("\n");
    var cap = lines.length;
    var len = new Float64Array(cap);
    var ux = new Float64Array(cap);
    var uy = new Float64Array(cap);
    var uz = new Float64Array(cap);
    var feed = new Float64Array(cap); // mm/min; unused for rapids
    var rapid = new Uint8Array(cap);
    var stop = new Uint8Array(cap); // the move starts from rest
    var n = 0;

    var pos = [0, 0, 0];
    var rot = { A: null, B: null, C: null };
    var motion = 0;
    var f = 0;
    var scale = unitsToMm;
    var pendingStop = true;
    var out = { arcs: 0, rotary: 0, relative: false, maxFeed: 0 };
    var wordRe = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;

    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line) continue;
        if (line.indexOf("(") !== -1) line = line.replace(/\([^)]*\)/g, "");
        var semi = line.indexOf(";");
        if (semi !== -1) line = line.slice(0, semi);
        line = line.toUpperCase();

        var target = null;
        var hasAxis = false;
        var rotaryMoved = false;
        var interrupts = false;
        var m;
        wordRe.lastIndex = 0;
        while ((m = wordRe.exec(line)) !== null) {
            var letter = m[1];
            var value = parseFloat(m[2]);
            switch (letter) {
                case "N":
                    break;
                case "G":
                    if (value === 0 || value === 1 || value === 2 || value === 3) {
                        motion = value;
                    } else if (value === 20) {
                        scale = 25.4;
                    } else if (value === 21) {
                        scale = 1;
                    } else if (value === 91) {
                        out.relative = true;
                    } else if (!PASSIVE_G[value]) {
                        interrupts = true;
                    }
                    break;
                case "X":
                case "Y":
                case "Z":
                    if (!target) target = pos.slice();
                    target[letter === "X" ? 0 : letter === "Y" ? 1 : 2] = value * scale;
                    hasAxis = true;
                    break;
                case "A":
                case "B":
                case "C":
                    if (rot[letter] !== null && rot[letter] !== value) rotaryMoved = true;
                    rot[letter] = value;
                    break;
                case "F":
                    f = value * scale;
                    break;
                case "I":
                case "J":
                case "K":
                case "R":
                case "P":
                    break;
                default:
                    // M, T, S and anything unexpected
                    interrupts = true;
            }
        }

        if (interrupts) {
            // A probe, a dwell, an output change: whatever moves are on this
            // line are not ordinary planned motion.
            if (target) pos = target;
            pendingStop = true;
            continue;
        }
        if (rotaryMoved) {
            out.rotary++;
            if (target) pos = target;
            pendingStop = true;
            continue;
        }
        if (!hasAxis) continue;
        if (motion === 2 || motion === 3) {
            out.arcs++;
            pos = target;
            pendingStop = true;
            continue;
        }

        var dx = target[0] - pos[0];
        var dy = target[1] - pos[1];
        var dz = target[2] - pos[2];
        var l = Math.sqrt(dx * dx + dy * dy + dz * dz);
        pos = target;
        if (l < 1e-9) continue;
        len[n] = l;
        ux[n] = dx / l;
        uy[n] = dy / l;
        uz[n] = dz / l;
        rapid[n] = motion === 0 ? 1 : 0;
        feed[n] = f;
        if (!rapid[n] && f > out.maxFeed) out.maxFeed = f;
        stop[n] = pendingStop ? 1 : 0;
        pendingStop = false;
        n++;
    }

    out.n = n;
    out.len = len;
    out.ux = ux;
    out.uy = uy;
    out.uz = uz;
    out.feed = feed;
    out.rapid = rapid;
    out.stop = stop;
    return out;
}

// ---------------------------------------------------------------------------
// The planner
// ---------------------------------------------------------------------------

// Length needed to change speed between a and b (k = q / (2 sqrt(jerk))).
function rampLength(a, b, k) {
    return k * Math.sqrt(Math.abs(b - a)) * (a + b);
}

// Highest speed reachable from v0 over length l.
function reach(v0, l, k) {
    var lo = 0;
    var hi = Math.pow(l / k, 2 / 3); // exact when v0 is 0, an upper bound otherwise
    for (var it = 0; it < 30; it++) {
        var d = (lo + hi) / 2;
        if (k * Math.sqrt(d) * (2 * v0 + d) <= l) lo = d;
        else hi = d;
    }
    return v0 + lo;
}

// Length-weighted percentile of speed. pairs: [[speed, length], ...] sorted.
function weightedPercentile(pairs, total, fraction) {
    var want = total * fraction;
    var acc = 0;
    for (var i = 0; i < pairs.length; i++) {
        acc += pairs[i][1];
        if (acc >= want) return pairs[i][0];
    }
    return pairs.length ? pairs[pairs.length - 1][0] : 0;
}

/*
 * Run the planning rules over the moves.
 *   p: { jerk: [x, y, z] in mm/min^3, jt, feedCap (mm/min), rapidXY, rapidZ (mm/min) }
 * Returns totals in mm and minutes.
 */
function plan(moves, p) {
    var n = moves.n;
    var len = moves.len,
        ux = moves.ux,
        uy = moves.uy,
        uz = moves.uz;
    var cruise = new Float64Array(n);
    var k = new Float64Array(n);
    var v = new Float64Array(n + 1); // speed at the start of each move; v[n] = 0
    var jx = p.jerk[0],
        jy = p.jerk[1],
        jz = p.jerk[2];
    var T = p.jt / 1000;
    var ax = JUNCTION_MULT * T * T * jx;
    var ay = JUNCTION_MULT * T * T * jy;
    var az = JUNCTION_MULT * T * T * jz;
    var i;

    for (i = 0; i < n; i++) {
        var cx = Math.abs(ux[i]),
            cy = Math.abs(uy[i]),
            cz = Math.abs(uz[i]);
        var j = Infinity;
        if (cx > 1e-9) j = Math.min(j, jx / cx);
        if (cy > 1e-9) j = Math.min(j, jy / cy);
        if (cz > 1e-9) j = Math.min(j, jz / cz);
        k[i] = Q / (2 * Math.sqrt(j));

        var c;
        if (moves.rapid[i]) {
            // each axis at no more than its own jog speed
            var t = Math.max((cx * len[i]) / p.rapidXY, (cy * len[i]) / p.rapidXY, (cz * len[i]) / p.rapidZ);
            c = len[i] / t;
        } else {
            c = Math.min(moves.feed[i] > 0 ? moves.feed[i] : p.feedCap, p.feedCap);
        }
        cruise[i] = Math.min(c, len[i] / MIN_BLOCK_MIN);
    }

    for (i = 1; i < n; i++) {
        if (moves.stop[i]) {
            v[i] = 0;
            continue;
        }
        var lim = Math.min(cruise[i - 1], cruise[i]);
        var d = Math.abs(ux[i - 1] - ux[i]);
        if (d > 1e-6) lim = Math.min(lim, ax / d);
        d = Math.abs(uy[i - 1] - uy[i]);
        if (d > 1e-6) lim = Math.min(lim, ay / d);
        d = Math.abs(uz[i - 1] - uz[i]);
        if (d > 1e-6) lim = Math.min(lim, az / d);
        v[i] = lim;
    }
    v[0] = 0;
    v[n] = 0;
    for (i = 0; i < n; i++) {
        var fwd = reach(v[i], len[i], k[i]);
        if (fwd < v[i + 1]) v[i + 1] = fwd;
    }
    for (i = n - 1; i >= 0; i--) {
        var back = reach(v[i + 1], len[i], k[i]);
        if (back < v[i]) v[i] = back;
    }

    var total = 0,
        cutTime = 0,
        cutLen = 0;
    var swingSum = 0,
        swingLen = 0;
    var win = [],
        winLen = 0;
    function closeWindow() {
        if (!win.length) return;
        win.sort(function (a, b) {
            return a[0] - b[0];
        });
        var s = weightedPercentile(win, winLen, 0.9) - weightedPercentile(win, winLen, 0.1);
        swingSum += s * winLen;
        swingLen += winLen;
        win = [];
        winLen = 0;
    }

    for (i = 0; i < n; i++) {
        var a = v[i],
            b = v[i + 1],
            c2 = cruise[i],
            kk = k[i],
            l = len[i];
        var head = c2 > a ? rampLength(a, c2, kk) : 0;
        var tail = c2 > b ? rampLength(c2, b, kk) : 0;
        var time;
        if (head + tail <= l) {
            time = (l - head - tail) / c2;
            if (head > 0) time += (2 * head) / (a + c2);
            if (tail > 0) time += (2 * tail) / (c2 + b);
        } else {
            // never reaches cruise: find the peak
            var lo = Math.max(a, b),
                hi = c2;
            for (var it = 0; it < 30; it++) {
                var mid = (lo + hi) / 2;
                if (rampLength(a, mid, kk) + rampLength(mid, b, kk) <= l) lo = mid;
                else hi = mid;
            }
            time = 0;
            if (lo > a) time += (2 * rampLength(a, lo, kk)) / (a + lo);
            if (lo > b) time += (2 * rampLength(lo, b, kk)) / (lo + b);
            if (time <= 0) time = l / Math.max(lo, 1e-6);
        }
        total += time;
        if (!moves.rapid[i]) {
            cutTime += time;
            cutLen += l;
            win.push([l / time, l]);
            winLen += l;
            if (winLen >= WINDOW_MM) closeWindow();
        }
    }
    closeWindow();

    return {
        time: total,
        cutTime: cutTime,
        cutLength: cutLen,
        meanSpeed: cutTime > 0 ? cutLen / cutTime : 0,
        swing: swingLen > 0 ? swingSum / swingLen : 0,
    };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

function round(value, places) {
    var m = Math.pow(10, places);
    return Math.round(value * m) / m;
}

function analyze(gcode, settings) {
    var t0 = Date.now();
    settings = settings || {};
    var inch = settings.units !== "mm";
    var u = inch ? 25.4 : 1; // settings units -> mm
    var report = { version: REPORT_VERSION, supported: false, units: inch ? "in" : "mm" };

    var jerkXY = Number(settings.jerk_xy);
    var jerkZ = Number(settings.jerk_z);
    var jt = Number(settings.jt);
    if (!(jerkXY > 0) || !(jerkZ > 0) || !(jt > 0)) {
        report.reason = "settings";
        return report;
    }
    report.settings = { jerk_xy: jerkXY, jerk_z: jerkZ, jt: jt };

    var moves = parseMoves(gcode, u);
    if (moves.relative) report.reason = "relative";
    else if (moves.rotary) report.reason = "rotary";
    else if (moves.arcs) report.reason = "arcs";
    else if (!moves.n || !(moves.maxFeed > 0)) report.reason = "no_cutting";
    if (report.reason) {
        report.durationMs = Date.now() - t0;
        return report;
    }

    var perSec = u * 60; // units/sec -> mm/min
    var base = {
        jerk: [jerkXY * u * JERK_MULTIPLIER, jerkXY * u * JERK_MULTIPLIER, jerkZ * u * JERK_MULTIPLIER],
        jt: jt,
        feedCap: Infinity,
        rapidXY: (Number(settings.rapid_xy) > 0 ? Number(settings.rapid_xy) : 4) * perSec,
        rapidZ: (Number(settings.rapid_z) > 0 ? Number(settings.rapid_z) : 2) * perSec,
    };
    function run(changes) {
        var p = { jerk: base.jerk, jt: base.jt, feedCap: base.feedCap, rapidXY: base.rapidXY, rapidZ: base.rapidZ };
        for (var key in changes) p[key] = changes[key];
        return plan(moves, p);
    }
    function describe(r, feedCap) {
        return {
            feed: round(Math.min(feedCap, moves.maxFeed) / perSec, 2),
            time_s: Math.round(r.time * 60),
            cut_time_s: Math.round(r.cutTime * 60),
            mean_speed: round(r.meanSpeed / perSec, 2),
            swing: round(r.swing / perSec, 2),
        };
    }

    var written = run({});
    if (!(written.cutLength > 0)) {
        report.reason = "no_cutting";
        report.durationMs = Date.now() - t0;
        return report;
    }
    report.supported = true;
    report.cut = { length: round(written.cutLength / u, 1), moves: moves.n };
    report.as_written = describe(written, moves.maxFeed);
    // What the file's feed would give if the planner never had to slow down.
    report.as_written.ideal_cut_time_s = Math.round((written.cutLength / moves.maxFeed) * 60);

    // The lowest feed that costs no more than SUGGEST_TIME_COST of cutting
    // time. Time only falls as the feed rises, so a bisection finds it.
    var limit = written.cutTime * (1 + SUGGEST_TIME_COST);
    var lo = 0,
        hi = moves.maxFeed;
    for (var it = 0; it < 8; it++) {
        var mid = (lo + hi) / 2;
        if (run({ feedCap: mid }).cutTime <= limit) hi = mid;
        else lo = mid;
    }
    var step = (inch ? 0.05 : 1) * perSec; // 0.05 in/s or 1 mm/s
    var cap = Math.ceil(hi / step - 1e-9) * step;
    report.suggestion = null;
    var chosenCap = Infinity;
    if (cap <= moves.maxFeed * (1 - SUGGEST_MIN_REDUCTION)) {
        var capped = run({ feedCap: cap });
        if (capped.swing < written.swing) {
            report.suggestion = describe(capped, cap);
            report.suggestion.extra_time_s = Math.round((capped.time - written.time) * 60);
            chosenCap = cap;
        }
    }

    // For information: what twice the jerk would do at that feed. Whether the
    // machine can take it is not something this model knows.
    var doubled = run({
        feedCap: chosenCap,
        jerk: [base.jerk[0] * 2, base.jerk[1] * 2, base.jerk[2] * 2],
    });
    var whatIf = describe(doubled, chosenCap);
    whatIf.change = "jerk_x2";
    whatIf.jerk_xy = jerkXY * 2;
    whatIf.jerk_z = jerkZ * 2;
    report.what_if = [whatIf];

    report.durationMs = Date.now() - t0;
    return report;
}

exports.analyze = analyze;
exports.parseMoves = parseMoves;
exports.plan = plan;
exports.REPORT_VERSION = REPORT_VERSION;
