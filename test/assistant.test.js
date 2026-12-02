/*
 * The virtual assistant's reach into the machine is assistant.js: a fixed
 * tool list and one outbound link. These tests pin down the promises made
 * in doc/assistant-link.md -- the agent reads and points, and nothing else.
 */
"use strict";

var os = require("os");
var fs = require("fs");
var path = require("path");
var EventEmitter = require("events");
var mock = require("../scripts/assistant-mock-service.js");

var mockMachine = new EventEmitter();
mockMachine.status = { state: "idle", posx: 1, posy: 2, posz: 3, unit: "in", job: null, server_ts: 5 };
jest.mock("../machine", function () {
    return { machine: mockMachine };
});

var mockAudit = [];
jest.mock("../support", function () {
    return {
        audit: function (what, address, detail) {
            mockAudit.push([what, detail]);
        },
    };
});

var mockSettings = {
    jogxy_speed: 0.001,
    assistant_url: "",
    profile: "None",
    version: "vtest",
    engine_id: "abc",
    machine_name: "Bench",
};
jest.mock("../config", function () {
    return {
        engine: {
            get: function (k) {
                return mockSettings[k];
            },
            getData: function () {
                return { machine_name: "Bench", language: "en" };
            },
        },
        machine: {
            getData: function () {
                return { units: "in", envelope: { xmax: 96 }, wifi_secret: "nope" };
            },
        },
        opensbp: {
            getData: function () {
                return { jogxy_speed: mockSettings.jogxy_speed };
            },
        },
        driver: {
            getData: function () {
                return { xfr: 900 };
            },
        },
        getDataDir: function () {
            return "/nonexistent";
        },
    };
});

jest.mock("../dashboard", function () {
    return {
        getAppList: function () {
            return [
                { id: "video", name: "Video App" },
                { id: "config", name: "Configuration" },
            ];
        },
    };
});

var assistant = require("../assistant");

function run(name, input) {
    return new Promise(function (resolve) {
        assistant.TOOLS[name].run(
            input || {},
            { shown: {}, screens: {}, said: 0, role: "admin", events: [], seq: 0 },
            function (err, result) {
                resolve(err ? { error: err } : result);
            },
        );
    });
}

