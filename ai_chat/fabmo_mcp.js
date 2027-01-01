#!/usr/bin/env node
/*
 * ai_chat/fabmo_mcp.js
 *
 * The machine tools the AI chat assistant gets (ai_chat.js starts the
 * assistant with this as an MCP server, over stdin/stdout).
 *
 * Every tool is one of the engine's ordinary HTTP routes, called over
 * loopback, so a job or a macro started here goes through the same checks as
 * one started from the dashboard. Nothing here talks to G2 or touches a file
 * of the engine's.
 *
 * It has no dependencies: it runs as the login user, outside the engine, and
 * the protocol is a few JSON-RPC messages, one per line.
 *
 * Which of these ask the person first is not decided here but in ai_chat.js
 * (the assistant asks before any call it has not been told is free).
 */
var fs = require("fs");
var path = require("path");

var BASE = process.env.FABMO_URL || "http://127.0.0.1:80";
var MAX_TEXT = 20000;

// ---------------------------------------------------------------------------
// The engine's HTTP API
// ---------------------------------------------------------------------------

async function call(method, route, body) {
    var options = { method: method, headers: {} };
    if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }
    var response = await fetch(BASE + route, options);
    var text = await response.text();
    var json;
    try {
        json = JSON.parse(text);
    } catch (e) {
        throw new Error("The engine answered " + response.status + ": " + text.slice(0, 300));
    }
    if (json.status && json.status !== "success") {
        var why =
            json.message || (json.data && (json.data.body || json.data.job)) || JSON.stringify(json).slice(0, 300);
        throw new Error(typeof why === "string" ? why : JSON.stringify(why));
    }
    return json.data !== undefined ? json.data : json;
}

// The parts of the status worth an assistant's attention (the full report
// has every input and output and is mostly noise).
function brief(status, roles) {
    var s = status || {};
    var out = {
        state: s.state,
        unit: s.unit,
        position: { x: s.posx, y: s.posy, z: s.posz },
        spindle_on: !!s.out1,
        job: s.job ? { name: s.job.name, id: s.job._id, line: s.line, of: s.nb_lines } : null,
    };
    ["posa", "posb", "posc"].forEach(function (k) {
        if (s[k] !== undefined && s[k] !== null) {
            out.position[k.slice(3)] = s[k];
        }
    });
    if (s.info) {
        // A message the machine is showing the person (a PAUSE in a file, an
        // error, a question). It waits for an answer on the dashboard.
        out.message_on_screen = messageOf(s.info) || s.info;
    }
    if (s.inFeedHold) {
        out.paused = true;
    }
    // Inputs that are on, with what each is set up as (x_limit, z_limit...).
    // A limit input that is on while the machine sits still means the tool is
    // resting on that switch, or the switch is not connected.
    out.inputs_on = [];
    Object.keys(s).forEach(function (k) {
        var m = /^in(\d+)$/.exec(k);
        if (m && s[k]) {
            var role = roles && roles["di" + m[1] + "type"];
            out.inputs_on.push(role && role !== "none" ? k + " (" + role + ")" : k);
        }
    });
    return out;
}

// What each input is set up as, from the machine settings. Kept for a short
// while so following a move does not re-read the settings every second.
var rolesCache = { at: 0, roles: null };

async function inputRoles() {
    if (Date.now() - rolesCache.at < 30000) {
        return rolesCache.roles;
    }
    try {
        var data = await call("GET", "/config");
        var machine = (data.config || data).machine || {};
        var roles = {};
        Object.keys(machine).forEach(function (k) {
            if (/^di\d+type$/.test(k)) {
                roles[k] = machine[k];
            }
        });
        rolesCache = { at: Date.now(), roles: roles };
    } catch (e) {
        rolesCache = { at: Date.now(), roles: null };
    }
    return rolesCache.roles;
}

async function getStatus(full) {
    var data = await call("GET", "/status");
    return full ? data.status : brief(data.status, await inputRoles());
}

// ---------------------------------------------------------------------------
// How a motion ended
//
// "Idle again" looks the same whether a macro finished or the person pressed
// Quit half way. The difference is in what the machine showed while it ran
// and in the engine's log, so both are kept from the moment a tool starts a
// motion until the wait for it returns.
// ---------------------------------------------------------------------------

var motion = null; // { what, startedAt, messages: [], stoppedByAssistant }

function beginMotion(what) {
    motion = { what: what, startedAt: Date.now(), messages: [], stoppedByAssistant: false };
}

function messageOf(info) {
    if (!info) {
        return null;
    }
    if (typeof info === "string") {
        return info;
    }
    var text = info.message || info.error || (info.input && info.input.message) || (info.custom && info.custom.message);
    return text
        ? String(text)
              .replace(/<[^>]+>/g, " ")
              .replace(/\s+/g, " ")
              .trim()
        : null;
}

function noteMessage(status) {
    var text = messageOf(status && status.info);
    if (motion && text && motion.messages.indexOf(text) === -1) {
        motion.messages.push(text);
    }
}

// From the engine's log since `since` (ms): was the run quit, and what did
// the engine complain about? Lines begin with an ISO time.
function readEnding(logText, since) {
    var quit = false;
    var notes = [];
    String(logText || "")
        .split("\n")
        .forEach(function (line) {
            var m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s+(\w+):\s*(.*)$/.exec(line);
            if (!m || Date.parse(m[1]) < since - 1000) {
                return;
            }
            if (/Quitting the current runtime/.test(m[3])) {
                quit = true;
            } else if ((m[2] === "error" || m[2] === "warn") && !/Job killed by|exception report/.test(m[3])) {
                if (notes.length < 12) {
                    notes.push(m[2] + ": " + m[3].slice(0, 240));
                }
            }
        });
    return { quit: quit, notes: notes };
}

