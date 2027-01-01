#!/usr/bin/env node
/*
 * ai_chat/mcp_server.js
 *
 * The machine's tools for an AI command-line program (doc/ai_chat.md).
 *
 * A small MCP server over stdin/stdout. The AI program starts it (the engine
 * names it in the program's MCP settings) and every tool here is one call to
 * the engine's own HTTP API on this machine, so a tool can do nothing the
 * dashboard cannot, and the bounds check, the interlock and the stop button
 * work as they always do.
 *
 * It has no dependencies and does not load any engine module: it runs as the
 * user's own account, outside the engine.
 *
 * Which tools need the person's yes is not decided here. The engine lists the
 * ones that only read, or that stop the machine, as allowed (ai_chat/index.js
 * FREE_TOOLS); the AI program asks about every other one.
 */
var BASE = process.env.FABMO_URL || "http://127.0.0.1:80";
var PROTOCOL = "2024-11-05";
var MAX_TEXT = 20000;

// ---------------------------------------------------------------------------
// Engine calls

function api(method, path, body) {
    var options = { method: method, headers: {} };
    if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }
    return fetch(BASE + path, options)
        .then(function (r) {
            return r.text().then(function (text) {
                var json;
                try {
                    json = JSON.parse(text);
                } catch (e) {
                    throw new Error("The engine answered " + r.status + " with something that is not JSON.");
                }
                // Engine routes say "error" or "fail" in the body, often with HTTP 200.
                if (json.status && json.status !== "success") {
                    var why = json.message;
                    if (!why && json.data && typeof json.data === "object") {
                        // "fail" answers carry the reason under some key of data
                        why = Object.keys(json.data)
                            .map(function (k) {
                                return json.data[k];
                            })
                            .filter(function (v) {
                                return typeof v === "string";
                            })[0];
                    }
                    throw new Error(why || text);
                }
                return json.data;
            });
        });
}

var STATUS_KEYS = [
    "state", "unit", "posx", "posy", "posz", "posa", "posb", "posc",
    "job", "line", "nb_lines", "info", "hold", "inFeedHold", "auth", "spc", "feed", "fro",
];

function trimStatus(s) {
    var out = {};
    STATUS_KEYS.forEach(function (k) {
        if (s[k] !== undefined && s[k] !== null) {
            out[k] = s[k];
        }
    });
    if (out.job && typeof out.job === "object") {
        out.job = { id: out.job._id, name: out.job.name, file: out.job.file_id };
    }
    var inputs = [];
    var outputs = [];
    Object.keys(s).forEach(function (k) {
        var m = /^(in|out)(\d+)$/.exec(k);
        if (m && s[k]) {
            (m[1] === "in" ? inputs : outputs).push(parseInt(m[2], 10));
        }
    });
    out.inputs_on = inputs;
    out.outputs_on = outputs;
    return out;
}

function getStatus() {
    return api("GET", "/status").then(function (d) {
        return trimStatus(d.status || {});
    });
}

function sleep(ms) {
    return new Promise(function (resolve) {
        setTimeout(resolve, ms);
    });
}

// Wait for the machine to stop being busy. A prompt on the screen (state
// "paused" with an info message, or anything else that is not running) ends
// the wait too, so the AI can pass the question on instead of sitting on it.
function waitWhileBusy(seconds) {
    var deadline = Date.now() + Math.max(1, Math.min(seconds || 120, 600)) * 1000;
    function look() {
        return getStatus().then(function (s) {
            var busy = s.state === "running" || s.state === "manual" || s.state === "probing" || s.state === "homing";
            if (!busy || s.info || Date.now() >= deadline) {
                s.waited_out = busy && !s.info;
                return s;
            }
            return sleep(400).then(look);
        });
    }
    // Give a command that was just sent a moment to take the machine out of idle.
    return sleep(300).then(look);
}

function clip(text) {
    text = String(text);
    return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n... (cut off, " + text.length + " characters in all)" : text;
}

function pick(obj, path) {
    var parts = String(path).split(".");
    for (var i = 0; i < parts.length; i++) {
        if (obj === null || typeof obj !== "object" || !(parts[i] in obj)) {
            return undefined;
        }
        obj = obj[parts[i]];
    }
    return obj;
}

