/*
 * ai_chat.js
 *
 * The AI chat app's engine side (dashboard/apps/ai_chat.fma, routes/ai_chat.js,
 * doc/ai_chat.md).
 *
 * The person at the machine talks to their own AI command-line program
 * (Claude Code, `claude`) through a chat page in the dashboard instead of a
 * terminal. This module only starts that program, hands it what the person
 * types, and turns what it prints into events for the page. The program is
 * the one the person installed and signed in to themselves; nothing here
 * reads or stores their sign-in.
 *
 * The program runs as the ordinary login user (never root), in a workspace
 * folder of its own (~/fabmo-assistant) that holds the shipped guidance
 * (FABMO.md), the person's own notes (CLAUDE.md) and the shipped skills.
 * It reaches the machine through ai_chat/fabmo_mcp.js, which calls this
 * engine's ordinary HTTP routes over loopback - so bounds checks, the
 * interlock, stop and pause all behave as they do for the dashboard.
 *
 * Modes
 *   guided      machine tools + files in the workspace. Anything that moves
 *               the machine or changes a setting is asked about in the chat.
 *   full        everything the terminal gives (shell, any file); still asks.
 *   full_noask  the same, without asking.
 *
 * One conversation at a time, shared by every browser looking at the page.
 */
var fs = require("fs");
var path = require("path");
var child_process = require("child_process");
var EventEmitter = require("events").EventEmitter;
var log = require("./log").logger("ai_chat");
var designPreview = require("./ai_chat/design_preview");
var loomApps = require("./ai_chat/loom_apps");

var MODES = ["guided", "full", "full_noask"];
var SHIPPED_DIR = path.join(__dirname, "ai_chat", "workspace");
var MCP_SERVER = path.join(__dirname, "ai_chat", "fabmo_mcp.js");
var SERVICES = {
    loom: "https://labs.shopbottools.com/loom-mcp/mcp", // FabMo Loom: design a piece, get verified toolpaths
    toolpaths: "https://labs.shopbottools.com/cut-mcp/mcp", // ShopBot Toolpaths: a STEP file of flat parts -> nested sheets
};
// Where a finished program may be fetched from into the queue without asking.
var TRUSTED_HOSTS = ["labs.shopbottools.com"];
// The same two services as connectors on the person's own account would be
// doubles of the ones above.
var ACCOUNT_DOUBLES = ["mcp__claude_ai_FabMo_Loom", "mcp__claude_ai_ShopBot_Toolpaths"];
var MAX_LOG = 3000; // events kept for a page that (re)joins
var IDLE_STOP_MS = 30 * 60 * 1000; // the program is stopped when nobody has talked for this long
var RESULT_CHARS = 4000; // of a tool's output, as shown in the page

// Machine tools that never ask in guided mode: they read, queue or stop.
// Design and toolpath calls that never ask: they work on a design held by the
// service and touch nothing on the machine. Sending to the machine does ask.
var SERVICE_FREE = [
    "mcp__loom__loom_start",
    "mcp__loom__loom_docs",
    "mcp__loom__loom_build",
    "mcp__loom__loom_file",
    "mcp__toolpaths__shopbot_cut_start",
    "mcp__toolpaths__shopbot_cut_status",
    "mcp__toolpaths__shopbot_cut_rebuild",
    "mcp__toolpaths__shopbot_cut_machine",
];
var GUIDED_FREE = [
    "get_status",
    "get_config",
    "list_macros",
    "list_jobs",
    "get_log",
    "get_diagnostics",
    "wait_until_idle",
    "submit_job",
    "pause",
    "stop",
];
var GUIDED_BUILTINS = ["Read", "Write", "Edit", "Skill", "WebSearch", "ToolSearch", "AskUserQuestion"];
var QUESTION_TOOL = "AskUserQuestion"; // drawn as buttons, not as a "may I?" card

var MODE_NOTES = {
    guided:
        "[FabMo, not the person: you are in the ordinary mode. Every call that moves the machine or changes a " +
        "setting shows the person an approval card with Yes / No buttons before it runs. That card IS the " +
        "confirmation; do not also ask them in words for permission.]",
    full:
        "[FabMo, not the person: you are in full control, asking first. Every call that moves the machine, changes " +
        "a setting, runs a command or changes a file shows the person an approval card before it runs. That card " +
        "IS the confirmation; do not also ask them in words for permission.]",
    full_noask:
        "[FabMo, not the person: you are in full control without asking. NOTHING shows the person an approval " +
        "card, so before anything that moves the machine, ask them with a question (buttons) and wait.]",
};

// Housekeeping of the program's own that says nothing to a person.
var QUIET_TOOLS = ["ToolSearch", "AskUserQuestion"];
// Calls that are asked about every single time, whatever was allowed before:
// they send the machine's data to someone else.
var ASK_EVERY_TIME = ["mcp__fabmo__send_report_to_support"];
var shown = {}; // tool call id -> drawn in the page, so its result is too

var emitter = new EventEmitter();
emitter.setMaxListeners(50);

var state = {
    proc: null,
    lineBuffer: "",
    sessionId: null,
    mode: "guided",
    busy: false,
    events: [],
    seq: 0,
    pending: {}, // request id -> the program's question, waiting for the person
    always: {}, // tool name -> true ("always allow" for this conversation)
    idleTimer: null,
    lastError: null,
    interrupted: false, // the person pressed Stop; the turn's end is not an error
    loaded: false,
};

// ---------------------------------------------------------------------------
// Who the program runs as, and where
// ---------------------------------------------------------------------------

var accountCache = null;

// The login user the CLI belongs to. The engine runs as root; the program
// must not. Uid 1000 is the user the image is made with ("pi").
function account() {
    if (accountCache) {
        return accountCache;
    }
    var mine = typeof process.getuid === "function" ? process.getuid() : null;
    var want = process.env.FABMO_AI_USER || null;
    var found = null;
    try {
        fs.readFileSync("/etc/passwd", "utf8")
            .split("\n")
            .forEach(function (line) {
                var p = line.split(":");
                if (p.length < 7) {
                    return;
                }
                var entry = { name: p[0], uid: parseInt(p[2], 10), gid: parseInt(p[3], 10), home: p[5] };
                if (want ? entry.name === want : mine === 0 ? entry.uid === 1000 : entry.uid === mine) {
                    found = entry;
                }
            });
    } catch (e) {
        log.warn("Could not read the user list: " + e.message);
    }
    accountCache = found;
    return found;
}

function workspaceDir() {
    if (process.env.FABMO_AI_WORKSPACE) {
        return process.env.FABMO_AI_WORKSPACE; // a trial copy, away from the real conversation
    }
    var a = account();
    return a ? path.join(a.home, "fabmo-assistant") : null;
}

function stateDir() {
    return path.join(workspaceDir(), ".fabmo-chat");
}

function searchPath(a) {
    return [path.join(a.home, ".local", "bin"), "/usr/local/bin", "/usr/bin", "/bin"].join(":");
}

function findProgram() {
    var a = account();
    if (!a) {
        return null;
    }
    var dirs = searchPath(a).split(":");
    for (var i = 0; i < dirs.length; i++) {
        var candidate = path.join(dirs[i], "claude");
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch (e) {
            // keep looking
        }
    }
    return null;
}

