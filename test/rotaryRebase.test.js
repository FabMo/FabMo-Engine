/*
 * Keeping a rotary axis's machine position within one turn.
 *
 * G2 holds positions and step counts as 32-bit floats. An unhomed rotary axis
 * accumulated its winding in machine position for ever (it is saved and
 * restored across restarts); a user at 266.666 steps/degree reached about
 * -131,600 degrees, where a float resolves only 1/64 degree (~4 steps): motion
 * went rough and small Keypad moves rounded away to nothing. The engine now
 * takes whole turns out of the machine position when the axis is zeroed/set
 * and when the saved position is restored, shifting g55 to match, and warns
 * when a single run winds past the exact-step range.
 */
"use strict";

var u = require("../util");

describe("rotaryRebase", () => {
    test("within one turn: nothing to do", () => {
        [0, 87, -265.9, 359.99999, -359.99999].forEach((v) => {
            expect(u.rotaryRebase(v)).toBeNull();
        });
    });

    test("not a number: nothing to do", () => {
        [undefined, null, NaN, "abc", Infinity].forEach((v) => {
            expect(u.rotaryRebase(v)).toBeNull();
        });
    });

    test("keeps the sign, like the MOD workaround given to the user", () => {
        expect(u.rotaryRebase(-7465.9)).toEqual({ position: -265.9, shift: -7200 });
        expect(u.rotaryRebase(7465.9)).toEqual({ position: 265.9, shift: 7200 });
    });

    test("exact turns come back to zero", () => {
        expect(u.rotaryRebase(360)).toEqual({ position: 0, shift: 360 });
        expect(u.rotaryRebase(-720)).toEqual({ position: 0, shift: -720 });
    });

    test("position + shift is the original, and shift is whole turns", () => {
        [-131600.123, 9242.5, 400, -361, 1e6 + 0.25].forEach((v) => {
            var r = u.rotaryRebase(v);
            expect(r.position + r.shift).toBeCloseTo(v, 4);
            expect(Math.abs(r.shift % 360)).toBe(0);
            expect(Math.abs(r.position)).toBeLessThan(360);
        });
    });
});

describe("rotaryAxesPastStepLimit", () => {
    // B on motor 5 at the reporting user's 266.666 steps/degree
    var cfg = { aam: 0, bam: 1, cam: 0, "4ma": 3, "5ma": 4, "6ma": 5, "4su": 4000, "5su": 266.666, "6su": 33.33 };

    test("the reported machine position is past the limit", () => {
        var past = u.rotaryAxesPastStepLimit({ a: 0, b: -131600, c: 0 }, cfg);
        expect(past.length).toBe(1);
        expect(past[0].axis).toBe("B");
        expect(past[0].turns).toBe(366);
    });

    test("a clean 26-turn file is not", () => {
        expect(u.rotaryAxesPastStepLimit({ a: 0, b: -9242, c: 0 }, cfg)).toEqual([]);
    });

    test("the limit is 2^23 steps", () => {
        var edge = u.ROTARY_STEP_LIMIT / 266.666;
        expect(u.rotaryAxesPastStepLimit({ b: edge - 1 }, cfg)).toEqual([]);
        expect(u.rotaryAxesPastStepLimit({ b: edge + 1 }, cfg).length).toBe(1);
    });

    test("linear, radius and disabled axes are ignored", () => {
        var mpo = { a: 1e7, b: 1e7, c: 1e7 };
        expect(u.rotaryAxesPastStepLimit(mpo, Object.assign({}, cfg, { aam: 2, bam: 3, cam: 0 }))).toEqual([]);
    });

    test("the finest of two motors on one axis counts", () => {
        var two = Object.assign({}, cfg, { "6ma": 4, "6su": 1333.33 });
        expect(u.rotaryAxesPastStepLimit({ b: 9242 }, two).length).toBe(1);
    });

    test("missing input is harmless", () => {
        expect(u.rotaryAxesPastStepLimit(null, cfg)).toEqual([]);
        expect(u.rotaryAxesPastStepLimit({ b: 1e9 }, null)).toEqual([]);
    });
});

