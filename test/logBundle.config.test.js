// The diagnostic bundle carries the settings files so support can read a log
// against the settings it was produced under -- without any credentials.
var fs = require("fs");
var os = require("os");
var path = require("path");
var AdmZip = require("adm-zip");
var bundle = require("../routes/log");

describe("diagnostic bundle: settings files", function () {
    var dir;
    beforeEach(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabmo-bundle-"));
    });
    afterEach(function () {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function entries(zip) {
        return zip.getEntries().map(function (e) {
            return e.entryName;
        });
    }

    test("machine settings go in unchanged", function () {
        var text = JSON.stringify({ di1ac: "limit", limits_on: true });
        fs.writeFileSync(path.join(dir, "machine.json"), text);
        var zip = new AdmZip();
        var skipped = [];
        bundle.addConfigToBundle(zip, dir, skipped);
        expect(zip.readAsText("config/machine.json")).toBe(text);
        expect(skipped).toEqual([]);
    });

    test("passwords and saved wifi networks are removed", function () {
        fs.writeFileSync(
            path.join(dir, "engine.json"),
            JSON.stringify({
                machine_name: "bench",
                password: "hunter2",
                network: { wifi: { mode: "ap", wifi_networks: [{ ssid: "shop", password: "pw" }] } },
            })
        );
        var zip = new AdmZip();
        bundle.addConfigToBundle(zip, dir, []);
        var out = zip.readAsText("config/engine.json");
        expect(out).not.toMatch(/hunter2|shop|"pw"/);
        var parsed = JSON.parse(out);
        expect(parsed.machine_name).toBe("bench");
        expect(parsed.network.wifi.mode).toBe("ap");
        expect(parsed.password).toBe("[removed]");
    });

    test("the user list and the auth secret never go in", function () {
        fs.writeFileSync(path.join(dir, "user.json"), JSON.stringify({ admin: { password: "hash" } }));
        fs.writeFileSync(path.join(dir, "auth_secret"), "s3cret");
        var zip = new AdmZip();
        bundle.addConfigToBundle(zip, dir, []);
        expect(entries(zip)).toEqual([]);
    });

    test("a damaged settings file goes in as-is, unless it can hold a password", function () {
        fs.writeFileSync(path.join(dir, "machine.json"), '{"di1ac": "lim');
        fs.writeFileSync(path.join(dir, "engine.json"), '{"password": "hunter2", ');
        var zip = new AdmZip();
        var skipped = [];
        bundle.addConfigToBundle(zip, dir, skipped);
        expect(entries(zip)).toEqual(["config/machine.json"]);
        expect(skipped.length).toBe(1);
        expect(skipped[0]).toMatch(/engine\.json/);
    });
});
