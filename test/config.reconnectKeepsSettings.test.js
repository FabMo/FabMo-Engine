// Regression (field incident 2026-12-03): after a G2 controller reset, the
// reconnect path re-initializes the driver config on the SAME G2Config
// instance. init() loads the default profile's g2.json first; on a re-init
// the config was already marked loaded, so that default load was SAVED over
// the user's /opt/fabmo/config/g2.json. The "user" file read next then held
// the defaults, which were pushed to the controller: reversed motor polarity,
// wrong steps per unit, wrong input polarity.

const fs = require("fs");
const os = require("os");
const path = require("path");

const config = require("../config");
const { G2Config } = require("../config/g2_config");

function fakeDriver() {
    const sent = [];
    return {
        sent,
        set(key, value, cb) {
            sent.push([key, value]);
            setImmediate(() => cb(null, value));
        },
    };
}

describe("G2Config re-init on reconnect", () => {
    let dir, defaultFile, userFile, cfg;
    const DEFAULTS = { "1po": 0, "1su": 4000, di2po: 1 };
    const USER = { "1po": 1, "1su": 2482.81713, di2po: 0 };

    let savedEngine;

    beforeEach(() => {
        // load() asks the engine config which profile is active
        savedEngine = config.engine;
        config.engine = { get: () => "default" };
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "g2cfg-"));
        defaultFile = path.join(dir, "default-g2.json");
        // Not named g2.json: a save mirrors the file to
        // /opt/fabmo_backup/config/<basename>, the real backup on a tool.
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

    const init = (driver) => new Promise((resolve, reject) => cfg.init(driver, (err) => (err ? reject(err) : resolve())));
    const onDisk = () => JSON.parse(fs.readFileSync(userFile, "utf8"));

    test("first init leaves the user's settings on disk", async () => {
        await init(fakeDriver());
        expect(onDisk()).toEqual(USER);
    });

    test("a second init (reconnect) does not replace the user's settings with the defaults", async () => {
        await init(fakeDriver());
        const afterReset = fakeDriver();
        await init(afterReset);

        expect(onDisk()).toEqual(USER);
        expect(cfg.get("1po")).toBe(1);
        expect(cfg.get("1su")).toBe(2482.81713);
        // The last value sent for each key is the user's, not the default.
        const last = {};
        afterReset.sent.forEach(([k, v]) => (last[k] = v));
        expect(last).toEqual(USER);
    });

    test("a reconnect never sends the default profile to the controller", async () => {
        await init(fakeDriver());
        const afterReset = fakeDriver();
        await init(afterReset);
        // Only the user's values, once each
        expect(afterReset.sent).toEqual(Object.entries(USER));
    });

    test("two overlapping first inits leave the user's settings on disk", async () => {
        const slow = () => ({ set: (key, value, cb) => setTimeout(() => cb(null, value), 5) });
        const a = init(slow());
        await new Promise((resolve) => setTimeout(resolve, 8)); // inside the default pass
        const b = init(slow());
        await Promise.all([a, b]);
        expect(onDisk()).toEqual(USER);
        expect(cfg.get("1po")).toBe(1);
    });

    test("two overlapping reconnects leave the user's settings on disk", async () => {
        const slow = () => ({ set: (key, value, cb) => setTimeout(() => cb(null, value), 5) });
        await init(slow());
        const a = init(slow());
        await new Promise((resolve) => setTimeout(resolve, 8));
        const b = init(slow());
        await Promise.all([a, b]);
        expect(onDisk()).toEqual(USER);
        expect(cfg.get("1po")).toBe(1);
    });

    test("a setting changed while a reconnect is being handled is kept", async () => {
        const slow = () => ({ set: (key, value, cb) => setTimeout(() => cb(null, value), 5) });
        await init(slow());
        const reinit = init(slow());
        await new Promise((resolve) => setTimeout(resolve, 3));
        await new Promise((resolve) => cfg.setMany({ di2po: 1 }, resolve));
        expect(onDisk().di2po).toBe(1);
        await reinit;
        expect(onDisk().di2po).toBe(1);
        expect(cfg.get("di2po")).toBe(1);
    });
});
