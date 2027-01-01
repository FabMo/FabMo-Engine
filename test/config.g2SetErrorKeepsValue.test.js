/*
 * G2Config.update stores whatever the controller returns for each key.
 *
 * When the controller did not answer (timeout: the driver sends nothing while
 * it is paused) the result was null, and when it rejected the value the
 * result was undefined. Both were stored and saved: null is later sent as a
 * query instead of a value, and undefined drops the key from g2.json.
 * Field machine, 12/3/2026: a change to di2po made during a hold was saved
 * as null.
 */
"use strict";

const { G2Config } = require("../config/g2_config");

function makeConfig(cache, setImpl) {
    const cfg = new G2Config();
    cfg._cache = Object.assign({}, cache);
    cfg.driver = { set: setImpl };
    cfg.saved = 0;
    cfg.save = function (cb) {
        cfg.saved += 1;
        cb(null);
    };
    return cfg;
}

describe("G2Config.update when the controller does not confirm a value", () => {
    test("a confirmed value is stored as the controller reports it", (done) => {
        const cfg = makeConfig({ di2po: 0 }, (key, value, cb) => cb(null, value));
        cfg.update({ di2po: 1 }, (err, result) => {
            expect(err).toBeFalsy();
            expect(result).toEqual({ di2po: 1 });
            expect(cfg._cache.di2po).toBe(1);
            done();
        });
    });

    test("a timeout during a hold keeps the requested value instead of null", (done) => {
        const cfg = makeConfig({ di2po: 0 }, (key, value, cb) => cb(new Error("Timeout"), null));
        cfg.driver.pause_flag = true; // holding: the command is still queued
        cfg.update({ di2po: 1 }, (err, result) => {
            expect(err).toBeFalsy();
            expect(result).toEqual({ di2po: 1 });
            expect(cfg._cache.di2po).toBe(1);
            expect(cfg.saved).toBe(1);
            done();
        });
    });

    test("a rejected value keeps the previous value instead of dropping the key", (done) => {
        const cfg = makeConfig({ xfr: 300 }, (key, value, cb) => cb(new Error("Input value range error")));
        cfg.update({ xfr: -5 }, (err, result) => {
            expect(err).toBeFalsy();
            expect(result).toEqual({ xfr: 300 });
            expect(cfg._cache.xfr).toBe(300);
            expect(JSON.parse(JSON.stringify(cfg._cache))).toHaveProperty("xfr", 300);
            done();
        });
    });

    test("a rejected value with nothing stored before keeps the requested value", (done) => {
        const cfg = makeConfig({}, (key, value, cb) => cb(new Error("Unrecognized name")));
        cfg.update({ newkey: 7 }, (err, result) => {
            expect(err).toBeFalsy();
            expect(result).toEqual({ newkey: 7 });
            done();
        });
    });

    test("other keys in the same update are not affected", (done) => {
        const cfg = makeConfig({ a: 1, b: 2 }, (key, value, cb) =>
            key === "a" ? cb(new Error("Timeout"), null) : cb(null, value)
        );
        cfg.driver.pause_flag = true;
        cfg.update({ a: 10, b: 20 }, (err, result) => {
            expect(result).toEqual({ a: 10, b: 20 });
            done();
        });
    });

    test("a timeout with the controller not holding keeps the previous value", (done) => {
        // Disconnected or not answering: the command will never arrive.
        const cfg = makeConfig({ "1su": 2482.81713 }, (key, value, cb) => cb(new Error("Timeout"), null));
        cfg.update({ "1su": 9999 }, (err, result) => {
            expect(err).toBeFalsy();
            expect(result).toEqual({ "1su": 2482.81713 });
            expect(cfg._cache["1su"]).toBe(2482.81713);
            done();
        });
    });
});

// Startup with a controller that refuses every write (G2 in alarm answers
// status 204). init() loads the default profile's file and then the user's;
// the user's values must survive, not be replaced by the defaults.
describe("G2Config load when the controller rejects the values", () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const config = require("../config");
    const DEFAULTS = { "1po": 0, "1su": 4000, di2po: 1 };
    const USER = { "1po": 1, "1su": 2482.81713, di2po: 0 };
    let dir, userFile, cfg, savedEngine;

    beforeEach(() => {
        savedEngine = config.engine;
        config.engine = { get: () => "default" };
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "g2cfg-"));
        const defaultFile = path.join(dir, "default.json");
        // Not named g2.json: a save mirrors to /opt/fabmo_backup/config/<basename>
        userFile = path.join(dir, "g2-test-user.json");
        fs.writeFileSync(defaultFile, JSON.stringify(DEFAULTS));
        fs.writeFileSync(userFile, JSON.stringify(USER));
        cfg = new G2Config();
        cfg.getDefaultConfigFile = () => defaultFile;
        cfg.getProfileConfigFile = () => defaultFile;
        cfg.getConfigFile = () => userFile;
    });
    afterEach(() => {
        config.engine = savedEngine;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("the user's file is not replaced by the default profile", (done) => {
        const rejecting = { set: (key, value, cb) => setImmediate(() => cb(new Error("Command rejected by alarm"))) };
        cfg.init(rejecting, (err) => {
            expect(err).toBeFalsy();
            expect(JSON.parse(fs.readFileSync(userFile, "utf8"))).toEqual(USER);
            expect(cfg.get("1po")).toBe(1);
            expect(cfg.get("1su")).toBe(2482.81713);
            expect(cfg._loadingFile).toBe(0);
            done();
        });
    });
});
