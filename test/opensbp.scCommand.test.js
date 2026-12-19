// The SC command handler (runtime/opensbp/commands/setting.js): what it sends
// to the tool and stores, and what it does in a simulation.
const config = require("../config");
const { SBPRuntime } = require("../runtime/opensbp/opensbp");

const AXES = ["x", "y", "z", "a", "b", "c"];
function v(x, y, z) {
    return { x: x || 0, y: y || 0, z: z || 0, a: 0, b: 0, c: 0 };
}
function coordinates(extra) {
    return Object.assign(
        {
            base: 1,
            added: [],
            user: v(1, 2, 3),
            offsets: [
                Object.assign({ code: 2, name: "Indexer" }, v(40, 10, -2)),
                { code: 3, name: "Second spindle", shift: v(5, 0, 0.5) },
            ],
        },
        extra || {}
    );
}

// An inch tool sitting at machine position (10, 20, -1) inches.
function bench(stored, g55) {
    const sent = [];
    const state = { coordinates: stored, g55: Object.assign({}, g55) };
    config.machine = {
        _cache: { units: "in" },
        get: (k) => (k === "units" ? "in" : state[k]),
        update: (data, cb) => {
            Object.assign(state, data);
            cb(null);
        },
    };
    config.driver = {
        _cache: { aam: 1, bam: 1, cam: 0 },
        get: (k) => state.g55[k.slice(3)],
        getMany: () => ({ aam: 1, bam: 1, cam: 0 }),
        setManyWrapper: async (data) => {
            Object.keys(data).forEach((k) => (state.g55[k.slice(3)] = data[k]));
        },
    };
    // location.js reaches these through the global object.
    global.config = config;
    global.CUR_RUNTIME = { emit_gcode: (g) => sent.push(g) };

    const rt = new SBPRuntime();
    // The handlers are attached to the runtime when it connects to a machine.
    Object.assign(rt, require("../runtime/opensbp/commands").load());
    rt.machine = { emit: () => {} };
    rt.driver = { get: (k, cb) => cb(null, { x: 254, y: 508, z: -25.4, a: 0, b: 0, c: 0 }) };
    rt._abort = jest.fn();
    const run = (args) => new Promise((resolve) => rt.SC(args, resolve));
    const define = (args) => new Promise((resolve) => rt.SD(args, resolve));
    return { rt, run, define, sent, state };
}

afterEach(() => {
    delete global.CUR_RUNTIME;
    delete global.config;
});

describe("SC on a tool", () => {
    test("SC,2 sends the indexer's offset from table base and records it", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        await b.run([2, undefined]);
        expect(b.sent[0]).toBe("G10 L2 P2 X40 Y10 Z-2 A0 B0 C0 ");
        expect(b.state.g55).toEqual(v(40, 10, -2));
        expect(b.state.coordinates.base).toBe(2);
        expect(b.rt._abort).not.toHaveBeenCalled();
    });

    test("SC,3,1 adds the second spindle to the user zero; SC,3,0 takes it off", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        await b.run([3, 1]);
        expect(b.state.g55).toEqual(v(6, 2, 3.5));
        expect(b.state.coordinates.added).toEqual([3]);
        await b.run([3, 0]);
        expect(b.state.g55).toEqual(v(1, 2, 3));
        expect(b.state.coordinates.added).toEqual([]);
    });

    test("zeroing done since the last SC is kept by the base that was in force", async () => {
        // In SC,1 the operator zeroed X somewhere else (G55 x went 1 -> 7),
        // then the file switches to the indexer and back.
        const b = bench(coordinates(), v(7, 2, 3));
        await b.run([2, undefined]);
        expect(b.state.coordinates.user).toEqual(v(7, 2, 3));
        await b.run([1, undefined]);
        expect(b.state.g55).toEqual(v(7, 2, 3));
    });

    test("SC,0 then zeroing leaves the tool in SC,1", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        await b.run([0, undefined]);
        expect(b.state.g55).toEqual(v(0, 0, 0));
        b.state.g55.z = -4; // ZZ
        await b.run([3, 1]);
        expect(b.state.coordinates.base).toBe(1);
        expect(b.state.coordinates.user).toEqual(v(0, 0, -4));
        expect(b.state.g55).toEqual(v(5, 0, -3.5));
    });

    test("nothing to change: nothing is sent", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        await b.run([1, undefined]);
        expect(b.sent).toEqual([]);
    });

    test("an offset that is not set up stops the file and changes nothing", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        await b.run([9, undefined]);
        expect(b.rt._abort).toHaveBeenCalled();
        expect(b.rt._abort.mock.calls[0][0].message).toMatch(/no offset 9/);
        expect(b.sent).toEqual([]);
        expect(b.state.g55).toEqual(v(1, 2, 3));
    });
});

