/*
 * assistant.js
 *
 * Engine side of the virtual assistant: a customer presses Help, describes
 * a problem, and an agent running on ShopBot's side diagnoses it through the
 * coach panel. The wire protocol is the service's (GET <service>/v1/protocol);
 * doc/assistant-link.md says how this end implements it.
 *
 * This file is the whole of what that agent can reach:
 *   - TOOLS, a fixed list. Every tool reads or talks to the panel. None
 *     changes a setting, runs a file, moves the machine or touches the
 *     disk. That is enforced here, not by the agent's prompt -- a request
 *     for anything not in the list is refused.
 *   - outbound HTTPS requests to the assistant service: one to start a
 *     session, a long poll for what it sends down, a POST for what goes up.
 *     Nothing listens, and nothing is sent until the customer asks.
 *   - the session: started only from the customer's side (routes/
 *     assistant.js refuses the support tunnel and other sites), ended by
 *     the customer, the service, the clock, or an engine restart (it lives
 *     in memory only).
 *
 * What the panel shows reaches the dashboard as a "change" event with topic
 * "assistant"; the dashboard then asks for the events it has not seen. It
 * does not poll.
 *
 * Text from the service is DATA for the panel (shown as plain text), and
 * text from the machine (log lines, job names, macro names) is DATA for the
 * agent. Neither is ever acted on here.
 */
"use strict";

var fs = require("fs");
var path = require("path");
var got = require("got");
var config = require("./config");
var log = require("./log");
var support = require("./support");
var logger = log.logger("assistant");

var PROTOCOL = 1;
var SESSION_MINUTES = 20;
var MAX_TOOL_CALLS = 120; // per session; a runaway agent stops here
var MAX_RESULT_CHARS = 24000; // one tool result, as JSON
var MAX_SAY_CHARS = 2000;
var MAX_USER_CHARS = 2000;
var MAX_EVENTS = 400;
var REQUEST_TIMEOUT_MS = 15000;
var LINK_LOST_MS = 75000; // the service drops a machine it has not heard from in 90 s
var SCREEN_TIMEOUT_MS = 20000; // the dashboard's report on a show_screen
var KEEP_TRANSCRIPTS = 30;

// Beside the support audit log, and outside /opt/fabmo for the same reason:
// an engine update deletes that tree.
var transcriptDir = "/opt/fabmo-support/assistant";

// This machine's secret for the assistant service, if it has one: a single
// line in a root-only file. It is deliberately not an engine setting --
// GET /config would hand it to anyone on the network.
var tokenFile = "/opt/fabmo-support/assistant.token";

// Where each setting lives on screen. It is also the list of settings the
// agent may read: no entry, no answer (keeps wifi details and the like out
// of the conversation).
var SETTING_MAP = require("./dashboard/static/js/setting_map.json");

// config branch -> the profile file that holds its defaults
var BRANCH_FILE = { machine: "machine.json", opensbp: "opensbp.json", driver: "g2.json", engine: "engine.json" };

var current = null; // the session, running or just ended (kept so the panel can read how it ended)
var counter = 0;

function machine() {
    return require("./machine").machine;
}

function clip(text, max) {
    text = String(text === undefined || text === null ? "" : text);
    return text.length > max ? text.slice(0, max) + "…" : text;
}

function walk(obj, parts) {
    for (var i = 0; i < parts.length; i++) {
        if (obj === null || typeof obj !== "object") return undefined;
        obj = obj[parts[i]];
    }
    return obj;
}

// ---------------------------------------------------------------- settings

function currentValue(name) {
    var parts = String(name).split(".");
    var branch = config[parts[0]];
    if (!BRANCH_FILE[parts[0]] || !branch || !branch.getData) return undefined;
    return walk(branch.getData(), parts.slice(1));
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
        return null;
    }
}

