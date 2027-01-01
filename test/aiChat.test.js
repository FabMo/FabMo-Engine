/*
 * The AI chat app's engine side (ai_chat.js, ai_chat/fabmo_mcp.js) and the
 * page's Markdown renderer. No assistant is started and no machine is called.
 */
process.env.FABMO_AI_USER = "no-such-user-for-tests"; // no workspace: nothing is written

var aiChat = require("../ai_chat");
var mcp = require("../ai_chat/fabmo_mcp");
var markdown = require("../dashboard/apps/ai_chat.fma/js/markdown.js");

function collect() {
    var seen = [];
    var listener = function (ev) {
        seen.push(ev);
    };
    aiChat.on("event", listener);
    seen.stop = function () {
        aiChat.removeListener("event", listener);
    };
    return seen;
}

describe("starting the assistant", function () {
    test("guided mode has no shell and asks before anything that moves", function () {
        var args = aiChat._buildArgs("guided", null, "/x/mcp.json");
        var tools = args[args.indexOf("--tools") + 1].split(",");
        expect(tools).not.toContain("Bash");
        expect(args[args.indexOf("--permission-mode") + 1]).toBe("manual");
        var free = args[args.indexOf("--allowedTools") + 1].split(",");
        expect(free).toContain("mcp__fabmo__get_status");
        expect(free).toContain("mcp__fabmo__stop");
        ["run_macro", "run_code", "run_next_job", "resume", "set_config"].forEach(function (t) {
            expect(free).not.toContain("mcp__fabmo__" + t);
        });
    });

    test("full control keeps the shell and still asks", function () {
        var args = aiChat._buildArgs("full", null, "/x/mcp.json");
        expect(args).not.toContain("--tools");
        expect(args[args.indexOf("--permission-mode") + 1]).toBe("manual");
    });

    test("only the no-asking mode skips the questions", function () {
        expect(aiChat._buildArgs("full_noask", null, "/x").join(" ")).toMatch(/bypassPermissions/);
        expect(aiChat._buildArgs("guided", null, "/x").join(" ")).not.toMatch(/bypassPermissions/);
        expect(aiChat._buildArgs("full", null, "/x").join(" ")).not.toMatch(/bypassPermissions/);
    });

    test("a conversation is resumed by its id", function () {
        var args = aiChat._buildArgs("guided", "abc-123", "/x");
        expect(args[args.indexOf("--resume") + 1]).toBe("abc-123");
        expect(aiChat._buildArgs("guided", null, "/x")).not.toContain("--resume");
    });
});

describe("what a tool call is called in the page", function () {
    test("motion is marked as motion", function () {
        expect(aiChat._describe("mcp__fabmo__run_macro", { number: 3 }).moves).toBe(true);
        expect(aiChat._describe("mcp__fabmo__run_code", { code: "M2,1,1" })).toMatchObject({
            moves: true,
            detail: "M2,1,1",
        });
        expect(aiChat._describe("mcp__fabmo__run_next_job", {}).moves).toBe(true);
        expect(aiChat._describe("mcp__fabmo__resume", {}).moves).toBe(true);
        expect(aiChat._describe("mcp__fabmo__get_status", {}).moves).toBeFalsy();
    });

    test("a shell command shows the command", function () {
        expect(aiChat._describe("Bash", { command: "ls /fabmo", description: "List files" })).toEqual({
            title: "List files",
            detail: "ls /fabmo",
        });
    });
});