// "machine.envelope.xmax", 96  ->  {machine: {envelope: {xmax: 96}}}
function nest(path, value) {
    var parts = String(path).split(".");
    var out = {};
    var at = out;
    for (var i = 0; i < parts.length - 1; i++) {
        at[parts[i]] = {};
        at = at[parts[i]];
    }
    at[parts[parts.length - 1]] = value;
    return out;
}

var SETTING_BRANCHES = ["engine", "driver", "opensbp", "machine"];

function submitJob(args) {
    var filename = String(args.filename || "");
    if (!/\.(sbp|nc|g|gc|gcode|tap|ngc|cnc)$/i.test(filename)) {
        throw new Error("filename must end in .sbp (OpenSBP) or .nc/.g/.gcode (G-code).");
    }
    var text = args.content;
    if (text === undefined && args.path) {
        text = require("fs").readFileSync(String(args.path), "utf8");
    }
    if (typeof text !== "string" || !text.trim()) {
        throw new Error("Give the file as content, or as a path to a file that is not empty.");
    }
    var meta = { files: [{ filename: filename, name: args.name || filename, description: args.description || "" }], meta: {} };
    return api("POST", "/job", meta).then(function (d) {
        var form = new FormData();
        form.append("key", d.key);
        form.append("index", "0");
        form.append("file", new Blob([text], { type: "text/plain" }), filename);
        return fetch(BASE + "/job", { method: "POST", body: form })
            .then(function (r) {
                return r.json();
            })
            .then(function (json) {
                if (json.status !== "success") {
                    throw new Error(json.message || "The engine did not take the file.");
                }
                var jobs = (json.data && json.data.data && json.data.data.jobs) || [];
                return {
                    queued: jobs.map(function (j) {
                        return { id: j._id, name: j.name };
                    }),
                    note: "The job is in the queue. Nothing has moved. The engine checks it against the table limits in the background; job_details shows the result.",
                };
            });
    });
}

// ---------------------------------------------------------------------------
// Tools