// The machine profile's own value for a setting, falling back to the base
// ("default") profile every profile is built on. This is the "reasonable
// value" the coach offers: a number from the profile, never one the agent
// thought of.
function profileDefault(name) {
    var parts = String(name).split(".");
    var file = BRANCH_FILE[parts[0]];
    if (!file) return {};
    var dirs = [];
    try {
        var profile = require("./profiles").getProfiles()[config.engine.get("profile")];
        if (profile && profile.dir) dirs.push({ dir: profile.dir, source: "profile" });
        dirs.push({ dir: path.join(config.getDataDir("profiles"), "default"), source: "base" });
    } catch (e) {
        return {};
    }
    for (var i = 0; i < dirs.length; i++) {
        var data = readJson(path.join(dirs[i].dir, "config", file));
        var value = data ? walk(data, parts.slice(1)) : undefined;
        if (value !== undefined && (value === null || typeof value !== "object")) {
            var out = { value: value, source: dirs[i].source };
            var m = readJson(path.join(dirs[i].dir, "config", "machine.json"));
            if (m && m.units) out.units = m.units;
            return out;
        }
    }
    return {};
}

// A value as the customer's screen shows it. The motion board keeps its
// feed-rate limits per minute; the configuration app shows them per second
// (configuration.js multiplies by 60 on save). Everything the agent and the
// coach say is in the screen's terms, so the numbers match what the
// customer is looking at.
var PER_MINUTE = /^driver\.[xyzabc]fr$/;
function asShown(name, value) {
    if (PER_MINUTE.test(name) && typeof value === "number") return Math.round((value / 60) * 10000) / 10000;
    return value;
}

// The apps on this machine, as {id, name}: what show_screen may open.
function installedApps() {
    try {
        return require("./dashboard")
            .getAppList()
            .map(function (a) {
                return { id: String(a.id), name: String(a.name || a.id) };
            });
    } catch (e) {
        return [];
    }
}

function describeSetting(name) {
    var entry = SETTING_MAP[name];
    if (!entry) return { name: name, error: "Not a setting the assistant can read." };
    var out = { name: name, label: entry.label, where: entry.tabName || entry.app, has_screen: true };
    if (entry.group) out.group = entry.group;
    var value = currentValue(name);
    if (value !== undefined && (value === null || typeof value !== "object")) out.value = asShown(name, value);
    // the unit printed beside the field, for this machine's units
    var machineUnits = currentValue("machine.units");
    if (typeof entry.unit === "string") out.units = entry.unit;
    else if (entry.unit && entry.unit[machineUnits]) out.units = entry.unit[machineUnits];
    var def = profileDefault(name);
    if (def.value !== undefined) {
        out.default = asShown(name, def.value);

        var units = currentValue("machine.units");
        if (def.units && units && def.units !== units) {
            out.default_note =
                "The default is written for " +
                def.units +
                "; this machine is set to " +
                units +
                ". Do not compare directly.";
        }
    }
    return out;
}

// ------------------------------------------------------------------- tools

function compactStatus(status) {
    var out = {};
    Object.keys(status || {}).forEach(function (k) {
        if (k === "server_ts") return;
        var v = status[k];
        if (k === "job" && v) v = { name: v.name, state: v.state };
        out[k] = v;
    });
    return out;
}

var POSITION_KEYS = ["posx", "posy", "posz", "posa", "posb", "posc"];

function motionSample(status) {
    var out = { state: status.state };
    POSITION_KEYS.forEach(function (k) {
        if (typeof status[k] === "number") out[k] = status[k];
    });
    return out;
}

function int(value, fallback, min, max) {
    var n = parseInt(value, 10);
    if (isNaN(n)) n = fallback;
    return Math.max(min, Math.min(max, n));
}

