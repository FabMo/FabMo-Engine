#!/usr/bin/env node
/*
 * assistant-mock-service.js: a stand-in for the assistant service that runs
 * on the bench with no network, no model and no API key. It speaks the
 * service's protocol (https://labs.shopbottools.com/assistant-dev/v1/protocol:
 * POST /v1/session, a long poll on /next, POST /events) and runs one fixed
 * troubleshooting script. The real service has its own scripted mode; this
 * one exists so the engine and the coach panel can be worked on offline,
 * and so test/assistant.test.js has something to talk to.
 *
 *   node scripts/assistant-mock-service.js [port]        (default 8765)
 *
 *   curl -X POST -H 'Content-Type: application/json' \
 *        -d '{"engine":{"assistant_url":"http://127.0.0.1:8765"}}' http://<machine>/config
 *
 * then press Help in the dashboard's sidebar (after a reload). What the
 * customer types steers the script:
 *   anything            check status, units and speeds; point at the first
 *                       speed that differs from the profile default
 *   "show <setting>"    point at a setting, e.g. show opensbp.jogxy_speed
 *   "open <app> [css]"  open an app and highlight a control, e.g. open video #btn-calibrate
 *   "...jog..."         ask the customer to jog and watch for movement
 *   "...technician..."  hand off
 *
 * Set ASSISTANT_TOKEN to make it insist on that token, as the real one does.
 */
"use strict";

var http = require("http");
var crypto = require("crypto");

var SPEEDS = ["opensbp.jogxy_speed", "opensbp.jogy_speed", "opensbp.jogz_speed", "driver.xfr"];

async function diagnose(s, text) {
    if (/technician|person|human/i.test(text)) {
        s.say("I'll hand you to a technician.");
        await s.call("hand_off", { summary: "Customer asked for a technician.", findings: ["Said: " + text] });
        return s.end("hand_off");
    }
    var show = /^show\s+(\S+)/i.exec(text);
    if (show) {
        var shown = await s.call("show_setting", { name: show[1] });
        return shown.ok ? null : s.say(shown.error);
    }
    var open = /^open\s+(\S+)(?:\s+(.+))?$/i.exec(text);
    if (open) {
        s.say("Here is the **" + open[1] + "** app" + (open[2] ? ", with what you asked about highlighted." : "."));
        var place = await s.call("show_screen", { app: open[1], selector: open[2] });
        return place.ok ? null : s.say(place.error);
    }
    if (/jog/i.test(text)) {
        s.say("Jog the machine a little in X or Y now. I'm watching.");
        var watched = await s.call("watch_status", { seconds: 8 });
        var moved = watched.ok ? Object.keys(watched.result.moved || {}) : [];
        return s.say(moved.length ? "It moved in " + moved.join(", ").toUpperCase() + "." : "I didn't see it move.");
    }
    s.say("Let me take a look.");
    await s.call("say_check", { id: "status", label: "Checking the machine's state", state: "running" });
    var status = await s.call("get_status", {});
    var state = status.ok ? status.result.state : "unknown";
    await s.call("say_check", {
        id: "status",
        label: "Checking the machine's state",
        state: state === "idle" ? "ok" : "problem",
        finding: state,
    });
    await s.call("say_check", { id: "units", label: "Checking units", state: "running" });
    await s.call("get_setting", { names: ["machine.units"] });
    await s.call("say_check", {
        id: "units",
        label: "Checking units",
        state: "ok",
        finding: "{{value:machine.units}}",
    });
    await s.call("say_check", { id: "speeds", label: "Checking speeds", state: "running" });
    var speeds = await s.call("get_setting", { names: SPEEDS });
    var odd = (speeds.ok ? speeds.result.settings : []).filter(function (x) {
        return x.default !== undefined && !x.default_note && Number(x.value) !== Number(x.default);
    })[0];
    if (!odd) {
        await s.call("say_check", {
            id: "speeds",
            label: "Checking speeds",
            state: "ok",
            finding: "all at the profile's values",
        });
        return s.say("Nothing looks wrong with the settings I checked. Type **jog** and I'll watch the machine move.");
    }
    await s.call("say_check", { id: "speeds", label: "Checking speeds", state: "problem", finding: odd.label });
    s.say(
        "**" +
            odd.label +
            "** is {{value:" +
            odd.name +
            "}}; this machine shipped with {{default:" +
            odd.name +
            "}}. I'll show you where it is.",
    );
    await s.call("show_setting", { name: odd.name });
}