function childEnv(a) {
    return {
        HOME: a.home,
        USER: a.name,
        LOGNAME: a.name,
        PATH: searchPath(a),
        LANG: process.env.LANG || "C.UTF-8",
        TERM: "dumb",
        FABMO_URL: engineUrl(),
    };
}

function engineUrl() {
    var port = 80;
    try {
        port = require("./config").engine.get("server_port") || 80;
    } catch (e) {
        // config not loaded (unit tests)
    }
    return "http://127.0.0.1:" + port;
}

// runuser lives in a system folder that is not on the login user's search
// path (which is what the child is given), so it is found by its full path.
function runuserPath() {
    var places = ["/usr/sbin/runuser", "/sbin/runuser", "/usr/bin/runuser", "/bin/runuser"];
    for (var i = 0; i < places.length; i++) {
        if (fs.existsSync(places[i])) {
            return places[i];
        }
    }
    throw new Error(
        "This system has no runuser command, so the assistant cannot be started as " + account().name + ".",
    );
}

// Run `program args` as the login user. As root that goes through runuser so
// the user's groups (video, dialout...) come along; otherwise it is run as is.
function spawnAsUser(program, args, options) {
    var a = account();
    var opts = Object.assign({ env: childEnv(a), stdio: ["pipe", "pipe", "pipe"] }, options || {});
    if (typeof process.getuid === "function" && process.getuid() === 0 && a.uid !== 0) {
        return child_process.spawn(runuserPath(), ["-u", a.name, "--", program].concat(args), opts);
    }
    return child_process.spawn(program, args, opts);
}

function chownToUser(target) {
    var a = account();
    if (!a || typeof process.getuid !== "function" || process.getuid() !== 0) {
        return;
    }
    try {
        fs.chownSync(target, a.uid, a.gid);
    } catch (e) {
        log.warn("Could not hand " + target + " to " + a.name + ": " + e.message);
    }
}

function copyShipped(from, to) {
    fs.mkdirSync(to, { recursive: true });
    chownToUser(to);
    fs.readdirSync(from, { withFileTypes: true }).forEach(function (entry) {
        var src = path.join(from, entry.name);
        var dst = path.join(to, entry.name);
        if (entry.isDirectory()) {
            copyShipped(src, dst);
        } else {
            fs.copyFileSync(src, dst);
            chownToUser(dst);
        }
    });
}

var OWN_NOTES =
    "@FABMO.md\n\n" +
    "# My notes\n\n" +
    "Anything written below is yours: how you like to work, your materials and bits,\n" +
    "what the assistant should remember about this shop. FABMO.md above is replaced\n" +
    "when FabMo updates; this file is never touched.\n";

// The workspace: shipped guidance and skills are refreshed every time (they
// belong to the engine version); CLAUDE.md is the person's and is only made
// when missing.
function ensureWorkspace() {
    var dir = workspaceDir();
    if (!dir) {
        throw new Error("No login user to run the assistant as.");
    }
    copyShipped(SHIPPED_DIR, dir);
    var own = path.join(dir, "CLAUDE.md");
    if (!fs.existsSync(own)) {
        fs.writeFileSync(own, OWN_NOTES);
        chownToUser(own);
    }
    ["files", ".fabmo-chat"].forEach(function (sub) {
        var p = path.join(dir, sub);
        fs.mkdirSync(p, { recursive: true });
        chownToUser(p);
    });
    var mcp = {
        mcpServers: {
            fabmo: {
                command: process.execPath,
                args: [MCP_SERVER],
                env: { FABMO_URL: engineUrl(), FABMO_CAMERA_PORTS: process.env.FABMO_CAMERA_PORTS || "" },
            },
            // ShopBot's design and toolpath services. They need no account, so
            // every machine gets them, whatever the person's own AI account has.
            loom: { type: "http", url: SERVICES.loom },
            toolpaths: { type: "http", url: SERVICES.toolpaths },
        },
    };
    var mcpFile = path.join(stateDir(), "mcp.json");
    fs.writeFileSync(mcpFile, JSON.stringify(mcp, null, 2));
    chownToUser(mcpFile);
    return dir;
}

// ---------------------------------------------------------------------------
// What survives an engine restart: the conversation id, the mode, the events
// ---------------------------------------------------------------------------

function load() {
    if (state.loaded) {
        return;
    }
    state.loaded = true;
    var dir = workspaceDir();
    if (!dir) {
        return;
    }
    try {
        var saved = JSON.parse(fs.readFileSync(path.join(stateDir(), "state.json"), "utf8"));
        state.sessionId = saved.sessionId || null;
        state.mode = MODES.indexOf(saved.mode) !== -1 ? saved.mode : "guided";
        state.always = saved.always || {};
    } catch (e) {
        // first run
    }
    try {
        var lines = fs.readFileSync(path.join(stateDir(), "events.jsonl"), "utf8").split("\n");
        var answered = {};
        lines.forEach(function (line) {
            if (!line.trim()) {
                return;
            }
            try {
                var ev = JSON.parse(line);
                state.events.push(ev);
                state.seq = Math.max(state.seq, ev.seq || 0);
                if (ev.t === "answered") {
                    answered[ev.id] = true;
                }
            } catch (e) {
                // a torn last line
            }
        });
        if (state.events.length > MAX_LOG) {
            state.events = state.events.slice(-MAX_LOG);
        }
        // Questions left open when the engine stopped can no longer be answered.
        state.events
            .filter(function (ev) {
                return ev.t === "ask" && !answered[ev.id];
            })
            .forEach(function (ev) {
                record({ t: "answered", id: ev.id, decision: "expired" });
            });
        var noticeDone = {};
        state.events.forEach(function (ev) {
            if (ev.t === "notice_done") {
                noticeDone[ev.id] = true;
            }
        });
        state.events
            .filter(function (ev) {
                return ev.t === "notice" && !noticeDone[ev.id];
            })
            .forEach(function (ev) {
                record({ t: "notice_done", id: ev.id, choice: "expired" });
            });
    } catch (e) {
        // no history
    }
}

function saveState() {
    try {
        fs.mkdirSync(stateDir(), { recursive: true });
        fs.writeFileSync(
            path.join(stateDir(), "state.json"),
            JSON.stringify({ sessionId: state.sessionId, mode: state.mode, always: state.always }),
        );
    } catch (e) {
        log.warn("Could not save the chat state: " + e.message);
    }
}

// An event the page keeps: numbered, remembered, written down.
function record(ev) {
    ev.seq = ++state.seq;
    ev.at = Date.now();
    state.events.push(ev);
    if (state.events.length > MAX_LOG) {
        state.events.shift();
    }
    try {
        fs.appendFileSync(path.join(stateDir(), "events.jsonl"), JSON.stringify(ev) + "\n");
    } catch (e) {
        // history is a convenience
    }
    emitter.emit("event", ev);
    return ev;
}

// An event only for pages looking right now (text as it is typed out).
function passing(ev) {
    emitter.emit("event", ev);
}

function setBusy(busy) {
    if (state.busy !== busy) {
        state.busy = busy;
        passing({ t: "state", busy: busy, mode: state.mode, running: !!state.proc });
    }
}