describe("restoring a saved position (instance config)", () => {
    var config = require("../config");
    require("../config/instance_config");
    var saved;

    // An InstanceConfig wired to a fake driver and a fake G2 config; records the order of calls.
    function setup(cache, restoreError) {
        var calls = [];
        var driver = {
            setMachinePosition: function (position, cb) {
                calls.push(["G28.3", position]);
                cb(restoreError || null);
            },
        };
        config.driver = {
            _cache: cache,
            setMany: function (data, cb) {
                calls.push(["g55", data]);
                cb(null);
            },
        };
        // eslint-disable-next-line no-undef
        var instance = new InstanceConfig(driver);
        instance.save = function (cb) {
            calls.push(["save"]);
            cb(null);
        };
        return { instance: instance, calls: calls };
    }

    // apply() as a promise resolving to the error it called back with (or null)
    function apply(instance) {
        return new Promise(function (resolve) {
            instance.apply(function (err) {
                resolve(err || null);
            });
        });
    }

    beforeEach(() => {
        saved = config.driver;
    });
    afterEach(() => {
        config.driver = saved;
    });

    test("wound-up rotary B: position reduced, offset shifted, work position unchanged", () => {
        var s = setup({ aam: 0, bam: 1, cam: 0, g55a: 0, g55b: -122349, g55c: 0 });
        s.instance._cache.position = { x: 10, y: 20, z: 5, a: 0, b: -131600, c: 0 };
        return apply(s.instance).then(function (err) {
            expect(err).toBeNull();
            expect(s.calls.map((c) => c[0])).toEqual(["G28.3", "g55", "save"]);
            var pos = s.calls[0][1];
            var g55b = s.calls[1][1].g55b;
            expect(pos).toEqual({ x: 10, y: 20, z: 5, a: 0, b: -200, c: 0 });
            expect(pos.b - g55b).toBeCloseTo(-131600 - -122349, 5); // work B as before
            expect(s.instance._cache.position.b).toBe(-200);
        });
    });

    test("nothing wound up: plain restore, offsets untouched", () => {
        var s = setup({ aam: 1, bam: 1, cam: 1, g55a: 0, g55b: 12, g55c: 0 });
        s.instance._cache.position = { x: 10, y: 20, z: 5, a: 90, b: -300, c: 0 };
        return apply(s.instance).then(function () {
            expect(s.calls).toEqual([["G28.3", { x: 10, y: 20, z: 5, a: 90, b: -300, c: 0 }]]);
        });
    });

    test("linear and radius axes are restored as saved", () => {
        var s = setup({ aam: 2, bam: 3, cam: 0, g55a: 0, g55b: 0, g55c: 0 });
        s.instance._cache.position = { x: 0, y: 0, z: 0, a: 5000, b: 5000, c: 5000 };
        return apply(s.instance).then(function () {
            expect(s.calls.length).toBe(1);
            expect(s.calls[0][1].a).toBe(5000);
        });
    });

    test("restore refused by the controller: offsets are not shifted", () => {
        var s = setup({ aam: 0, bam: 1, cam: 0, g55a: 0, g55b: -122349, g55c: 0 }, new Error("holding"));
        s.instance._cache.position = { x: 0, y: 0, z: 0, a: 0, b: -131600, c: 0 };
        return apply(s.instance).then(function (err) {
            expect(err).toBeTruthy();
            expect(s.calls.map((c) => c[0])).toEqual(["G28.3"]);
            expect(s.instance._cache.position.b).toBe(-131600);
        });
    });

    test("offset unknown: axis left alone", () => {
        var s = setup({ aam: 0, bam: 1, cam: 0 });
        s.instance._cache.position = { x: 0, y: 0, z: 0, a: 0, b: -131600, c: 0 };
        return apply(s.instance).then(function () {
            expect(s.calls).toEqual([["G28.3", { x: 0, y: 0, z: 0, a: 0, b: -131600, c: 0 }]]);
        });
    });
});

describe("rotaryAngleTurns", () => {
    test("angle is always 0 up to 360; turns carry the rest", () => {
        expect(u.rotaryAngleTurns(756)).toEqual({ turns: 2, angle: 36 });
        expect(u.rotaryAngleTurns(36)).toEqual({ turns: 0, angle: 36 });
        expect(u.rotaryAngleTurns(0)).toEqual({ turns: 0, angle: 0 });
        expect(u.rotaryAngleTurns(360)).toEqual({ turns: 1, angle: 0 });
        expect(u.rotaryAngleTurns(-90)).toEqual({ turns: -1, angle: 270 });
        expect(u.rotaryAngleTurns(-360)).toEqual({ turns: -1, angle: 0 });
        expect(u.rotaryAngleTurns(-7465.9)).toEqual({ turns: -21, angle: 94.1 });
    });

    test("a hair under a whole turn is that turn, not 360", () => {
        expect(u.rotaryAngleTurns(359.9999999)).toEqual({ turns: 1, angle: 0 });
        expect(u.rotaryAngleTurns(-0.0000001)).toEqual({ turns: 0, angle: 0 });
    });

    test("turns * 360 + angle is the position", () => {
        [-131600.123, 9242.5, 400, -361, 719.99999].forEach((v) => {
            var r = u.rotaryAngleTurns(v);
            expect(r.turns * 360 + r.angle).toBeCloseTo(v, 4);
            expect(r.angle).toBeGreaterThanOrEqual(0);
            expect(r.angle).toBeLessThan(360);
        });
    });

    test("not a number", () => {
        [undefined, null, NaN, "x"].forEach((v) => expect(u.rotaryAngleTurns(v)).toBeNull());
    });
});

