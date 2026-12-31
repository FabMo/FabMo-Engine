/*
 * routes/loom_app.js
 *
 * What an installed Loom app calls (a Loom design put on the dashboard from
 * the Assistant; see doc/ai_chat.md and ai_chat/loom_apps.js).
 *
 *   POST /loomapp/build   {design, values} -> {card}   the design built with these
 *                                                      control values ({} = as it stands)
 *   POST /loomapp/program {design, program} -> {text, filename}   a built program's
 *                                                      text, for the app to add to the queue
 *
 * These are held looser than /ai/*, on purpose: an installed app is for
 * whoever runs the machine, operators included. So they do only this much:
 *   - only for a design that is installed as an app on this machine;
 *   - only changing the values of the controls the design already has;
 *   - never from a page on another site.
 * Nothing here moves the machine or adds a job: the app adds the program to
 * the queue itself, through the ordinary job route.
 */
var log = require("../log").logger("routes");
var support = require("../support");
var aiChat = require("../ai_chat");

function bodyOf(req) {
    return req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : req.params || {};
}

function answer(req, res, next, work) {
    var body = bodyOf(req);
    var design = String(body.design || "");
    var message = null;
    if (support.fromAnotherSite(req)) {
        message = "That request did not come from this machine's own pages.";
    } else if (!aiChat.isInstalledDesign(design)) {
        message = "That design is not installed as an app on this machine.";
    }
    if (message) {
        log.warn("Refused " + req.url + ": " + message);
        res.json({ status: "error", message: message });
        return next();
    }
    work(design, body, function (err, data) {
        if (err) {
            res.json({ status: "error", message: err.message || String(err) });
        } else {
            res.json({ status: "success", data: data });
        }
        next();
    });
}

var build = function (req, res, next) {
    answer(req, res, next, function (design, body, done) {
        aiChat.designBuild(design, body.values, { show: false }, done);
    });
};

var program = function (req, res, next) {
    answer(req, res, next, function (design, body, done) {
        aiChat.designProgram(design, body.program, done);
    });
};

module.exports = function (server) {
    server.post("/loomapp/build", build);
    server.post("/loomapp/program", program);
};
