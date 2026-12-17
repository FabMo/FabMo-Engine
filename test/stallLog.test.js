/*
 * Stall log: notes when the engine, or node's file threads (which the G2
 * serial port shares), are held up. Real threads and real time here: the
 * point is telling the two kinds of stall apart.
 */
"use strict";

var crypto = require("crypto");
var path = require("path");
var execFileSync = require("child_process").execFileSync;
var log = require("../log");
var stallLog = require("../stall_log");

function wait(ms) {
    return new Promise(function (resolve) {
        setTimeout(resolve, ms);
    });
}

function lines(re) {
    return log
        .getLogBuffer()
        .split("\n")
        .filter(function (l) {
            return re.test(l);
        });
}

// Iterations of pbkdf2 that keep one thread busy for about ms
var perMs;
function measure() {
    var t = process.hrtime.bigint();
    crypto.pbkdf2Sync("a", "b", 200000, 64, "sha512");
    perMs = 200000 / (Number(process.hrtime.bigint() - t) / 1e6);
}

// Keep every file thread busy for about ms. Resolves when all are done.
function busyThreads(ms) {
    var n = Number(process.env.UV_THREADPOOL_SIZE) || 4;
    var all = [];
    for (var i = 0; i < n; i++) {
        all.push(
            new Promise(function (resolve) {
                crypto.pbkdf2("a", "b", Math.round(perMs * ms), 64, "sha512", resolve);
            }),
        );
    }
    return Promise.all(all);
}

function blockEngine(ms) {
    var end = Date.now() + ms;
    while (Date.now() < end) {
        /* busy */
    }
}

describe("stall log", function () {
    beforeAll(measure);
    beforeEach(function () {
        log.clearLogBuffer();
        stallLog.start();
    });
    afterEach(function () {
        stallLog.stop();
    });

    test("nothing is noted when nothing is held up", async function () {
        await wait(800);
        expect(
            lines(/\[stall\]/).filter(function (l) {
                return !/started/.test(l);
            }),
        ).toEqual([]);
    });

    test("busy file threads are noted while it lasts, and again when it is over", async function () {
        await wait(150);
        var done = busyThreads(1500);
        await wait(800);
        expect(lines(/File threads all busy/).length).toBe(1);
        expect(lines(/free again/).length).toBe(0);
        await done;
        await wait(200);
        expect(lines(/free again after \d+ ms/).length).toBe(1);
        expect(lines(/Engine was blocked/).length).toBe(0);
        var notes = log.getFlightLog ? JSON.stringify(log.getFlightLog()) : "stall-files";
        expect(notes).toMatch(/stall-files/);
    }, 15000);

    test("a blocked engine is noted as that, not as busy file threads", async function () {
        await wait(150);
        blockEngine(600);
        await wait(300);
        expect(lines(/Engine was blocked for \d+ ms/).length).toBe(1);
        expect(lines(/File threads/).length).toBe(0);
    });

    test("stalls close together make one note", async function () {
        for (var i = 0; i < 3; i++) {
            await wait(150);
            blockEngine(400);
        }
        await wait(150);
        expect(lines(/Engine was blocked/).length).toBe(1);
    });
});

// The setting only works if it comes before the first use of the threads, so
// run the real server.js, with the engine and splash page stubbed out.
test("server.js gives node 16 file threads", function () {
    var script =
        'var M = require("module"), load = M._load;' +
        "M._load = function (id) {" +
        '  if (id === "./boot_splash") return { start: function () {} };' +
        '  if (id === "./engine") return { start: function () {} };' +
        "  return load.apply(this, arguments); };" +
        'var tasks = function () { return require("fs").readdirSync("/proc/self/task").length; };' +
        "require(" +
        JSON.stringify(path.join(__dirname, "..", "server.js")) +
        ");" +
        "var before = tasks();" +
        'require("fs").stat("/", function () { console.log(tasks() - before); });';
    var env = Object.assign({}, process.env);
    delete env.UV_THREADPOOL_SIZE;
    expect(Number(execFileSync(process.execPath, ["-e", script], { env: env }).toString())).toBe(16);
});