var TOOLS = [
    {
        name: "machine_status",
        description:
            "Where the machine is and what it is doing: state (idle, running, paused, manual, stopped, not_ready...), position, units, the running job, any prompt on the screen (info), and which inputs and outputs are on.",
        inputSchema: { type: "object", properties: {} },
        run: function () {
            return getStatus();
        },
    },
    {
        name: "wait_while_busy",
        description:
            "Wait until the machine is no longer running (a macro, a job or a command has finished) or a prompt has come up on the screen, then give the status. Use it after run_macro, run_code, run_next_job and resume before deciding what to do next. waited_out true means it was still running when the time was up.",
        inputSchema: {
            type: "object",
            properties: { seconds: { type: "number", description: "How long to wait at most (default 120, limit 600)." } },
        },
        run: function (a) {
            return waitWhileBusy(a.seconds);
        },
    },
    {
        name: "get_settings",
        description:
            "Read the machine's settings. With no path: the names of the top-level groups. With a path such as 'machine', 'machine.envelope', 'driver.xfr' or 'opensbp.variables': that part. Stored values are in the machine's units; speeds in the driver group are per minute.",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        run: function (a) {
            return api("GET", "/config").then(function (d) {
                var all = d.config || d;
                if (!a.path) {
                    var groups = {};
                    Object.keys(all).forEach(function (k) {
                        groups[k] = all[k] && typeof all[k] === "object" ? Object.keys(all[k]) : all[k];
                    });
                    return groups;
                }
                var v = pick(all, a.path);
                if (v === undefined) {
                    throw new Error("There is no setting at '" + a.path + "'.");
                }
                return v;
            });
        },
    },
    {
        name: "change_setting",
        description:
            "Change one setting, given as a path under engine, driver, opensbp or machine (for example 'machine.envelope.xmax') and its new value. Read it with get_settings first and tell the person the old and new value.",
        inputSchema: {
            type: "object",
            properties: { path: { type: "string" }, value: {} },
            required: ["path", "value"],
        },
        run: function (a) {
            var branch = String(a.path).split(".")[0];
            if (SETTING_BRANCHES.indexOf(branch) < 0 || String(a.path).indexOf(".") < 0) {
                throw new Error("A setting path starts with one of: " + SETTING_BRANCHES.join(", ") + ".");
            }
            return api("POST", "/config", nest(a.path, a.value)).then(function () {
                return api("GET", "/config").then(function (d) {
                    return { path: a.path, now: pick(d.config || d, a.path) };
                });
            });
        },
    },
    {
        name: "list_macros",
        description: "The macros installed on this machine: number, name and description. Macros are the machine's own routines (homing, Z zero, park, tool change...).",
        inputSchema: { type: "object", properties: {} },
        run: function () {
            return api("GET", "/macros").then(function (d) {
                return (d.macros || d || []).map(function (m) {
                    return { number: m.index, name: m.name, description: m.description, enabled: m.enabled };
                });
            });
        },
    },
    {
        name: "read_macro",
        description: "The OpenSBP code of one macro, to see exactly what it will do before running it.",
        inputSchema: { type: "object", properties: { number: { type: "number" } }, required: ["number"] },
        run: function (a) {
            return api("GET", "/macros/" + parseInt(a.number, 10)).then(function (d) {
                var m = d.macro || d;
                return { number: m.index, name: m.name, description: m.description, code: clip(m.content || "") };
            });
        },
    },
    {
        name: "run_macro",
        description:
            "Run a macro by number. THE MACHINE MAY MOVE. The call returns as soon as the macro has started; follow it with wait_while_busy. Many macros stop to ask the person something on the screen.",
        inputSchema: { type: "object", properties: { number: { type: "number" } }, required: ["number"] },
        run: function (a) {
            var n = parseInt(a.number, 10);
            return api("POST", "/macros/" + n + "/run", {}).then(function () {
                return { started: "macro " + n };
            });
        },
    },
    {
        name: "run_code",
        description:
            "Run a few lines of OpenSBP (runtime 'opensbp', the default) or G-code (runtime 'gcode') right now, as if typed at the console. THE MACHINE MAY MOVE. Only when the machine is idle. For a cut, submit a job instead so it is checked and previewed. Follow with wait_while_busy.",
        inputSchema: {
            type: "object",
            properties: { code: { type: "string" }, runtime: { type: "string", enum: ["opensbp", "gcode"] } },
            required: ["code"],
        },
        run: function (a) {
            return api("POST", "/code", { cmd: String(a.code), runtime: a.runtime || "opensbp" }).then(function () {
                return { started: true };
            });
        },
    },
    {
        name: "list_jobs",
        description: "The job queue (next job first) and the most recent finished jobs.",
        inputSchema: { type: "object", properties: {} },
        run: function () {
            function brief(j) {
                return { id: j._id, name: j.name, description: j.description, state: j.state, finished_at: j.finished_at };
            }
            return Promise.all([api("GET", "/jobs/queue"), api("GET", "/jobs/history?start=0&count=10")]).then(function (r) {
                var q = r[0].jobs || {};
                var h = (r[1].jobs && (r[1].jobs.data || r[1].jobs)) || [];
                return {
                    running: (q.running || []).map(brief),
                    queue: (q.pending || []).map(brief),
                    recent: (Array.isArray(h) ? h : []).slice(0, 10).map(brief),
                };
            });
        },
    },
    {
        name: "job_details",
        description: "One job in full, including the result of its table-limits check when the engine has finished it.",
        inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
        run: function (a) {
            return api("GET", "/job/" + parseInt(a.id, 10)).then(function (d) {
                return d.job || d;
            });
        },
    },
    {
        name: "submit_job",
        description:
            "Put a cut file in the job queue. Nothing moves: the person can look at it in the Job Manager and the previewer, and it runs only when it is started. Give the file as content, or as the path of a file you wrote.",
        inputSchema: {
            type: "object",
            properties: {
                filename: { type: "string", description: "Ends in .sbp or .nc/.g/.gcode" },
                content: { type: "string" },
                path: { type: "string" },
                name: { type: "string", description: "Shown in the Job Manager" },
                description: { type: "string" },
            },
            required: ["filename"],
        },
        run: submitJob,
    },
    {
        name: "run_next_job",
        description:
            "Start the job at the head of the queue. THE MACHINE WILL MOVE AND CUT. Check list_jobs first so you and the person agree which job that is. Follow with wait_while_busy.",
        inputSchema: { type: "object", properties: {} },
        run: function () {
            return api("POST", "/jobs/queue/run", {}).then(function () {
                return { started: true };
            });
        },
    },
    {
        name: "remove_job",
        description: "Take a job out of the queue.",
        inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
        run: function (a) {
            return api("DELETE", "/job/" + parseInt(a.id, 10)).then(function () {
                return { removed: parseInt(a.id, 10) };
            });
        },
    },
    {
        name: "stop",
        description: "Stop the machine now and end whatever is running. Never needs asking.",
        inputSchema: { type: "object", properties: {} },
        run: function () {
            return api("POST", "/quit", {}).then(getStatus);
        },
    },
    {
        name: "pause",
        description: "Pause the running file (feed hold). Never needs asking.",
        inputSchema: { type: "object", properties: {} },
        run: function () {
            return api("POST", "/pause", {}).then(getStatus);
        },
    },
    {
        name: "resume",
        description:
            "Carry on after a pause, or answer OK to the prompt on the screen. THE MACHINE MAY MOVE. Only after the person has said the thing the prompt asked for is done.",
        inputSchema: { type: "object", properties: {} },
        run: function () {
            return api("POST", "/resume", {}).then(function () {
                return { resumed: true };
            });
        },
    },
    {
        name: "recent_log",
        description: "The last lines of the engine's log, for working out what went wrong.",
        inputSchema: { type: "object", properties: { lines: { type: "number", description: "Default 80, limit 400." } } },
        run: function (a) {
            var n = Math.max(1, Math.min(parseInt(a.lines, 10) || 80, 400));
            return fetch(BASE + "/log").then(function (r) {
                return r.text().then(function (t) {
                    return t.split("\n").slice(-n).join("\n");
                });
            });
        },
    },
];

