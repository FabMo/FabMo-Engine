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
    test("each of the twelve parameters lands on its own speed", (done) => {
        const rt = makeRuntime(true);
        //            XY  Y          Z  A  B  C   XY  Y          Z  A  B  C
        const args = [3, undefined, 1, 2, 10, 11, 6, undefined, 4, 5, 20, 21];
        value.VS.call(rt, args, () => {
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
            done();
        });
    });

    test("a parameter left out is left alone; Z is the third, not the second", (done) => {
        const rt = makeRuntime(true);
        rt.movespeed_xy = 3;
        rt.movespeed_z = 1;
        value.VS.call(rt, [undefined, undefined, 1.5], () => {
            expect(rt.movespeed_xy).toBe(3);
            expect(rt.movespeed_z).toBe(1.5);
            expect(rt.sent).toEqual([]);
            done();
        });
    });

    test("Y alone is kept as a place holder and changes no motion", (done) => {
        const rt = makeRuntime(true);
        rt.movespeed_xy = 3;
        const args = [undefined, 2];
        args[7] = 9;
        value.VS.call(rt, args, () => {
            expect(rt.movespeed_xy).toBe(3);
            expect(rt.movespeed_y).toBe(2);
            expect(rt.jogspeed_y).toBe(9);
            expect(rt.sent).toEqual([]);
            done();
        });
    });

    test("headless (no machine) completes without a driver", (done) => {
        const rt = makeRuntime(false);
        value.VS.call(rt, [3, undefined, 1, undefined, undefined, undefined, 6], () => {
            expect(rt.jogspeed_xy).toBe(6);
            done();
        });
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