// ---------------------------------------------------------------------------
// Starting the program
// ---------------------------------------------------------------------------

function buildArgs(mode, sessionId, mcpFile) {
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
        mcpFile,
    ];
    if (mode === "guided") {
        args.push("--permission-mode", "manual");
        args.push("--tools", GUIDED_BUILTINS.join(","));
        args.push(
            "--allowedTools",
            GUIDED_FREE.map(function (t) {
                return "mcp__fabmo__" + t;
            })
                .concat(SERVICE_FREE)
                .join(","),
        );
        // Only the machine and ShopBot's services; not whatever else the
        // person's account is connected to (mail, calendars...).
        args.push("--strict-mcp-config");
    } else if (mode === "full") {
        args.push("--permission-mode", "manual");
        args.push("--allowedTools", SERVICE_FREE.join(","));
        args.push("--disallowedTools", ACCOUNT_DOUBLES.join(","));
    } else {
        args.push("--disallowedTools", ACCOUNT_DOUBLES.join(","));
        args.push("--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions");
    }
    if (sessionId) {
        args.push("--resume", sessionId);
    }
    return args;
}

function start() {
    if (state.proc) {
        return;
    }
    var program = findProgram();
    if (!program) {
        throw new Error("The claude program is not installed on this machine.");
    }
    var dir = ensureWorkspace();
    var args = buildArgs(state.mode, state.sessionId, path.join(stateDir(), "mcp.json"));
    log.info("Starting the assistant (" + state.mode + (state.sessionId ? ", resuming" : "") + ")");
    var proc = spawnAsUser(program, args, { cwd: dir });
    state.proc = proc;
    state.modeToTell = state.mode;
    state.lineBuffer = "";
    state.lastError = null;
    var errText = "";

    proc.stdout.on("data", function (chunk) {
        if (state.proc !== proc) {
            return;
        }
        state.lineBuffer += chunk.toString("utf8");
        var at;
        while ((at = state.lineBuffer.indexOf("\n")) >= 0) {
            var line = state.lineBuffer.slice(0, at);
            state.lineBuffer = state.lineBuffer.slice(at + 1);
            if (line.trim()) {
                var message = null;
                try {
                    message = JSON.parse(line);
                } catch (e) {
                    log.debug("Not JSON from the assistant: " + line.slice(0, 200));
                }
                if (message) {
                    try {
                        handle(message);
                    } catch (e) {
                        log.warn("Could not handle a message from the assistant: " + e.message);
                    }
                }
            }
        }
    });
    proc.stderr.on("data", function (chunk) {
        errText = (errText + chunk.toString("utf8")).slice(-2000);
    });
    proc.on("error", function (err) {
        errText += err.message;
    });
    proc.on("exit", function (code) {
        if (state.proc !== proc) {
            return;
        }
        state.proc = null;
        expirePending();
        if (code && state.busy) {
            var why = errText.trim().split("\n").pop() || "it stopped with code " + code;
            // A conversation that cannot be resumed (cleared, or made by
            // another user) must not block the next message.
            if (/No conversation found|session.*not found/i.test(errText)) {
                state.sessionId = null;
                saveState();
            }
            state.lastError = why;
            record({ t: "turn_end", ok: false, error: why });
        }
        setBusy(false);
        passing({ t: "state", busy: false, mode: state.mode, running: false });
    });
    proc.stdin.on("error", function () {
        // the program went away while we were writing; "exit" reports it
    });
    passing({ t: "state", busy: state.busy, mode: state.mode, running: true });
}

function stopProcess() {
    var proc = state.proc;
    if (!proc) {
        return;
    }
    state.proc = null;
    expirePending();
    try {
        proc.stdin.end();
    } catch (e) {
        // already closed
    }
    setTimeout(function () {
        try {
            proc.kill("SIGTERM");
        } catch (e) {
            // already gone
        }
    }, 1500).unref();
    setBusy(false);
}

function expirePending() {
    Object.keys(state.pending).forEach(function (id) {
        record({ t: "answered", id: id, decision: "expired" });
    });
    state.pending = {};
}

function touchIdle() {
    if (state.idleTimer) {
        clearTimeout(state.idleTimer);
    }
    state.idleTimer = setTimeout(function () {
        if (state.proc && !state.busy) {
            log.info("Nobody has talked to the assistant for a while; stopping it (the conversation is kept).");
            stopProcess();
            passing({ t: "state", busy: false, mode: state.mode, running: false });
        } else if (state.proc) {
            touchIdle();
        }
    }, IDLE_STOP_MS);
    state.idleTimer.unref();
}

function send(obj) {
    if (!state.proc) {
        throw new Error("The assistant is not running.");
    }
    state.proc.stdin.write(JSON.stringify(obj) + "\n");
}

// ---------------------------------------------------------------------------
// What the program says
// ---------------------------------------------------------------------------

function shortName(tool) {
    return String(tool || "").replace(/^mcp__fabmo__/, "");
}

function isMachineTool(tool) {
    return /^mcp__fabmo__/.test(String(tool || ""));
}

function macroName(number) {
    try {
        var info = require("./macros").getInfo(number);
        return info && info.name ? String(info.name).trim() : null;
    } catch (e) {
        return null;
    }
}