// ---------------------------------------------------------------------------
// MCP over stdio: one JSON-RPC message per line

function send(msg) {
    process.stdout.write(JSON.stringify(msg) + "\n");
}

function handle(msg) {
    if (!msg || msg.jsonrpc !== "2.0" || msg.id === undefined) {
        return Promise.resolve(); // a notification: nothing to answer
    }
    function ok(result) {
        send({ jsonrpc: "2.0", id: msg.id, result: result });
    }
    if (msg.method === "initialize") {
        ok({
            protocolVersion: (msg.params && msg.params.protocolVersion) || PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: "fabmo", version: "0.1.0" },
        });
        return Promise.resolve();
    }
    if (msg.method === "ping") {
        ok({});
        return Promise.resolve();
    }
    if (msg.method === "tools/list") {
        ok({
            tools: TOOLS.map(function (t) {
                return { name: t.name, description: t.description, inputSchema: t.inputSchema };
            }),
        });
        return Promise.resolve();
    }
    if (msg.method === "tools/call") {
        var name = msg.params && msg.params.name;
        var tool = TOOLS.filter(function (t) {
            return t.name === name;
        })[0];
        if (!tool) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "No tool named " + name } });
            return Promise.resolve();
        }
        return Promise.resolve()
            .then(function () {
                return tool.run((msg.params && msg.params.arguments) || {});
            })
            .then(function (result) {
                var text = typeof result === "string" ? result : JSON.stringify(result, null, 1);
                ok({ content: [{ type: "text", text: clip(text) }] });
            })
            .catch(function (e) {
                var why = e && e.message ? e.message : String(e);
                if (e && e.cause && e.cause.code === "ECONNREFUSED") {
                    why = "The FabMo engine is not answering (it may be restarting).";
                }
                ok({ content: [{ type: "text", text: why }], isError: true });
            });
    }
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown method " + msg.method } });
    return Promise.resolve();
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
            if (!line) {
                continue;
            }
            var msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
                continue;
            }
            pending++;
            handle(msg).then(done, done);
        }
    });
    // The input closing ends the server, once the calls in hand are answered.
    var pending = 0;
    var closed = false;
    function done() {
        pending--;
        if (closed && pending === 0) {
            process.exit(0);
        }
    }
    process.stdin.on("end", function () {
        closed = true;
        if (pending === 0) {
            process.exit(0);
        }
    });
}

if (require.main === module) {
    main();
}

module.exports = { TOOLS: TOOLS, handle: handle, trimStatus: trimStatus, nest: nest, pick: pick };
