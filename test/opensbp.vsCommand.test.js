/*jshint esversion: 6 */
//
// VS (move and jog speeds, the full form of MS and JS) and the list of system
// variables (runtime/opensbp/sysvars.json) that the command table refers to.

const config = require("../config");
const value = require("../runtime/opensbp/commands/value");
const { SBPRuntime } = require("../runtime/opensbp/opensbp");
const commands = require("../runtime/opensbp/sb3_commands.json");
const sysvars = require("../runtime/opensbp/sysvars.json");

function makeRuntime(withMachine) {
    config.opensbp = config.opensbp || {};
    config.opensbp._cache = config.opensbp._cache || { tempVariables: {}, variables: {} };
    const rt = new SBPRuntime();
    rt.sent = [];
    if (withMachine) {
        rt.machine = { driver: { command: (c) => rt.sent.push(c) } };
    }
    return rt;
}

function sysvar(rt, n) {
    return rt.evaluateSystemVariable({ type: "system_variable", expr: n });
}

describe("VS", () => {
    test("each of the twelve parameters lands on its own speed", () => {
        const rt = makeRuntime(true);
        //            XY  Y          Z  A  B  C   XY  Y          Z  A  B  C
        const args = [3, undefined, 1, 2, 10, 11, 6, undefined, 4, 5, 20, 21];
        value.VS.call(rt, args);
            expect([rt.movespeed_xy, rt.movespeed_y, rt.movespeed_z]).toEqual([3, 3, 1]);
            expect([rt.movespeed_a, rt.movespeed_b, rt.movespeed_c]).toEqual([2, 10, 11]);
            expect([rt.jogspeed_xy, rt.jogspeed_y, rt.jogspeed_z]).toEqual([6, 6, 4]);
            expect([rt.jogspeed_a, rt.jogspeed_b, rt.jogspeed_c]).toEqual([5, 20, 21]);
            // jog speeds go to G2 at once (as with JS); move speeds ride on the moves
            expect(rt.sent).toEqual([
                { xvm: 360 },
                { yvm: 360 },
                { zvm: 240 },
                { avm: 300 },
                { bvm: 1200 },
                { cvm: 1260 },
            ]);
            expect([121, 122, 123, 127, 128, 129].map((n) => sysvar(rt, n))).toEqual([3, 3, 1, 6, 6, 4]);
    });

    test("a parameter left out is left alone; Z is the third, not the second", () => {
        const rt = makeRuntime(true);
        rt.movespeed_xy = 3;
        rt.movespeed_z = 1;
        value.VS.call(rt, [undefined, undefined, 1.5]);
            expect(rt.movespeed_xy).toBe(3);
            expect(rt.movespeed_z).toBe(1.5);
            expect(rt.sent).toEqual([]);
    });

    test("Y alone is kept as a place holder and changes no motion", () => {
        const rt = makeRuntime(true);
        rt.movespeed_xy = 3;
        const args = [undefined, 2];
        args[7] = 9;
        value.VS.call(rt, args);
            expect(rt.movespeed_xy).toBe(3);
            expect(rt.movespeed_y).toBe(2);
            expect(rt.jogspeed_y).toBe(9);
            expect(rt.sent).toEqual([]);
    });

    test("headless (no machine) completes without a driver", () => {
        const rt = makeRuntime(false);
        value.VS.call(rt, [3, undefined, 1, undefined, undefined, undefined, 6]);
            expect(rt.jogspeed_xy).toBe(6);
    });

    test("move speeds only: does not break the stack; with a jog speed it does", () => {
        const rt = makeRuntime(false);
        const parser = require("../runtime/opensbp/sbp_parser");
        rt.loadCommands(() => {}); // puts the command handlers on the runtime, as the engine does
        expect(rt.VS).toBe(value.VS);
        expect(value.VS.length).toBe(1); // no callback: a handler with one always breaks the stack
        expect(rt._breaksStack(parser.parse("VS,3,,1"))).toBe(false);
        expect(rt._breaksStack(parser.parse("VS,,,,,,"))).toBe(false);
        expect(rt._breaksStack(parser.parse("VS,3,,1,,,,6"))).toBe(true);
        expect(rt._breaksStack(parser.parse("VS,,,,,,,,,4"))).toBe(true);
        expect(rt._breaksStack(parser.parse("MS,3"))).toBe(true);
    });
});

