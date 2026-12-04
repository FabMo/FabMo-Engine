/*
 * An empty g2.json ("{}") is valid JSON, so it used to load without complaint:
 * the machine then ran on the default profile's motor settings (reversed
 * motors, wrong steps per unit) with no recovery attempted. It is what a
 * startup with the controller in alarm left behind (bench, 12/3/2026). An
 * empty G2 config is now a failed load, which sends it down the recovery chain.
 */
"use strict";

jest.mock("../config/recovery_log", () => ({
    record: jest.fn(),
    saveCorruptCopy: jest.fn((file, cb) => cb(null)),
}));
jest.mock("../snapshots", () => ({ getDefault: () => null }));

const fs = require("fs");
const os = require("os");
const path = require("path");

const recoveryLog = require("../config/recovery_log");
const config = require("../config");
const { G2Config } = require("../config/g2_config");
const profileDef = require("../config/profile_definition");

describe("G2Config.validateLoadedData", () => {
    const cfg = new G2Config();
    test("accepts a file with settings in it", () => {
        expect(cfg.validateLoadedData({ "1po": 0 })).toBeNull();
        expect(cfg.validateLoadedData({ "1po": null, "1su": 4000 })).toBeNull();
    });
    test("rejects a file with no settings", () => {
        expect(cfg.validateLoadedData({})).toMatch(/no settings/);
        expect(cfg.validateLoadedData({ "1po": null, "1su": null })).toMatch(/no settings/);
        expect(cfg.validateLoadedData([])).toBeTruthy();
        expect(cfg.validateLoadedData(null)).toBeTruthy();
    });
});

describe("loading an empty g2 config file", () => {
    const DEFAULTS = { "1po": 0, "1su": 4000 };
    let dir, userFile, cfg, savedEngine, spies;

    beforeEach(() => {
        jest.clearAllMocks();
        savedEngine = config.engine;
        config.engine = { get: () => "default" };
        // Keep the host's own profile definition out of it
        spies = [
            jest.spyOn(profileDef, "read").mockReturnValue(null),
            jest.spyOn(profileDef, "isChangeInProgress").mockReturnValue(false),
            jest.spyOn(profileDef, "hasAutoProfileDefinition").mockReturnValue(false),
        ];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "g2cfg-"));
        const defaultFile = path.join(dir, "default.json");
        // A name no recovery tier will find on a real tool
        userFile = path.join(dir, "g2-test-empty-" + process.pid + ".json");
        fs.writeFileSync(defaultFile, JSON.stringify(DEFAULTS));
        cfg = new G2Config();
        cfg.getDefaultConfigFile = () => defaultFile;
        cfg.getProfileConfigFile = () => defaultFile;
        cfg.getConfigFile = () => userFile;
    });
    afterEach(() => {
        config.engine = savedEngine;
        spies.forEach((s) => s.mockRestore());
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const driver = { set: (key, value, cb) => setImmediate(() => cb(null, value)) };

    test("an empty file goes to the recovery chain instead of loading", (done) => {
        fs.writeFileSync(userFile, "{}");
        cfg.init(driver, () => {
            expect(recoveryLog.saveCorruptCopy).toHaveBeenCalledWith(userFile, expect.any(Function));
            expect(recoveryLog.record).toHaveBeenCalledTimes(1);
            expect(recoveryLog.record.mock.calls[0][0].error).toMatch(/no settings/);
            done();
        });
    });

    test("a file with settings loads directly, with no recovery", (done) => {
        fs.writeFileSync(userFile, JSON.stringify({ "1po": 1, "1su": 2482.81713 }));
        cfg.init(driver, (err) => {
            expect(err).toBeFalsy();
            expect(recoveryLog.record).not.toHaveBeenCalled();
            expect(cfg.get("1po")).toBe(1);
            done();
        });
    });
});