// One line a person can read for what a tool call is about to do, and the
// detail worth showing under it.
function describe(tool, input) {
    input = input || {};
    var name = shortName(tool);
    if (isMachineTool(tool)) {
        switch (name) {
            case "run_macro": {
                var label = macroName(input.number);
                return { title: "Run macro " + input.number + (label ? " (" + label + ")" : ""), moves: true };
            }
            case "run_code":
                return {
                    title: "Run " + (/^g/i.test(input.runtime || "") ? "G-code" : "OpenSBP") + " commands now",
                    detail: String(input.code || ""),
                    moves: true,
                };
            case "run_next_job":
                return { title: "Run the next job in the queue", moves: true };
            case "resume":
                return { title: "Resume the machine", moves: true };
            case "set_config":
                return { title: "Change settings", detail: JSON.stringify(input.values || input, null, 2) };
            case "submit_job":
                return { title: "Add a job to the queue: " + (input.name || input.filename || "") };
            case "queue_from_link":
                return {
                    title: "Add a cut file to the queue from " + hostOf(input.url),
                    detail: String(input.url || ""),
                };
            case "stop":
                return { title: "Stop the machine" };
            case "pause":
                return { title: "Pause the machine" };
            case "get_status":
                return { title: "Read the machine status" };
            case "get_config":
                return { title: "Read settings" + (input.branch ? " (" + input.branch + ")" : "") };
            case "list_macros":
                return { title: "List the macros" };
            case "list_jobs":
                return { title: "Read the job queue" };
            case "get_log":
                return { title: "Read the log" };
            case "get_diagnostics":
                return { title: "Read the diagnostic records" };
            case "look_through_camera":
                return {
                    title: "Take a picture with the machine's camera" + (input.camera === 2 ? " (camera 2)" : ""),
                    detail: "The picture is shown here and sent to your AI service, like the rest of this chat.",
                };
            case "picture_with_coordinates":
                return {
                    title: "Take a picture with the camera on the head",
                    detail: "Nothing moves. The picture is shown here and sent to your AI service, like the rest of this chat.",
                };
            case "look_at":
                return {
                    title:
                        "Move the camera over X " +
                        input.x +
                        ", Y " +
                        input.y +
                        (input.head === "laser" ? " (of the laser)" : "") +
                        " and take a picture",
                    detail:
                        "The machine moves in X and Y only, at the height it is at now. The picture is shown here " +
                        "and sent to your AI service, like the rest of this chat.",
                    moves: true,
                };
            case "find_camera_sight":
                return {
                    title: "Find where the camera looks relative to the " + (input.head === "laser" ? "laser" : "bit"),
                    detail:
                        "About ten short moves in X and Y around where the machine is now, none in Z, with a picture " +
                        "at each, from the mark made at X " +
                        input.mark_x +
                        ", Y " +
                        input.mark_y +
                        ". The pictures stay on the machine.",
                    moves: true,
                };
            case "send_report_to_support":
                return {
                    title: "Send this machine's diagnostic logs to ShopBot support",
                    detail:
                        "Logs and settings (passwords removed) go to support@shopbottools.com with this note:\n\n" +
                        String(input.note || "") +
                        (input.email ? "\n\nReply to: " + input.email : ""),
                };
            case "wait_until_idle":
                return { title: "Wait for the machine to finish" };
        }
        return { title: name.replace(/_/g, " "), detail: JSON.stringify(input, null, 2) };
    }
    var service = /^mcp__(loom|toolpaths)__(.+)$/.exec(String(tool || ""));
    if (service) {
        switch (service[2]) {
            case "loom_start":
                return { title: "Loom: start a design" };
            case "loom_docs":
                return { title: "Loom: read how to build it" };
            case "loom_build":
                return { title: "Loom: build and check the design", detail: input.summary || undefined };
            case "loom_file":
                return { title: "Loom: get the design as " + (input.format || "a file") };
            case "shopbot_cut_start":
                return { title: "Toolpaths: start a job" + (input.name ? " (" + input.name + ")" : "") };
            case "shopbot_cut_status":
                return { title: "Toolpaths: check the job" };
            case "shopbot_cut_rebuild":
                return { title: "Toolpaths: rebuild the sheets" };
            case "shopbot_cut_machine":
                return { title: "Toolpaths: read this machine's queue and bits" };
            case "shopbot_cut_send":
                return {
                    title:
                        "Send sheet " +
                        (input.sheets || []).join(", ") +
                        " to the job queue of machine " +
                        (input.machine || "?"),
                };
        }
        return { title: (service[1] === "loom" ? "Loom: " : "Toolpaths: ") + service[2].replace(/_/g, " ") };
    }
    switch (tool) {
        case "Bash":
            return { title: input.description || "Run a command", detail: String(input.command || "") };
        case "Read":
            return { title: "Read " + (input.file_path || "") };
        case "Write":
            return { title: "Write " + (input.file_path || "") };
        case "Edit":
            return { title: "Edit " + (input.file_path || "") };
        case "Skill":
            return { title: "Use the recipe: " + (input.skill || "") };
        case "WebSearch":
            return { title: "Search the web: " + (input.query || "") };
        case "ToolSearch":
            return { title: "Look up a tool" };
    }
    var detail = JSON.stringify(input, null, 2);
    return { title: String(tool), detail: detail === "{}" ? undefined : detail };
}

function hostOf(url) {
    try {
        return new URL(String(url)).hostname.toLowerCase();
    } catch (e) {
        return "an unreadable address";
    }
}

function fromTrustedHost(url) {
    try {
        var u = new URL(String(url));
        return u.protocol === "https:" && TRUSTED_HOSTS.indexOf(u.hostname.toLowerCase()) !== -1;
    } catch (e) {
        return false;
    }
}

function insideWorkspace(file) {
    var dir = workspaceDir();
    if (!dir || !file) {
        return false;
    }
    var resolved = path.resolve(dir, String(file));
    return resolved === dir || resolved.indexOf(dir + path.sep) === 0;
}

// Does this call go ahead without asking the person? Stopping always does.
// In guided mode so do the assistant's own files in its workspace.
function allowedWithoutAsking(tool, input) {
    var name = shortName(tool);
    if (ASK_EVERY_TIME.indexOf(tool) !== -1) {
        return false;
    }
    if (isMachineTool(tool) && (name === "stop" || name === "pause")) {
        return true;
    }
    // A program from ShopBot's own services goes into the queue (only the
    // queue) without asking; from anywhere else the person is asked.
    if (isMachineTool(tool) && name === "queue_from_link") {
        return fromTrustedHost(input && input.url);
    }
    if (state.always[tool]) {
        return true;
    }
    if ((tool === "Write" || tool === "Edit" || tool === "Read") && insideWorkspace(input && input.file_path)) {
        return true;
    }
    return false;
}

