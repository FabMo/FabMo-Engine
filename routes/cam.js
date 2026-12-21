/*
 * routes/cam.js
 *
 * The CAM link (cam_link.js, doc/cam_link.md): the dashboard asks a CAM
 * program on a PC to rework a toolpath, and the program's gadget collects the
 * request and answers it.
 *
 * Dashboard side
 *   GET  /cam/status               -> {connected, partner, last_contact, sent, requests}
 *   POST /cam/request {action,...} -> {request}
 *   POST /cam/request/:id/cancel   -> {request}
 *
 * Gadget side
 *   GET  /cam/work?wait=25&name=&version=&file=  -> {request} (null when there is none)
 *   POST /cam/sent  {name, sheet, units, job_id, toolpaths}
 *   POST /cam/reply {id, ok, message, ...}
 *   POST /cam/bye
 *
 * Changes are pushed to the dashboard as the "cam" change topic; nothing polls.
 * None of these routes moves the machine: a reworked toolpath comes back as a
 * job in the queue, through POST /job like any other.
 */
var log = require("../log").logger("routes");
var camLink = require("../cam_link");
var support = require("../support");

function peer(req) {
    return (req.connection && req.connection.remoteAddress) || "";
}

function bodyOf(req) {
    return req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : req.params || {};
}

function answer(res, next, work) {
    try {
        res.json({ status: "success", data: work() });
    } catch (e) {
        res.json({ status: "error", message: e.message || String(e) });
    }
    next();
}

var getStatus = function (req, res, next) {
    answer(res, next, function () {
        return camLink.status();
    });
};

// A request changes a cut, so it is taken only from the tool's own pages:
// every FabMo route answers pages on other sites, and this one should not.
var postRequest = function (req, res, next) {
    if (support.fromAnotherSite(req)) {
        log.warn("Refused " + req.url + " sent by a page on another site (" + req.headers.origin + ")");
        res.json({ status: "error", message: "That request did not come from this machine's own pages." });
        return next();
    }
    answer(res, next, function () {
        var body = Object.assign({}, bodyOf(req));
        var request = camLink.request(body);
        log.info("CAM request " + request.id + ": " + request.action);
        return { request: request };
    });
};

var postCancel = function (req, res, next) {
    answer(res, next, function () {
        return { request: camLink.cancel(req.params.id) };
    });
};

var getWork = function (req, res, next) {
    var query = req.query || {};
    var seconds = Number(query.wait) || 0;
    var done = false;
    var leave = camLink.takeWork(query, peer(req), seconds * 1000, function (request) {
        done = true;
        if (request) {
            log.info("CAM request " + request.id + " collected");
        }
        res.json({ status: "success", data: { request: request } });
        next();
    });
    // The gadget hung up while the call was held open.
    res.on("close", function () {
        if (!done) {
            leave();
        }
    });
};

var postSent = function (req, res, next) {
    answer(res, next, function () {
        camLink.setSent(bodyOf(req), peer(req));
        return {};
    });
};

var postReply = function (req, res, next) {
    answer(res, next, function () {
        var request = camLink.reply(bodyOf(req), peer(req));
        log.info("CAM request " + request.id + " " + request.state + (request.message ? ": " + request.message : ""));
        return {};
    });
};

var postBye = function (req, res, next) {
    answer(res, next, function () {
        camLink.bye();
        return {};
    });
};

module.exports = function (server) {
    camLink.onChange(function () {
        require("../machine").machine.emit("change", "cam");
    });
    server.get("/cam/status", getStatus);
    server.post("/cam/request", postRequest);
    server.post("/cam/request/:id/cancel", postCancel);
    server.get("/cam/work", getWork);
    server.post("/cam/sent", postSent);
    server.post("/cam/reply", postReply);
    server.post("/cam/bye", postBye);
};
