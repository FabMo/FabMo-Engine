/*
 * routes/ai_chat.js
 *
 * The AI chat app (ai_chat.js, dashboard/apps/ai_chat.fma, doc/ai_chat.md).
 *
 *   GET  /ai/status              -> {installed, signed_in, user, mode, busy, running, ...}
 *   GET  /ai/events?after=N      -> a stream (text/event-stream): what was said
 *                                   after event N, then everything as it happens
 *   POST /ai/say       {text}
 *   POST /ai/answer    {id, decision: "allow" | "always" | "deny"}     a "may I?" card
 *                      {id, answers: {question: answer}}               a question's buttons
 *   POST /ai/notice    {id, choice: "look" | "dismiss"}   a card the machine put up
 *   POST /ai/interrupt
 *   POST /ai/mode      {mode: "guided" | "full" | "full_noask"}
 *   POST /ai/new                    forget the conversation
 *   POST /ai/design/build {design, values}   rebuild a Loom design with new control
 *                                            values ({} = as it stands) -> a new card
 *   POST /ai/apps/install {design, name, picture}   the design as a dashboard app
 *   POST /ai/install                install the program (progress: "install" events)
 *   POST /ai/login                  start the program's sign-in -> {url}
 *   POST /ai/login/code {code}      the code its sign-in page gave -> {signed_in}
 *   POST /ai/login/cancel
 *
 * Errors follow the support routes: HTTP 200 + {status: "error", message}.
 *
 * Who may use it. This is a command line on the machine with a friendlier
 * face, so it is held tighter than the rest of the API, which has never
 * asked who is calling:
 *   - a signed-in dashboard user who is not an operator (operators run the
 *     machine; they do not get a shell on it);
 *   - never over the support tunnel, and never from a page on another site.
 */
var log = require("../log").logger("routes");
var support = require("../support");
var aiChat = require("../ai_chat");
var userConfig = require("../config/user_config");

// The real peer address, never X-Forwarded-For (see routes/support.js).
function peer(req) {
    return (req.connection && req.connection.remoteAddress) || "";
}

function refused(req, res) {
    var message = null;
    if (support.isTunnelAddress(peer(req))) {
        support.audit("AI chat " + req.url + " (refused)", peer(req));
        message = "The assistant can only be used from the machine's own network.";
    } else if (support.fromAnotherSite(req)) {
        message = "That request did not come from this machine's own pages.";
    } else if (!req.user) {
        message = "Sign in to the dashboard to use the assistant.";
    } else if (userConfig.normalizeRole(req.user) === "operator") {
        message = "Operator accounts cannot use the assistant.";
    }
    if (message) {
        log.warn("Refused " + req.url + " from " + peer(req) + ": " + message);
        res.json({ status: "error", message: message });
        return true;
    }
    return false;
}

function bodyOf(req) {
    return req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : req.params || {};
}

function act(req, res, next, work) {
    if (refused(req, res)) {
        return next();
    }
    try {
        work(bodyOf(req));
        res.json({ status: "success", data: aiChat.snapshot() });
    } catch (e) {
        res.json({ status: "error", message: e.message || String(e) });
    }
    next();
}

var getStatus = function (req, res, next) {
    if (refused(req, res)) {
        return next();
    }
    aiChat.status(function (err, status) {
        res.json({ status: "success", data: status });
        next();
    });
};

var getEvents = function (req, res, next) {
    if (refused(req, res)) {
        return next();
    }
    // A stream must reach the browser as it is written, not when a gzip
    // buffer fills.
    if (typeof res.handledGzip === "function") {
        res.handledGzip();
        res.removeHeader("Content-Encoding");
    }
    req.socket.setTimeout(0);
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
    });
    var write = function (ev) {
        res.write("data: " + JSON.stringify(ev) + "\n\n");
    };
    var snap = aiChat.snapshot();
    write({ t: "state", busy: snap.busy, mode: snap.mode, running: snap.running });
    aiChat.eventsAfter(req.query.after).forEach(write);
    write({ t: "caught_up" });
    aiChat.on("event", write);
    var beat = setInterval(function () {
        res.write(": still here\n\n");
    }, 20000);
    var closed = false;
    var close = function () {
        if (closed) {
            return;
        }
        closed = true;
        clearInterval(beat);
        aiChat.removeListener("event", write);
    };
    req.on("close", close);
    res.on("close", close);
    // no next(): the response stays open
};