describe("asking the person", function () {
    test("stop and pause never ask; motion does", function () {
        expect(aiChat._allowedWithoutAsking("mcp__fabmo__stop", {})).toBe(true);
        expect(aiChat._allowedWithoutAsking("mcp__fabmo__pause", {})).toBe(true);
        expect(aiChat._allowedWithoutAsking("mcp__fabmo__run_macro", { number: 3 })).toBe(false);
        expect(aiChat._allowedWithoutAsking("Bash", { command: "ls" })).toBe(false);
    });

    test("a question from the program becomes a card, marked when it moves", function () {
        var seen = collect();
        aiChat._handle({
            type: "control_request",
            request_id: "r1",
            request: {
                subtype: "can_use_tool",
                tool_name: "mcp__fabmo__run_macro",
                input: { number: 3 },
                tool_use_id: "t1",
            },
        });
        seen.stop();
        var ask = seen.filter(function (ev) {
            return ev.t === "ask";
        })[0];
        expect(ask).toMatchObject({ id: "r1", moves: true });
        expect(ask.title).toMatch(/^Run macro 3/);
        expect(aiChat._state.pending.r1).toBeDefined();
        delete aiChat._state.pending.r1;
    });
});

describe("a question with buttons", function () {
    var ask = {
        type: "control_request",
        request_id: "q1",
        request: {
            subtype: "can_use_tool",
            tool_name: "AskUserQuestion",
            input: {
                questions: [
                    {
                        question: "Plate under the bit and clip on?",
                        header: "Z zero",
                        multiSelect: false,
                        options: [{ label: "Plate and clip are on" }, { label: "Skip Z zero" }],
                    },
                ],
            },
        },
    };

    test("is drawn as buttons, not as a may-I card", function () {
        var seen = collect();
        aiChat._handle(ask);
        seen.stop();
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ t: "question", id: "q1" });
        expect(
            seen[0].questions[0].options.map(function (o) {
                return o.label;
            }),
        ).toEqual(["Plate and clip are on", "Skip Z zero"]);
    });

    test("cannot be answered like a may-I card, or with nothing", function () {
        expect(function () {
            aiChat.answer("q1", "allow");
        }).toThrow(/no longer open/);
        expect(function () {
            aiChat.answerQuestion("q1", { "Some other question?": "Yes" });
        }).toThrow(/Nothing was answered/);
        expect(aiChat._state.pending.q1).toBeDefined();
        delete aiChat._state.pending.q1;
    });

    test("is available in every mode", function () {
        ["guided", "full", "full_noask"].forEach(function (mode) {
            expect(aiChat._buildArgs(mode, null, "/x").join(" ")).not.toMatch(/disallowedTools \S*AskUserQuestion/);
        });
        var guided = aiChat._buildArgs("guided", null, "/x");
        expect(guided[guided.indexOf("--tools") + 1].split(",")).toContain("AskUserQuestion");
    });
});

describe("what the program prints", function () {
    test("text, tool calls and their results become events", function () {
        var seen = collect();
        aiChat._handle({
            type: "assistant",
            message: {
                content: [
                    { type: "text", text: "Reading the status." },
                    { type: "tool_use", id: "t9", name: "mcp__fabmo__get_status", input: {} },
                ],
            },
        });
        aiChat._handle({
            type: "user",
            message: {
                content: [{ type: "tool_result", tool_use_id: "t9", content: [{ type: "text", text: "idle" }] }],
            },
        });
        seen.stop();
        expect(
            seen.map(function (ev) {
                return ev.t;
            }),
        ).toEqual(["text", "tool", "tool_result"]);
        expect(seen[2]).toMatchObject({ id: "t9", ok: true, text: "idle" });
    });

    test("the program's own housekeeping is not shown", function () {
        var seen = collect();
        aiChat._handle({
            type: "assistant",
            message: { content: [{ type: "tool_use", id: "t10", name: "ToolSearch", input: {} }] },
        });
        aiChat._handle({
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: "t10", content: "x" }] },
        });
        seen.stop();
        expect(seen).toHaveLength(0);
    });

    test("a helper's chatter is not shown", function () {
        var seen = collect();
        aiChat._handle({
            type: "assistant",
            parent_tool_use_id: "t1",
            message: { content: [{ type: "text", text: "inner" }] },
        });
        seen.stop();
        expect(seen).toHaveLength(0);
    });
});