// One http.Server playing the service. opts: {token, script(session, text),
// pollSeconds, log(line)}. server.sessions holds what it has seen.
function create(opts) {
    opts = opts || {};
    var script = opts.script || diagnose;
    var log = opts.log || function () {};
    var hold = (opts.pollSeconds || 25) * 1000;
    var sessions = {};

    function newSession(body) {
        var s = {
            id: crypto.randomBytes(6).toString("hex"),
            secret: crypto.randomBytes(16).toString("hex"),
            start: body,
            messages: [],
            events: [], // everything the engine has sent up
            seq: 0,
            pending: {},
            nextTool: 1,
            waiter: null,
            ended: false,
            busy: Promise.resolve(),
        };
        s.send = function (message) {
            if (s.ended) return;
            message.seq = ++s.seq;
            s.messages.push(message);
            if (message.type === "end") s.ended = true;
            if (s.waiter) s.waiter();
        };
        s.say = function (text) {
            s.send({ type: "say", text: text });
        };
        s.end = function (reason) {
            s.send({ type: "end", reason: reason });
        };
        // Run one of the engine's tools; resolves with the tool_result event.
        s.call = function (name, input) {
            return new Promise(function (resolve) {
                var id = "t" + s.nextTool++;
                s.pending[id] = resolve;
                s.send({ type: "tool", id: id, name: name, input: input || {} });
            });
        };
        s.turn = function (text) {
            s.busy = s.busy.then(function () {
                s.send({ type: "state", state: "working" });
                return Promise.resolve(script(s, text))
                    .catch(function (e) {
                        log("script failed: " + e.message);
                    })
                    .then(function () {
                        s.send({ type: "state", state: "waiting" });
                    });
            });
        };
        sessions[s.id] = s;
        return s;
    }

    function json(res, code, body) {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
    }

    var server = http.createServer(function (req, res) {
        var chunks = [];
        req.on("data", function (c) {
            chunks.push(c);
        });
        req.on("end", function () {
            var body = {};
            try {
                body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
            } catch (e) {
                return json(res, 400, { error: "Not JSON.", reason: "request" });
            }
            var url = new URL(req.url, "http://x");
            var bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
            log(req.method + " " + url.pathname + url.search + " " + JSON.stringify(body).slice(0, 600));
            if (url.pathname === "/healthz") return json(res, 200, { ok: true, agent: "scripted" });
            if (req.method === "POST" && url.pathname === "/v1/session") {
                if (opts.token && bearer !== opts.token) {
                    return json(res, 401, { error: "A valid token is required.", reason: "token" });
                }
                if (opts.refuse) return json(res, 429, { error: "Limit reached.", reason: opts.refuse });
                if (!body.machine || !body.machine.id)
                    return json(res, 400, { error: "machine.id is required.", reason: "request" });
                server.authorization = req.headers.authorization;
                var s = newSession(body);
                s.turn(String(body.problem || ""));
                return json(res, 201, {
                    session: s.id,
                    secret: s.secret,
                    agent: "scripted",
                    tools: body.tools,
                    poll_seconds: hold / 1000,
                    limits: { session_minutes: 20, tool_seconds: 30 },
                });
            }
            var m = /^\/v1\/session\/([^/]+)\/(next|events)$/.exec(url.pathname);
            var session = m && sessions[m[1]];
            if (!session || bearer !== session.secret) return json(res, 404, { error: "No such session." });
            if (m[2] === "next" && req.method === "GET") {
                var after = parseInt(url.searchParams.get("after"), 10) || 0;
                var answer = function () {
                    clearTimeout(timer);
                    session.waiter = null;
                    json(res, 200, {
                        messages: session.messages.filter(function (x) {
                            return x.seq > after;
                        }),
                    });
                };
                if (session.waiter) session.waiter(); // one poll at a time
                var timer = setTimeout(answer, hold);
                if (session.seq > after) return answer();
                session.waiter = answer;
                req.on("close", function () {
                    clearTimeout(timer);
                });
                return;
            }
            if (m[2] === "events" && req.method === "POST") {
                if (session.ended) return json(res, 410, { error: "The session has ended." });
                (body.events || []).forEach(function (e) {
                    session.events.push(e);
                    if (e.type === "tool_result" && session.pending[e.id]) {
                        session.pending[e.id](e);
                        delete session.pending[e.id];
                    } else if (e.type === "user") {
                        session.turn(String(e.text || ""));
                    } else if (e.type === "setting_done") {
                        session.say(
                            e.changed
                                ? "That's saved. Try the machine now, or type **jog** and I'll watch it move."
                                : "It's unchanged. If you'd rather talk to a person, type **technician**.",
                        );
                    } else if (e.type === "close") {
                        session.end("closed");
                    }
                });
                return json(res, 200, { ok: true });
            }
            json(res, 404, { error: "Not found." });
        });
    });
    server.sessions = sessions;
    return server;
}

module.exports = { create: create, diagnose: diagnose };

if (require.main === module) {
    var port = parseInt(process.argv[2], 10) || 8765;
    create({ token: process.env.ASSISTANT_TOKEN, log: console.log }).listen(port, function () {
        console.log("Mock assistant service on http://0.0.0.0:" + port);
    });
}