function resultText(content) {
    if (typeof content === "string") {
        return content;
    }
    if (!Array.isArray(content)) {
        return "";
    }
    return content
        .map(function (part) {
            if (part.type === "text") {
                // where the program kept its own copy of a picture is of no use to a person
                return String(part.text)
                    .split("\n")
                    .filter(function (line) {
                        return !/^\[Image: source: /.test(line);
                    })
                    .join("\n");
            }
            return ""; // a picture is shown as a picture
        })
        .filter(Boolean)
        .join("\n");
}

// ---------------------------------------------------------------------------
// A verified design: shown to the person to approve, change or drop
//
// When a design service reports a VERIFIED program, the chat shows the piece
// and the cuts - read from the program that would run, fetched here because
// the page cannot reach the service itself - with buttons under them. The
// assistant is told to wait for the person's answer before queueing anything.
// ---------------------------------------------------------------------------

var DESIGN_TOOLS = /^mcp__(loom|toolpaths|claude_ai_FabMo_Loom|claude_ai_ShopBot_Toolpaths)__/;
var MAX_PROGRAM_BYTES = 25 * 1024 * 1024;

function showDesign(reportText, pictures, service) {
    return designCards(reportText, pictures, service).then(function (cards) {
        cards.forEach(record);
        return cards.length;
    });
}

// The cards for a build report: one per verified program, none when the
// build did not verify.
function designCards(reportText, pictures, service) {
    var report = designPreview.readReport(reportText, TRUSTED_HOSTS);
    if (!report) {
        return Promise.resolve([]); // not verified, or nothing to cut yet: the assistant is still working on it
    }
    // A Loom design's controls (its "app") come along, so the person can
    // change a value in the chat. Without them the card is still shown.
    var controls =
        service === "loom" && loomApps.isDesignId(report.design)
            ? loomApps
                  .call(SERVICES.loom, "loom_file", { design: report.design, format: "recipe" })
                  .then(function (answer) {
                      return loomApps.readControls(answer.text);
                  })
                  .catch(function (err) {
                      log.warn("Could not read the design's controls: " + (err && err.message));
                      return [];
                  })
            : Promise.resolve([]);
    var drawn = report.programs.map(function (link, index) {
        return Promise.all([fetch(link, { redirect: "error" }), controls])
            .then(function (both) {
                report.controls = both[1];
                return both[0];
            })
            .then(function (response) {
                if (!response.ok) {
                    throw new Error("the program's link answered " + response.status);
                }
                if (Number(response.headers.get("content-length") || 0) > MAX_PROGRAM_BYTES) {
                    throw new Error("the program is too big to draw");
                }
                return response.text();
            })
            .then(function (text) {
                var program = designPreview.readProgram(text);
                var many = report.programs.length > 1;
                return {
                    t: "design",
                    service: service,
                    name: program.name || designPreview.nameFromLink(link),
                    sheet: many ? index + 1 : undefined,
                    sheets: many ? report.programs.length : undefined,
                    design: report.design,
                    revision: report.revision,
                    minutes: many ? undefined : report.minutes,
                    program: link,
                    page: report.page,
                    app:
                        service === "loom" && report.design
                            ? "https://labs.shopbottools.com/apps/loom/app/?design=" + encodeURIComponent(report.design)
                            : undefined,
                    // the service's own picture of the piece (depths as shades), when there is one design
                    picture: !many && pictures && pictures.length ? pictures[0] : undefined,
                    stock: program.stock,
                    units: program.units,
                    tools: program.tools,
                    bounds: program.bounds,
                    operations: program.operations,
                    not_drawn: program.skipped,
                    thinned: program.thinned,
                    controls: !many && report.controls && report.controls.length ? report.controls : undefined,
                    installed: service === "loom" && report.design ? isInstalled(report.design) : undefined,
                };
            })
            .catch(function (err) {
                log.warn("Could not draw the design to approve: " + (err && err.message));
                return null;
            });
    });
    return Promise.all(drawn).then(function (cards) {
        return cards.filter(Boolean);
    });
}

// ---------------------------------------------------------------------------
// A design's controls, and a design as an installed app
//
// A Loom design with controls is a small app. The person changes a control -
// on its card in the chat, or in the app once it is installed on the
// dashboard - and the engine asks Loom to build the design with those values.
// The AI is not involved (and costs nothing); it learns of a change made in
// the chat when the person approves, because the approval names the program.
// ---------------------------------------------------------------------------

var designBusy = {}; // design id -> a build is under way
var APP_TEMPLATE = path.join(__dirname, "ai_chat", "loom_app");
var CHAT_APP = path.join(__dirname, "dashboard", "apps", "ai_chat.fma");

function appManager() {
    return require("./dashboard"); // not needed (or loadable) until an app is installed
}

function isInstalled(design) {
    try {
        return !!appManager().getAppIndex()[loomApps.appId(design)];
    } catch (e) {
        return false;
    }
}

function loomPictures(pictures) {
    return resultPictures(
        (pictures || []).map(function (p) {
            return { type: "image", source: { type: "base64", media_type: p.type, data: p.data } };
        }),
    );
}

// Build `design` with `values` for its controls ({} = as it stands).
// options.show: the new card goes into the chat; otherwise it is only given
// back (an installed app draws it itself).
function designBuild(design, values, options, callback) {
    if (!loomApps.isDesignId(design)) {
        return callback(new Error("That is not a Loom design."));
    }
    if (designBusy[design]) {
        return callback(new Error("That design is already being rebuilt."));
    }
    designBusy[design] = true;
    var done = function (err, data) {
        delete designBusy[design];
        callback(err, data);
    };
    loomApps
        .call(SERVICES.loom, "loom_file", { design: design, format: "recipe" })
        .then(function (answer) {
            var changes = loomApps.changedValues(loomApps.readControls(answer.text), values || {});
            return loomApps.call(SERVICES.loom, "loom_build", loomApps.buildArguments(design, changes));
        })
        .then(function (answer) {
            return designCards(answer.text, loomPictures(answer.pictures), "loom").then(function (cards) {
                if (!cards.length) {
                    // Loom built it but would not pass it: say why, in its words.
                    var verdict = /^WEAVE:\s*(.+)$/m.exec(answer.text);
                    throw new Error(
                        "Loom could not make that: " +
                            (verdict ? verdict[1].slice(0, 240) : "the design did not verify with those values."),
                    );
                }
                if (options && options.show) {
                    load();
                    cards.forEach(record);
                }
                done(null, { card: cards[0] });
            });
        })
        .catch(function (err) {
            done(err instanceof Error ? err : new Error(String(err)));
        });
}

// Install `design` as a dashboard app (replacing an earlier install of it).
function appInstall(app, callback) {
    var files;
    var id;
    try {
        id = loomApps.appId(app.design);
        files = loomApps.packageFiles(
            app,
            APP_TEMPLATE,
            {
                "design_card.js": path.join(CHAT_APP, "js", "design_card.js"),
                "card.css": path.join(CHAT_APP, "css", "style.css"),
            },
            path.join(CHAT_APP, "icon.png"),
        );
    } catch (e) {
        return callback(e);
    }
    var manager = appManager();
    var AdmZip = require("adm-zip");
    var zip = new AdmZip();
    Object.keys(files).forEach(function (name) {
        zip.addFile(name, files[name]);
    });
    var archive = path.join(require("os").tmpdir(), id + "-" + Date.now() + ".fma");
    var install = function () {
        try {
            zip.writeZip(archive);
        } catch (e) {
            return callback(e);
        }
        manager.installAppArchive(archive, id + ".fma", function (err) {
            if (err) {
                return callback(err);
            }
            log.info("Installed the Loom design " + app.design + " as the app " + id);
            // The app is in. Telling open dashboards about it is a courtesy
            // and must never be what takes the engine down.
            try {
                var inner = manager.appManager;
                if (inner && typeof inner.notifyChange === "function") {
                    inner.notifyChange();
                }
            } catch (e) {
                log.warn("Could not announce the new app: " + e.message);
            }
            callback(null, { id: id });
        });
    };
    if (manager.getAppIndex()[id]) {
        manager.deleteApp(id, function (err) {
            if (err) {
                return callback(err);
            }
            install();
        });
    } else {
        install();
    }
}

// The text of a design's program, for an installed app to add to the queue
// through the dashboard's ordinary job route.
function designProgram(design, link, callback) {
    if (!loomApps.isDesignId(design) || !loomApps.programOfDesign(link, design, TRUSTED_HOSTS)) {
        return callback(new Error("That is not a program of this design."));
    }
    fetch(link, { redirect: "error" })
        .then(function (response) {
            if (!response.ok) {
                throw new Error("The program's link answered " + response.status + ".");
            }
            if (Number(response.headers.get("content-length") || 0) > MAX_PROGRAM_BYTES) {
                throw new Error("The program is too big.");
            }
            return response.text();
        })
        .then(function (text) {
            callback(null, { text: text, filename: designPreview.nameFromLink(link).replace(/\s+/g, "-") + ".sbp" });
        })
        .catch(function (err) {
            callback(err instanceof Error ? err : new Error(String(err)));
        });
}

// Pictures a tool sent back (Loom's picture of the cut), as addresses the
// page can show directly. Only ordinary image types, and not huge ones.
var PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
var MAX_PICTURE_CHARS = 700000;

function resultPictures(content) {
    if (!Array.isArray(content)) {
        return [];
    }
    var out = [];
    content.forEach(function (part) {
        var src = part && part.type === "image" && part.source;
        if (
            src &&
            src.type === "base64" &&
            PICTURE_TYPES.indexOf(src.media_type) !== -1 &&
            typeof src.data === "string" &&
            src.data.length <= MAX_PICTURE_CHARS &&
            /^[A-Za-z0-9+/=\s]+$/.test(src.data) &&
            out.length < 3
        ) {
            out.push("data:" + src.media_type + ";base64," + src.data.replace(/\s+/g, ""));
        }
    });
    return out;
}

function handle(m) {
    switch (m.type) {
        case "system":
            if (m.subtype === "init" && m.session_id) {
                if (state.sessionId !== m.session_id) {
                    state.sessionId = m.session_id;
                    saveState();
                }
            }
            return;

        case "stream_event": {
            if (m.parent_tool_use_id) {
                return; // a helper's own chatter
            }
            var e = m.event || {};
            if (e.type === "content_block_delta" && e.delta && e.delta.type === "text_delta") {
                passing({ t: "delta", text: e.delta.text });
            } else if (e.type === "content_block_start" && e.content_block && e.content_block.type === "thinking") {
                passing({ t: "thinking" });
            }
            return;
        }

        case "assistant": {
            if (m.parent_tool_use_id) {
                return;
            }
            var content = (m.message && m.message.content) || [];
            content.forEach(function (block) {
                if (block.type === "text" && block.text && block.text.trim()) {
                    record({ t: "text", text: block.text });
                } else if (block.type === "tool_use" && QUIET_TOOLS.indexOf(block.name) === -1) {
                    var d = describe(block.name, block.input);
                    shown[block.id] = block.name;
                    record({
                        t: "tool",
                        id: block.id,
                        tool: block.name,
                        title: d.title,
                        detail: d.detail,
                        moves: !!d.moves,
                    });
                }
            });
            return;
        }

        case "user": {
            if (m.parent_tool_use_id) {
                return;
            }
            var parts = (m.message && m.message.content) || [];
            if (!Array.isArray(parts)) {
                return;
            }
            parts.forEach(function (part) {
                if (part.type === "tool_result" && shown[part.tool_use_id]) {
                    var toolName = shown[part.tool_use_id];
                    delete shown[part.tool_use_id];
                    var text = resultText(part.content);
                    var result = {
                        t: "tool_result",
                        id: part.tool_use_id,
                        ok: !part.is_error,
                        text: text.length > RESULT_CHARS ? text.slice(0, RESULT_CHARS) + "\n..." : text,
                    };
                    var pictures = resultPictures(part.content);
                    if (pictures.length) {
                        result.pictures = pictures;
                    }
                    record(result);
                    if (!part.is_error && DESIGN_TOOLS.test(String(toolName))) {
                        showDesign(text, pictures, /loom/i.test(toolName) ? "loom" : "toolpaths");
                    }
                }
            });
            return;
        }

        case "control_request": {
            var r = m.request || {};
            if (r.subtype !== "can_use_tool") {
                return;
            }
            if (r.tool_name === QUESTION_TOOL) {
                var questions = ((r.input && r.input.questions) || []).map(function (q) {
                    return {
                        question: String(q.question || ""),
                        header: q.header ? String(q.header) : "",
                        multi: !!q.multiSelect,
                        options: (q.options || []).map(function (o) {
                            return {
                                label: String(o.label || ""),
                                description: o.description ? String(o.description) : "",
                            };
                        }),
                    };
                });
                state.pending[m.request_id] = { tool: r.tool_name, input: r.input, question: true };
                record({ t: "question", id: m.request_id, questions: questions });
                return;
            }
            if (allowedWithoutAsking(r.tool_name, r.input)) {
                answerProgram(m.request_id, true, r.input);
                return;
            }
            var d = describe(r.tool_name, r.input);
            state.pending[m.request_id] = { tool: r.tool_name, input: r.input };
            record({
                t: "ask",
                id: m.request_id,
                once: ASK_EVERY_TIME.indexOf(r.tool_name) !== -1 || undefined, // no "always allow" for this one
                tool: r.tool_name,
                tool_use_id: r.tool_use_id,
                title: d.title,
                detail: d.detail,
                moves: !!d.moves,
            });
            return;
        }

        case "result": {
            var stoppedByPerson = state.interrupted;
            state.interrupted = false;
            setBusy(false);
            touchIdle();
            if (stoppedByPerson) {
                record({ t: "turn_end", ok: true, interrupted: true });
            } else {
                record({
                    t: "turn_end",
                    ok: !m.is_error,
                    error: m.is_error
                        ? String(m.result || m.subtype || "The assistant stopped with an error.")
                        : undefined,
                });
            }
            return;
        }
    }
}

function answerProgram(requestId, allow, input, message) {
    var response = allow
        ? { behavior: "allow", updatedInput: input || {} }
        : { behavior: "deny", message: message || "The person at the machine said no." };
    send({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response: response },
    });
}

