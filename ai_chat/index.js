/*
 * ai_chat/index.js
 *
 * Talking to the machine through an AI command-line program (doc/ai_chat.md).
 *
 * The person signs in to their own AI program (Claude Code today) on this
 * machine, exactly as they would at a terminal. This module starts that
 * program for them without a terminal: what they type in the AI Chat app goes
 * to its standard input, and what it prints comes back as events for the app
 * to draw. The engine never sees or stores the sign-in; the program keeps it
 * in the user's own home directory.
 *
 * The program runs as the machine's ordinary user (not as root, which the
 * engine is), in a workspace in that user's home directory that holds the
 * shipped guidelines (CLAUDE.md) and skills. It reaches the machine through
 * the tools in mcp_server.js.
 *
 * Two modes:
 *   guided  the machine tools, and reading and writing files in the
 *           workspace. No shell.
 *   full    everything the program can do at a terminal (shell, editing any
 *           file the user may). The person opts in.
 * In both, a tool that is not on the free list is put to the person as a
 * question in the chat (allow once / always in this chat / no). Stopping and
 * pausing the machine are always free.
 *
 * Events for the app are numbered and kept (in memory, and in a file so a
 * chat survives an engine restart). The app is told there is something new by
 * the "ai_chat" change topic and then asks for the events after the last one
 * it has; it does not poll.
 */
var fs = require("fs");
var path = require("path");
var childProcess = require("child_process");
var crypto = require("crypto");

var log;
try {
    log = require("../log").logger("ai_chat");
} catch (e) {
    log = { info: function () {}, warn: function () {}, error: function () {}, debug: function () {} };
}

var MODES = ["guided", "full"];

// Tools of mcp_server.js that never ask: they only read, they only queue, or
// they stop the machine.
var FREE_TOOLS = [
    "machine_status",
    "wait_while_busy",
    "get_settings",
    "list_macros",
    "read_macro",
    "list_jobs",
    "job_details",
    "submit_job",
    "recent_log",
    "stop",
    "pause",
];

// The program's own tools that guided mode keeps.
var GUIDED_BUILTINS = ["Read", "Write", "Edit", "Skill", "WebSearch", "ToolSearch"];

var MAX_EVENTS = 4000;
var DELTA_MS = 120; // streamed text is passed on in chunks this far apart
var IDLE_STOP_MS = 30 * 60 * 1000; // the program is stopped after this long with nothing to do
var MAX_RESULT_TEXT = 6000;
var MAX_IMAGE_CHARS = 2 * 1024 * 1024;

var state = {
    proc: null,
    buffer: "",
    sessionId: null, // the program's own id for the conversation, for --resume
    mode: "guided",
    busy: false,
    events: [],
    seq: 0,
    asks: {}, // request id -> the program's permission request, waiting for the person
    always: {}, // tool name -> true, for this chat
    deltaText: "",
    deltaTimer: null,
    idleTimer: null,
    loaded: false,
};

var notify = function () {};
var enginePort = 80;

// ---------------------------------------------------------------------------
// Who the program runs as, and where

// The machine's ordinary user: FABMO_AI_USER, or the account with uid 1000
// ("pi" on a FabMo image). When the engine itself is not root, itself.
function findUser() {
    var mine = typeof process.getuid === "function" ? process.getuid() : null;
    var wanted = process.env.FABMO_AI_USER || null;
    var lines;
    try {
        lines = fs.readFileSync("/etc/passwd", "utf8").split("\n");
    } catch (e) {
        lines = [];
    }
    var found = null;
    lines.forEach(function (line) {
        var p = line.split(":");
        if (p.length < 7) {
            return;
        }
        var uid = parseInt(p[2], 10);
        var hit = wanted ? p[0] === wanted : mine === 0 ? uid === 1000 : uid === mine;
        if (hit && !found) {
            found = { name: p[0], uid: uid, gid: parseInt(p[3], 10), home: p[5] };
        }
    });
    return found;
}

function workspaceDir(user) {
    return path.join(user.home, "fabmo-assistant");
}

function stateDir(user) {
    return path.join(workspaceDir(user), ".fabmo-chat");
}