async function howItEnded() {
    if (!motion) {
        return null;
    }
    var ending = { quit: false, notes: [] };
    try {
        var response = await fetch(BASE + "/log?nosave=1");
        ending = readEnding(await response.text(), motion.startedAt);
    } catch (e) {
        // the log is extra evidence, not the answer
    }
    var out = { what: motion.what, messages_shown: motion.messages.slice() };
    if (ending.notes.length) {
        out.engine_complaints = ending.notes;
    }
    if (ending.quit && motion.stoppedByAssistant) {
        out.ended = "stopped: you stopped it";
    } else if (ending.quit) {
        out.ended = "STOPPED EARLY: someone pressed Quit or Stop before it finished";
        out.next =
            "Do not retry and do not diagnose yet. Ask the person, with buttons, whether something went wrong " +
            "(see 'When something stops early' in FABMO.md).";
    } else {
        out.ended = "ran to its end";
    }
    return out;
}

function sleep(ms) {
    return new Promise(function (resolve) {
        setTimeout(resolve, ms);
    });
}

var MAX_FETCH_BYTES = 25 * 1024 * 1024;

// ---------------------------------------------------------------------------
// The machine's cameras
//
// The camera service (dashboard/apps/video.fma/camera-server) sends a stream
// of JPEG pictures, each with its length, on port 3141 (camera 1) and 3142
// (camera 2). One picture is taken out of the stream and the stream closed.
// ---------------------------------------------------------------------------

var CAMERA_PORTS = { 1: 3141, 2: 3142 };
// FABMO_CAMERA_PORTS="3141,3142" points the tool at cameras served elsewhere
// (a trial with a stand-in camera).
(process.env.FABMO_CAMERA_PORTS || "").split(",").forEach(function (p, i) {
    if (/^\d+$/.test(p.trim()) && i < 2) {
        CAMERA_PORTS[i + 1] = parseInt(p.trim(), 10);
    }
});
var MAX_PICTURE_BYTES = 500 * 1024; // what the chat will show
var cameraHost = "127.0.0.1";

// The first whole picture in `buffer` (what has arrived so far of the
// stream) -> { frame, rest }, or null when one has not fully arrived yet.
function frameFrom(buffer) {
    var header = /Content-length:\s*(\d+)\r\n\r\n/i.exec(buffer.toString("latin1", 0, Math.min(buffer.length, 4096)));
    if (!header) {
        return null;
    }
    var start = header.index + header[0].length;
    var length = parseInt(header[1], 10);
    if (!length || buffer.length < start + length) {
        return null;
    }
    return { frame: buffer.subarray(start, start + length), rest: buffer.subarray(start + length) };
}

// One picture from a camera. The first in a stream can be an old one the
// service kept, so the second is the one taken.
async function takePicture(port, waitMs) {
    var controller = new AbortController();
    var timer = setTimeout(function () {
        controller.abort();
    }, waitMs || 7000);
    try {
        var response = await fetch("http://" + cameraHost + ":" + port + "/?" + Date.now(), {
            signal: controller.signal,
        });
        if (!response.ok || !response.body) {
            throw new Error("the camera service answered " + response.status);
        }
        var reader = response.body.getReader();
        var buffer = Buffer.alloc(0);
        var seen = 0;
        for (;;) {
            var chunk = await reader.read();
            if (chunk.done) {
                throw new Error("the camera stopped sending");
            }
            buffer = Buffer.concat([buffer, Buffer.from(chunk.value)]);
            if (buffer.length > 8 * 1024 * 1024) {
                throw new Error("the camera's picture is too big");
            }
            var got;
            while ((got = frameFrom(buffer))) {
                seen++;
                buffer = got.rest;
                if (seen >= 2) {
                    return Buffer.from(got.frame);
                }
            }
        }
    } finally {
        clearTimeout(timer);
        controller.abort(); // stop the stream
    }
}

// ---------------------------------------------------------------------------
// The head camera: pictures that know where they are
//
// The scanner's daemon (scanner/scand.py, port 3150) owns the camera on the
// head and knows where it looks relative to the bit or the laser ("sight",
// scanner/sight.py). Its /camera/* routes take pictures and do arithmetic;
// none of them moves the machine or switches a laser. Every move here is a
// plain X and Y move through the engine's own POST /code, like run_code, so
// limits, keep-outs and the support session's motion lock all apply. Z is
// never moved.
// ---------------------------------------------------------------------------

var SCAND = process.env.FABMO_SCAND_URL || "http://127.0.0.1:3150";
var HEADS = ["bit", "laser"];

async function scand(method, route, body) {
    var options = { method: method, headers: {} };
    if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }
    var response;
    try {
        response = await fetch(SCAND + route, options);
    } catch (e) {
        var cause = (e && e.cause) || {};
        var refused =
            cause.code === "ECONNREFUSED" ||
            (cause.errors || []).some(function (one) {
                return one && one.code === "ECONNREFUSED";
            });
        if (refused) {
            var off = new Error(
                "The head camera's service (the 3D Scanner's, port 3150) is not running on this machine. " +
                    "Without a scanner head there are only the fixed cameras: look_through_camera.",
            );
            off.noScanner = true;
            throw off;
        }
        throw e;
    }
    var json;
    try {
        json = await response.json();
    } catch (e) {
        throw new Error("The head camera's service answered " + response.status + ".");
    }
    if (!response.ok) {
        var err = new Error(
            json.no_sight
                ? "W" +
                      String(json.error).slice(1) +
                      ". It is found once from a mark that head made: see 'Finding where the camera looks' in " +
                      "FABMO.md, then find_camera_sight."
                : response.status === 409
                  ? "The scanner is using the camera (" + json.error + "). Try again when it has finished."
                  : String(json.error || "The head camera's service answered " + response.status),
        );
        err.noSight = !!json.no_sight;
        throw err;
    }
    return json;
}

function query(values) {
    return Object.keys(values)
        .filter(function (k) {
            return values[k] !== undefined && values[k] !== null && values[k] !== "";
        })
        .map(function (k) {
            return k + "=" + encodeURIComponent(values[k]);
        })
        .join("&");
}

function headOf(a) {
    return HEADS.indexOf(a.head) !== -1 ? a.head : "bit";
}

function finite(value, name) {
    var n = Number(value);
    if (value === undefined || value === null || value === "" || !isFinite(n)) {
        throw new Error(name + " has to be a number.");
    }
    return n;
}

function round(n, places) {
    var k = Math.pow(10, places === undefined ? 3 : places);
    return Math.round(n * k) / k;
}

var settleMs = 1000; // between looks at the status while a move runs

