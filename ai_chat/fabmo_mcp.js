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
                            " Where the camera points relative to the bit is not known to you unless the person has said.",
                    },
                ],
            };
        },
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
    messageOf: messageOf,
};