function userEnv(user) {
    var paths = [path.join(user.home, ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin", "/usr/local/sbin", "/usr/sbin", "/sbin"];
    return {
        HOME: user.home,
        USER: user.name,
        LOGNAME: user.name,
        PATH: paths.join(":"),
        LANG: process.env.LANG || "C.UTF-8",
        TERM: "dumb",
    };
}

function findProgram(user) {
    var dirs = userEnv(user).PATH.split(":");
    for (var i = 0; i < dirs.length; i++) {
        var p = path.join(dirs[i], "claude");
        try {
            fs.accessSync(p, fs.constants.X_OK);
            return p;
        } catch (e) {
            // keep looking
        }
    }
    return null;
}

// Run something as the user. As root that is through runuser, which gives the
// process the user's groups as well (video, gpio...), not only the uid.
function asUser(user, program, args) {
    var isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (isRoot && user.uid !== 0) {
        return { command: "runuser", args: ["-u", user.name, "--", program].concat(args) };
    }
    return { command: program, args: args };
}

function chownToUser(user, target) {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
        try {
            fs.chownSync(target, user.uid, user.gid);
        } catch (e) {
            // not ours to give away
        }
    }
}

function copyTree(user, from, to) {
    fs.mkdirSync(to, { recursive: true });
    chownToUser(user, to);
    fs.readdirSync(from, { withFileTypes: true }).forEach(function (entry) {
        var src = path.join(from, entry.name);
        var dst = path.join(to, entry.name);
        if (entry.isDirectory()) {
            copyTree(user, src, dst);
        } else {
            fs.copyFileSync(src, dst);
            chownToUser(user, dst);
        }
    });
}

// The shipped guidelines and skills are copied over the workspace's copies
// every time, so an engine update brings new ones. The person's own notes
// (NOTES.md) and whatever the AI wrote there are never touched.
function prepareWorkspace(user) {
    var dir = workspaceDir(user);
    copyTree(user, path.join(__dirname, "workspace"), dir);
    var notes = path.join(dir, "NOTES.md");
    if (!fs.existsSync(notes)) {
        fs.writeFileSync(
            notes,
            "# Notes about this shop and this machine\n\n" +
                "Anything written here is read at the start of every chat. Ask the assistant to remember something and it goes here.\n"
        );
        chownToUser(user, notes);
    }
    fs.mkdirSync(stateDir(user), { recursive: true });
    chownToUser(user, stateDir(user));
    return dir;
}

// ---------------------------------------------------------------------------
// The program's command line

function buildArgs(options) {
    var mcp = {
        mcpServers: {
            fabmo: {
                command: options.node || process.execPath,
                args: [path.join(__dirname, "mcp_server.js")],
                env: { FABMO_URL: "http://127.0.0.1:" + (options.port || 80) },
            },
        },
    };
    var args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
        "--mcp-config",
        JSON.stringify(mcp),
        "--allowedTools",
        FREE_TOOLS.map(function (t) {
            return "mcp__fabmo__" + t;
        }).join(","),
    ];
    if (options.mode === "full") {
        // Everything the program has. Questions it would ask at a terminal
        // come to the chat instead.
        if (options.engineDir) {
            args.push("--add-dir", options.engineDir);
        }
    } else {
        // Files the AI writes in its own workspace (cut files, notes) do not ask.
        args.push("--tools", GUIDED_BUILTINS.join(","), "--permission-mode", "acceptEdits");
    }
    if (options.sessionId) {
        args.push("--resume", options.sessionId);
    }
    return args;
}

// ---------------------------------------------------------------------------
// Events

function persistPath() {
    var user = findUser();
    return user ? path.join(stateDir(user), "chat.json") : null;
}

var saveTimer = null;
function saveSoon() {
    if (saveTimer) {
        return;
    }
    saveTimer = setTimeout(function () {
        saveTimer = null;
        var file = persistPath();
        if (!file) {
            return;
        }
        var keep = state.events.filter(function (e) {
            return e.type !== "delta";
        });
        var data = JSON.stringify({ sessionId: state.sessionId, mode: state.mode, seq: state.seq, events: keep });
        fs.writeFile(file + ".tmp", data, function (err) {
            if (err) {
                return; // the workspace may not exist yet; the chat still works
            }
            fs.rename(file + ".tmp", file, function () {
                var user = findUser();
                if (user) {
                    chownToUser(user, file);
                }
            });
        });
    }, 1000);
    if (saveTimer.unref) {
        saveTimer.unref();
    }
}