describe("SC in a simulation", () => {
    test("the position carries into the new coordinates and nothing is stored", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        b.rt.machine = null;
        AXES.forEach((ax) => (b.rt["cmd_pos" + ax] = b.rt["pos" + ax] = 0));
        b.rt.cmd_posx = b.rt.posx = 10;
        await b.run([2, undefined]);
        // At user X10 the machine is at 11; the indexer's zero is at 40.
        expect(b.rt.cmd_posx).toBeCloseTo(-29);
        expect(b.rt.posy).toBeCloseTo(-8);
        await b.run([3, 1]);
        expect(b.rt.cmd_posx).toBeCloseTo(-34);
        expect(b.state.coordinates.base).toBe(1);
        expect(b.sent).toEqual([]);
    });
});

describe("SD on a tool", () => {
    const U = undefined;

    test("SD stores the offset and sends nothing; SC then applies it", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        await b.define([10, 10, 10, 5, U, U, U]);
        expect(b.sent).toEqual([]);
        expect(b.state.g55).toEqual(v(1, 2, 3));
        expect(b.state.coordinates.offsets.map((e) => e.code)).toEqual([2, 3, 10]);
        await b.run([10, U]);
        expect(b.state.g55).toEqual(v(11, 12, 8));
    });

    test("zeroing done before SD counts: the point is in the coordinates on the screen", async () => {
        // The operator zeroed at machine (7, 2, 3) and has not run an SC since.
        const b = bench(coordinates(), v(7, 2, 3));
        await b.define([10, 0, 0, U, U, U, U]);
        await b.run([10, U]);
        expect(b.state.g55).toEqual(v(7, 2, 3));
        expect(b.state.coordinates.user).toEqual(v(7, 2, 3));
    });

    test("setting up the offset in force moves the working zero straight away", async () => {
        const b = bench(coordinates({ base: 2 }), v(40, 10, -2));
        await b.define([2, 1, 0, 0, 0, 0, 0]);
        expect(b.state.g55).toEqual(v(41, 10, -2));
        expect(b.rt._abort).not.toHaveBeenCalled();
    });

    test("SD,1 stops the file and changes nothing", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        await b.define([1, 0, 0, 0, U, U, U]);
        expect(b.rt._abort.mock.calls[0][0].message).toMatch(/2 or higher/);
        expect(b.state.coordinates.offsets.length).toBe(2);
    });

    test("in a simulation the file's own SD is used by the SC that follows", async () => {
        const b = bench(coordinates(), v(1, 2, 3));
        b.rt.machine = null;
        AXES.forEach((ax) => (b.rt["cmd_pos" + ax] = b.rt["pos" + ax] = 0));
        await b.define([10, 4, 0, 0, U, U, U]);
        expect(b.rt.cmd_posx).toBe(0);
        await b.run([10, U]);
        expect(b.rt.cmd_posx).toBeCloseTo(-4);
        expect(b.state.coordinates.offsets.length).toBe(2);
    });
});