describe("VL", () => {
    let saved;
    beforeEach(() => {
        saved = config.machine;
        config.machine = {
            updates: [],
            cache: { envelope: { xmin: 0, xmax: 24, zmax: 6 }, softlimits_on: false, limits_on: true },
            get: function (k) {
                return this.cache[k];
            },
            update: function (data, cb, force) {
                this.updates.push({ data: data, force: force });
                Object.assign(this.cache.envelope, data.envelope || {});
                if ("softlimits_on" in data) {
                    this.cache.softlimits_on = data.softlimits_on;
                }
                cb(null);
            },
        };
    });
    afterEach(() => {
        config.machine = saved;
    });

    test("limits go to the machine envelope, not to G2 settings", (done) => {
        const rt = makeRuntime(true);
        //            loX hiX  loY        hiY        loZ hiZ loA        hiA        loB        hiB        loC hiC
        const args = [-1, 97, undefined, undefined, -3, 8, undefined, undefined, undefined, undefined, -5, 5];
        value.VL.call(rt, args, (err) => {
            expect(err).toBeUndefined();
            expect(config.machine.updates).toEqual([
                { data: { envelope: { xmin: -1, xmax: 97, zmin: -3, zmax: 8, cmin: -5, cmax: 5 } }, force: true },
            ]);
            expect(rt.sent).toEqual([]); // G2 gets them from config.machine.update, not from VL
            expect([101, 102, 106].map((n) => sysvar(rt, n))).toEqual([-1, 97, 8]);
            done();
        });
    });

    test("the ATC macros' form (VL,,,,,&TL) changes the high Z limit only", (done) => {
        const rt = makeRuntime(true);
        const args = [];
        args[5] = 4.25;
        value.VL.call(rt, args, () => {
            expect(config.machine.updates[0].data).toEqual({ envelope: { zmax: 4.25 } });
            done();
        });
    });

    test("software limit checking is stored as on/off and read back as 1/0", (done) => {
        const rt = makeRuntime(true);
        const args = [];
        args[12] = 1;
        args[13] = 3;
        value.VL.call(rt, args, () => {
            expect(config.machine.updates[0].data).toEqual({ softlimits_on: true, num_axes_to_check: 3 });
            expect(sysvar(rt, 48)).toBe(1);
            expect(sysvar(rt, 46)).toBe(1);
            done();
        });
    });

    test("headless (no machine) and an empty VL store nothing", (done) => {
        value.VL.call(makeRuntime(false), [0, 10], () => {
            value.VL.call(makeRuntime(true), [], () => {
                expect(config.machine.updates).toEqual([]);
                done();
            });
        });
    });

    test("every VL parameter has a system variable; all but the axis count have a row", () => {
        const p = commands.VL.params;
        expect(p.map((x) => Number(x.sysvar))).toEqual([
            101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 48, 49,
        ]);
        // the axis count (14) is kept in its place but has no row: nothing uses it yet
        expect(p.map((x) => x.disptype).join("")).toBe("11111111111110");
    });
});

describe("VC", () => {
    test("stores its four live values, skips the obsolete places, and completes", (done) => {
        const saved = config.opensbp;
        const stored = [];
        config.opensbp = { setMany: (data, cb) => (stored.push(data), cb(null, data)) };
        //            dia   kickX      kickY      safeZ plunge overlap safeA  (8-12 not implemented)
        const args = [0.5, undefined, undefined, 0.75, 1, 25, 0.4, 1, 2, 3, "Z", 8];
        value.VC.call({}, args, () => {
            config.opensbp = saved;
            expect(stored).toEqual([{ cutterDia: 0.5, safeZpullUp: 0.75, pocketOverlap: 25, safeApullUp: 0.4 }]);
            done();
        });
    });

    test("the obsolete and not-yet-implemented places have no row in the Fill-In (disptype 0) but keep their position", () => {
        const p = commands.VC.params;
        expect(p.length).toBe(12);
        expect([p[1].disptype, p[2].disptype, p[4].disptype]).toEqual(["0", "0", "0"]);
        // 8-12 (triggered output) are hidden until the handler implements them
        expect(p.slice(7).map((x) => x.disptype)).toEqual(["0", "0", "0", "0", "0"]);
        // the four live ones are the only rows shown
        expect(p.filter((x) => x.disptype !== "0").length).toBe(4);
    });
});

