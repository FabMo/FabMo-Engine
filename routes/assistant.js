/*
 * routes/assistant.js
 *
 * The virtual assistant, as the dashboard's coach panel sees it. The agent
 * itself is reached by assistant.js over an outbound connection; nothing
 * here is for the agent.
 *
 *   GET  /assistant/status           -> {available, active, session, connected, expires, seq}
 *   POST /assistant/start  {text}    -> same (customer's side only)
 *   POST /assistant/say    {text}    -> same (customer's side only)
 *   POST /assistant/event  {name: "setting_done", setting} | {name: "screen_shown", id, found, error}
 *   POST /assistant/stop
 *   GET  /assistant/events?session=&since=  -> {session, active, events: [...]}
 *
 * The dashboard asks for events when the engine says there are some (a
 * "change" event, topic "assistant"). It does not poll.
 *
 * Errors follow the support routes: HTTP 200 + {status: "error", message}.
 */
var log = require("../log").logger("routes");
var support = require("../support");
var assistant = require("../assistant");
var userConfig = require("../config/user_config");

// The real peer address, never X-Forwarded-For (see routes/support.js).
function peer(req) {
    return (req.connection && req.connection.remoteAddress) || "";
}

// Asking for help sends the customer's words and machine data off the
// machine. That is the customer's decision: not a technician's on the
// support tunnel, and not some other web page's.
function refusedAsNotLocal(req, res, attempted) {
    if (support.isTunnelAddress(peer(req))) {
        log.warn("Refused " + req.url + " from the support tunnel");
        support.audit(attempted + " (refused)", peer(req));
        res.json({ status: "error", message: "The assistant can only be used from the machine's own network." });
        return true;
    }
    if (support.fromAnotherSite(req)) {
        log.warn("Refused " + req.url + " sent by a page on another site (" + req.headers.origin + ")");
        res.json({ status: "error", message: "That request did not come from this machine's own pages." });
        return true;
    }
    return false;
}

var MESSAGES = {
    not_configured: "The assistant is not set up on this machine.",
    no_session: "No assistant session is running.",
    empty: "Nothing to send.",
    not_shown: "The assistant was not pointing at that.",
};

function reply(res, result) {
    if (result && result.error) {
        return res.json({ status: "error", code: result.error, message: MESSAGES[result.error] || result.error });
    }
    res.json({ status: "success", data: result });
}

function body(req) {
    return req.body && typeof req.body === "object" ? req.body : req.params || {};
}

var getStatus = function (req, res, next) {
    reply(res, assistant.view());
    next();
};

var start = function (req, res, next) {
    if (refusedAsNotLocal(req, res, "Tried to start an assistant session from the support side")) return next();
    reply(
        res,
        assistant.start({
            role: req.user ? userConfig.normalizeRole(req.user) : "admin",
            text: body(req).text,
        }),
    );
    next();
};

var say = function (req, res, next) {
    if (refusedAsNotLocal(req, res, "Tried to speak for the customer in an assistant session")) return next();
    reply(res, assistant.say(body(req).text));
    next();
};

var event = function (req, res, next) {
    var b = body(req);
    if (b.name === "setting_done") {
        reply(res, assistant.settingDone(b.setting));
    } else if (b.name === "screen_shown") {
        reply(res, assistant.screenShown(b.id, b.found === true, b.error));
    } else {
        res.json({ status: "error", message: "Unknown event." });
    }
    next();
};

// Anyone may end a session, as with remote support.
var stop = function (req, res, next) {
    assistant.end("customer");
    reply(res, assistant.view());
    next();
};

var getEvents = function (req, res, next) {
    reply(res, assistant.eventsSince(req.query.session, req.query.since));
    next();
};

module.exports = function (server) {
    server.get("/assistant/status", getStatus);
    server.post("/assistant/start", start);
    server.post("/assistant/say", say);
    server.post("/assistant/event", event);
    server.post("/assistant/stop", stop);
    server.get("/assistant/events", getEvents);
};
