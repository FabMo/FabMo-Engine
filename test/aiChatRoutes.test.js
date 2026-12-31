/*
 * Who may use the AI chat routes (routes/ai_chat.js), and that the event
 * stream replays what was missed. Requests are stand-ins; no server, no
 * assistant.
 */
process.env.FABMO_AI_USER = "no-such-user-for-tests";

var aiChat = require("../ai_chat");
var routes = {};
require("../routes/ai_chat")({
    get: function (path, fn) {
        routes["GET " + path] = fn;
    },
    post: function (path, fn) {
        routes["POST " + path] = fn;
    },
});

function request(opts) {
    opts = opts || {};
    var handlers = {};
    return {
        url: opts.url || "/ai/say",
        user: opts.user,
        headers: Object.assign({ host: "192.168.1.50" }, opts.headers || {}),
        connection: { remoteAddress: opts.from || "192.168.1.20" },
        socket: { setTimeout: function () {} },
        query: opts.query || {},
        body: opts.body || {},
        on: function (name, fn) {
            handlers[name] = fn;
        },
        fire: function (name) {
            if (handlers[name]) {
                handlers[name]();
            }
        },
    };
}

function response() {
    var res = {
        sent: null,
        written: [],
        headers: null,
        gzipHandled: false,
        json: function (body) {
            res.sent = body;
        },
        handledGzip: function () {
            res.gzipHandled = true;
        },
        removeHeader: function () {},
        writeHead: function (code, headers) {
            res.headers = headers;
        },
        write: function (chunk) {
            res.written.push(chunk);
        },
        on: function () {},
    };
    return res;
}

var admin = { username: "admin", isAdmin: true };
var operator = { username: "op", role: "operator" };

describe("who may talk to the assistant", function () {
    function refusal(opts) {
        var res = response();
        routes["POST /ai/say"](
            request(Object.assign({ body: { text: "home the machine" } }, opts)),
            res,
            function () {},
        );
        return res.sent;
    }

    test("nobody who is not signed in", function () {
        expect(refusal({})).toMatchObject({ status: "error", message: expect.stringMatching(/Sign in/) });
    });

    test("not an operator account", function () {
        expect(refusal({ user: operator })).toMatchObject({
            status: "error",
            message: expect.stringMatching(/Operator/),
        });
    });

    test("not a technician on the support tunnel, signed in or not", function () {
        expect(refusal({ user: admin, from: "100.101.102.103" })).toMatchObject({
            status: "error",
            message: expect.stringMatching(/own network/),
        });
    });

    test("not a page on another site", function () {
        expect(refusal({ user: admin, headers: { origin: "http://evil.example" } })).toMatchObject({
            status: "error",
            message: expect.stringMatching(/own pages/),
        });
    });

    test("every route is held to the same rule", function () {
        Object.keys(routes).forEach(function (key) {
            var res = response();
            routes[key](request({ url: key.split(" ")[1] }), res, function () {});
            expect(res.sent).toMatchObject({ status: "error" });
            expect(res.written).toHaveLength(0);
        });
    });

    test("a signed-in admin gets through to the assistant itself", function () {
        // Nothing to send is the assistant's own answer, not a refusal at the door.
        var res = response();
        routes["POST /ai/say"](request({ user: admin, body: { text: "  " } }), res, function () {});
        expect(res.sent).toEqual({ status: "error", message: "Nothing to send." });
    });
});

describe("the event stream", function () {
    test("is not gzipped, replays what was missed, then follows along", function () {
        aiChat._handle({ type: "assistant", message: { content: [{ type: "text", text: "first" }] } });
        var before = aiChat.snapshot().last_seq;
        aiChat._handle({ type: "assistant", message: { content: [{ type: "text", text: "second" }] } });

        var req = request({ url: "/ai/events", user: admin, query: { after: String(before) } });
        var res = response();
        routes["GET /ai/events"](req, res, function () {});

        expect(res.gzipHandled).toBe(true);
        expect(res.headers["Content-Type"]).toBe("text/event-stream");
        var events = res.written.map(function (chunk) {
            return JSON.parse(chunk.replace(/^data: /, ""));
        });
        expect(
            events.map(function (ev) {
                return ev.t;
            }),
        ).toEqual(["state", "text", "caught_up"]);
        expect(events[1].text).toBe("second");

        aiChat._handle({ type: "assistant", message: { content: [{ type: "text", text: "third" }] } });
        expect(JSON.parse(res.written[res.written.length - 1].replace(/^data: /, "")).text).toBe("third");

        // A page that goes away stops being written to.
        var count = res.written.length;
        req.fire("close");
        aiChat._handle({ type: "assistant", message: { content: [{ type: "text", text: "fourth" }] } });
        expect(res.written).toHaveLength(count);
    });
});

describe("installing and signing in", function () {
    test("are held to the same rule as the rest", function () {
        ["POST /ai/install", "POST /ai/login", "POST /ai/login/code", "POST /ai/login/cancel"].forEach(function (key) {
            var res = response();
            routes[key](request({ url: key.split(" ")[1], body: { code: "x" } }), res, function () {});
            expect(res.sent).toMatchObject({ status: "error", message: expect.stringMatching(/Sign in/) });
        });
    });

    test("a code with no sign-in under way is turned away", function () {
        return new Promise(function (resolve) {
            var res = response();
            routes["POST /ai/login/code"](request({ user: admin, body: { code: "abc#def" } }), res, function () {
                expect(res.sent).toMatchObject({ status: "error", message: expect.stringMatching(/again/) });
                resolve();
            });
        });
    });
});
