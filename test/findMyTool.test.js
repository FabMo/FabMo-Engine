/*
 * find_my_tool.js — what the tool reports to the finder service.
 *
 * The rule that matters: only private-network addresses leave the tool, and
 * never the fixed direct-cable / access-point addresses or a tunnel address.
 */
jest.mock("../log", function () {
    var quiet = { info: function () {}, debug: function () {}, warn: function () {}, error: function () {} };
    return {
        logger: function () {
            return quiet;
        },
    };
});

var finder = require("../find_my_tool");

var SETTINGS = { engine_id: "1b5534abc", machine_name: "Shop Tool", server_port: 80 };

function v4(address, internal) {
    return { address: address, family: "IPv4", internal: !!internal };
}

describe("find_my_tool", function () {
    test("private address ranges only", function () {
        expect(finder.isPrivateIPv4("10.0.0.5")).toBe(true);
        expect(finder.isPrivateIPv4("172.16.0.1")).toBe(true);
        expect(finder.isPrivateIPv4("172.31.255.1")).toBe(true);
        expect(finder.isPrivateIPv4("192.168.1.198")).toBe(true);
        expect(finder.isPrivateIPv4("172.32.0.1")).toBe(false);
        expect(finder.isPrivateIPv4("100.101.102.103")).toBe(false); // support tunnel
        expect(finder.isPrivateIPv4("169.254.3.4")).toBe(false);
        expect(finder.isPrivateIPv4("8.8.8.8")).toBe(false);
        expect(finder.isPrivateIPv4("192.168.1.999")).toBe(false);
        expect(finder.isPrivateIPv4("fe80::1")).toBe(false);
        expect(finder.isPrivateIPv4(undefined)).toBe(false);
    });

    test("reports network addresses, ethernet first", function () {
        var report = finder.buildReport(
            SETTINGS,
            {
                lo: [v4("127.0.0.1", true)],
                wlan0: [v4("192.168.1.198"), { address: "fe80::1", family: "IPv6", internal: false }],
                eth0: [v4("10.0.4.20")],
            },
            "shop-tool",
            "4.2.70"
        );
        expect(report).toEqual({
            engine_id: "1b5534abc",
            name: "Shop Tool",
            hostname: "shop-tool",
            port: 80,
            version: "4.2.70",
            addresses: [
                { ip: "10.0.4.20", kind: "ethernet" },
                { ip: "192.168.1.198", kind: "wifi" },
            ],
        });
    });

    test("leaves out the fixed direct and access-point addresses and the tunnel", function () {
        var addresses = finder.reportableAddresses({
            eth0: [v4("192.168.44.1")],
            wlan0_ap: [v4("192.168.42.1")],
            tailscale0: [v4("100.90.1.2")],
            wlan0: [v4("192.168.0.12")],
        });
        expect(addresses).toEqual([{ ip: "192.168.0.12", kind: "wifi" }]);
    });

    test("nothing to report on a direct cable alone, or without an engine id", function () {
        expect(finder.buildReport(SETTINGS, { eth0: [v4("192.168.44.1")] }, "h", "1")).toBe(null);
        expect(finder.buildReport({ machine_name: "x" }, { eth0: [v4("10.0.0.2")] }, "h", "1")).toBe(null);
    });

    test("numeric family (older Node) is accepted", function () {
        var addresses = finder.reportableAddresses({ eth0: [{ address: "10.1.1.1", family: 4, internal: false }] });
        expect(addresses).toEqual([{ ip: "10.1.1.1", kind: "ethernet" }]);
    });

    test("on unless explicitly turned off", function () {
        expect(finder.isEnabled(undefined)).toBe(true);
        expect(finder.isEnabled("on")).toBe(true);
        expect(finder.isEnabled(true)).toBe(true);
        expect(finder.isEnabled("off")).toBe(false);
        expect(finder.isEnabled(false)).toBe(false);
    });
});