function load() {
    if (state.loaded) {
        return;
    }
    state.loaded = true;
    var file = persistPath();
    if (!file) {
        return;
    }
    try {
        var saved = JSON.parse(fs.readFileSync(file, "utf8"));
        state.sessionId = saved.sessionId || null;
        state.mode = MODES.indexOf(saved.mode) >= 0 ? saved.mode : "guided";
        state.seq = saved.seq || 0;
        state.events = Array.isArray(saved.events) ? saved.events : [];
        // A question that was open when the engine stopped can no longer be answered.
        state.events.forEach(function (e) {
            if (e.type === "ask" && !e.answer) {
                e.answer = "gone";
            }
        });
    } catch (e) {
        // no chat yet
    }
}

function emit(event) {
    event.seq = ++state.seq;
    event.at = Date.now();
    state.events.push(event);
    if (state.events.length > MAX_EVENTS) {
        state.events.splice(0, state.events.length - MAX_EVENTS);
    }
    saveSoon();
    notify();
    return event;
}

function flushDelta() {
    if (state.deltaTimer) {
        clearTimeout(state.deltaTimer);
        state.deltaTimer = null;
    }
    if (state.deltaText) {
        var text = state.deltaText;
        state.deltaText = "";
        emit({ type: "delta", text: text });
    }
}

function addDelta(text) {
    state.deltaText += text;
    if (!state.deltaTimer) {
        state.deltaTimer = setTimeout(flushDelta, DELTA_MS);
    }
}

// The finished text replaces the chunks that led up to it.
function dropDeltas() {
    state.deltaText = "";
    if (state.deltaTimer) {
        clearTimeout(state.deltaTimer);
        state.deltaTimer = null;
    }
    state.events = state.events.filter(function (e) {
        return e.type !== "delta";
    });
}

function eventsSince(since) {
    load();
    since = parseInt(since, 10) || 0;
    // A browser that is ahead of us is looking at a chat that has been cleared.
    if (since > state.seq) {
        since = 0;
    }
    return {
        seq: state.seq,
        reset: since === 0,
        busy: state.busy,
        mode: state.mode,
        running: !!state.proc,
        events: state.events.filter(function (e) {
            return e.seq > since;
        }),
    };
}

// ---------------------------------------------------------------------------
// What a tool call looks like to the person

function clipText(text, max) {
    text = String(text === undefined || text === null ? "" : text);
    return text.length > max ? text.slice(0, max) + "\n… (" + (text.length - max) + " more characters)" : text;
}

var TOOL_TITLES = {
    machine_status: "Look at the machine",
    wait_while_busy: "Wait for the machine",
    get_settings: "Read settings",
    change_setting: "Change a setting",
    list_macros: "List the macros",
    read_macro: "Read a macro",
    run_macro: "Run a macro",
    run_code: "Run commands",
    list_jobs: "Look at the job queue",
    job_details: "Look at a job",
    submit_job: "Put a job in the queue",
    run_next_job: "Start the next job",
    remove_job: "Remove a job",
    stop: "Stop the machine",
    pause: "Pause",
    resume: "Carry on",
    recent_log: "Read the log",
};

// Tools after which the machine may move: the question in the chat says so.
var MOTION_TOOLS = ["run_macro", "run_code", "run_next_job", "resume"];

