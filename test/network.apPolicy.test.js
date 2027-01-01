/*
 * The tool's own wifi access point is a fallback (Dec 2026).
 *
 * It shares the Pi's one radio with a joined wifi network. Running all the
 * time, and being bounced by anything that renamed it, it disturbed the
 * network people were actually using. It now comes up only when the tool has
 * neither Ethernet nor a joined wifi network, and goes down when either is
 * there. This is the decision itself (network/linux/raspberry-pi/ap_policy.js).
 */
"use strict";

var policy = require("../network/linux/raspberry-pi/ap_policy");

var ALLOWED = { allowed: true, held: false };

function run(settings, seenList) {
    var state = policy.newState();
    return seenList.map(function (seen) {
        return policy.decide(state, settings, seen);
    });
}

describe("access point fallback policy", function () {
    test("with Ethernet connected a running access point is taken down, after two checks", function () {
        var seen = { ethernet: true, wifi: false, ap: true };
        expect(run(ALLOWED, [seen, seen])).toEqual([null, "down"]);
    });

    test("with a wifi network joined a running access point is taken down", function () {
        var seen = { ethernet: false, wifi: true, ap: true };
        expect(run(ALLOWED, [seen, seen])).toEqual([null, "down"]);
    });

    test("with no network it comes up, but only after three checks in a row", function () {
        var seen = { ethernet: false, wifi: false, ap: false };
        expect(run(ALLOWED, [seen, seen, seen])).toEqual([null, null, "up"]);
    });

    test("a network that appears during the wait cancels the start", function () {
        var none = { ethernet: false, wifi: false, ap: false };
        var eth = { ethernet: true, wifi: false, ap: false };
        expect(run(ALLOWED, [none, none, eth, none, none])).toEqual([null, null, null, null, null]);
    });

    test("a one-check dropout of the network does not start it", function () {
        var eth = { ethernet: true, wifi: false, ap: false };
        var none = { ethernet: false, wifi: false, ap: false };
        expect(run(ALLOWED, [eth, none, eth, none, eth])).toEqual([null, null, null, null, null]);
    });

    test("nothing is done when it is already as wanted", function () {
        expect(run(ALLOWED, [{ ethernet: false, wifi: false, ap: true }])).toEqual([null]);
        expect(run(ALLOWED, [{ ethernet: true, wifi: true, ap: false }])).toEqual([null]);
    });

    test("turned off by the user: taken down at once and never started", function () {
        var off = { allowed: false, held: false };
        expect(run(off, [{ ethernet: false, wifi: false, ap: true }])).toEqual(["down"]);
        var none = { ethernet: false, wifi: false, ap: false };
        expect(run(off, [none, none, none, none])).toEqual([null, null, null, null]);
    });

    test("asked for by the user: kept up even with a network connected", function () {
        var held = { allowed: true, held: true };
        expect(run(held, [{ ethernet: true, wifi: true, ap: true }])).toEqual([null]);
        expect(run(held, [{ ethernet: true, wifi: true, ap: false }])).toEqual(["up"]);
    });
});

describe("reading what is connected", function () {
    var NMCLI = [
        "wlan0:connected",
        "eth0:connected",
        "lo:connected (externally)",
        "wlan0_ap:connected",
        "p2p-dev-wlan0:disconnected",
    ].join("\n");

    test("all three seen", function () {
        expect(policy.readDeviceStates(NMCLI, "1\n")).toEqual({ ethernet: true, wifi: true, ap: true });
    });

    test("Ethernet without a cable does not count, whatever the profile says", function () {
        expect(policy.readDeviceStates(NMCLI, "0\n").ethernet).toBe(false);
    });

    test("connecting is not connected", function () {
        var seen = policy.readDeviceStates("wlan0:connecting (getting IP configuration)\neth0:unavailable\nwlan0_ap:disconnected", "0");
        expect(seen).toEqual({ ethernet: false, wifi: false, ap: false });
    });

    test("the access point is not mistaken for the wifi client", function () {
        expect(policy.readDeviceStates("wlan0:disconnected\nwlan0_ap:connected", "0")).toEqual({
            ethernet: false,
            wifi: false,
            ap: true,
        });
    });
});
