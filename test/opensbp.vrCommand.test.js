/*jshint esversion: 6 */
//
// VR (jerk limits, keypad jerk, junction time, chordal tolerance): what each
// parameter sets, what is sent to G2, and what the matching system variables
// (%(141)..%(152)) then report.

const config = require("../config");
const value = require("../runtime/opensbp/commands/value");
const { SBPRuntime } = require("../runtime/opensbp/opensbp");
const commands = require("../runtime/opensbp/sb3_commands.json");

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

describe("VR", () => {
    let saved;
    beforeEach(() => {
        saved = { machine: config.machine, driver: config.driver };
        config.machine = {
            updates: [],
            get: (k) => ({ envelope: {}, manual: { xy_jerk: 75, z_jerk: 50 } })[k],
            update: function (data, cb) {
                this.updates.push(data);
                cb(null);
            },
        };
        config.driver = { get: (k) => ({ jt: 1.5, ct: 0.001 })[k] };
    });
    afterEach(() => {
        config.machine = saved.machine;
        config.driver = saved.driver;
    });

    test("X sets X and Y in G2 and both runtime values; sysvars report the values in use", (done) => {
        const rt = makeRuntime(true);
        rt.maxjerk_z = 50;
        value.VR.call(rt, [120], () => {
            expect(rt.sent).toEqual([{ xjm: 120 }, { yjm: 120 }]);
            expect(sysvar(rt, 141)).toBe(120);
            expect(sysvar(rt, 142)).toBe(120);
            expect(sysvar(rt, 143)).toBe(50);
            expect(config.machine.updates).toEqual([]);
            done();
        });
    });

    test("Y alone is kept but not sent to G2", (done) => {
        const rt = makeRuntime(true);
        value.VR.call(rt, [undefined, 90], () => {
            expect(rt.sent).toEqual([]);
            expect(sysvar(rt, 142)).toBe(90);
            done();
        });
    });

    test("keypad jerks go to machine config, never to G2", (done) => {
        const rt = makeRuntime(true);
        const args = [];
        args[6] = 100;
        args[7] = 60;
        value.VR.call(rt, args, () => {
            expect(rt.sent).toEqual([]);
            expect(config.machine.updates).toEqual([{ manual: { xy_jerk: 100, z_jerk: 60 } }]);
            done();
        });
    });

    test("jt and ct are sent to G2 and reported; unchanged ones report the stored value", (done) => {
        const rt = makeRuntime(true);
        const args = [];
        args[8] = 2;
        value.VR.call(rt, args, () => {
            expect(rt.sent).toEqual([{ jt: 2 }]);
            expect(sysvar(rt, 151)).toBe(2);
            expect(sysvar(rt, 152)).toBe(0.001);
            done();
        });
    });

    test("headless (no machine): nothing sent, nothing stored", (done) => {
        const rt = makeRuntime(false);
        const args = [80, undefined, 40, undefined, undefined, undefined, 100, 60, 2, 0.002];
        value.VR.call(rt, args, () => {
            expect(config.machine.updates).toEqual([]);
            expect(rt.maxjerk_xy).toBe(80);
            done();
        });
    });

    test("the command table tags the VR parameters with their system variables", () => {
        expect(commands.VR.params.map((p) => p.sysvar)).toEqual([141, 142, 143, 144, 145, 146, 148, 149, 151, 152]);
        // no other command may claim a VR system variable
        Object.keys(commands).forEach((cmd) => {
            if (cmd === "VR") return;
            (commands[cmd].params || []).forEach((p) => {
                expect(typeof p.sysvar === "number" && p.sysvar >= 141 && p.sysvar <= 152).toBe(false);
            });
        });
    });
});