function describeTool(name, input) {
    input = input || {};
    var m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
    var out = { tool: name, title: name, detail: "", moves: false };
    if (m && m[1] === "fabmo") {
        var short = m[2];
        out.title = TOOL_TITLES[short] || short;
        out.moves = MOTION_TOOLS.indexOf(short) >= 0;
        if (short === "run_macro" || short === "read_macro") {
            out.title += " " + input.number;
        } else if (short === "run_code") {
            out.detail = String(input.code || "");
        } else if (short === "change_setting") {
            out.detail = input.path + " = " + JSON.stringify(input.value);
        } else if (short === "get_settings") {
            out.detail = input.path || "";
        } else if (short === "submit_job") {
            out.detail = input.name || input.filename || "";
        } else if (short === "job_details" || short === "remove_job") {
            out.title += " " + input.id;
        }
        return out;
    }
    if (m) {
        out.title = m[2].replace(/_/g, " ") + " (" + m[1].replace(/_/g, " ") + ")";
        out.detail = clipText(JSON.stringify(input), 600);
        return out;
    }
    if (name === "Bash") {
        out.title = input.description || "Run a shell command";
        out.detail = String(input.command || "");
    } else if (name === "Read" || name === "Write" || name === "Edit") {
        out.title = { Read: "Read a file", Write: "Write a file", Edit: "Change a file" }[name];
        out.detail = String(input.file_path || "");
    } else if (name === "WebSearch") {
        out.title = "Search the web";
        out.detail = String(input.query || "");
    } else if (name === "Skill") {
        out.title = "Use a skill";
        out.detail = String(input.skill || "");
    } else {
        out.detail = clipText(JSON.stringify(input), 600);
    }
    out.detail = clipText(out.detail, 4000);
    return out;
}

function resultParts(content) {
    var text = "";
    var images = [];
    if (typeof content === "string") {
        text = content;
    } else if (Array.isArray(content)) {
        content.forEach(function (c) {
            if (c.type === "text") {
                text += (text ? "\n" : "") + c.text;
            } else if (c.type === "image" && c.source && c.source.type === "base64" && c.source.data.length <= MAX_IMAGE_CHARS) {
                images.push("data:" + c.source.media_type + ";base64," + c.source.data);
            }
        });
    }
    return { text: clipText(text, MAX_RESULT_TEXT), images: images };
}

// ---------------------------------------------------------------------------
// The program's output

function setBusy(busy) {
    if (state.busy !== busy) {
        state.busy = busy;
        emit({ type: "busy", busy: busy });
    }
    armIdleStop();
}

function onMessage(msg) {
    if (msg.type === "system" && msg.subtype === "init") {
        state.sessionId = msg.session_id;
        saveSoon();
        return;
    }
    if (msg.type === "stream_event") {
        var ev = msg.event || {};
        if (!msg.parent_tool_use_id && ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") {
            addDelta(ev.delta.text);
        }
        return;
    }
    if (msg.type === "assistant" && msg.message && Array.isArray(msg.message.content)) {
        if (msg.parent_tool_use_id) {
            return; // a helper the AI started; its own report follows as a tool result
        }
        msg.message.content.forEach(function (block) {
            if (block.type === "text" && block.text.trim()) {
                dropDeltas();
                emit({ type: "text", text: block.text });
            } else if (block.type === "tool_use") {
                flushDelta();
                var d = describeTool(block.name, block.input);
                emit({ type: "tool", id: block.id, tool: d.tool, title: d.title, detail: d.detail });
            }
        });
        return;
    }
    if (msg.type === "user" && msg.message && Array.isArray(msg.message.content)) {
        if (msg.parent_tool_use_id) {
            return;
        }
        msg.message.content.forEach(function (block) {
            if (block.type === "tool_result") {
                var r = resultParts(block.content);
                emit({ type: "tool_result", id: block.tool_use_id, ok: !block.is_error, text: r.text, images: r.images });
            }
        });
        return;
    }
    if (msg.type === "control_request" && msg.request && msg.request.subtype === "can_use_tool") {
        onAsk(msg);
        return;
    }
    if (msg.type === "result") {
        flushDelta();
        if (msg.is_error || (msg.subtype && msg.subtype !== "success")) {
            var why = msg.result || (Array.isArray(msg.errors) && msg.errors.join("; ")) || msg.subtype || "The AI program reported an error.";
            if (msg.subtype !== "error_during_execution" || !state.interrupted) {
                emit({ type: "error", text: clipText(why, 1000) });
            }
        }
        state.interrupted = false;
        setBusy(false);
        return;
    }
}

function onAsk(msg) {
    var req = msg.request;
    if (state.always[req.tool_name]) {
        answerProgram(msg.request_id, true, req.input);
        return;
    }
    flushDelta();
    var d = describeTool(req.tool_name, req.input);
    state.asks[msg.request_id] = { tool: req.tool_name, input: req.input };
    emit({ type: "ask", id: msg.request_id, tool: d.tool, title: d.title, detail: d.detail, moves: d.moves, tool_use_id: req.tool_use_id });
}

