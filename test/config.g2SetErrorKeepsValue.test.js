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

    test("a timeout keeps the requested value instead of null", (done) => {
        const cfg = makeConfig({ di2po: 0 }, (key, value, cb) => cb(new Error("Timeout"), null));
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
        cfg.update({ a: 10, b: 20 }, (err, result) => {
            expect(result).toEqual({ a: 10, b: 20 });
            done();
        });
    });
});