// Move in X and Y only, to a place in the coordinates in force, and come back
// when the machine is still there. Refuses unless the machine is idle; throws
// if it stops for the person or ends somewhere else (a limit, a keep-out).
async function moveXY(x, y, what) {
    var before = await getStatus(true);
    if (before.state !== "idle" || before.info) {
        throw new Error(
            "The machine is not idle (" +
                before.state +
                (before.info ? ", showing a message" : "") +
                "), so it was not moved.",
        );
    }
    var tol = before.unit === "mm" ? 0.05 : 0.002;
    if (Math.abs(before.posx - x) <= tol && Math.abs(before.posy - y) <= tol) {
        return before;
    }
    beginMotion(what);
    await call("POST", "/code", { cmd: "G90 G0 X" + x.toFixed(4) + " Y" + y.toFixed(4), runtime: "gcode" });
    var began = Date.now();
    var idleSeen = 0;
    var s;
    for (;;) {
        await sleep(idleSeen ? settleMs / 4 : settleMs / 2);
        s = await getStatus(true);
        if (s.state === "paused" || s.state === "interlock" || s.state === "manual" || s.info) {
            throw new Error(
                "The move (" +
                    what +
                    ") stopped for the person: " +
                    (messageOf(s.info) || s.state) +
                    ". The tool is at X " +
                    s.posx +
                    ", Y " +
                    s.posy +
                    ".",
            );
        }
        // a move sent by /code passes through "stopped" on its way to idle
        if (s.state === "idle") {
            idleSeen++;
            if (idleSeen >= 2) {
                break;
            }
        } else {
            idleSeen = 0;
        }
        if (Date.now() - began > 120000) {
            throw new Error("The move (" + what + ") had not finished after two minutes.");
        }
    }
    motion = null;
    if (Math.abs(s.posx - x) > tol || Math.abs(s.posy - y) > tol) {
        throw new Error(
            "The machine did not get to X " +
                round(x, 4) +
                ", Y " +
                round(y, 4) +
                " (" +
                what +
                "): it is at X " +
                s.posx +
                ", Y " +
                s.posy +
                ". A limit or a keep-out zone may be in the way; get_log has what the engine said.",
        );
    }
    return s;
}

// A picture from the head camera with where it is, as the tool's answer.
async function placedPicture(a) {
    var opts = {
        head: headOf(a),
        surface_z: a.surface_z === undefined ? undefined : finite(a.surface_z, "surface_z"),
        dots: a.find_dots ? 1 : undefined,
        dia: a.find_dots && a.dot_diameter ? finite(a.dot_diameter, "dot_diameter") : undefined,
        grid: a.grid === false ? 0 : undefined,
        max: 1280,
    };
    var got = await scand("GET", "/camera/placed?" + query(opts));
    if (Buffer.byteLength(got.jpeg_base64, "latin1") * 0.75 > MAX_PICTURE_BYTES) {
        opts.max = 800;
        got = await scand("GET", "/camera/placed?" + query(opts));
    }
    var pl = got.placement;
    var u = pl.unit;
    var places = u === "mm" ? 2 : 3;
    var lines = [
        "Head camera, taken just now" +
            (got.frame.still ? "." : ", BUT THE MACHINE WAS MOVING: take it again once it is still."),
        "The yellow cross at the middle is X " +
            round(pl.centre[0], places) +
            ", Y " +
            round(pl.centre[1], places) +
            " (" +
            u +
            ", the coordinates in force), on a surface at Z " +
            pl.surface_z +
            ".",
        "The picture shows about " +
            round(pl.covers[0], 2) +
            " x " +
            round(pl.covers[1], 2) +
            " " +
            u +
            "; one pixel is " +
            round(pl.per_pixel, 4) +
            " " +
            u +
            ".",
    ];
    if (got.grid_step) {
        lines.push(
            "The ticks at the edges and the small crosses are the machine's own X and Y every " +
                got.grid_step +
                " " +
                u +
                ", numbered at the top and left. Read places from them: between two crosses you can judge " +
                "about a fifth of the spacing, not better.",
        );
    }
    if (pl.mirrored) {
        lines.push("The picture is a mirror image of the table.");
    }
    if (Math.abs(pl.turned_deg) > 20) {
        lines.push(
            "The picture is turned: machine +X points " + round(pl.turned_deg, 0) + " degrees from picture-right.",
        );
    }
    if (pl.note) {
        lines.push("CAUTION: " + pl.note + ".");
    }
    lines.push(
        "Placed for the " +
            got.head +
            " (sight found " +
            (got.sight.when || "earlier") +
            (got.sight.rms_mm !== undefined && got.sight.rms_mm !== null
                ? ", fit " + round(got.sight.rms_mm, 2) + " mm"
                : "") +
            "). Anything standing above that surface is shown displaced, away from the middle.",
    );
    if (got.dots) {
        lines.push(
            got.dots.length
                ? "Round dark marks found, measured (nearest the middle first, ringed in the picture): " +
                      got.dots
                          .map(function (d) {
                              return (
                                  "X " +
                                  round(d.x, places + 1) +
                                  " Y " +
                                  round(d.y, places + 1) +
                                  " (" +
                                  round(d.diameter, places) +
                                  " across)"
                              );
                          })
                          .join("; ") +
                      "."
                : "No round dark mark was found in the picture.",
        );
    }
    return {
        content: [
            { type: "image", data: got.jpeg_base64, mimeType: "image/jpeg" },
            { type: "text", text: lines.join("\n") },
        ],
    };
}

function det2(m) {
    return m[0][0] * m[1][1] - m[0][1] * m[1][0];
}

function inv2(m) {
    var d = det2(m);
    return [
        [m[1][1] / d, -m[0][1] / d],
        [-m[1][0] / d, m[0][0] / d],
    ];
}

function mul2(m, v) {
    return [m[0][0] * v[0] + m[0][1] * v[1], m[1][0] * v[0] + m[1][1] * v[1]];
}

