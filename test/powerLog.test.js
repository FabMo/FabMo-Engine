/*
 * Power-event log: Pi under-voltage dips and engine starts, written to a file
 * that survives a reboot (the throttle flags in the system snapshot do not).
 */
"use strict";

var fs = require("fs");
var os = require("os");
var path = require("path");
var powerLog = require("../power_log");

var tmp;

function events() {
    return powerLog.recent().map((e) => e.event);
}

// appendEvent runs after an async vcgencmd attempt; give it a moment.
function settle() {
    return new Promise((resolve) => setTimeout(resolve, 300));
}

beforeEach(() => {
    powerLog._reset();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "powerlog-"));
});

afterEach(() => {
    powerLog._reset();
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe("finding the under-voltage sensor", () => {
    test("picks the hwmon device named rpi_volt", () => {
        fs.mkdirSync(path.join(tmp, "hwmon0"));
        fs.writeFileSync(path.join(tmp, "hwmon0", "name"), "cpu_thermal\n");
        fs.mkdirSync(path.join(tmp, "hwmon1"));
        fs.writeFileSync(path.join(tmp, "hwmon1", "name"), "rpi_volt\n");
        fs.writeFileSync(path.join(tmp, "hwmon1", "in0_lcrit_alarm"), "0\n");
        expect(powerLog._findAlarmFile(tmp)).toBe(path.join(tmp, "hwmon1", "in0_lcrit_alarm"));
    });

    test("returns null when there is none", () => {
        expect(powerLog._findAlarmFile(tmp)).toBeNull();
        expect(powerLog._findAlarmFile(path.join(tmp, "missing"))).toBeNull();
    });
});

describe("under-voltage events", () => {
    beforeEach(() => {
        powerLog.start({ logDir: tmp, hwmonRoot: path.join(tmp, "none"), noStartLine: true });
    });

    test("a steady good supply logs nothing", async () => {
        powerLog._handleSample("0\n", 1000);
        powerLog._handleSample("0\n", 3000);
        await settle();
        expect(events()).toEqual([]);
    });

    test("the alarm coming on is logged once, not on every sample", async () => {
        powerLog._handleSample("0\n", 1000);
        powerLog._handleSample("1\n", 100000);
        powerLog._handleSample("1\n", 102000);
        powerLog._handleSample("0\n", 104000);
        await settle();
        expect(events()).toEqual(["undervoltage"]);
        var e = powerLog.recent()[0];
        expect(typeof e.uptime_s).toBe("number");
        expect(e).toHaveProperty("boot_id");
        expect(e).toHaveProperty("throttled");
    });

    test("an alarm already on at the first sample is logged", async () => {
        powerLog._handleSample("1\n", 100000);
        await settle();
        expect(events()).toEqual(["undervoltage"]);
    });

    test("a flapping supply is rate-limited and the skipped dips are counted", async () => {
        var t = 100000;
        powerLog._handleSample("0\n", t);
        powerLog._handleSample("1\n", (t += 2000)); // written
        powerLog._handleSample("0\n", (t += 2000));
        powerLog._handleSample("1\n", (t += 2000)); // inside the gap: counted
        powerLog._handleSample("0\n", (t += 2000));
        powerLog._handleSample("1\n", (t += 2000)); // inside the gap: counted
        powerLog._handleSample("0\n", (t += 2000));
        powerLog._handleSample("1\n", (t += 20000)); // written, carries the count
        await settle();
        expect(events()).toEqual(["undervoltage", "undervoltage"]);
        expect(powerLog.recent()[1].more_since_last).toBe(2);
        expect(powerLog.summary()).toMatch(/dips seen since engine start: 4/);
    });

    test("events reach the file as one JSON object per line", async () => {
        powerLog._handleSample("0\n", 1000);
        powerLog._handleSample("1\n", 100000);
        await settle();
        var lines = fs.readFileSync(path.join(tmp, "power-events.log"), "utf8").trim().split("\n");
        expect(lines.length).toBe(1);
        expect(JSON.parse(lines[0]).event).toBe("undervoltage");
    });
});

describe("engine start", () => {
    test("writes an engine_start line and samples a real sensor file", async () => {
        var hw = path.join(tmp, "hw");
        fs.mkdirSync(path.join(hw, "hwmon1"), { recursive: true });
        fs.writeFileSync(path.join(hw, "hwmon1", "name"), "rpi_volt\n");
        var alarm = path.join(hw, "hwmon1", "in0_lcrit_alarm");
        fs.writeFileSync(alarm, "0\n");
        powerLog.start({ logDir: tmp, hwmonRoot: hw, sampleMs: 40 });
        await settle();
        expect(events()).toEqual(["engine_start"]);
        fs.writeFileSync(alarm, "1\n");
        await settle();
        await settle();
        expect(events()).toEqual(["engine_start", "undervoltage"]);
        expect(powerLog.summary()).toMatch(/watching /);
    });
});