describe("ZR (drop whole turns)", () => {
    var zero = require("../runtime/opensbp/commands/zero");

    // Run ZR against a fake runtime; resolves to the g-code emitted and the offsets set.
    function runZR(cache, MPO) {
        return new Promise(function (resolve) {
            var out = { gcode: [], g55: null };
            var saved = global.CUR_RUNTIME;
            var runtime = {
                emit_gcode: function (line) {
                    out.gcode.push(line);
                    return Promise.resolve();
                },
            };
            global.CUR_RUNTIME = runtime; // machineLoc reaches the runtime through the global
            var config = require("../config");
            var savedDriver = config.driver;
            config.driver = {
                _cache: cache,
                setManyWrapper: function (data) {
                    out.g55 = data;
                    return Promise.resolve();
                },
            };
            // As in the engine: the G2 driver calls the "mpo" callback bound to itself, and
            // carries the config tree and the current runtime.
            var self = {
                driver: {
                    config: { machine: { _cache: { units: "in" } }, driver: { _cache: cache } },
                    CUR_RUNTIME: runtime,
                    get: function (key, cb) {
                        cb.call(this, null, MPO);
                    },
                },
            };
            zero.ZR.call(self, [], function () {
                global.CUR_RUNTIME = saved;
                config.driver = savedDriver;
                out.self = self.driver;
                resolve(out);
            });
        });
    }

    test("B at -7465.9: reads 94.1 afterwards, machine position reduced, nothing else touched", () => {
        var cache = { aam: 0, bam: 1, cam: 0, g55a: 0, g55b: 100, g55c: 0 };
        return runZR(cache, { x: 1, y: 2, z: 3, a: 0, b: -7365.9, c: 0 }).then(function (out) {
            // machine -7365.9 reduces to -165.9; location 94.1 = -165.9 - g55b
            expect(out.gcode[0]).toBe("G28.3 B-165.9");
            expect(out.g55).toEqual({ g55b: -260 });
            expect(out.gcode.some((l) => /^G10 L2 P2 B-260 $/.test(l))).toBe(true);
            expect(out.self.posb).toBe(94.1);
        });
    });

    test("axis within its first turn, or not rotary: no change at all", () => {
        var cache = { aam: 2, bam: 1, cam: 0, g55a: 0, g55b: 0, g55c: 0 };
        return runZR(cache, { x: 0, y: 0, z: 0, a: 5000, b: 200, c: 5000 }).then(function (out) {
            expect(out.g55).toBeNull();
            expect(out.gcode.filter((l) => /G28.3|G10/.test(l))).toEqual([]);
        });
    });
});

describe("firmwareHasRotaryRollover", () => {
    test("true from 101.57.69 on, in any of the forms the version comes in", () => {
        expect(u.firmwareHasRotaryRollover("101.57.69")).toBe(true);
        expect(u.firmwareHasRotaryRollover("v101.57.69")).toBe(true);
        expect(u.firmwareHasRotaryRollover("101.57.69-2-g1a2b3c4-dirty")).toBe(true);
        expect(u.firmwareHasRotaryRollover("101.57.70")).toBe(true);
        expect(u.firmwareHasRotaryRollover("101.58.01")).toBe(true);
        expect(u.firmwareHasRotaryRollover("102.00.00")).toBe(true);
    });

    test("false for earlier firmware and for a version that cannot be read", () => {
        expect(u.firmwareHasRotaryRollover("101.57.68")).toBe(false);
        expect(u.firmwareHasRotaryRollover("101.56.99")).toBe(false);
        expect(u.firmwareHasRotaryRollover("100.99.99")).toBe(false);
        expect(u.firmwareHasRotaryRollover(null)).toBe(false);
        expect(u.firmwareHasRotaryRollover("")).toBe(false);
        expect(u.firmwareHasRotaryRollover("unknown")).toBe(false);
    });
});