// Where the mark shows in a fresh picture: the found dot nearest `near`
// (pixels from the centre) and no further from it than `within`.
async function seeMark(near, within, diaPx) {
    var got = await scand("GET", "/camera/dot?" + query({ all: 1, dia_px: diaPx }));
    if (!got.frame.still) {
        await sleep(settleMs);
        got = await scand("GET", "/camera/dot?" + query({ all: 1, dia_px: diaPx }));
        if (!got.frame.still) {
            throw new Error("The machine would not hold still for a picture.");
        }
    }
    var best = null;
    (got.dots || []).forEach(function (d) {
        var miss = Math.hypot(d.u - near[0], d.v - near[1]);
        if (miss <= within && (!best || miss < best.miss)) {
            best = { u: d.u, v: d.v, diaPx: d.diaPx, miss: miss };
        }
    });
    return { dot: best, frame: got.frame, seen: (got.dots || []).length };
}

// Find where the camera looks relative to a head, from one mark that head
// made. See scanner/sight.py for the arithmetic; this is the moving.
async function findSight(a) {
    var name = headOf(a);
    var mark = { x: finite(a.mark_x, "mark_x"), y: finite(a.mark_y, "mark_y") };
    var surfaceZ = a.surface_z === undefined ? 0 : finite(a.surface_z, "surface_z");
    var start = await getStatus(true);
    if (start.state !== "idle" || start.info) {
        throw new Error("The machine is not idle (" + start.state + "), so nothing was done.");
    }
    var perMm = start.unit === "mm" ? 1 : 1 / 25.4; // machine units in a millimetre
    var p0 = [start.posx, start.posy];
    var views = [];
    var where = "the first picture";
    try {
        var first = await seeMark([0, 0], Infinity);
        if (!first.dot) {
            throw new Error(
                "No round dark mark is in the camera's picture here. The person moves the machine with the keypad " +
                    "until the mark is in view (the 3D Scanner app shows what the camera sees), then try again.",
            );
        }
        var w = first.frame.width;
        var h = first.frame.height;
        var dia = first.dot.diaPx;
        var near = 0.2 * Math.min(w, h);
        var note = function (pos, dot) {
            views.push({ x: pos[0], y: pos[1], u: dot.u, v: dot.v });
        };
        note(p0, first.dot);

        // two short moves: which way and how far the picture shifts
        where = "the short moves";
        var small = 2 * perMm;
        var shifts = [];
        for (var i = 0; i < 2; i++) {
            var p = [p0[0] + (i === 0 ? small : 0), p0[1] + (i === 1 ? small : 0)];
            var at1 = await moveXY(p[0], p[1], "finding the camera's sight");
            p = [at1.posx, at1.posy]; // where it stopped, not where it was sent
            var seen = await seeMark([first.dot.u, first.dot.v], near, dia);
            if (!seen.dot) {
                throw new Error("The mark was lost from the picture after a move of 2 mm.");
            }
            note(p, seen.dot);
            shifts.push([seen.dot.u - first.dot.u, seen.dot.v - first.dot.v]);
        }
        var Q = [
            [shifts[0][0], shifts[1][0]],
            [shifts[0][1], shifts[1][1]],
        ];
        if (Math.abs(det2(Q)) < 9) {
            throw new Error(
                "The mark did not move in the picture when the machine moved. Is this camera on the head, and was " +
                    "the mark the only thing found?",
            );
        }
        // the camera moving by d shifts the mark by -(A inverse) d
        var Qi = inv2(Q);
        var A = [
            [-small * Qi[0][0], -small * Qi[0][1]],
            [-small * Qi[1][0], -small * Qi[1][1]],
        ];
        var Ai = inv2(A);
        var perPx = Math.sqrt(Math.abs(det2(A)));

        // bring the mark to the middle, then look from four places around it
        where = "the wider moves";
        var toMiddle = mul2(A, [first.dot.u, first.dot.v]);
        var pc = [p0[0] + toMiddle[0], p0[1] + toMiddle[1]];
        var reach = 0.3 * (Math.min(w, h) / 2) * perPx;
        var around = [
            [0, 0],
            [reach, 0],
            [-reach, 0],
            [0, reach],
            [0, -reach],
        ];
        for (var j = 0; j < around.length; j++) {
            var q = [pc[0] + around[j][0], pc[1] + around[j][1]];
            var at2 = await moveXY(q[0], q[1], "finding the camera's sight");
            q = [at2.posx, at2.posy];
            var expect = mul2(Ai, [-around[j][0], -around[j][1]]);
            var got = await seeMark(expect, near, dia);
            if (!got.dot) {
                throw new Error("The mark was not where it was expected in one of the pictures.");
            }
            note(q, got.dot);
        }

        where = "working it out";
        var entry = await scand("POST", "/camera/sight", {
            head: name,
            mark: mark,
            views: views,
            unit: start.unit,
            z_above: start.posz - surfaceZ,
            size: [w, h],
        });

        // the proof: aim at the mark and see how far from the middle it is
        where = "the check";
        var aim = await scand("GET", "/camera/aim?" + query({ head: name, x: mark.x, y: mark.y, surface_z: surfaceZ }));
        await moveXY(aim.x, aim.y, "checking the camera's sight");
        var check = await seeMark([0, 0], near, dia);
        var miss = check.dot ? (Math.hypot(check.dot.u, check.dot.v) * perPx) / perMm : null;
        var places = start.unit === "mm" ? 2 : 3;
        return {
            found: "where the camera looks relative to the " + name,
            kept: true,
            camera_centre_from_the_head: {
                x: round(entry.offset_mm[0] * perMm, places),
                y: round(entry.offset_mm[1] * perMm, places),
                unit: start.unit,
            },
            one_pixel_mm: round(Math.sqrt(Math.abs(det2(entry.A_mm_per_px))), 4),
            pictures_used: entry.views,
            fit_mm: round(entry.rms_mm, 3),
            check:
                miss === null
                    ? "The mark was not found in the checking picture: take a picture_with_coordinates and look."
                    : "Aimed at the mark, it shows " + round(miss, 2) + " mm from the middle of the picture.",
            height:
                "Found with the head at Z " +
                start.posz +
                " over a surface at Z " +
                surfaceZ +
                ". Pictures are exact at that height.",
            now: "The camera is over the mark. Z was not moved.",
        };
    } catch (e) {
        var at = null;
        try {
            at = await getStatus(true);
        } catch (e2) {
            // say what is known
        }
        if (!e.noScanner && !/^(mark_|surface_z)/.test(e.message)) {
            e.message =
                e.message +
                " (Stopped during " +
                where +
                ". Nothing was kept" +
                (at
                    ? "; the tool is at X " + at.posx + ", Y " + at.posy + ", started at X " + p0[0] + ", Y " + p0[1]
                    : "") +
                ".)";
        }
        throw e;
    }
}

