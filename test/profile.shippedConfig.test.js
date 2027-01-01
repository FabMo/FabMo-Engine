/*jshint esversion: 6 */
//
// profile_reconcile.shippedConfig: the configuration a tool's profile ships with (the default
// profile with the tool's profile laid over it). The Fill-In sheets show these values as the
// "default" of a setting (GET /opensbp/sysvars/defaults).

const reconcile = require("../profile_reconcile");
const sysvars = require("../runtime/opensbp/sysvars.json");

describe("shippedConfig", () => {
    test("the default profile gives the three parts of the config tree", () => {
        const c = reconcile.shippedConfig("default");
        expect(Object.keys(c).sort()).toEqual(["driver", "machine", "opensbp"]);
        expect(c.machine.units).toBe("in");
        expect(typeof c.opensbp.movexy_speed).toBe("number");
    });

    test("a profile's own values win over the default profile's", () => {
        const base = reconcile.shippedConfig("default");
        const prs = reconcile.shippedConfig("fabmo-profile-prsalpha");
        expect(prs.machine.envelope.xmax).toBeGreaterThan(base.machine.envelope.xmax);
        // ...and what the profile does not mention still comes from the default profile
        expect(prs.opensbp.cutterDia).toBe(base.opensbp.cutterDia);
    });

    test("a profile is found by its display name, and an unknown name falls back to default", () => {
        const byDir = reconcile.shippedConfig("fabmo-profile-prsalpha");
        expect(reconcile.shippedConfig("PRSalpha").machine.envelope).toEqual(byDir.machine.envelope);
        expect(reconcile.shippedConfig("no such profile").machine.envelope).toEqual(
            reconcile.shippedConfig("default").machine.envelope,
        );
    });

    test("every system variable kept in the config tree points into one of the three parts", () => {
        const parts = Object.keys(reconcile.shippedConfig("default"));
        const roots = Object.keys(sysvars)
            .filter((n) => sysvars[n].config)
            .map((n) => sysvars[n].config.split(".")[0]);
        expect(roots.filter((r) => parts.indexOf(r) === -1)).toEqual([]);
    });
});