var say = function (req, res, next) {
    act(req, res, next, function (body) {
        aiChat.say(body.text);
    });
};

var answer = function (req, res, next) {
    act(req, res, next, function (body) {
        if (body.answers && typeof body.answers === "object") {
            aiChat.answerQuestion(String(body.id || ""), body.answers);
        } else {
            aiChat.answer(String(body.id || ""), body.decision);
        }
    });
};

var interrupt = function (req, res, next) {
    act(req, res, next, function () {
        aiChat.interrupt();
    });
};

var setMode = function (req, res, next) {
    act(req, res, next, function (body) {
        aiChat.setMode(body.mode);
        log.info("AI chat mode set to " + body.mode + " by " + (req.user && req.user.username));
    });
};

var newConversation = function (req, res, next) {
    act(req, res, next, function () {
        aiChat.newConversation();
    });
};

// Signing in to the program (its own sign-in; see ai_chat.js).
function waited(req, res, next, work) {
    if (refused(req, res)) {
        return next();
    }
    work(bodyOf(req), function (err, data) {
        if (err) {
            res.json({ status: "error", message: err.message || String(err) });
        } else {
            res.json({ status: "success", data: data });
        }
        next();
    });
}

// A design's controls (ai_chat/loom_apps.js). This does not go through the
// AI: the engine asks Loom itself and shows the new card.
var designBuild = function (req, res, next) {
    waited(req, res, next, function (body, done) {
        aiChat.designBuild(String(body.design || ""), body.values, { show: true }, done);
    });
};

// Put a design on the dashboard as an app of its own.
var appInstall = function (req, res, next) {
    waited(req, res, next, function (body, done) {
        log.info("Loom design " + body.design + " installed as an app by " + (req.user && req.user.username));
        aiChat.appInstall({ design: String(body.design || ""), name: body.name, picture: body.picture }, done);
    });
};

// Installing the program: Anthropic's installer, run as the login user.
var installStart = function (req, res, next) {
    act(req, res, next, function () {
        log.info("AI chat install started by " + (req.user && req.user.username));
        aiChat.installStart();
    });
};

var loginStart = function (req, res, next) {
    waited(req, res, next, function (body, done) {
        log.info("AI chat sign-in started by " + (req.user && req.user.username));
        aiChat.loginStart(done);
    });
};

var loginCode = function (req, res, next) {
    waited(req, res, next, function (body, done) {
        aiChat.loginCode(body.code, done);
    });
};

var loginCancel = function (req, res, next) {
    act(req, res, next, function () {
        aiChat.loginCancel();
    });
};

// A button on something the machine brought up (a reconnect notice).
var notice = function (req, res, next) {
    act(req, res, next, function (body) {
        aiChat.noticeAnswer(String(body.id || ""), body.choice);
    });
};

module.exports = function (server) {
    aiChat.watchMachine();
    server.post("/ai/notice", notice);
    server.get("/ai/status", getStatus);
    server.get("/ai/events", getEvents);
    server.post("/ai/say", say);
    server.post("/ai/answer", answer);
    server.post("/ai/interrupt", interrupt);
    server.post("/ai/mode", setMode);
    server.post("/ai/new", newConversation);
    server.post("/ai/design/build", designBuild);
    server.post("/ai/apps/install", appInstall);
    server.post("/ai/install", installStart);
    server.post("/ai/login", loginStart);
    server.post("/ai/login/code", loginCode);
    server.post("/ai/login/cancel", loginCancel);
};