function fileNameFrom(disposition, link) {
    var m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition || "");
    var name = m ? decodeURIComponent(m[1]) : decodeURIComponent(link.pathname.split("/").pop() || "");
    return name.replace(/[^A-Za-z0-9._ -]/g, "_") || "file";
}

// Put a cut file's text in the job queue. The engine's upload is two steps:
// what is coming, then the file.
async function submitText(content, filename, name, description) {
    var first = await call("POST", "/job", {
        files: [{ filename: filename, name: name || filename, description: description || "" }],
        meta: {},
    });
    if (!first.key) {
        throw new Error("The engine did not accept the upload.");
    }
    var form = new FormData();
    form.append("key", first.key);
    form.append("index", "0");
    form.append("file", new Blob([content], { type: "text/plain" }), filename);
    var response = await fetch(BASE + "/job", { method: "POST", body: form });
    var json = await response.json();
    if (json.status !== "success") {
        throw new Error(json.message || "The engine refused the file.");
    }
    var jobs = (json.data && json.data.data && json.data.data.jobs) || [];
    return {
        queued: jobs.map(function (j) {
            return { id: j._id, name: j.name };
        }),
        note: "In the queue. Its bounds check and planning report are worked out in the background.",
    };
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

var TOOLS = [
    {
        name: "get_status",
        description:
            "The machine's state right now: idle/running/paused/manual/stopped, position, units, the running job, " +
            "any message it is showing the person, and which inputs are on. Call this before anything that moves.",
        inputSchema: {
            type: "object",
            properties: { full: { type: "boolean", description: "Every field of the status report." } },
        },
        run: function (a) {
            return getStatus(a.full);
        },
    },
    {
        name: "get_config",
        description:
            "Read settings. branch is one of machine, driver, opensbp, engine, profiles... Without a branch, lists the " +
            "branches and their top-level keys. key narrows to one entry (for example branch machine, key envelope). " +
            "opensbp holds the persistent variables ($ variables) under variables.",
        inputSchema: {
            type: "object",
            properties: { branch: { type: "string" }, key: { type: "string" } },
        },
        run: async function (a) {
            var data = await call("GET", "/config");
            var config = data.config || data;
            if (!a.branch) {
                var outline = {};
                Object.keys(config).forEach(function (b) {
                    outline[b] = config[b] && typeof config[b] === "object" ? Object.keys(config[b]) : config[b];
                });
                return outline;
            }
            var branch = config[a.branch];
            if (branch === undefined) {
                throw new Error("No settings branch '" + a.branch + "'. There are: " + Object.keys(config).join(", "));
            }
            if (a.key) {
                if (branch[a.key] === undefined) {
                    throw new Error("No '" + a.key + "' in " + a.branch + ".");
                }
                return branch[a.key];
            }
            return branch;
        },
    },
    {
        name: "set_config",
        description:
            "Change settings in one branch (machine, driver, opensbp or engine). values is merged in, for example " +
            '{"branch":"machine","values":{"manual":{"xy_speed":3}}}. Read the setting first and say what it was.',
        inputSchema: {
            type: "object",
            properties: {
                branch: { type: "string", enum: ["machine", "driver", "opensbp", "engine"] },
                values: { type: "object" },
            },
            required: ["branch", "values"],
        },
        run: async function (a) {
            var body = {};
            body[a.branch] = a.values;
            await call("POST", "/config", body);
            return "Saved.";
        },
    },
    {
        name: "list_macros",
        description: "The macros installed on this machine: number, name, description.",
        inputSchema: { type: "object", properties: {} },
        run: async function () {
            var data = await call("GET", "/macros");
            return (data.macros || data || []).map(function (m) {
                return { number: m.index, name: m.name, description: m.description };
            });
        },
    },
    {
        name: "run_macro",
        description:
            "Run a macro by number. THE MACHINE MOVES. It returns as soon as the macro has started; use " +
            "wait_until_idle to follow it. The machine must be idle.",
        inputSchema: {
            type: "object",
            properties: { number: { type: "integer" } },
            required: ["number"],
        },
        run: async function (a) {
            beginMotion("macro " + a.number);
            await call("POST", "/macros/" + encodeURIComponent(a.number) + "/run", {});
            return "Macro " + a.number + " started.";
        },
    },
    {
        name: "run_code",
        description:
            "Run OpenSBP (default) or G-code lines immediately, as if typed at the console. THE MACHINE MAY MOVE. " +
            "For anything longer than a few lines, or anything that cuts, write a file and submit_job instead so " +
            "the person can preview it. The machine must be idle.",
        inputSchema: {
            type: "object",
            properties: {
                code: { type: "string" },
                runtime: { type: "string", enum: ["opensbp", "gcode"] },
            },
            required: ["code"],
        },
        run: async function (a) {
            beginMotion("console commands");
            await call("POST", "/code", { cmd: a.code, runtime: a.runtime || "opensbp" });
            return "Started.";
        },
    },
    {
        name: "submit_job",
        description:
            "Put a cut file (.sbp, .nc, .gcode...) in the job queue. Nothing moves: the person can look at it in " +
            "the previewer, and it runs only with run_next_job or from the Job Manager. Give path (a file you " +
            "wrote) or content.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "A file on this machine." },
                content: { type: "string", description: "The file's text, instead of path." },
                filename: { type: "string", description: "Name with extension; needed with content." },
                name: { type: "string", description: "What the job is called in the queue." },
                description: { type: "string" },
            },
        },
        run: async function (a) {
            var content = a.content;
            var filename = a.filename;
            if (a.path) {
                content = fs.readFileSync(a.path, "utf8");
                filename = filename || path.basename(a.path);
            }
            if (typeof content !== "string" || !content.trim()) {
                throw new Error("Nothing to submit: give path or content.");
            }
            if (!filename) {
                throw new Error("filename is needed with content (for example slots.sbp).");
            }
            return submitText(content, filename, a.name, a.description);
        },
    },
    {
        name: "queue_from_link",
        description:
            "Put a finished cut file into this machine's job queue straight from its download link - the way to " +
            "get a VERIFIED Loom or ShopBot Toolpaths program onto this machine (use the .sbp link from the " +
            "report). Nothing moves: it is only queued. https links only.",
        inputSchema: {
            type: "object",
            properties: {
                url: { type: "string", description: "The https download link of the .sbp (or .nc/.gcode) file." },
                name: { type: "string", description: "What the job is called in the queue." },
                description: { type: "string" },
            },
            required: ["url"],
        },
        run: async function (a) {
            var link;
            try {
                link = new URL(String(a.url));
            } catch (e) {
                throw new Error("That is not a link.");
            }
            if (link.protocol !== "https:") {
                throw new Error("Only https links can be fetched.");
            }
            var response = await fetch(link, { redirect: "follow" });
            if (!response.ok) {
                throw new Error("The link answered " + response.status + ".");
            }
            var size = Number(response.headers.get("content-length") || 0);
            if (size > MAX_FETCH_BYTES) {
                throw new Error("That file is too big to queue from a link.");
            }
            var content = await response.text();
            if (content.length > MAX_FETCH_BYTES) {
                throw new Error("That file is too big to queue from a link.");
            }
            if (/^\s*<(!doctype|html)/i.test(content)) {
                throw new Error("That link is a web page, not a cut file. Use the program's own download link.");
            }
            var filename = fileNameFrom(response.headers.get("content-disposition"), link);
            if (!/\.(sbp|nc|gcode|g|tap|ngc|cnc)$/i.test(filename)) {
                throw new Error("That link does not look like a cut file (" + filename + ").");
            }
            return submitText(content, filename, a.name, a.description);
        },
    },
    {
        name: "list_jobs",
        description: "The job queue (pending and running), and the last few finished jobs.",
        inputSchema: { type: "object", properties: {} },
        run: async function () {
            var queue = await call("GET", "/jobs/queue");
            var slim = function (j) {
                return {
                    id: j._id,
                    name: j.name,
                    state: j.state,
                    bounds: j.bounds,
                    exceeds_table: j.bounds_check ? j.bounds_check.exceeds : undefined,
                };
            };
            var jobs = queue.jobs || queue;
            var out = {
                running: (jobs.running || []).map(slim),
                pending: (jobs.pending || []).map(slim),
            };
            try {
                var history = await call("GET", "/jobs/history?start=0&count=5");
                out.recent = ((history.jobs && history.jobs.data) || history.jobs || []).slice(0, 5).map(slim);
            } catch (e) {
                // history is optional
            }
            return out;
        },
    },
    {
        name: "run_next_job",
        description:
            "Run the first job in the queue. THE MACHINE MOVES AND CUTS. The engine refuses a job that goes outside " +
            "the table; do not look for a way round that, tell the person. Returns once it has started.",
        inputSchema: { type: "object", properties: {} },
        run: async function () {
            beginMotion("the next job");
            var data = await call("POST", "/jobs/queue/run", {});
            return { started: data && data.job ? data.job.name || true : true };
        },
    },
    {
        name: "wait_until_idle",
        description:
            "Wait while the machine is busy, and return its status when it is idle again or when it needs the " +
            "person (paused, showing a message, keypad open). Use after run_macro, run_code or run_next_job. When " +
            "the machine is idle again, how_it_ended says whether the run reached its end or was stopped early, " +
            "what messages the machine showed, and what the engine complained about.",
        inputSchema: {
            type: "object",
            properties: { timeout_seconds: { type: "number", description: "Default 120, at most 600." } },
        },
        run: async function (a) {
            var limit = Math.min(Math.max(Number(a.timeout_seconds) || 120, 1), 600) * 1000;
            var began = Date.now();
            await sleep(700); // let the start be seen
            var roles = await inputRoles();
            for (;;) {
                var s = await getStatus(true);
                noteMessage(s);
                // "manual" in the middle of a run is the macro handing the
                // person the keypad (for example to move off a switch).
                var waitingOnPerson =
                    s.state === "paused" ||
                    s.state === "stopped" ||
                    s.state === "interlock" ||
                    s.state === "manual" ||
                    !!s.info;
                if (s.state === "idle" && !s.info) {
                    var out = brief(s, roles);
                    out.waited_seconds = Math.round((Date.now() - began) / 1000);
                    var ending = await howItEnded();
                    if (ending) {
                        out.how_it_ended = ending;
                        motion = null;
                    }
                    return out;
                }
                if (waitingOnPerson) {
                    var held = brief(s, roles);
                    held.waited_seconds = Math.round((Date.now() - began) / 1000);
                    held.note =
                        "The machine is waiting for the person at the dashboard (a message, the keypad, or a pause). " +
                        "Tell them in one line, then call wait_until_idle again to see how it ends.";
                    return held;
                }
                if (Date.now() - began > limit) {
                    var late = brief(s, roles);
                    late.note =
                        "Still busy after " + Math.round(limit / 1000) + " seconds. Call again to keep waiting.";
                    return late;
                }
                await sleep(1000);
            }
        },
    },
    {
        name: "pause",
        description: "Pause the machine (feedhold). Never needs asking.",
        inputSchema: { type: "object", properties: {} },
        run: async function () {
            await call("POST", "/pause", {});
            return "Paused.";
        },
    },
    {
        name: "resume",
        description: "Resume after a pause. THE MACHINE MOVES.",
        inputSchema: { type: "object", properties: {} },
        run: async function () {
            beginMotion((motion && motion.what) || "a resumed run");
            await call("POST", "/resume", {});
            return "Resumed.";
        },
    },
    {
        name: "stop",
        description: "Stop the machine and end what it is running (quit). Never needs asking.",
        inputSchema: { type: "object", properties: {} },
        run: async function () {
            if (motion) {
                motion.stoppedByAssistant = true;
            }
            await call("POST", "/quit", {});
            return "Stopped.";
        },
    },
    {
        name: "look_through_camera",
        description:
            "Take one picture with a camera on the machine and look at it: a cut, the material, where the bit is, " +
            "what is on the table. Camera 1 is the main one; some machines have a second. You see the picture and " +
            "so does the person, in the chat. The picture is sent to the person's AI service like the rest of the " +
            "conversation, so they are asked first. The camera shows what is in front of it NOW: to look at a " +
            "particular spot, the machine (or the camera) has to be there first.",
        inputSchema: {
            type: "object",
            properties: { camera: { type: "integer", enum: [1, 2], description: "Default 1." } },
        },
        run: async function (a) {
            var which = a.camera === 2 ? 2 : 1;
            var picture;
            try {
                picture = await takePicture(CAMERA_PORTS[which]);
            } catch (e) {
                var refused = e && e.cause && e.cause.code === "ECONNREFUSED";
                throw new Error(
                    refused
                        ? "The camera service is not running on this machine."
                        : "No picture came from camera " +
                              which +
                              " (" +
                              (e && e.name === "AbortError" ? "nothing arrived in time" : e.message) +
                              "). Is a camera plugged in? The Camera app on the dashboard shows whether it is working.",
                );
            }
            if (picture.length > MAX_PICTURE_BYTES) {
                throw new Error(
                    "The camera's picture is too large to show (" + Math.round(picture.length / 1024) + " KB).",
                );
            }
            var status = null;
            try {
                status = await getStatus(false);
            } catch (e) {
                // the picture is still worth having
            }
            return {
                content: [
                    { type: "image", data: picture.toString("base64"), mimeType: "image/jpeg" },
                    {
                        type: "text",
                        text:
                            "Camera " +
                            which +
                            ", taken just now." +
                            (status
                                ? " The tool is at X " +
                                  status.position.x +
                                  ", Y " +
                                  status.position.y +
                                  ", Z " +
                                  status.position.z +
                                  " (" +
                                  status.unit +
                                  "), state " +
                                  status.state +
                                  "."
                                : "") +
                            " This camera's picture carries no coordinates. For a picture that does (the camera on the head)," +
                            " use picture_with_coordinates or look_at.",
                    },
                ],
            };
        },
    },
    {
        name: "picture_with_coordinates",
        description:
            "Take one picture with the camera on the HEAD of the machine (the 3D Scanner's camera, next to the " +
            "spindle) and get it back knowing where it is: the machine's own X and Y are marked in the picture and " +
            "the place of its middle, its size and its scale are given. Nothing moves. Use it to say WHERE " +
            "something on the table is. With find_dots, round dark marks (a burned or printed dot, a drilled " +
            "hole) are measured by the machine and given as coordinates, far more exactly than you can read them " +
            "from the picture. Needs the camera's sight for that head to have been found (find_camera_sight). " +
            "The picture is sent to the person's AI service like the rest of the conversation.",
        inputSchema: {
            type: "object",
            properties: {
                head: {
                    type: "string",
                    enum: HEADS,
                    description: "Whose coordinates: the bit's (default) or the burning laser's.",
                },
                surface_z: {
                    type: "number",
                    description: "Z of the surface being looked at, in the coordinates in force. Default 0.",
                },
                find_dots: { type: "boolean", description: "Measure the round dark marks in the picture." },
                grid: {
                    type: "boolean",
                    description:
                        "false leaves the ticks and crosses out, to see the surface itself (a cross can sit right " +
                        "on what you are looking at). The place and scale are still given in words.",
                },
                dot_diameter: { type: "number", description: "About how wide the marks are, in machine units." },
            },
        },
        run: placedPicture,
    },
    {
        name: "look_at",
        description:
            "Put the head camera over a spot and take a picture of it with coordinates (as " +
            "picture_with_coordinates). THE MACHINE MOVES, in X and Y only, at the height it is at: Z is never " +
            "moved, so make sure the bit is clear of everything between here and there first (get_status; raise " +
            "it with run_code if it is not). x and y are in the coordinates in force, for the head named: to see " +
            "what the laser burned at X 3, Y 2 of its job, look_at x 3, y 2, head laser. It waits for the move " +
            "and returns the picture. The machine must be idle.",
        inputSchema: {
            type: "object",
            properties: {
                x: { type: "number" },
                y: { type: "number" },
                head: { type: "string", enum: HEADS, description: "Default bit." },
                surface_z: { type: "number", description: "Z of the surface there. Default 0." },
                find_dots: { type: "boolean" },
                dot_diameter: { type: "number" },
                grid: { type: "boolean", description: "false leaves the ticks and crosses out of the picture." },
            },
            required: ["x", "y"],
        },
        run: async function (a) {
            var x = finite(a.x, "x");
            var y = finite(a.y, "y");
            var aim = await scand(
                "GET",
                "/camera/aim?" + query({ head: headOf(a), x: x, y: y, surface_z: a.surface_z }),
            );
            await moveXY(aim.x, aim.y, "moving the camera over X " + x + ", Y " + y);
            await sleep(settleMs / 2); // the head stops shaking
            return placedPicture(a);
        },
    },
    {
        name: "find_camera_sight",
        description:
            "Find where the head camera looks relative to the bit or the laser, from ONE round dark mark that head " +
            "made at a known place (mark_x, mark_y: where the machine was when the bit poked the surface or the " +
            "laser burned the dot). The mark must already be in the camera's view. THE MACHINE MOVES: about ten " +
            "short moves in X and Y around where it is, none in Z, taking a picture at each; then it aims the " +
            "camera at the mark as a check. Takes a minute or two and returns when done. Do it once per head, and " +
            "again if the camera has been taken off or the working height changes. Read 'Finding where the camera " +
            "looks' in FABMO.md first.",
        inputSchema: {
            type: "object",
            properties: {
                head: { type: "string", enum: HEADS, description: "Which head made the mark. Default bit." },
                mark_x: { type: "number", description: "X of the machine when the mark was made." },
                mark_y: { type: "number", description: "Y of the machine when the mark was made." },
                surface_z: { type: "number", description: "Z of the surface the mark is on. Default 0." },
            },
            required: ["mark_x", "mark_y"],
        },
        run: findSight,
    },
    {
        name: "get_diagnostics",
        description:
            "The evidence for working out what went wrong with the machine itself (a controller disconnect, a " +
            "restart, a power problem): the Pi's power events (supply dips, restarts), the last traffic with the " +
            "motion controller (the flight recorder), the log lines about disconnects, errors and warnings, and " +
            "the status now. Read this before explaining a disconnect.",
        inputSchema: { type: "object", properties: {} },
        run: async function () {
            var data = await call("GET", "/log/diagnostics");
            var out = { status_now: await getStatus(false), power_events: data.power };
            var flight = data.flight || {};
            out.controller_traffic = {
                note:
                    "the last " +
                    ((flight.records || []).length || 0) +
                    " of " +
                    (flight.total || 0) +
                    " records; t is ms",
                info: flight.info,
                records: (flight.records || []).map(function (r) {
                    return r.t + " " + r.ch + " " + r.dir + " " + String(r.data).slice(0, 160);
                }),
            };
            out.saved_logs = data.saved_logs;
            try {
                var response = await fetch(BASE + "/log?nosave=1");
                var lines = (await response.text()).split("\n");
                out.log_lines_of_note = lines
                    .filter(function (l) {
                        return /disconnect|reconnect|not_ready|\berror:|\bwarn:|under-?voltage|usb|serial|uncaught|exception/i.test(
                            l,
                        );
                    })
                    .slice(-80)
                    .map(function (l) {
                        return l.slice(0, 260);
                    });
            } catch (e) {
                out.log_lines_of_note = [];
            }
            return out;
        },
    },
    {
        name: "send_report_to_support",
        description:
            "Send this machine's diagnostic logs to ShopBot support (support@shopbottools.com), with a note. " +
            "THIS SENDS DATA OFF THE MACHINE: logs and settings, with passwords removed. The person is always " +
            "asked first. Write the note for a technician: what happened and when, what the person was doing, " +
            "what you found and what you could not tell. Give their name and email if you know them, so support " +
            "can answer.",
        inputSchema: {
            type: "object",
            properties: {
                note: { type: "string", description: "What happened and what you found, for the technician." },
                name: { type: "string", description: "The person's name, if known." },
                email: { type: "string", description: "Where support should reply, if known." },
            },
            required: ["note"],
        },
        run: async function (a) {
            var data = await call("POST", "/log/bundle/send", {
                note: String(a.note || "").slice(0, 4000),
                name: a.name ? String(a.name).slice(0, 120) : undefined,
                email: a.email ? String(a.email).slice(0, 200) : undefined,
            });
            if (data.sent) {
                return "Sent to ShopBot support (" + data.filename + ").";
            }
            return (
                "NOT SENT: the machine could not reach ShopBot (" +
                (data.reason || "no reason given") +
                "). Tell the person it was not sent. They can send it from a computer on the internet: " +
                "Settings > General > Logging > Send Logs to ShopBot Support."
            );
        },
    },
    {
        name: "get_log",
        description: "The last lines of the engine's log, for working out what went wrong.",
        inputSchema: {
            type: "object",
            properties: { lines: { type: "integer", description: "Default 80, at most 400." } },
        },
        run: async function (a) {
            var response = await fetch(BASE + "/log?nosave=1");
            var text = await response.text();
            var want = Math.min(Math.max(parseInt(a.lines, 10) || 80, 1), 400);
            return text.split("\n").slice(-want).join("\n");
        },
    },
];