describe("the tool list", function () {
    test("is exactly the tools in the design, each a read or a panel action", function () {
        expect(Object.keys(assistant.TOOLS).sort()).toEqual(
            [
                "get_flight_record",
                "get_job_history",
                "get_macros",
                "get_power_events",
                "get_recent_log",
                "get_setting",
                "get_status",
                "get_versions",
                "hand_off",
                "say_check",
                "show_screen",
                "show_setting",
                "watch_status",
            ].sort(),
        );
        Object.keys(assistant.TOOLS).forEach(function (name) {
            expect(["read", "panel"]).toContain(assistant.TOOLS[name].kind);
        });
    });

    test("nothing in assistant.js writes config, runs code or moves the machine", function () {
        var source = fs.readFileSync(path.join(__dirname, "../assistant.js"), "utf8");
        [/\.set\(/, /\.update\(/, /runString|runFile|executeCode|runMacro|macros\.run/, /child_process/].forEach(
            function (re) {
                expect(source).not.toMatch(re);
            },
        );
    });
});

describe("get_setting", function () {
    test("returns a mapped setting with its label", async function () {
        var out = await run("get_setting", { names: ["opensbp.jogxy_speed", "machine.envelope.xmax"] });
        expect(out.units).toBe("in");
        expect(out.settings[0]).toMatchObject({ name: "opensbp.jogxy_speed", value: 0.001, has_screen: true });
        expect(typeof out.settings[0].label).toBe("string");
        expect(out.settings[1].value).toBe(96);
        expect(out.unknown).toEqual([]);
    });

    test("refuses anything without a map entry, even if it exists in config", async function () {
        var out = await run("get_setting", { names: ["machine.wifi_secret", "engine.assistant_url", "machine"] });
        expect(out.settings).toEqual([]);
        expect(out.unknown).toEqual(["machine.wifi_secret", "engine.assistant_url", "machine"]);
    });

    test("gives a feed-rate limit as the screen shows it (per second), not as stored (per minute)", async function () {
        var out = await run("get_setting", { names: ["driver.xfr"] });
        expect(out.settings[0].value).toBe(15);
        expect(out.settings[0].units).toBe("in/sec");
    });
});

describe("numbers in the coach's words", function () {
    test("come from the engine", function () {
        expect(assistant.fillNumbers("It is {{value:opensbp.jogxy_speed}} now.")).toBe("It is 0.001 now.");
        expect(assistant.fillNumbers("{{ value : driver.xfr }}")).toBe("15");
        expect(assistant.fillNumbers("{{value:machine.wifi_secret}}")).toBe("(not available)");
        expect(assistant.fillNumbers("no markers")).toBe("no markers");
        expect(assistant.fillNumbers("X is at {{status:posx}}, {{status:state}}")).toBe("X is at 1, idle");
        expect(assistant.fillNumbers("{{status:job}} {{status:constructor}}")).toBe("(not available) (not available)");
    });
});

describe("say_check", function () {
    test("each of the service's four states has its own mark on the panel", function () {
        var session = { shown: {}, screens: {}, said: 0, role: "admin", events: [], seq: 0 };
        ["running", "ok", "problem", "unknown", "nonsense"].forEach(function (state) {
            assistant.TOOLS.say_check.run({ id: state, label: "x", state: state }, session, function () {});
        });
        expect(
            session.events.map(function (e) {
                return e.state;
            }),
        ).toEqual(["running", "ok", "found", "unknown", "running"]);
    });
});

describe("get_status", function () {
    test("is the machine status", async function () {
        var out = await run("get_status");
        expect(out).toMatchObject({ state: "idle", posx: 1, unit: "in" });
        expect(out.server_ts).toBeUndefined();
    });
});

describe("the link", function () {
    var server, port, tmp, script;

    beforeAll(function () {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "assistant-test-"));
        assistant._setTranscriptDir(tmp);
        assistant._setTokenFile(path.join(tmp, "token"));
        fs.writeFileSync(path.join(tmp, "token"), "s3cret-bench\n");
        server = mock.create({
            token: "s3cret-bench",
            pollSeconds: 1,
            script: function (s, text) {
                return script(s, text);
            },
        });
        return new Promise(function (resolve) {
            server.listen(0, "127.0.0.1", function () {
                port = server.address().port;
                mockSettings.assistant_url = "http://127.0.0.1:" + port + "/";
                resolve();
            });
        });
    });

    afterAll(function () {
        assistant._reset();
        return new Promise(function (resolve) {
            server.closeAllConnections();
            server.close(resolve);
        });
    });

    afterEach(function () {
        assistant._reset();
        server.refuse = null;
    });

    // Resolves when the panel has an event matching the test.
    function panel(session, match) {
        return new Promise(function (resolve) {
            var look = function () {
                var hit = assistant.eventsSince(session, 0).events.filter(match)[0];
                if (!hit) return;
                mockMachine.removeListener("change", look);
                resolve(hit);
            };
            mockMachine.on("change", look);
            look();
        });
    }
    function ofType(type) {
        return function (e) {
            return e.type === type;
        };
    }
    function serviceSession() {
        var ids = Object.keys(server.sessions);
        return server.sessions[ids[ids.length - 1]];
    }

    test("no service address, no session; no words, no session", function () {
        var url = mockSettings.assistant_url;
        mockSettings.assistant_url = "";
        expect(assistant.start({ text: "help" }).error).toBe("not_configured");
        expect(assistant.view().available).toBe(false);
        mockSettings.assistant_url = url;
        expect(assistant.start({ text: "  " }).error).toBe("empty");
    });

    test("the token goes only over an encrypted link, or to this computer", function () {
        expect(assistant._machineToken("https://labs.example/assistant")).toBe("s3cret-bench");
        expect(assistant._machineToken("http://127.0.0.1:8765")).toBe("s3cret-bench");
        expect(assistant._machineToken("http://labs.example/assistant")).toBe("");
        expect(assistant._machineToken("http://10.0.0.5:8765")).toBe("");
    });

    test("a session starts with the machine, the tool names, the setting list and the customer's words", async function () {
        script = function (s) {
            s.say("<b>hello</b> {{value:opensbp.jogxy_speed}}");
        };
        var started = assistant.start({ role: "operator", text: "I can't move my machine" });
        expect(started.active).toBe(true);
        var said = await panel(started.session, ofType("say"));
        expect(said.text).toBe("<b>hello</b> 0.001"); // the panel shows it as plain text
        var s = serviceSession();
        expect(server.authorization).toBe("Bearer s3cret-bench");
        expect(s.start).toMatchObject({
            protocol: 1,
            machine: { id: "abc", name: "Bench", engine_version: "vtest", units: "in" },
            role: "operator",
            problem: "I can't move my machine",
        });
        expect(s.start.tools.sort()).toEqual(Object.keys(assistant.TOOLS).sort());
        expect(s.start.settings.length).toBeGreaterThan(100);
        expect(s.start.settings[0]).toEqual({ name: expect.any(String), label: expect.any(String) });
        expect(JSON.stringify(s.start)).not.toMatch(/s3cret/);
        // "working" then "waiting" reach the panel
        await panel(started.session, function (e) {
            return e.type === "state" && e.state === "waiting";
        });
    });

    test("tool calls are answered; an unknown tool is refused, never run some other way", async function () {
        var results = {};
        script = async function (s) {
            results.status = await s.call("get_status", {});
            results.write = await s.call("set_setting", { name: "x", value: 1 });
            results.proto = await s.call("constructor", {});
            s.say("done");
        };
        var session = assistant.start({ text: "check" }).session;
        await panel(session, ofType("say"));
        expect(results.status).toMatchObject({ ok: true, result: { state: "idle" } });
        expect(results.write.ok).toBe(false);
        expect(results.proto.ok).toBe(false);
        expect(
            mockAudit.some(function (a) {
                return a[0] === "Assistant read status";
            }),
        ).toBe(true);
    });

    test("say_check and show_setting become panel events; setting_done goes back up", async function () {
        var shown;
        script = async function (s, text) {
            if (text !== "start") return;
            await s.call("say_check", {
                id: "u",
                label: "Checking units",
                state: "problem",
                finding: "{{value:machine.units}}",
            });
            shown = await s.call("show_setting", { name: "opensbp.jogxy_speed" });
            await s.call("show_setting", { name: "machine.wifi_secret" }).then(function (r) {
                shown.bad = r;
            });
        };
        var session = assistant.start({ text: "start" }).session;
        var event = await panel(session, ofType("show_setting"));
        expect(event).toMatchObject({ name: "opensbp.jogxy_speed", value: 0.001 });
        var check = assistant.eventsSince(session, 0).events.filter(ofType("check"))[0];
        expect(check).toMatchObject({ id: "u", state: "found", result: "in" });
        // only what the panel has not seen; another session's id gets nothing
        expect(assistant.eventsSince(session, assistant.view().seq).events).toEqual([]);
        expect(assistant.eventsSince("someone-else", 0).events).toEqual([]);

        await panel(session, function (e) {
            return e.type === "state" && e.state === "waiting";
        });
        expect(shown.ok).toBe(true);
        expect(shown.bad.ok).toBe(false);
        assistant.settingDone("opensbp.jogxy_speed");
        expect(assistant.settingDone("machine.units").error).toBe("not_shown");
        var said = await panel(session, ofType("say"));
        expect(said.text).toMatch(/unchanged/);
        var up = serviceSession().events.filter(ofType("setting_done"))[0];
        expect(up).toMatchObject({ name: "opensbp.jogxy_speed", before: 0.001, after: 0.001, changed: false });
    });

    test("{{before:NAME}} is what a setting was before the customer changed it", async function () {
        script = async function (s, text) {
            if (text === "start") await s.call("show_setting", { name: "opensbp.jogxy_speed" });
        };
        var session = assistant.start({ text: "start" }).session;
        await panel(session, ofType("show_setting"));
        expect(assistant.fillNumbers("{{before:opensbp.jogxy_speed}}")).toBe("(not available)");
        mockSettings.jogxy_speed = 15;
        assistant.settingDone("opensbp.jogxy_speed");
        expect(assistant.fillNumbers("It was {{before:opensbp.jogxy_speed}}, now {{value:opensbp.jogxy_speed}}.")).toBe(
            "It was 0.001, now 15.",
        );
        mockSettings.jogxy_speed = 0.001;
        var up = serviceSession().events;
        await new Promise(function (r) {
            setTimeout(r, 200);
        });
        expect(
            up.filter(function (e) {
                return e.type === "setting_done";
            })[0],
        ).toMatchObject({ before: 0.001, after: 15, changed: true });
    });

    test("show_screen opens an installed app, and its answer is what the dashboard saw", async function () {
        var results = {};
        script = async function (s) {
            results.missing = await s.call("show_screen", { app: "no-such-app" });
            results.badTab = await s.call("show_screen", { app: "video", tab: "javascript:alert(1)" });
            results.found = await s.call("show_screen", { app: "video", selector: "#btn-calibrate" });
            results.notFound = await s.call("show_screen", { app: "config", tab: "#tabpanel2", selector: "#nope" });
            s.say("done");
        };
        var session = assistant.start({ text: "where is AR" }).session;
        var first = await panel(session, ofType("show_screen"));
        expect(first).toMatchObject({ app: "video", selector: "#btn-calibrate" });
        expect(serviceSession().start.apps).toEqual([
            { id: "video", name: "Video App" },
            { id: "config", name: "Configuration" },
        ]);
        expect(assistant.screenShown("someone-elses", true).error).toBe("not_shown");
        assistant.screenShown(first.id, true);
        expect(assistant.screenShown(first.id, true).error).toBe("not_shown"); // answered once
        var second = await panel(session, function (e) {
            return e.type === "show_screen" && e.app === "config";
        });
        expect(second.tab).toBe("#tabpanel2");
        assistant.screenShown(second.id, false, "Nothing on that screen matched the selector.");
        await panel(session, ofType("say"));
        expect(results.missing.ok).toBe(false);
        expect(results.badTab.ok).toBe(false);
        expect(results.found).toMatchObject({ ok: true });
        expect(results.notFound).toMatchObject({ ok: false, error: "Nothing on that screen matched the selector." });
    });

    test("more words from the customer go up as user events", async function () {
        var heard = [];
        script = function (s, text) {
            heard.push(text);
            s.say("heard " + text);
        };
        var session = assistant.start({ text: "one" }).session;
        await panel(session, ofType("say"));
        assistant.say("two");
        await panel(session, function (e) {
            return e.type === "say" && e.text === "heard two";
        });
        expect(heard).toEqual(["one", "two"]);
    });

    test("hand_off keeps the findings here and the service ends the session", async function () {
        script = async function (s) {
            await s.call("hand_off", { summary: "Feed rate was 0.001", findings: ["X jog speed far too low"] });
            s.end("hand_off");
        };
        var session = assistant.start({ text: "technician" }).session;
        expect(await panel(session, ofType("end"))).toMatchObject({ reason: "hand_off" });
        expect(assistant.view().active).toBe(false);
        expect(assistant.say("still there?").error).toBe("no_session");
        var file = fs.readdirSync(tmp).filter(function (f) {
            return f.indexOf(session) !== -1;
        })[0];
        var transcript = fs.readFileSync(path.join(tmp, file), "utf8");
        expect(transcript).toMatch(/Feed rate was 0\.001/);
        expect(transcript).toMatch(/far too low/);
    });

    test("closing the panel tells the service", async function () {
        script = function (s) {
            s.say("hi");
        };
        var session = assistant.start({ text: "hello" }).session;
        await panel(session, ofType("say"));
        var s = serviceSession();
        assistant.end("customer");
        expect(assistant.view().active).toBe(false);
        await new Promise(function (r) {
            setTimeout(r, 300);
        });
        expect(s.events.filter(ofType("close"))[0]).toMatchObject({ reason: "closed" });
    });

    test("a missing token and a missing service each end the session with their own reason", async function () {
        script = function () {};
        assistant._setTokenFile(path.join(tmp, "no-such-file"));
        var session = assistant.start({ text: "hello" }).session;
        expect(await panel(session, ofType("end"))).toMatchObject({ reason: "refused" });
        assistant._setTokenFile(path.join(tmp, "token"));

        var good = mockSettings.assistant_url;
        mockSettings.assistant_url = "http://127.0.0.1:1";
        session = assistant.start({ text: "hello" }).session;
        expect(await panel(session, ofType("end"))).toMatchObject({ reason: "unreachable" });
        mockSettings.assistant_url = good;
    });
});