describe("the machine tools", function () {
    test("every tool has a name, a description and a schema", function () {
        mcp.TOOLS.forEach(function (t) {
            expect(t.name).toMatch(/^[a-z_]+$/);
            expect(t.description.length).toBeGreaterThan(20);
            expect(t.inputSchema.type).toBe("object");
        });
    });

    test("every tool that never asks in guided mode exists", function () {
        var names = mcp.TOOLS.map(function (t) {
            return t.name;
        });
        var args = aiChat._buildArgs("guided", null, "/x");
        args[args.indexOf("--allowedTools") + 1]
            .split(",")
            .filter(function (t) {
                return t.indexOf("mcp__fabmo__") === 0; // the design services are not ours to list
            })
            .forEach(function (t) {
                expect(names).toContain(t.replace("mcp__fabmo__", ""));
            });
    });

    test("tools that move the machine say so", function () {
        ["run_macro", "run_code", "run_next_job", "resume"].forEach(function (name) {
            var tool = mcp.TOOLS.filter(function (t) {
                return t.name === name;
            })[0];
            expect(tool.description).toMatch(/MOVE/);
        });
    });

    test("the short status keeps a message the machine is showing", function () {
        var b = mcp.brief({
            state: "paused",
            posx: 1,
            posy: 2,
            posz: 3,
            unit: "in",
            in1: 1,
            in2: 0,
            info: { message: "Plate?" },
        });
        expect(b.message_on_screen).toBe("Plate?");
        expect(b.inputs_on).toEqual(["in1"]);
        expect(b.position).toMatchObject({ x: 1, y: 2, z: 3 });
    });
});