// ---------------------------------------------------------------------------
// Things the machine itself brings up
//
// The assistant only speaks when spoken to, so something that happens between
// messages - the motion controller dropping out and coming back - is put in
// the chat by the engine, as a card with buttons. Pressing "Look into it"
// sends the assistant an ordinary message; until then nothing is spent.
// ---------------------------------------------------------------------------

var notices = {}; // id -> { say } for the cards still open
var noticeCount = 0;

function timeOfDay(ms) {
    var d = new Date(ms);
    var h = d.getHours();
    var m = d.getMinutes();
    return (h % 12 || 12) + ":" + (m < 10 ? "0" : "") + m + (h < 12 ? " am" : " pm");
}

// The controller went away at `since` and is back now.
function noticeReconnected(since, payload, running) {
    load();
    if (!workspaceDir()) {
        return;
    }
    var reason = (payload && payload.reason) || "unknown";
    var facts = ["reason given by the driver: " + reason];
    if (payload && payload.timeSinceLastData != null) {
        facts.push("last data " + payload.timeSinceLastData + " ms before");
    }
    if (payload && payload.lastStat != null) {
        facts.push("last controller state " + payload.lastStat);
    }
    if (running) {
        facts.push("it was running: " + running);
    }
    var id = "n" + Date.now() + "-" + ++noticeCount;
    var away = Math.max(1, Math.round((Date.now() - since) / 1000));
    notices[id] = {
        say:
            "The motion controller (G2) disconnected at " +
            timeOfDay(since) +
            " and reconnected " +
            away +
            " seconds later (" +
            facts.join("; ") +
            "). Look into what happened.",
    };
    record({
        t: "notice",
        id: id,
        kind: "g2_disconnect",
        title: "The motion controller disconnected at " + timeOfDay(since) + " and has reconnected.",
        detail: running
            ? "It was running " + running + " at the time. Check where the tool is before going on."
            : undefined,
        question: "Do you want me to look into what happened?",
        buttons: [
            { choice: "look", label: "Look into it" },
            { choice: "dismiss", label: "Not now" },
        ],
    });
}

// The person pressed a button on a notice. -> what to say to the assistant
// for them (null when they dismissed it).
function noticeAnswer(id, choice) {
    var notice = notices[id];
    if (!notice) {
        throw new Error("That is no longer open.");
    }
    if (choice === "look" && state.busy) {
        throw new Error("The assistant is busy. Try again when it has finished.");
    }
    delete notices[id];
    record({ t: "notice_done", id: id, choice: choice === "look" ? "look" : "dismiss" });
    if (choice === "look") {
        say(notice.say);
    }
}