describe("system variable list", () => {
    test("every system variable named in the command table is in the list", () => {
        const missing = [];
        Object.keys(commands).forEach((cmd) => {
            (commands[cmd].params || []).forEach((p) => {
                if (p.sysvar !== undefined && String(p.sysvar) !== "0" && !sysvars[p.sysvar]) {
                    missing.push(cmd + ":" + p.name + ":" + p.sysvar);
                }
            });
        });
        expect(missing).toEqual([]);
    });

    test("MS and JS are VS without the Y place holders", () => {
        const tags = (cmd) => commands[cmd].params.map((p) => p.sysvar);
        expect(tags("VS")).toEqual([121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132]);
        expect(tags("MS")).toEqual([121, 123, 124, 125, 126]);
        expect(tags("JS")).toEqual([127, 129, 130, 131, 132]);
    });

    test("a listed variable is read from its place in the config tree", () => {
        const saved = { opensbp: config.opensbp, machine: config.machine };
        config.opensbp = {
            get: (k) => ({ cutterDia: 0.25, pocketOverlap: 50 })[k],
            _cache: { tempVariables: {}, variables: {} },
        };
        config.machine = { get: (k) => ({ envelope: { xmax: 96 }, manual: { z_jerk: 50 } })[k] };
        const rt = new SBPRuntime();
        try {
            expect(sysvar(rt, 23)).toBe(0.25);
            expect(sysvar(rt, 26)).toBe(50);
            expect(sysvar(rt, 102)).toBe(96);
            expect(sysvar(rt, 149)).toBe(50);
        } finally {
            config.opensbp = saved.opensbp;
            config.machine = saved.machine;
        }
    });
});

describe("SF", () => {
    const setting = require("../runtime/opensbp/commands/setting");
    const savedMachine = config.machine;
    afterEach(() => {
        config.machine = savedMachine;
    });

    test("is in the command table with a handler, tied to system variable 48", () => {
        expect(typeof setting.SF).toBe("function");
        expect(commands.SF.params[0].sysvar).toBe("48");
        expect(sysvars["48"].config).toBe("machine.softlimits_on");
    });

    test("changes the setting for the file only: nothing is stored", (done) => {
        const rt = makeRuntime(true);
        const stored = [];
        config.machine = { get: () => true, update: (v, cb) => (stored.push(v), cb()) };
        setting.SF.call(rt, [0], () => {
            expect(rt.softlimits_on).toBe(false);
            expect(rt.machine.softLimitsOverride).toBe(false);
            expect(sysvar(rt, 48)).toBe(0); // the file sees its own value
            expect(stored).toEqual([]);
            done();
        });
    });

    test("with no value leaves everything alone", (done) => {
        const rt = makeRuntime(true);
        config.machine = { get: () => true };
        setting.SF.call(rt, [], () => {
            expect(rt.softlimits_on).toBeUndefined();
            expect(rt.machine.softLimitsOverride).toBeUndefined();
            expect(sysvar(rt, 48)).toBe(1); // the stored setting
            done();
        });
    });

    test("SV stores it and clears the override", (done) => {
        const rt = makeRuntime(true);
        const stored = [];
        const savedDriver = config.driver;
        config.driver = { setManyWrapper: () => Promise.resolve() };
        config.machine = { get: () => true, update: (v, cb) => (stored.push(v), cb()) };
        rt.limits_on = undefined;
        setting.SF.call(rt, [0], () => {
            rt._saveDriverSettings((err) => {
                config.driver = savedDriver;
                expect(err).toBeUndefined();
                expect(stored).toEqual([{ softlimits_on: false }]);
                expect(rt.machine.softLimitsOverride).toBeNull();
                done();
            });
        });
    });
});

describe("SL and SU", () => {
    const setting = require("../runtime/opensbp/commands/setting");

    test("SL clears the & variables, keeps the homed marks and the $ variables", (done) => {
        const rt = makeRuntime(false);
        const saved = config.opensbp._cache;
        config.opensbp._cache = {
            tempVariables: { DEPTH: 0.25, TOOL: 3, XYHOMED: "true", ZHOMED: "false" },
            variables: { SB_TOOLCURRENT: 2 },
        };
        setting.SL.call(rt, [], () => {
            const cache = config.opensbp._cache;
            config.opensbp._cache = saved;
            expect(cache.tempVariables).toEqual({ XYHOMED: "true", ZHOMED: "false" });
            expect(cache.variables).toEqual({ SB_TOOLCURRENT: 2 });
            expect(setting.SL.length).toBe(2); // has a callback: breaks the stack
            done();
        });
    });

    test("SL in a simulation clears only the simulation's copy", (done) => {
        const rt = makeRuntime(false);
        const saved = config.opensbp._cache;
        config.opensbp._cache = { tempVariables: { DEPTH: 0.25 }, variables: {} };
        rt._enterIsolatedVars();
        setting.SL.call(rt, [], () => {
            const cache = config.opensbp._cache;
            config.opensbp._cache = saved;
            expect(rt._isolatedVars.tempVariables).toEqual({});
            expect(cache.tempVariables).toEqual({ DEPTH: 0.25 });
            done();
        });
    });

    test("SU's choices are the values system variable 25 reports", () => {
        const p = commands.SU.params[0];
        expect(p.sysvar).toBe("25");
        expect(p.opts.map((o) => o.value)).toEqual(["0", "1"]);
        expect(p.default).toBe("0");
    });
});