describe("the design and toolpath services", function () {
    test("are connected in every mode, and are the only outside tools in the default one", function () {
        expect(aiChat.SERVICES.loom).toMatch(/^https:\/\/labs\.shopbottools\.com\//);
        expect(aiChat.SERVICES.toolpaths).toMatch(/^https:\/\/labs\.shopbottools\.com\//);
        expect(aiChat._buildArgs("guided", null, "/x")).toContain("--strict-mcp-config");
        expect(aiChat._buildArgs("full", null, "/x")).not.toContain("--strict-mcp-config");
    });

    test("designing never asks; sending to a machine does", function () {
        var guided = aiChat._buildArgs("guided", null, "/x");
        var free = guided[guided.indexOf("--allowedTools") + 1].split(",");
        expect(free).toContain("mcp__loom__loom_build");
        expect(free).toContain("mcp__toolpaths__shopbot_cut_status");
        expect(free).not.toContain("mcp__toolpaths__shopbot_cut_send");
        expect(aiChat._allowedWithoutAsking("mcp__toolpaths__shopbot_cut_send", { sheets: [1] })).toBe(false);
        expect(aiChat._describe("mcp__toolpaths__shopbot_cut_send", { sheets: [1], machine: "7KQ2-M9FX" }).title).toBe(
            "Send sheet 1 to the job queue of machine 7KQ2-M9FX",
        );
    });

    test("a program is queued from ShopBot's own site without asking, from anywhere else only after a yes", function () {
        var tool = "mcp__fabmo__queue_from_link";
        expect(aiChat._allowedWithoutAsking(tool, { url: "https://labs.shopbottools.com/loom/x/coaster.sbp" })).toBe(
            true,
        );
        expect(aiChat._allowedWithoutAsking(tool, { url: "http://labs.shopbottools.com/loom/x/coaster.sbp" })).toBe(
            false,
        );
        expect(aiChat._allowedWithoutAsking(tool, { url: "https://labs.shopbottools.com.evil.example/x.sbp" })).toBe(
            false,
        );
        expect(aiChat._allowedWithoutAsking(tool, { url: "not a link" })).toBe(false);
        expect(aiChat._describe(tool, { url: "https://example.com/a.sbp" }).title).toBe(
            "Add a cut file to the queue from example.com",
        );
    });

    test("a queued file is named from its link", function () {
        expect(mcp.fileNameFrom('attachment; filename="coaster.sbp"', new URL("https://x/y"))).toBe("coaster.sbp");
        expect(mcp.fileNameFrom(null, new URL("https://x/a/sign%20one.sbp?v=2"))).toBe("sign one.sbp");
    });

    test("a picture from a tool reaches the page; anything else does not", function () {
        var png = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
        expect(aiChat._resultPictures([{ type: "text", text: "VERIFIED" }, png])).toEqual([
            "data:image/png;base64,iVBORw0KGgo=",
        ]);
        var svg = { type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "PHN2Zz4=" } };
        var odd = { type: "image", source: { type: "base64", media_type: "image/png", data: '"><script>' } };
        expect(aiChat._resultPictures([svg, odd])).toEqual([]);
        expect(aiChat._resultPictures("plain text")).toEqual([]);
    });
});

describe("how a run ended", function () {
    var began = Date.parse("2026-12-31T00:23:44.000Z");
    var log = [
        "2026-12-31T00:10:00.000Z info: Quitting the current runtime... [machine]", // an earlier run
        "2026-12-31T00:23:45.000Z info: Starting OpenSBP program {SBPRuntime.proto._run} [sbp]",
        "2026-12-31T00:24:00.000Z warn: Mirror rename failed: ENOENT [config]",
        "2026-12-31T00:24:43.000Z info: Quitting the current runtime... [machine]",
        '2026-12-31T00:24:43.100Z error: {"er":{"fb":101.07,"st":207,"msg":"Kill job - Job killed by ^d"}} [g2]',
    ].join("\n");

    test("a quit since the run began is seen; an older one is not", function () {
        expect(mcp.readEnding(log, began).quit).toBe(true);
        expect(mcp.readEnding(log, Date.parse("2026-12-31T00:30:00.000Z")).quit).toBe(false);
    });

    test("the engine's complaints come along, without the noise of the quit itself", function () {
        var notes = mcp.readEnding(log, began).notes;
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatch(/Mirror rename failed/);
    });

    test("a run that reached its end is not called stopped", function () {
        expect(mcp.readEnding(log.split("\n").slice(1, 3).join("\n"), began).quit).toBe(false);
    });

    test("inputs that are on are named with what they are wired as", function () {
        var b = mcp.brief({ state: "idle", in2: 1, in4: 1, in6: 0 }, { di2type: "x_limit", di4type: "none" });
        expect(b.inputs_on).toEqual(["in2 (x_limit)", "in4"]);
    });

    test("a message on screen is read as plain words", function () {
        expect(mcp.messageOf({ message: "The tool is on an X or Y <b>limit switch</b>." })).toBe(
            "The tool is on an X or Y limit switch .",
        );
        expect(mcp.messageOf(null)).toBeNull();
    });
});

describe("the page's Markdown", function () {
    test("HTML in a message is shown, not run", function () {
        var html = markdown.render('<img src=x onerror="alert(1)"> **bold**');
        expect(html).not.toMatch(/<img/);
        expect(html).toMatch(/<strong>bold<\/strong>/);
    });

    test("only http links become links", function () {
        expect(markdown.render("[x](javascript:alert(1))")).not.toMatch(/<a /);
        expect(markdown.render("[x](https://example.com/a)")).toMatch(/<a href="https:\/\/example.com\/a"/);
    });

    test("code blocks, lists and tables", function () {
        var html = markdown.render("```\nM2,1,1\n```\n\n- a\n- b\n\n| f | s |\n|---|---|\n| 1 | 2 |");
        expect(html).toMatch(/<pre><code>M2,1,1<\/code><\/pre>/);
        expect(html).toMatch(/<ul><li>a<\/li><li>b<\/li><\/ul>/);
        expect(html).toMatch(/<td>2<\/td>/);
    });
});

describe("when the machine itself had a problem", function () {
    test("sending logs to support is asked about every time, even after an always", function () {
        var tool = "mcp__fabmo__send_report_to_support";
        aiChat._state.always[tool] = true;
        expect(aiChat._allowedWithoutAsking(tool, { note: "x" })).toBe(false);
        delete aiChat._state.always[tool];

        var seen = collect();
        aiChat._handle({
            type: "control_request",
            request_id: "s1",
            request: {
                subtype: "can_use_tool",
                tool_name: tool,
                input: { note: "G2 dropped out at 3:42", email: "a@b.c" },
            },
        });
        seen.stop();
        expect(seen[0]).toMatchObject({ t: "ask", once: true });
        expect(seen[0].detail).toMatch(/G2 dropped out at 3:42/);
        expect(seen[0].detail).toMatch(/support@shopbottools\.com/);
        delete aiChat._state.pending.s1;
    });

    test("it is never among the calls that go ahead without asking", function () {
        ["guided", "full"].forEach(function (mode) {
            var args = aiChat._buildArgs(mode, null, "/x");
            expect(args[args.indexOf("--allowedTools") + 1]).not.toMatch(/send_report/);
        });
    });

    test("the tools to look and to report exist, and the report says it leaves the machine", function () {
        var byName = {};
        mcp.TOOLS.forEach(function (t) {
            byName[t.name] = t;
        });
        expect(byName.get_diagnostics).toBeDefined();
        expect(byName.send_report_to_support.description).toMatch(/SENDS DATA OFF THE MACHINE/);
        expect(byName.send_report_to_support.inputSchema.required).toEqual(["note"]);
    });
});

describe("looking through the camera", function () {
    var http = require("http");
    var JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7), Buffer.from([0xff, 0xd9])]);
    var OLD = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 1), Buffer.from([0xff, 0xd9])]);

    function part(frame) {
        return Buffer.concat([
            Buffer.from("--frame\r\nContent-type: image/jpeg\r\nContent-length: " + frame.length + "\r\n\r\n"),
            frame,
        ]);
    }

    test("a whole picture is taken out of the stream, and only a whole one", function () {
        var stream = Buffer.concat([part(OLD), part(JPEG)]);
        expect(mcp.frameFrom(stream.subarray(0, 120))).toBeNull();
        var first = mcp.frameFrom(stream);
        expect(first.frame.equals(OLD)).toBe(true);
        expect(mcp.frameFrom(first.rest).frame.equals(JPEG)).toBe(true);
        expect(mcp.frameFrom(Buffer.from("no picture here"))).toBeNull();
    });

    test("the picture taken is a fresh one, and the stream is closed after it", function () {
        var closed = false;
        var server = http.createServer(function (req, res) {
            res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace;boundary=frame" });
            res.write(part(OLD));
            var timer = setInterval(function () {
                res.write(part(JPEG));
            }, 20);
            req.on("close", function () {
                closed = true;
                clearInterval(timer);
            });
        });
        return new Promise(function (resolve) {
            server.listen(0, "127.0.0.1", resolve);
        })
            .then(function () {
                return mcp.takePicture(server.address().port, 3000);
            })
            .then(function (picture) {
                expect(picture.equals(JPEG)).toBe(true);
                return new Promise(function (resolve) {
                    setTimeout(resolve, 100);
                });
            })
            .then(function () {
                expect(closed).toBe(true);
            })
            .finally(function () {
                server.closeAllConnections();
                server.close();
            });
    });

    test("no camera is said plainly, not waited on for ever", function () {
        var server = http.createServer(function (req, res) {
            res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace;boundary=frame" });
            res.write("--frame\r\n"); // a service with no camera: it never sends a picture
        });
        return new Promise(function (resolve) {
            server.listen(0, "127.0.0.1", resolve);
        })
            .then(function () {
                return mcp.takePicture(server.address().port, 300);
            })
            .then(
                function () {
                    throw new Error("a picture came from nowhere");
                },
                function (err) {
                    expect(err.name).toBe("AbortError");
                },
            )
            .finally(function () {
                server.closeAllConnections();
                server.close();
            });
    });

    test("the person is asked before a picture is taken", function () {
        var tool = "mcp__fabmo__look_through_camera";
        expect(aiChat._allowedWithoutAsking(tool, {})).toBe(false);
        expect(aiChat._buildArgs("guided", null, "/x").join(" ")).not.toMatch(/look_through_camera/);
        expect(aiChat._describe(tool, {}).detail).toMatch(/sent to your AI service/);
    });
});