function write(obj) {
    if (state.proc && state.proc.stdin.writable) {
        state.proc.stdin.write(JSON.stringify(obj) + "\n");
        return true;
    }
    return false;
}

function answerProgram(requestId, allow, input) {
    write({
        type: "control_response",
        response: {
            subtype: "success",
            request_id: requestId,
            response: allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "The person at the machine said no to this." },
        },
    });
}

// ---------------------------------------------------------------------------
// Starting and stopping the program

function armIdleStop() {
    if (state.idleTimer) {
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
    }
    if (state.proc && !state.busy) {
        state.idleTimer = setTimeout(function () {
            log.info("Stopping the AI program after a long quiet spell; the chat picks up where it was.");
            stopProgram();
        }, IDLE_STOP_MS);
        if (state.idleTimer.unref) {
            state.idleTimer.unref();
        }
    }
}

function closeAsks(answer) {
    Object.keys(state.asks).forEach(function (id) {
        markAsk(id, answer);
    });
    state.asks = {};
}

function markAsk(id, answer) {
    state.events.forEach(function (e) {
        if (e.type === "ask" && e.id === id) {
            e.answer = answer;
        }
    });
    emit({ type: "ask_done", id: id, answer: answer });
}

function stopProgram() {
    var proc = state.proc;
    if (!proc) {
        return;
    }
    state.proc = null;
    state.buffer = "";
    proc.removeAllListeners("exit");
    proc.stdout.removeAllListeners("data");
    try {
        proc.stdin.end();
    } catch (e) {
        // already closed
    }
    var timer = setTimeout(function () {
        try {
            proc.kill("SIGKILL");
        } catch (e) {
            // gone
        }
    }, 3000);
    proc.on("exit", function () {
        clearTimeout(timer);
    });
    try {
        proc.kill("SIGTERM");
    } catch (e) {
        // gone
    }
    closeAsks("gone");
    if (state.busy) {
        flushDelta();
        setBusy(false);
    }
    armIdleStop();
}

function startProgram() {
    var user = findUser();
    if (!user) {
        throw new Error("There is no ordinary user account on this machine to run the AI program as.");
    }
    var program = findProgram(user);
    if (!program) {
        throw new Error("not_installed");
    }
    var cwd = prepareWorkspace(user);
    var args = buildArgs({ mode: state.mode, sessionId: state.sessionId, port: enginePort, engineDir: path.resolve(__dirname, "..") });
    var run = asUser(user, program, args);
    log.info("Starting the AI program as " + user.name + " (" + state.mode + ")" + (state.sessionId ? ", resuming " + state.sessionId : ""));
    var proc = childProcess.spawn(run.command, run.args, { cwd: cwd, env: userEnv(user), stdio: ["pipe", "pipe", "pipe"] });
    state.proc = proc;
    state.buffer = "";
    var errText = "";
    proc.stdout.on("data", function (chunk) {
        state.buffer += chunk;
        var at;
        while ((at = state.buffer.indexOf("\n")) >= 0) {
            var line = state.buffer.slice(0, at);
            state.buffer = state.buffer.slice(at + 1);
            if (!line.trim()) {
                continue;
            }
            var msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                continue; // not one of its messages
            }
            try {
                onMessage(msg);
            } catch (e) {
                log.warn("Could not handle a message from the AI program: " + e.message);
            }
        }
    });
    proc.stderr.on("data", function (chunk) {
        errText = (errText + chunk).slice(-2000);
    });
    proc.stdin.on("error", function () {});
    proc.on("error", function (err) {
        log.warn("The AI program could not be started: " + err.message);
    });
    proc.on("exit", function (code) {
        if (state.proc !== proc) {
            return;
        }
        state.proc = null;
        closeAsks("gone");
        flushDelta();
        if (state.busy || code) {
            var why = errText.trim().split("\n").slice(-3).join(" ") || "exit code " + code;
            // A conversation the program no longer has cannot be resumed: start a fresh one next time.
            if (/No conversation found|session.*not found/i.test(why)) {
                state.sessionId = null;
            }
            log.warn("The AI program stopped: " + why);
            emit({ type: "error", text: "The AI program stopped. " + clipText(why, 600) });
        }
        setBusy(false);
    });
}

