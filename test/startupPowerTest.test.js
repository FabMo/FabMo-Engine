/*
 * scripts/startup-power-test/fabmo-startup-test: the report and the per-boot
 * mode choice. The tool is Python (it has to run very early in boot, before
 * Node would be up); this drives it in a scratch folder. Skipped where
 * python3 is not installed.
 */
var fs = require("fs");
var os = require("os");
var path = require("path");
var spawnSync = require("child_process").spawnSync;

var TOOL = path.join(__dirname, "..", "scripts", "startup-power-test", "fabmo-startup-test");
var havePython = spawnSync("python3", ["--version"]).status === 0;
var maybe = havePython ? test : test.skip;

function scratch() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "startup-test-"));
}

function tool(root, args, extraEnv) {
    var env = Object.assign({}, process.env, { FABMO_STARTUP_TEST_ROOT: root, PYTHONDONTWRITEBYTECODE: "1" }, extraEnv || {});
    var result = spawnSync("python3", [TOOL].concat(args), { env: env, encoding: "utf8" });
    return result.stdout + result.stderr;
}

function bootLines(id, n, mode, rsts, lastUp, survived) {
    var lines = [id + " BOOT n=" + n + " mode=" + mode + " rsts=" + rsts + " up=1.90"];
    for (var up = 2.0; up <= lastUp; up += 0.6) {
        lines.push(id + " up=" + up.toFixed(2) + " thr=0x0 nm=active wlan0=" + (up > 9.5 ? "up" : "down") + " eng=active g2=1");
    }
    if (survived) {
        lines.push(id + " SURVIVED up=60.2");
    }
    return lines;
}

describe("startup power test tool", function () {
    maybe("the report counts boots per mode and shows where the dead ones stopped", function () {
        var root = scratch();
        var dir = path.join(root, "var", "log", "fabmo-startup-test");
        fs.mkdirSync(dir, { recursive: true });
        var lines = []
            .concat(bootLines("aaaa1111", 1, "overlap", "1000", 10.1, false))
            .concat(bootLines("bbbb2222", 2, "wait", "1000", 70, true))
            .concat(bootLines("cccc3333", 3, "overlap", "1000", 9.8, false))
            .concat(bootLines("dddd4444", 4, "wait", "1000", 70, true))
            .concat(bootLines("eeee5555", 5, "overlap", "1020", 70, true));
        // a power cut leaves a run of zero bytes at the end of the file
        fs.writeFileSync(path.join(dir, "trap.log"), lines.join("\n") + "\n\u0000\u0000\u0000\n");
        var out = tool(root, ["report"]);
        expect(out).toMatch(/Boots recorded: 5/);
        expect(out).toMatch(/overlap\s+3\s+1\s+2/);
        expect(out).toMatch(/wait\s+2\s+2\s+0/);
        expect(out).toMatch(/boot 1 {2}mode=overlap .* last heartbeat up=9\.80 .*wlan0=up/);
        expect(out).toMatch(/rsts 1000\): 4 of 5/);
    });

    maybe("alternate mode switches every boot, and the engine is held only once per boot", function () {
        var root = scratch();
        fs.mkdirSync(path.join(root, "var", "lib", "fabmo-startup-test"), { recursive: true });
        fs.writeFileSync(path.join(root, "var", "lib", "fabmo-startup-test", "mode"), "alternate\n");
        var seen = [];
        for (var i = 0; i < 4; i++) {
            fs.rmSync(path.join(root, "run"), { recursive: true, force: true });
            tool(root, ["choose"]);
            seen.push(fs.readFileSync(path.join(root, "run", "fabmo-startup-test.mode"), "utf8").trim());
        }
        expect(seen).toEqual(["wait 1", "overlap 2", "wait 3", "overlap 4"]);

        // delay mode: the first engine start of a boot waits, a restart does not
        fs.writeFileSync(path.join(root, "run", "fabmo-startup-test.mode"), "delay:1 9\n");
        var t0 = Date.now();
        tool(root, ["pre"]);
        var first = Date.now() - t0;
        t0 = Date.now();
        tool(root, ["pre"]);
        var second = Date.now() - t0;
        expect(first).toBeGreaterThanOrEqual(1000);
        expect(second).toBeLessThan(900);
    });

    maybe("an unknown mode is refused", function () {
        var out = tool(scratch(), ["mode", "sideways"]);
        expect(out).toMatch(/run this with sudo|mode must be/);
    });
});
