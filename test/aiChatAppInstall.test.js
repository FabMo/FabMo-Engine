/*
 * Installing a Loom design as a dashboard app (ai_chat.js appInstall), with
 * the dashboard's app module stood in. The stand-in has only what the real
 * module (dashboard/index.js) offers: no notifyChange of its own - calling
 * one there once took the engine down right after a good install.
 */
process.env.FABMO_AI_USER = "no-such-user-for-tests";
process.env.FABMO_AI_WORKSPACE = require("path").join(require("os").tmpdir(), "fabmo-ai-test-install-" + process.pid);

var fs = require("fs");

var mockDashboard = { installed: [], deleted: [], index: {}, announced: 0 };
jest.mock("../dashboard", function () {
    return {
        getAppIndex: function () {
            return mockDashboard.index;
        },
        deleteApp: function (id, cb) {
            mockDashboard.deleted.push(id);
            cb(null);
        },
        installAppArchive: function (file, name, cb) {
            mockDashboard.installed.push({ name: name, bytes: require("fs").statSync(file).size });
            require("fs").unlinkSync(file);
            cb(null, {});
        },
        appManager: {
            notifyChange: function () {
                mockDashboard.announced++;
            },
        },
    };
});

var aiChat = require("../ai_chat");

function install(app) {
    return new Promise(function (resolve) {
        aiChat.appInstall(app, function (err, result) {
            resolve({ err: err, result: result });
        });
    });
}
var DESIGN = "ld_LrxcLampxSvwuC5HnYi5Ag";

afterAll(function () {
    fs.rmSync(process.env.FABMO_AI_WORKSPACE, { recursive: true, force: true });
});

test("a design is packaged, installed and announced, and the engine carries on", function () {
    return install({ design: DESIGN, name: "Hole array" }).then(function (r) {
        var err = r.err;
        var result = r.result;
        expect(err).toBeFalsy();
        expect(result.id).toBe("loom-LrxcLampxSvwuC5HnYi5Ag");
        expect(mockDashboard.installed.length).toBe(1);
        expect(mockDashboard.installed[0].name).toBe("loom-LrxcLampxSvwuC5HnYi5Ag.fma");
        expect(mockDashboard.installed[0].bytes).toBeGreaterThan(1000);
        expect(mockDashboard.announced).toBe(1);
    });
});

test("installing a design again replaces its app", function () {
    mockDashboard.index["loom-LrxcLampxSvwuC5HnYi5Ag"] = {};
    return install({ design: DESIGN, name: "Hole array" }).then(function (r) {
        var err = r.err;
        expect(err).toBeFalsy();
        expect(mockDashboard.deleted).toEqual(["loom-LrxcLampxSvwuC5HnYi5Ag"]);
        expect(mockDashboard.installed.length).toBe(2);
    });
});

test("something that is not a Loom design is refused", function () {
    return install({ design: "../../etc", name: "x" }).then(function (r) {
        var err = r.err;
        expect(err).toBeTruthy();
        expect(mockDashboard.installed.length).toBe(2);
    });
});