// Watch the motion controller's connection. Called once the engine is up.
var watching = false;

function watchMachine(attempt) {
    if (watching) {
        return;
    }
    var machine = null;
    try {
        machine = require("./machine").machine;
    } catch (e) {
        // not in the engine (tests)
    }
    if (!machine || !machine.driver) {
        if ((attempt || 0) < 60) {
            setTimeout(function () {
                watchMachine((attempt || 0) + 1);
            }, 5000).unref();
        }
        return;
    }
    watching = true;
    var lost = null; // { at, payload, running } while the controller is away
    machine.driver.on("disconnect", function (payload) {
        if (!lost) {
            var job = machine.status && machine.status.job;
            lost = {
                at: Date.now(),
                payload: payload,
                running: job && job.name ? "the job \u201c" + job.name + "\u201d" : null,
            };
        }
    });
    machine.driver.on("reconnected", function () {
        if (!lost) {
            return; // the first connection at startup
        }
        var was = lost;
        lost = null;
        try {
            noticeReconnected(was.at, was.payload, was.running);
        } catch (e) {
            log.warn("Could not put the reconnect notice in the chat: " + e.message);
        }
    });
}

// ---------------------------------------------------------------------------
// What the page asks for
// ---------------------------------------------------------------------------

function programStatus(callback) {
    var a = account();
    var program = findProgram();
    var out = {
        installed: !!program,
        signed_in: false,
        user: a ? a.name : null,
        mode: state.mode,
        busy: state.busy,
        running: !!state.proc,
        has_conversation: !!state.sessionId,
        installing: !!install,
        last_seq: state.seq,
    };
    if (!program) {
        return callback(null, out);
    }
    var text = "";
    var done = false;
    var finish = function () {
        if (done) {
            return;
        }
        done = true;
        try {
            var info = JSON.parse(text);
            out.signed_in = !!info.loggedIn;
            out.plan = info.subscriptionType || info.authMethod || null;
        } catch (e) {
            out.signed_in = false;
        }
        callback(null, out);
    };
    try {
        var proc = spawnAsUser(program, ["auth", "status"], { cwd: a.home });
        proc.stdout.on("data", function (c) {
            text += c.toString("utf8");
        });
        proc.on("error", function (err) {
            // not the same thing as "nobody is signed in": say so in the log
            log.warn("Could not ask the assistant program whether anyone is signed in: " + err.message);
            finish();
        });
        proc.on("exit", finish);
        setTimeout(function () {
            try {
                proc.kill();
            } catch (e) {
                // gone
            }
            finish();
        }, 15000).unref();
    } catch (e) {
        log.warn("Could not ask the assistant program whether anyone is signed in: " + e.message);
        finish();
    }
}

// ---------------------------------------------------------------------------
// Installing the program
//
// For a machine that has the app but not the program: run Anthropic's own
// installer, as the login user, when the person presses Install. It puts the
// program in that user's home folder (~/.local/bin); nothing is installed
// system-wide and nothing of FabMo's is changed. The page follows it through
// "install" events.
// ---------------------------------------------------------------------------

var INSTALL_COMMAND = "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash";
var INSTALL_LIMIT_MS = 15 * 60 * 1000;
var install = null; // { proc } while one is running

function cleanLine(text) {
    // installers draw progress with colour codes and carriage returns
    var colourCodes = new RegExp(String.fromCharCode(27) + "\\[[0-9;?]*[A-Za-z]", "g");
    return String(text).replace(colourCodes, "").split("\r").pop().trim();
}