// ---------------------------------------------------------------------------
// What the app can ask for

function say(text) {
    load();
    text = String(text || "").trim();
    if (!text) {
        throw new Error("Nothing to send.");
    }
    if (text.length > 20000) {
        throw new Error("That message is too long.");
    }
    if (!state.proc) {
        startProgram();
    }
    emit({ type: "user", text: text });
    write({ type: "user", message: { role: "user", content: [{ type: "text", text: text }] } });
    setBusy(true);
    return { seq: state.seq };
}

function answer(id, decision) {
    var ask = state.asks[id];
    if (!ask) {
        throw new Error("That question is no longer open.");
    }
    if (["allow", "always", "deny"].indexOf(decision) < 0) {
        throw new Error("The answer is allow, always or deny.");
    }
    delete state.asks[id];
    if (decision === "always") {
        state.always[ask.tool] = true;
    }
    answerProgram(id, decision !== "deny", ask.input);
    markAsk(id, decision);
    return { seq: state.seq };
}

// Stop the AI's turn (not the machine: that is the dashboard's stop button,
// which always works).
function interrupt() {
    if (!state.proc || !state.busy) {
        return { seq: state.seq };
    }
    state.interrupted = true;
    closeAsks("gone");
    write({ type: "control_request", request_id: crypto.randomBytes(8).toString("hex"), request: { subtype: "interrupt" } });
    return { seq: state.seq };
}

function newChat() {
    load();
    stopProgram();
    state.sessionId = null;
    state.always = {};
    state.events = [];
    state.busy = false;
    // The numbering carries on, so every open browser sees the jump and starts over.
    emit({ type: "new" });
    return { seq: state.seq };
}

function setMode(mode) {
    load();
    if (MODES.indexOf(mode) < 0) {
        throw new Error("The mode is guided or full.");
    }
    if (state.busy) {
        throw new Error("Wait for the assistant to finish, or stop it, before changing this.");
    }
    if (mode !== state.mode) {
        state.mode = mode;
        state.always = {};
        // The program is started again with the other set of tools; it resumes the same conversation.
        stopProgram();
        emit({ type: "mode", mode: mode });
    }
    return { seq: state.seq, mode: state.mode };
}

// Is the program there, and is the person signed in to it? Asked of the
// program itself; the answer is kept for a short while.
var setupCache = null;
function setup(callback) {
    load();
    if (setupCache && Date.now() - setupCache.at < 30000) {
        return callback(null, setupCache.value);
    }
    var user = findUser();
    var value = { program: "Claude Code", user: user ? user.name : null, installed: false, signed_in: false, plan: null, mode: state.mode };
    var program = user && findProgram(user);
    if (!program) {
        return callback(null, value);
    }
    value.installed = true;
    var run = asUser(user, program, ["auth", "status"]);
    childProcess.execFile(run.command, run.args, { env: userEnv(user), cwd: user.home, timeout: 20000 }, function (err, stdout) {
        try {
            var s = JSON.parse(stdout);
            value.signed_in = !!s.loggedIn;
            // Which kind of account, never who: the address stays on the machine.
            value.plan = s.subscriptionType || s.authMethod || null;
        } catch (e) {
            value.signed_in = false;
        }
        if (value.signed_in) {
            setupCache = { at: Date.now(), value: value };
        }
        callback(null, value);
    });
}

function configure(options) {
    if (options.notify) {
        notify = options.notify;
    }
    if (options.port) {
        enginePort = options.port;
    }
}

function shutdown() {
    stopProgram();
}

module.exports = {
    configure: configure,
    setup: setup,
    say: say,
    answer: answer,
    interrupt: interrupt,
    newChat: newChat,
    setMode: setMode,
    eventsSince: eventsSince,
    shutdown: shutdown,
    // for tests
    buildArgs: buildArgs,
    describeTool: describeTool,
    resultParts: resultParts,
    FREE_TOOLS: FREE_TOOLS,
    _onMessage: onMessage,
    _state: state,
};
