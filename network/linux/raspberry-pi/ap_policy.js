/*
 * ap_policy.js
 *
 * When the tool's own wifi access point (wlan0_ap) should be on the air.
 *
 * The Pi has one radio. The access point and a joined wifi network share it,
 * so the access point costs the joined network airtime, and every time the
 * access point is taken down or brought up the joined network is disturbed
 * as well. It used to run all the time. A field tool in Dec 2026 logged the
 * access point being stopped and restarted about every 27 seconds for a whole
 * session, with dashboard connections dropping throughout.
 *
 * The access point is now a fallback: it is for reaching a tool that has no
 * other way in. It comes up when the tool has had no Ethernet link and no
 * joined wifi network for a little while, and goes down once either is there.
 *
 * This file is only the decision. It is kept free of side effects so it can
 * be tested; index.js feeds it what it sees and carries out what it returns.
 */
"use strict";

// How many checks in a row the picture has to hold before acting. Checks are
// 10 s apart (see index.js). Coming up is the slower of the two: at power-on
// Ethernet and wifi take time to connect, and an access point that pops up
// and vanishes during boot is exactly the churn this is here to end.
var UP_AFTER_CHECKS = 3;
var DOWN_AFTER_CHECKS = 2;

function newState() {
    return { wantUp: 0, wantDown: 0 };
}

// Decide what to do about the access point.
//   state    - from newState(); updated in place
//   settings - { allowed: the user has not turned the access point off,
//                held: the user asked for it explicitly, keep it on }
//   seen     - { ethernet: link up with an address, wifi: joined to a network,
//                ap: the access point is up now }
// Returns "up", "down" or null (leave it alone).
function decide(state, settings, seen) {
    var want;
    var immediate = false;
    if (!settings.allowed) {
        want = false; // turned off by the user: never on
        immediate = true;
    } else if (settings.held) {
        want = true; // asked for by the user: on, whatever else is connected
        immediate = true;
    } else {
        want = !seen.ethernet && !seen.wifi;
    }

    if (want === !!seen.ap) {
        state.wantUp = 0;
        state.wantDown = 0;
        return null;
    }
    if (want) {
        state.wantDown = 0;
        state.wantUp += 1;
        if (immediate || state.wantUp >= UP_AFTER_CHECKS) {
            state.wantUp = 0;
            return "up";
        }
        return null;
    }
    state.wantUp = 0;
    state.wantDown += 1;
    if (immediate || state.wantDown >= DOWN_AFTER_CHECKS) {
        state.wantDown = 0;
        return "down";
    }
    return null;
}

// Read `nmcli -t -f DEVICE,STATE dev` output into what decide() needs.
// ethernetCarrier - contents of /sys/class/net/eth0/carrier ("1" = cable in);
//                   a static-address profile can look connected without one.
function readDeviceStates(nmcliOutput, ethernetCarrier) {
    var seen = { ethernet: false, wifi: false, ap: false };
    String(nmcliOutput || "")
        .split("\n")
        .forEach(function (line) {
            var parts = line.split(":");
            var device = parts[0];
            // "connected", not "connected (externally)" or "connecting (...)"
            var connected = parts[1] === "connected";
            if (device === "eth0") {
                seen.ethernet = connected && String(ethernetCarrier).trim() !== "0";
            } else if (device === "wlan0") {
                seen.wifi = connected;
            } else if (device === "wlan0_ap") {
                seen.ap = connected;
            }
        });
    return seen;
}

exports.newState = newState;
exports.decide = decide;
exports.readDeviceStates = readDeviceStates;
exports.UP_AFTER_CHECKS = UP_AFTER_CHECKS;
exports.DOWN_AFTER_CHECKS = DOWN_AFTER_CHECKS;