// kind "read" returns machine data to the agent; kind "panel" puts
// something on the customer's screen. There is no third kind.
var TOOLS = {
    get_status: {
        kind: "read",
        description:
            "The machine's live status: state (idle, running, paused, manual, armed, stopped, dead...), position, units, digital inputs (in1..) and outputs (out1..), hold and limit flags, the spindle drive.",
        run: function (input, session, done) {
            done(null, compactStatus(machine().status));
        },
    },
    get_versions: {
        kind: "read",
        description: "Engine and motion-firmware versions, the machine profile and the machine's name.",
        run: function (input, session, done) {
            var engine = require("./engine");
            done(null, {
                engine: config.engine.get("version"),
                firmware: engine.firmware || null,
                profile: config.engine.get("profile"),
                machine_name: config.engine.get("machine_name"),
            });
        },
    },
    get_setting: {
        kind: "read",
        description:
            "Current value of one or more named settings, each with the machine profile's default beside it. Only settings in the setting map can be read; their names are sent to the service when a session starts.",
        run: function (input, session, done) {
            var names = (Array.isArray(input.names) ? input.names : []).slice(0, 20).map(String);
            done(null, {
                units: currentValue("machine.units"),
                settings: names
                    .filter(function (n) {
                        return !!SETTING_MAP[n];
                    })
                    .map(describeSetting),
                unknown: names.filter(function (n) {
                    return !SETTING_MAP[n];
                }),
            });
        },
    },
    get_recent_log: {
        kind: "read",
        description: "The most recent engine log lines, optionally only those containing a word.",
        run: function (input, session, done) {
            var filter = String(input.filter || "").toLowerCase();
            var lines = log
                .getLogBuffer()
                .split("\n")
                .filter(function (line) {
                    // credentials have no business in a support conversation
                    if (/passw|passphrase|\bpsk\b|secret|token/i.test(line)) return false;
                    return !filter || line.toLowerCase().indexOf(filter) !== -1;
                });
            done(null, {
                lines: lines.slice(-int(input.lines, 100, 1, 200)).map(function (line) {
                    return clip(line, 400);
                }),
            });
        },
    },
    get_flight_record: {
        kind: "read",
        description:
            "The motion-board traffic recorder: the last messages sent to and received from the G2 board (t is milliseconds from the start of the recording).",
        run: function (input, session, done) {
            var flight = log.getFlightLog();
            done(null, {
                info: flight.info,
                records: (flight.records || []).slice(-int(input.records, 100, 1, 300)).map(function (r) {
                    return { t: r.t, dir: r.dir, data: clip(r.data, 300) };
                }),
            });
        },
    },
    get_power_events: {
        kind: "read",
        description: "Under-voltage dips and engine starts seen by the controller since it was powered, newest last.",
        run: function (input, session, done) {
            done(null, { events: require("./power_log").recent() });
        },
    },
    get_job_history: {
        kind: "read",
        description: "The most recent jobs and how each ended.",
        run: function (input, session, done) {
            require("./db").Job.getHistory(
                { start: 0, count: int(input.limit !== undefined ? input.limit : input.count, 10, 1, 20) },
                function (err, result) {
                    if (err) return done("The job history could not be read.");
                    var jobs = (result && result.data) || result || [];
                    done(null, {
                        jobs: jobs.map(function (j) {
                            return {
                                name: clip(j.name, 120),
                                state: j.state,
                                created_at: j.created_at,
                                started_at: j.started_at,
                                finished_at: j.finished_at,
                            };
                        }),
                    });
                },
            );
        },
    },
    get_macros: {
        kind: "read",
        description:
            "Installed macros and how each compares with the one shipped for this machine: current, customized, update_available, diverged, custom (no shipped version), new_default (shipped but not installed).",
        run: function (input, session, done) {
            var macros = require("./macros");
            var names = {};
            macros.list().forEach(function (m) {
                if (m) names[m.index] = m.name;
            });
            done(null, {
                macros: macros.getStatus().map(function (m) {
                    return { index: m.index, name: clip(names[m.index] || m.name || "", 80), state: m.state };
                }),
            });
        },
    },
    watch_status: {
        kind: "read",
        description:
            "Watch the machine for a few seconds and report whether it moved. Use it after asking the customer to jog: say what to do first, then call this.",
        run: function (input, session, done) {
            var seconds = int(input.seconds, 8, 1, 15);
            var m = machine();
            var start = motionSample(m.status);
            var states = [start.state];
            var onStatus = function (status) {
                if (states[states.length - 1] !== status.state && states.length < 20) states.push(status.state);
            };
            m.on("status", onStatus);
            setTimeout(function () {
                m.removeListener("status", onStatus);
                var end = motionSample(m.status);
                var moved = {};
                POSITION_KEYS.forEach(function (k) {
                    if (typeof start[k] === "number" && typeof end[k] === "number" && start[k] !== end[k]) {
                        moved[k.slice(3)] = Math.round((end[k] - start[k]) * 100000) / 100000;
                    }
                });
                done(null, {
                    seconds: seconds,
                    units: m.status.unit,
                    start: start,
                    end: end,
                    moved: moved,
                    states: states,
                });
            }, seconds * 1000);
        },
    },
    say_check: {
        kind: "panel",
        description:
            "Add or update one line of the check list the customer watches: {id, label, state: running|ok|problem|unknown, finding}.",
        run: function (input, session, done) {
            // the panel's own names for the four marks
            var state = { ok: "ok", problem: "found", unknown: "unknown" }[input.state] || "running";
            push(session, {
                type: "check",
                id: clip(input.id, 40),
                label: clip(input.label, 80),
                state: state,
                result: clip(fillNumbers(input.finding), 120),
            });
            done(null, {});
        },
    },
    show_setting: {
        kind: "panel",
        description:
            "Open the screen a setting lives on and highlight its field: {name}. The customer makes the change; a setting_done event follows when they finish.",
        run: function (input, session, done) {
            var name = String(input.name || "");
            if (!SETTING_MAP[name]) return done("No screen for this setting.");
            var info = describeSetting(name);
            session.shown[name] = info.value;
            // an operator's panel explains instead of opening the screen
            push(session, { type: "show_setting", name: name, value: info.value, default: info.default });
            if (session.role === "operator") {
                return done(
                    "This is an operator account, which cannot open settings. The customer was told to ask the shop admin.",
                );
            }
            done(null, {});
        },
    },
    show_screen: {
        kind: "panel",
        description:
            "Open one of the machine's apps and, optionally, highlight a control in it: {app, tab, selector}. app is an installed app's id; tab is the #id a tab link points at; selector is a CSS selector inside the app. Nothing is clicked for the customer beyond opening the app and the tab. The result says whether the control was found on the screen.",
        run: function (input, session, done) {
            var app = String(input.app || "");
            var tab = input.tab === undefined || input.tab === null ? "" : String(input.tab);
            var selector = input.selector === undefined || input.selector === null ? "" : String(input.selector);
            if (
                !installedApps().some(function (a) {
                    return a.id === app;
                })
            ) {
                return done("No app with that id is installed on this machine.");
            }
            if (tab && !/^#[\w-]{1,60}$/.test(tab)) return done("tab must be the #id a tab link points at.");
            if (selector.length > 200) return done("That selector is too long.");
            // Only the dashboard can see the screen: it reports back
            // (screenShown) and that report is the tool's answer.
            var id = "p" + ++session.said;
            var timer = setTimeout(function () {
                delete session.screens[id];
                done("The dashboard did not answer. The customer may have closed the page.");
            }, SCREEN_TIMEOUT_MS);
            session.screens[id] = function (found, error) {
                clearTimeout(timer);
                if (found) return done(null, {});
                done(error || "Nothing on that screen matched the selector.");
            };
            push(session, { type: "show_screen", id: id, app: app, tab: tab, selector: selector });
        },
    },
    hand_off: {
        kind: "panel",
        description:
            "Offer the customer a ShopBot technician: {summary, findings[]}. Both are kept on the machine for the technician; the service then ends the session.",
        run: function (input, session, done) {
            record(session, {
                hand_off: clip(input.summary, 2000),
                findings: (Array.isArray(input.findings) ? input.findings : []).slice(0, 20).map(function (f) {
                    return clip(f, 400);
                }),
            });
            session.handedOff = true;
            done(null, {});
        },
    },
};

// ----------------------------------------------------------------- session

// The service's address, without a trailing slash; "" when there is none.
function serviceUrl() {
    return String(config.engine.get("assistant_url") || "")
        .trim()
        .replace(/\/+$/, "");
}

// The machine's token, for starting a session. Only ever sent over an
// encrypted link (or to this same computer, for bench work).
function machineToken(url) {
    var token = "";
    try {
        token = fs.readFileSync(tokenFile, "utf8").trim();
    } catch (e) {
        return "";
    }
    if (token && !/^https:/i.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(url + "/")) {
        logger.warn("The assistant token was not sent: the service address is not https://");
        return "";
    }
    return token;
}

function record(session, entry) {
    if (!session.transcript) return;
    entry.time = Date.now();
    try {
        fs.appendFileSync(session.transcript, JSON.stringify(entry) + "\n");
    } catch (e) {
        session.transcript = null; // say it once, not per line
        logger.warn("Could not write the assistant transcript: " + e.message);
    }
}

function openTranscript(session) {
    try {
        fs.mkdirSync(transcriptDir, { recursive: true });
        var old = fs
            .readdirSync(transcriptDir)
            .filter(function (f) {
                return /\.jsonl$/.test(f);
            })
            .sort();
        old.slice(0, Math.max(0, old.length - KEEP_TRANSCRIPTS + 1)).forEach(function (f) {
            fs.unlinkSync(path.join(transcriptDir, f));
        });
        session.transcript = path.join(
            transcriptDir,
            new Date(session.started).toISOString().replace(/[:.]/g, "-") + "-" + session.id + ".jsonl",
        );
    } catch (e) {
        logger.warn("No assistant transcript will be kept: " + e.message);
    }
}

// Something for the panel. The dashboard hears "change" and fetches.
function push(session, event) {
    event.seq = ++session.seq;
    session.events.push(event);
    if (session.events.length > MAX_EVENTS) session.events.shift();
    machine().emit("change", "assistant");
}

function request(session, method, pathname, body, timeout) {
    return got(session.url + pathname, {
        method: method,
        json: body,
        headers: { Authorization: "Bearer " + (session.secret || session.token) },
        responseType: "json",
        throwHttpErrors: false,
        retry: 0,
        timeout: timeout || REQUEST_TIMEOUT_MS,
    });
}

function live(session) {
    return session === current && session.active;
}

// --- events up. One POST at a time, in order; a failed one is retried, and
// the service ignores a repeat of an id it has seen.
function sendEvent(session, event) {
    session.outbox.push(event);
    flush(session);
}

function flush(session) {
    if (session.sending || !session.remote || !session.outbox.length) return;
    var batch = session.outbox.slice();
    session.sending = true;
    var attempt = function (triesLeft) {
        request(session, "POST", "/v1/session/" + session.remote + "/events", { events: batch })
            .then(function (r) {
                session.sending = false;
                if (r.statusCode === 404 || r.statusCode === 410) {
                    session.outbox = [];
                    if (live(session)) finish("service");
                    return;
                }
                if (r.statusCode >= 400) logger.warn("The assistant service refused events (" + r.statusCode + ")");
                session.outbox.splice(0, batch.length);
                flush(session);
            })
            .catch(function (err) {
                if (triesLeft > 0 && live(session)) {
                    return setTimeout(function () {
                        attempt(triesLeft - 1);
                    }, 1500);
                }
                session.sending = false;
                logger.warn("Assistant events were not delivered: " + err.message);
            });
    };
    attempt(3);
}

// --- messages down: one long poll, held open by the service.
function poll(session) {
    if (!live(session)) return;
    request(
        session,
        "GET",
        "/v1/session/" + session.remote + "/next?after=" + session.handled,
        undefined,
        (session.pollSeconds + 15) * 1000,
    )
        .then(function (r) {
            if (!live(session)) return;
            if (r.statusCode === 404 || r.statusCode === 410) return finish("service");
            if (r.statusCode >= 400) throw new Error("HTTP " + r.statusCode);
            session.pollFailedSince = 0;
            var messages = (r.body && r.body.messages) || [];
            messages.forEach(function (m) {
                if (!m || typeof m.seq !== "number" || m.seq <= session.handled || !live(session)) return;
                session.handled = m.seq;
                onMessage(session, m);
            });
            setImmediate(function () {
                poll(session);
            });
        })
        .catch(function (err) {
            if (!live(session)) return;
            var now = Date.now();
            if (!session.pollFailedSince) session.pollFailedSince = now;
            // the service gives up on a machine it has not heard from in 90 s
            if (now - session.pollFailedSince > LINK_LOST_MS) {
                logger.warn("Assistant link lost: " + err.message);
                return finish("link_lost");
            }
            setTimeout(function () {
                poll(session);
            }, 2000);
        });
}

// Numbers in the coach's words come from here, not from the agent: it
// writes {{value:NAME}}, {{default:NAME}}, {{before:NAME}} or {{status:KEY}}
// and the engine fills them in.
function fillNumbers(text) {
    return String(text === undefined || text === null ? "" : text).replace(
        /\{\{\s*(value|default|status|before)\s*:\s*([\w.]+)\s*\}\}/g,
        function (all, which, name) {
            if (which === "before") {
                // what a setting was before the customer changed it in this session
                var was = current && current.before;
                return was && Object.prototype.hasOwnProperty.call(was, name) ? String(was[name]) : "(not available)";
            }
            if (which === "status") {
                // a live reading: {{status:posx}}, {{status:state}}
                var status = machine().status || {};
                var reading = Object.prototype.hasOwnProperty.call(status, name) ? status[name] : undefined;
                return reading === undefined || reading === null || typeof reading === "object"
                    ? "(not available)"
                    : String(reading);
            }
            var info = describeSetting(name);
            var v = info[which];
            return v === undefined || v === null ? "(not available)" : String(v);
        },
    );
}

function runTool(session, message) {
    var id = message.id;
    var name = String(message.name || "");
    var tool = Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : null;
    var answered = false;
    var answer = function (err, result) {
        if (answered) return;
        answered = true;
        var out = { type: "tool_result", id: id };
        if (err) {
            out.ok = false;
            out.error = String(err.message || err);
        } else {
            var text = JSON.stringify(result === undefined ? null : result);
            if (text.length > MAX_RESULT_CHARS) {
                out.ok = false;
                out.error = "The result was too large. Ask for less (fewer lines or names).";
            } else {
                out.ok = true;
                out.result = result === undefined ? {} : result;
            }
        }
        record(session, { tool: name, input: message.input, ok: out.ok, error: out.error });
        if (live(session)) sendEvent(session, out);
    };
    if (!tool) {
        logger.warn("The assistant service asked for a tool that does not exist: " + clip(name, 60));
        return answer("No such tool.");
    }
    if (++session.toolCalls > MAX_TOOL_CALLS) return answer("This session has used all of its tool calls.");
    var input = message.input && typeof message.input === "object" ? message.input : {};
    if (tool.kind === "read") {
        support.audit("Assistant read " + name.replace(/^get_/, "").replace(/_/g, " "), null, auditDetail(name, input));
    }
    try {
        tool.run(input, session, answer);
    } catch (e) {
        logger.warn("Assistant tool " + name + " failed: " + e.message);
        answer("That could not be read on this machine.");
    }
}

function auditDetail(name, input) {
    if (name === "get_setting" && Array.isArray(input.names)) return clip(input.names.join(", "), 200);
    if (input.filter) return 'matching "' + clip(input.filter, 60) + '"';
    return undefined;
}

// The service's reasons for ending, in the panel's words (see HELP_ENDED in coach.js)
var SERVICE_END = {
    closed: "customer",
    hand_off: "hand_off",
    time_limit: "time",
    idle: "idle",
    budget: "budget",
    replaced: "replaced",
    machine_gone: "link_lost",
    error: "error",
};

function onMessage(session, message) {
    switch (message.type) {
        case "say":
            if (!message.text) return;
            var text = clip(fillNumbers(message.text), MAX_SAY_CHARS);
            record(session, { assistant: text });
            push(session, { type: "say", text: text });
            break;
        case "tool":
            runTool(session, message);
            break;
        case "state":
            push(session, { type: "state", state: message.state === "working" ? "working" : "waiting" });
            break;
        case "end":
            finish(SERVICE_END[message.reason] || "service");
            break;
        default:
            break; // a newer service may say things this engine does not know
    }
}

var START_REFUSED = { token: "refused", daily_limit: "limit", busy: "busy", rate: "busy" };

function open(session, problem) {
    var body = {
        protocol: PROTOCOL,
        machine: machineInfo(),
        role: session.role === "operator" ? "operator" : "admin",
        language: session.language,
        tools: Object.keys(TOOLS),
        settings: Object.keys(SETTING_MAP).map(function (name) {
            var e = SETTING_MAP[name];
            return { name: name, label: [e.tabName, e.group, e.label].filter(Boolean).join(" / ") };
        }),
        apps: installedApps(),
        problem: problem,
    };
    request(session, "POST", "/v1/session", body)
        .then(function (r) {
            if (!live(session)) return;
            var b = r.body || {};
            if (r.statusCode !== 201 || !b.session || !b.secret) {
                logger.warn("The assistant service refused a session: " + r.statusCode + " " + (b.reason || ""));
                return finish(START_REFUSED[b.reason] || "unreachable");
            }
            session.remote = String(b.session);
            session.secret = String(b.secret);
            session.pollSeconds = int(b.poll_seconds, 25, 1, 120);
            session.connected = true;
            record(session, { service_session: session.remote, agent: b.agent, tools: b.tools });
            push(session, { type: "link", state: "connected" });
            flush(session);
            poll(session);
        })
        .catch(function (err) {
            logger.warn("Assistant service: " + err.message);
            if (live(session)) finish("unreachable");
        });
}

function machineInfo() {
    var engine = require("./engine");
    var firmware = (engine && engine.firmware) || {};
    return {
        id: String(config.engine.get("engine_id") || "unknown"),
        name: config.engine.get("machine_name") || "",
        engine_version: config.engine.get("version") || "",
        firmware_version: [firmware.version, firmware.build].filter(Boolean).join(" / "),
        profile: config.engine.get("profile") || "",
        units: currentValue("machine.units") || "",
    };
}

// Start a session with the customer's first message. opts: {role,
// language, text}. Returns {error} or the session's public view; whether
// the service took it arrives afterwards as events.
function start(opts) {
    opts = opts || {};
    var url = serviceUrl();
    if (!url) return { error: "not_configured" };
    var problem = clip(String(opts.text || "").trim(), MAX_USER_CHARS);
    if (!problem) return { error: "empty" };
    if (current && current.active) end("replaced");
    var now = Date.now();
    var session = {
        id: now.toString(36) + "-" + (++counter).toString(36) + Math.random().toString(36).slice(2, 8),
        url: url,
        token: machineToken(url),
        remote: null, // the service's name for this session
        secret: null,
        active: true,
        connected: false,
        started: now,
        expires: now + SESSION_MINUTES * 60000,
        role: opts.role || "admin",
        language: opts.language || config.engine.get("language") || "en",
        events: [],
        seq: 0,
        handled: 0, // highest service message handled
        outbox: [],
        said: 0,
        toolCalls: 0,
        pollSeconds: 25,
        shown: {}, // setting -> value when it was pointed at
        screens: {}, // show_screen id -> the tool call waiting on the dashboard
        before: {}, // setting -> value before the customer changed it
    };
    current = session;
    openTranscript(session);
    support.audit("Assistant session started", null, "until " + new Date(session.expires).toLocaleTimeString());
    record(session, { started: session.id, machine: machineInfo(), role: session.role, customer: problem });
    push(session, { type: "user", text: problem });
    session.timer = setTimeout(function () {
        if (live(session)) end("time");
    }, SESSION_MINUTES * 60000);
    if (session.timer.unref) session.timer.unref();
    open(session, problem);
    return view();
}

// The customer typed something more.
function say(text) {
    var session = current;
    if (!session || !session.active) return { error: "no_session" };
    text = clip(String(text || "").trim(), MAX_USER_CHARS);
    if (!text) return { error: "empty" };
    record(session, { customer: text });
    push(session, { type: "user", text: text });
    sendEvent(session, { type: "user", id: "u" + ++session.said, text: text });
    return view();
}

// The panel reports whether a show_screen found its target. A report for
// an id that is not waiting (answered, timed out, another session) is
// ignored.
function screenShown(id, found, error) {
    var session = current;
    if (!session || !session.active) return { error: "no_session" };
    id = String(id || "");
    if (!Object.prototype.hasOwnProperty.call(session.screens, id)) return { error: "not_shown" };
    var answer = session.screens[id];
    delete session.screens[id];
    answer(found === true, found === true ? null : clip(error, 200));
    return view();
}

// The panel reports that the customer finished with a setting it pointed
// at. What is passed on is read here, not taken from the browser.
function settingDone(name) {
    var session = current;
    if (!session || !session.active) return { error: "no_session" };
    name = String(name || "");
    if (!Object.prototype.hasOwnProperty.call(session.shown, name)) return { error: "not_shown" };
    var before = session.shown[name];
    var after = describeSetting(name).value;
    delete session.shown[name];
    // kept for {{before:NAME}}: the first value seen, across several edits
    if (String(before) !== String(after) && !Object.prototype.hasOwnProperty.call(session.before, name)) {
        session.before[name] = before;
    }
    record(session, { setting_done: name, before: before, after: after });
    sendEvent(session, {
        type: "setting_done",
        id: "s" + ++session.said,
        name: name,
        before: before,
        after: after,
        changed: String(before) !== String(after),
    });
    return view();
}

var END_AUDIT = {
    customer: "closed by the customer",
    time: "time limit reached",
    idle: "nothing typed for a while",
    budget: "the session's usage limit was reached",
    hand_off: "handed to a technician",
    service: "ended by the assistant service",
    error: "the assistant service failed",
    limit: "this machine's daily limit was reached",
    busy: "the assistant service was busy",
    refused: "the assistant service did not accept this machine",
    link_lost: "the connection was lost",
    unreachable: "the assistant service could not be reached",
    replaced: "a new session was started",
};

// The session is over, whoever ended it.
function finish(reason) {
    var session = current;
    if (!session || !session.active) return;
    session.active = false;
    clearTimeout(session.timer);
    record(session, { ended: reason });
    support.audit("Assistant session ended", null, END_AUDIT[reason] || reason);
    push(session, { type: "end", reason: reason });
}

// End it from this side, and tell the service.
function end(reason) {
    var session = current;
    if (!session || !session.active) return;
    if (session.remote) {
        request(session, "POST", "/v1/session/" + session.remote + "/events", {
            events: [{ type: "close", reason: reason === "customer" ? "closed" : reason }],
        }).catch(function () {
            /* it will notice the polling has stopped */
        });
    }
    finish(reason);
}

function view() {
    var s = current;
    return {
        available: !!serviceUrl(),
        active: !!(s && s.active),
        session: s ? s.id : null,
        connected: !!(s && s.active && s.connected),
        expires: s && s.active ? Math.floor(s.expires / 1000) : null,
        seq: s ? s.seq : 0,
    };
}

// What the panel has not seen yet.
function eventsSince(sessionId, since) {
    var s = current;
    if (!s || (sessionId && s.id !== sessionId)) return { session: s ? s.id : null, active: false, events: [] };
    since = parseInt(since, 10) || 0;
    return {
        session: s.id,
        active: s.active,
        events: s.events.filter(function (e) {
            return e.seq > since;
        }),
    };
}

exports.PROTOCOL = PROTOCOL;
exports.TOOLS = TOOLS;
exports.describeSetting = describeSetting;
exports.fillNumbers = fillNumbers;
exports.start = start;
exports.say = say;
exports.settingDone = settingDone;
exports.screenShown = screenShown;
exports.end = end;
exports.view = view;
exports.eventsSince = eventsSince;
// test hooks
exports._setTranscriptDir = function (dir) {
    transcriptDir = dir;
};
exports._setTokenFile = function (file) {
    tokenFile = file;
};
exports._machineToken = machineToken;
exports._reset = function () {
    if (current && current.active) finish("replaced");
    current = null;
};
