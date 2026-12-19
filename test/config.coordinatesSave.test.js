// Saving machine.coordinates from the settings page (config/machine_config.js):
// what is in force is kept, a fitted accessory gets its entry, and an offset
// edited while it is in force reaches the tool.
const config = require("../config");
const { MachineConfig } = require("../config/machine_config");

function v(x, y, z) {
    return { x: x || 0, y: y || 0, z: z || 0, a: 0, b: 0, c: 0 };
}

function setup(coordinates, g55) {
    const sent = [];
    const g = {};
    Object.keys(g55).forEach((ax) => (g["g55" + ax] = g55[ax]));
    config.driver = {
        _cache: g,
        get: (k) => g[k],
        getMany: () => ({}),
        setMany: (data, cb) => {
            sent.push(data);
            Object.assign(g, data);
            cb(null);
        },
    };
    const mc = new MachineConfig();
    mc._cache = { units: "in", a_axis_use: "auto", b_axis_use: "auto", coordinates: coordinates, envelope: {}, manual: {} };
    mc.machine = { driver: { command: () => {}, status: {} } };
    mc.save = (cb) => cb(null);
    mc.userConfigLoaded = true;
    const update = (data) => new Promise((resolve, reject) => mc.update(data, (err) => (err ? reject(err) : resolve())));
    return { mc, sent, update };
}

const table = [
    Object.assign({ code: 2, accessory: "indexer", applies: "base" }, v(40, 10, -2)),
    { code: 3, accessory: "knife", applies: "add", shift: v(5, 0, 0.5) },
];

test("fitting the knife gives it offset 3", async () => {
    const s = setup({ base: 1, added: [], user: v(1, 2, 3), offsets: [] }, v(1, 2, 3));
    await s.update({ b_axis_use: "knife" });
    const offsets = s.mc.get("coordinates").offsets;
    expect(offsets.length).toBe(1);
    expect(offsets[0].code).toBe(3);
    expect(offsets[0].applies).toBe("add");
    expect(s.sent).toEqual([]);
});

test("editing an offset that is not in force sends nothing to the tool", async () => {
    const s = setup({ base: 1, added: [], user: v(1, 2, 3), offsets: table }, v(1, 2, 3));
    const edited = JSON.parse(JSON.stringify(table));
    edited[1].shift.x = 6;
    await s.update({ coordinates: { offsets: edited } });
    expect(s.mc.get("coordinates").offsets[1].shift.x).toBe(6);
    expect(s.mc.get("coordinates").base).toBe(1);
    expect(s.sent).toEqual([]);
});

test("editing the knife offset while it is on moves the working zero with it", async () => {
    const s = setup({ base: 1, added: [3], user: v(1, 2, 3), offsets: table }, v(6, 2, 3.5));
    const edited = JSON.parse(JSON.stringify(table));
    edited[1].shift.x = 6;
    await s.update({ coordinates: { offsets: edited } });
    expect(s.sent).toEqual([{ g55x: 7 }]);
    expect(s.mc.get("coordinates").user).toEqual(v(1, 2, 3));
});

test("zeroing done before the edit stays with the user zero", async () => {
    // Knife on, X zeroed since (G55 x 6 -> 9), then the knife's Z is corrected.
    const s = setup({ base: 1, added: [3], user: v(1, 2, 3), offsets: table }, v(9, 2, 3.5));
    const edited = JSON.parse(JSON.stringify(table));
    edited[1].shift.z = 0.75;
    await s.update({ coordinates: { offsets: edited } });
    expect(s.mc.get("coordinates").user).toEqual(v(4, 2, 3));
    expect(s.sent).toEqual([{ g55z: 3.75 }]);
});