// ---------------------------------------------------------------------------
// MCP over stdio: one JSON-RPC message per line
// ---------------------------------------------------------------------------

function reply(id, result) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: id, result: result }) + "\n");
}

function fail(id, code, message) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: id, error: { code: code, message: message } }) + "\n");
}

function asText(value) {
    var text = typeof value === "string" ? value : JSON.stringify(value, null, 1);
    return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n... (cut short)" : text;
}

async function onMessage(msg) {
    if (msg.id === undefined || msg.id === null) {
        return; // a notification
    }
    switch (msg.method) {
        case "initialize":
            return reply(msg.id, {
                protocolVersion: (msg.params && msg.params.protocolVersion) || "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "fabmo", version: "0.1.0" },
            });
        case "ping":
            return reply(msg.id, {});
        case "tools/list":
            return reply(msg.id, {
                tools: TOOLS.map(function (t) {
                    return { name: t.name, description: t.description, inputSchema: t.inputSchema };
                }),
            });
        case "tools/call": {
            var params = msg.params || {};
            var tool = TOOLS.filter(function (t) {
                return t.name === params.name;
            })[0];
            if (!tool) {
                return fail(msg.id, -32602, "No tool named " + params.name);
            }
            try {
                var result = await tool.run(params.arguments || {});
                if (result && Array.isArray(result.content)) {
                    return reply(msg.id, { content: result.content }); // a picture, with its words
                }
                return reply(msg.id, { content: [{ type: "text", text: asText(result) }] });
            } catch (e) {
                var why = e && e.message ? e.message : String(e);
                if (e && e.cause && e.cause.code === "ECONNREFUSED") {
                    why = "The FabMo engine is not answering (it may be restarting).";
                }
                return reply(msg.id, { content: [{ type: "text", text: why }], isError: true });
            }
        }
        default:
            return fail(msg.id, -32601, "Unknown method " + msg.method);
    }
}

function main() {
    var buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", function (chunk) {
        buffer += chunk;
        var at;
        while ((at = buffer.indexOf("\n")) >= 0) {
            var line = buffer.slice(0, at).trim();
            buffer = buffer.slice(at + 1);
            if (line) {
                var msg = null;
                try {
                    msg = JSON.parse(line);
                } catch (e) {
                    // not ours
                }
                if (msg) {
                    onMessage(msg);
                }
            }
        }
    });
    process.stdin.on("end", function () {
        process.exit(0);
    });
}

if (require.main === module) {
    main();
}

module.exports = {
    TOOLS: TOOLS,
    brief: brief,
    onMessage: onMessage,
    readEnding: readEnding,
    fileNameFrom: fileNameFrom,
    frameFrom: frameFrom,
    takePicture: takePicture,
    _setCameraHost: function (host) {
        cameraHost = host;
    },
    _setVision: function (options) {
        SCAND = options.scand || SCAND;
        BASE = options.engine || BASE;
        settleMs = options.settleMs === undefined ? settleMs : options.settleMs;
    },
    messageOf: messageOf,
};