function runInstall(command) {
    var a = account();
    if (!a) {
        throw new Error("No login user to install the assistant for.");
    }
    if (install) {
        return; // already under way; the page is following it
    }
    log.info("Installing the assistant program for " + a.name);
    var proc = spawnAsUser("bash", ["-c", command], { cwd: a.home });
    var mine = { proc: proc };
    install = mine;
    var tail = "";
    var lastLine = "";
    var onData = function (chunk) {
        tail = (tail + chunk.toString("utf8")).slice(-4000);
        var line = cleanLine(tail.split("\n").filter(Boolean).pop() || "");
        if (line && line !== lastLine) {
            lastLine = line;
            passing({ t: "install", state: "running", line: line.slice(0, 200) });
        }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    var timer = setTimeout(function () {
        try {
            proc.kill("SIGTERM");
        } catch (e) {
            // gone
        }
    }, INSTALL_LIMIT_MS);
    timer.unref();
    var finished = false;
    var finish = function (code, err) {
        if (finished) {
            return;
        }
        finished = true;
        clearTimeout(timer);
        if (install === mine) {
            install = null;
        }
        var ok = code === 0 && !!findProgram();
        if (ok) {
            log.info("The assistant program is installed.");
            passing({ t: "install", state: "done" });
        } else {
            var why = (err && err.message) || lastLine || "The installer stopped with code " + code + ".";
            if (code === 0) {
                why = "The installer finished, but the claude program was not found afterwards.";
            }
            log.warn("Installing the assistant program failed: " + why);
            passing({ t: "install", state: "failed", message: why });
        }
    };
    proc.on("error", function (err) {
        finish(1, err);
    });
    proc.on("exit", function (code) {
        finish(code === null ? 1 : code);
    });
    passing({ t: "install", state: "running", line: "Starting the installer..." });
}

function installStart() {
    if (findProgram()) {
        throw new Error("The assistant program is already installed.");
    }
    runInstall(INSTALL_COMMAND);
}

// ---------------------------------------------------------------------------
// Signing in
//
// The program's own sign-in, without the terminal: `claude auth login` prints
// the address of the sign-in page and waits for the code that page gives the
// person. The page opens the address in a browser tab and passes the code
// back. The code is handed straight to the program and is not kept or logged;
// the sign-in it produces is the program's, in the user's own home folder.
// ---------------------------------------------------------------------------

var login = null; // { proc, url, output, timer }
var LOGIN_LIMIT_MS = 10 * 60 * 1000;

function endLogin() {
    if (!login) {
        return;
    }
    var l = login;
    login = null;
    clearTimeout(l.timer);
    try {
        l.proc.kill("SIGTERM");
    } catch (e) {
        // already gone
    }
}

function loginStart(callback) {
    var a = account();
    var program = findProgram();
    if (!program) {
        return callback(new Error("The claude program is not installed on this machine."));
    }
    endLogin();
    var env = childEnv(a);
    env.BROWSER = "/bin/false"; // the browser is the person's, not one on this machine
    var proc;
    try {
        proc = spawnAsUser(program, ["auth", "login"], { cwd: a.home, env: env });
    } catch (e) {
        return callback(e);
    }
    var mine = { proc: proc, url: null, output: "", timer: null, finished: null };
    login = mine;
    var answered = false;
    var answer = function (err, data) {
        if (!answered) {
            answered = true;
            callback(err, data);
        }
    };
    var onData = function (chunk) {
        mine.output = (mine.output + chunk.toString("utf8")).slice(-6000);
        if (!mine.url) {
            var m = /https:\/\/\S+/.exec(mine.output);
            // the address is complete once the line after it has begun
            if (m && /https:\/\/\S+\s/.test(mine.output)) {
                mine.url = m[0];
                answer(null, { url: mine.url });
            }
        }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.stdin.on("error", function () {});
    proc.on("error", function (err) {
        answer(err);
    });
    proc.on("exit", function (code) {
        clearTimeout(mine.timer);
        if (login === mine) {
            login = null;
        }
        var said = /Login failed:\s*([^\n]+)/.exec(mine.output);
        var result = { ok: code === 0, message: said ? said[1].trim() : null };
        if (mine.finished) {
            mine.finished(result);
        }
        answer(new Error(result.message || "The sign-in could not be started."));
    });
    mine.timer = setTimeout(function () {
        if (login === mine) {
            endLogin();
        }
    }, LOGIN_LIMIT_MS);
    mine.timer.unref();
    setTimeout(function () {
        answer(new Error("The sign-in page's address did not arrive. Is the machine on the internet?"));
    }, 30000).unref();
}

function loginCode(code, callback) {
    code = String(code || "").trim();
    if (!login) {
        return callback(new Error("Start the sign-in again; the last one ran out."));
    }
    if (!code || /\s/.test(code)) {
        return callback(new Error("Paste the code from the sign-in page."));
    }
    var mine = login;
    var answered = false;
    var answer = function (err, data) {
        if (!answered) {
            answered = true;
            callback(err, data);
        }
    };
    mine.finished = function (result) {
        if (result.ok) {
            answer(null, { signed_in: true });
        } else {
            answer(new Error(result.message || "That code was not accepted. Start the sign-in again."));
        }
    };
    mine.proc.stdin.write(code + "\n");
    setTimeout(function () {
        answer(new Error("The sign-in did not finish. Start it again."));
        if (login === mine) {
            endLogin();
        }
    }, 45000).unref();
}

function say(text) {
    load();
    text = String(text || "").trim();
    if (!text) {
        throw new Error("Nothing to send.");
    }
    if (state.busy) {
        throw new Error("The assistant is still working. Press Stop to interrupt it.");
    }
    start();
    state.interrupted = false;
    record({ t: "user", text: text });
    setBusy(true);
    touchIdle();
    var content = [{ type: "text", text: text }];
    if (state.modeToTell) {
        // The assistant cannot see the mode switch; it is told once after each
        // start (a mode change always restarts it). Not shown in the chat.
        content.unshift({ type: "text", text: MODE_NOTES[state.modeToTell] });
        state.modeToTell = null;
    }
    send({ type: "user", message: { role: "user", content: content } });
}

function answer(id, decision) {
    var waiting = state.pending[id];
    if (!waiting || waiting.question) {
        throw new Error("That question is no longer open.");
    }
    if (["allow", "always", "deny"].indexOf(decision) === -1) {
        throw new Error("Unknown answer.");
    }
    delete state.pending[id];
    if (decision === "always" && ASK_EVERY_TIME.indexOf(waiting.tool) !== -1) {
        decision = "allow";
    }
    if (decision === "always") {
        state.always[waiting.tool] = true;
        saveState();
    }
    answerProgram(id, decision !== "deny", waiting.input);
    record({ t: "answered", id: id, decision: decision });
}

// The person's answer to a question: for each question its text -> the label
// they pressed (several joined with ", "), or whatever they typed instead.
function answerQuestion(id, answers) {
    var waiting = state.pending[id];
    if (!waiting || !waiting.question) {
        throw new Error("That question is no longer open.");
    }
    var given = {};
    ((waiting.input && waiting.input.questions) || []).forEach(function (q) {
        var a = answers && answers[q.question];
        if (Array.isArray(a)) {
            a = a.join(", ");
        }
        if (a !== undefined && a !== null && String(a).trim()) {
            given[q.question] = String(a).trim().slice(0, 2000);
        }
    });
    if (!Object.keys(given).length) {
        throw new Error("Nothing was answered.");
    }
    delete state.pending[id];
    answerProgram(id, true, Object.assign({}, waiting.input, { answers: given }));
    record({ t: "answered", id: id, decision: "picked", answers: given });
}

function interrupt() {
    if (!state.proc || !state.busy) {
        return;
    }
    Object.keys(state.pending).forEach(function (id) {
        var waiting = state.pending[id];
        delete state.pending[id];
        try {
            answerProgram(id, false, waiting.input, "Interrupted by the person at the machine.");
        } catch (e) {
            // the program is going away
        }
        record({ t: "answered", id: id, decision: "deny" });
    });
    state.interrupted = true;
    send({ type: "control_request", request_id: "interrupt-" + Date.now(), request: { subtype: "interrupt" } });
}

function setMode(mode) {
    load();
    if (MODES.indexOf(mode) === -1) {
        throw new Error("Unknown mode.");
    }
    if (state.busy) {
        throw new Error("Wait for the assistant to finish, or press Stop, before changing this.");
    }
    if (mode === state.mode) {
        return;
    }
    state.mode = mode;
    state.always = {};
    saveState();
    stopProcess(); // the next message starts it again in the new mode, same conversation
    record({ t: "mode", mode: mode });
    passing({ t: "state", busy: false, mode: mode, running: false });
}

function newConversation() {
    load();
    stopProcess();
    state.sessionId = null;
    state.always = {};
    state.events = [];
    state.pending = {};
    saveState();
    try {
        fs.writeFileSync(path.join(stateDir(), "events.jsonl"), "");
    } catch (e) {
        // nothing to clear
    }
    record({ t: "cleared" });
}

function eventsAfter(seq) {
    load();
    seq = parseInt(seq, 10) || 0;
    return state.events.filter(function (ev) {
        return ev.seq > seq;
    });
}

function snapshot() {
    load();
    return { busy: state.busy, mode: state.mode, running: !!state.proc, last_seq: state.seq };
}

// The program must not outlive the engine.
process.on("exit", function () {
    endLogin();
    if (state.proc) {
        try {
            state.proc.kill("SIGTERM");
        } catch (e) {
            // already gone
        }
    }
});

exports.MODES = MODES;
exports.status = function (callback) {
    load();
    programStatus(callback);
};
exports.say = say;
exports.answer = answer;
exports.answerQuestion = answerQuestion;
exports.interrupt = interrupt;
exports.setMode = setMode;
exports.newConversation = newConversation;
exports.eventsAfter = eventsAfter;
exports.snapshot = snapshot;
exports.on = emitter.on.bind(emitter);
exports.removeListener = emitter.removeListener.bind(emitter);
exports.shutdown = stopProcess;
exports.watchMachine = watchMachine;
exports.noticeAnswer = noticeAnswer;
exports._noticeReconnected = noticeReconnected;
exports.designBuild = designBuild;
exports.designProgram = designProgram;
exports.appInstall = appInstall;
exports.isInstalledDesign = isInstalled;
exports.installStart = installStart;
exports.loginStart = loginStart;
exports.loginCode = loginCode;
exports.loginCancel = endLogin;

// For tests
exports._buildArgs = buildArgs;
exports._showDesign = showDesign;
exports._resultPictures = resultPictures;
exports.SERVICES = SERVICES;
exports._runInstall = runInstall;
exports._describe = describe;
exports._handle = handle;
exports._state = state;
exports._allowedWithoutAsking = allowedWithoutAsking;
