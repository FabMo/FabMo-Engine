// The HTTP API used to answer anyone who could reach the tool, and any web
// page open on the shop network: no login was needed to run G-code, change
// settings or stop the engine. apiGate is what closes that, so who it lets
// through is pinned down here.
jest.mock("../machine", () => ({}));
jest.mock("../config", () => ({ user: {} }));
jest.mock("../config/user_config", () => ({ ROLES: {}, normalizeRole: () => "admin" }));
jest.mock("../log", () => ({ logger: () => ({ warn() {}, info() {}, debug() {}, error() {} }) }));

const { apiGate, isTrustedRequest } = require("../authentication");

function run(opts) {
    const req = {
        method: opts.method || "GET",
        headers: Object.assign({ host: "192.168.1.20" }, opts.headers || {}),
        connection: { remoteAddress: opts.from || "192.168.1.50" },
        user: opts.user,
        getPath: () => opts.path,
    };
    const res = { code: null, send(code) { this.code = code; } };
    let passed = false;
    apiGate(req, res, () => { passed = true; });
    return passed ? "pass" : res.code;
}

const user = { username: "admin" };

describe("apiGate: no login", () => {
    test("anything that changes the machine is refused", () => {
        ["/code", "/job", "/jobs/queue/run", "/config", "/firmware/update", "/g2/raw", "/network/wifi/connect"].forEach((path) => {
            expect(run({ method: "POST", path })).toBe(401);
        });
        expect(run({ method: "DELETE", path: "/job/3" })).toBe(401);
    });

    test("ordinary reads stay open so the dashboard and login page load", () => {
        ["/status", "/version", "/jobs/queue", "/apps", "/i18n/dict/en", "/network/identity", "/config"].forEach((path) => {
            expect(run({ path })).toBe("pass");
        });
    });

    test("reads that stop the engine or give away secrets are refused", () => {
        ["/kill", "/network/wifi/config", "/log", "/log/bundle", "/history/export", "/snapshots/mine/download"].forEach((path) => {
            expect(run({ path })).toBe(401);
        });
    });

    test("logging in is allowed", () => {
        expect(run({ method: "POST", path: "/authentication/login" })).toBe("pass");
    });

    test("CORS preflight is allowed", () => {
        expect(run({ method: "OPTIONS", path: "/code" })).toBe("pass");
    });
});

describe("apiGate: logged in", () => {
    test("changes from the dashboard pass", () => {
        expect(run({ method: "POST", path: "/code", user, headers: { origin: "http://192.168.1.20" } })).toBe("pass");
        expect(run({ method: "POST", path: "/code", user })).toBe("pass");
        expect(run({ path: "/kill", user })).toBe("pass");
    });

    test("the updater on the next port counts as the same machine", () => {
        expect(run({ method: "POST", path: "/code", user, headers: { host: "fabmo.local", origin: "http://fabmo.local:81" } })).toBe("pass");
    });

    test("a page on another site riding the login is refused", () => {
        expect(run({ method: "POST", path: "/code", user, headers: { origin: "https://evil.example" } })).toBe(403);
        expect(run({ path: "/kill", user, headers: { origin: "http://192.168.1.99" } })).toBe(403);
    });
});

describe("apiGate: the machine itself", () => {
    test("loopback passes without a login (updater, local scripts)", () => {
        ["127.0.0.1", "::1", "::ffff:127.0.0.1"].forEach((from) => {
            expect(run({ method: "POST", path: "/code", from })).toBe("pass");
        });
    });

    test("X-Forwarded-For cannot pretend to be loopback", () => {
        expect(run({ method: "POST", path: "/code", headers: { "x-forwarded-for": "127.0.0.1" } })).toBe(401);
    });
});

describe("isTrustedRequest", () => {
    test("a login or loopback is trusted, anyone else is not", () => {
        expect(isTrustedRequest({ user, connection: { remoteAddress: "10.0.0.5" } })).toBe(true);
        expect(isTrustedRequest({ connection: { remoteAddress: "127.0.0.1" } })).toBe(true);
        expect(isTrustedRequest({ connection: { remoteAddress: "10.0.0.5" } })).toBe(false);
    });
});
