/*
 * support_inbox.js — uploading the diagnostic zip to the support inbox.
 */
var http = require("http");
var inbox = require("../support_inbox");

function listen(handler) {
    return new Promise(function (resolve) {
        var server = http.createServer(handler);
        server.listen(0, "127.0.0.1", function () {
            resolve(server);
        });
    });
}

describe("support_inbox", function () {
    test("builds the upload address, dropping empty fields and control characters", function () {
        var target = inbox.uploadUrl("http://127.0.0.1:9/base/", {
            machine: "Shop Tool",
            engine_id: "1b55",
            name: "Pat\u0007 Lee",
            email: "",
            note: "It stopped\nmid-cut",
            filename: "a.zip",
        });
        var parsed = new URL(target);
        expect(parsed.pathname).toBe("/base/v1/diagnostics");
        expect(parsed.searchParams.get("machine")).toBe("Shop Tool");
        expect(parsed.searchParams.get("name")).toBe("Pat  Lee");
        expect(parsed.searchParams.get("note")).toBe("It stopped\nmid-cut");
        expect(parsed.searchParams.has("email")).toBe(false);
        expect(inbox.uploadUrl(undefined, {})).toBe(inbox.DEFAULT_URL + "/v1/diagnostics");
    });

    test("uploads the zip and reports success", async function () {
        var got = null;
        var server = await listen(function (req, res) {
            var chunks = [];
            req.on("data", function (c) {
                chunks.push(c);
            });
            req.on("end", function () {
                got = { url: req.url, type: req.headers["content-type"], body: Buffer.concat(chunks) };
                res.end(JSON.stringify({ status: "success" }));
            });
        });
        try {
            var target = inbox.uploadUrl("http://127.0.0.1:" + server.address().port, { machine: "T" });
            var err = await new Promise(function (resolve) {
                inbox.upload(target, Buffer.from("PK\u0003\u0004zip"), resolve);
            });
            expect(err).toBe(null);
            expect(got.url).toBe("/v1/diagnostics?machine=T");
            expect(got.type).toBe("application/zip");
            expect(got.body.toString()).toBe("PK\u0003\u0004zip");
        } finally {
            server.close();
        }
    });

    test("a refusal or an unreachable inbox comes back as an error", async function () {
        var server = await listen(function (req, res) {
            req.resume();
            res.statusCode = 503;
            res.end(JSON.stringify({ status: "error", message: "mail is not set up on this service" }));
        });
        var port = server.address().port;
        try {
            var refused = await new Promise(function (resolve) {
                inbox.upload("http://127.0.0.1:" + port + "/v1/diagnostics", Buffer.from("x"), resolve);
            });
            expect(refused.message).toBe("mail is not set up on this service");
        } finally {
            server.close();
        }
        var unreachable = await new Promise(function (resolve) {
            inbox.upload("http://127.0.0.1:" + port + "/v1/diagnostics", Buffer.from("x"), resolve);
        });
        // (not toBeInstanceOf: the error comes from Node's own realm, outside jest's)
        expect(unreachable && unreachable.code).toBe("ECONNREFUSED");
    });
});
