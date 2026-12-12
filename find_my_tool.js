/*
 * find_my_tool.js
 *
 * Lets the "find my tool" page on labs.shopbottools.com list this tool for
 * people on the same network.
 *
 * A web page cannot search a local network, so the tool tells the finder
 * service where it is: every few minutes (and when its addresses change) it
 * posts its name and local addresses. The service files that under the public
 * address the request came from, and shows it only to browsers arriving from
 * that same public address. Nothing is sent when the tool has no address on a
 * real network, or when the setting (engine config `find_my_tool`) is "off".
 *
 * What is sent: machine name, host name, engine id, engine version, the port
 * the dashboard is on, and the tool's private IPv4 addresses. The fixed
 * direct-cable and access-point addresses are left out (the page already
 * knows them), as is anything that is not a private-network address.
 */
var os = require("os");
var http = require("http");
var https = require("https");
var url = require("url");
var log = require("./log").logger("find");

// Where the finder service lives. Engine config `find_my_tool_url` overrides
// it (for testing against a local copy of the service).
var DEFAULT_URL = "https://labs.shopbottools.com/find";

var CHECKIN_INTERVAL_MS = 5 * 60 * 1000; // the service forgets a tool after 15 minutes
var WATCH_INTERVAL_MS = 30 * 1000; // how often to look for an address change (local, no traffic)
var FIRST_CHECKIN_MS = 20 * 1000;
var REQUEST_TIMEOUT_MS = 10 * 1000;

// Addresses the tool gives itself; the same on every tool, so no use to the service.
var FIXED_ADDRESSES = ["192.168.44.1", "192.168.42.1"];

var timer = null;
var lastSent = 0;
var lastAddresses = "";
var lastOutcome = null;

// True for 10.x.x.x, 172.16-31.x.x and 192.168.x.x only.
function isPrivateIPv4(address) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address || "");
    if (!m) {
        return false;
    }
    var a = Number(m[1]);
    var b = Number(m[2]);
    if (a > 255 || b > 255 || Number(m[3]) > 255 || Number(m[4]) > 255) {
        return false;
    }
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function interfaceKind(name) {
    if (/^(eth|en)/.test(name)) {
        return "ethernet";
    }
    if (/^wl/.test(name)) {
        return "wifi";
    }
    return "other";
}

// The addresses worth reporting, from an os.networkInterfaces() result.
function reportableAddresses(interfaces) {
    var found = [];
    Object.keys(interfaces || {}).forEach(function (name) {
        (interfaces[name] || []).forEach(function (entry) {
            var isV4 = entry.family === "IPv4" || entry.family === 4;
            if (!isV4 || entry.internal) {
                return;
            }
            if (!isPrivateIPv4(entry.address) || FIXED_ADDRESSES.indexOf(entry.address) !== -1) {
                return;
            }
            found.push({ ip: entry.address, kind: interfaceKind(name) });
        });
    });
    // Ethernet first: it is the address least likely to change.
    found.sort(function (x, y) {
        var order = { ethernet: 0, wifi: 1, other: 2 };
        return order[x.kind] - order[y.kind] || (x.ip < y.ip ? -1 : x.ip > y.ip ? 1 : 0);
    });
    return found;
}

// Build the body of a check-in, or null when there is nothing to report.
//   settings - {engine_id, machine_name, server_port}
function buildReport(settings, interfaces, hostname, version) {
    var addresses = reportableAddresses(interfaces);
    if (!addresses.length || !settings || !settings.engine_id) {
        return null;
    }
    return {
        engine_id: String(settings.engine_id),
        name: String(settings.machine_name || hostname || "FabMo"),
        hostname: String(hostname || ""),
        port: Number(settings.server_port) || 80,
        version: String(version || ""),
        addresses: addresses,
    };
}

// Only an explicit "off" (or false) turns it off, so tools whose saved
// configuration predates the setting take part.
function isEnabled(value) {
    return !(value === "off" || value === false || value === "false");
}

function post(target, body, callback) {
    var parsed;
    try {
        parsed = new url.URL(target.replace(/\/+$/, "") + "/v1/checkin");
    } catch (e) {
        return callback(new Error("bad finder address: " + target));
    }
    var data = Buffer.from(JSON.stringify(body));
    var transport = parsed.protocol === "http:" ? http : https;
    var done = false;
    function finish(err, status) {
        if (!done) {
            done = true;
            callback(err, status);
        }
    }
    var req = transport.request(
        {
            method: "POST",
            hostname: parsed.hostname,
            port: parsed.port || undefined,
            path: parsed.pathname,
            // The page matches tools to browsers by public IPv4 address.
            family: 4,
            timeout: REQUEST_TIMEOUT_MS,
            headers: {
                "Content-Type": "application/json",
                "Content-Length": data.length,
                "User-Agent": "FabMo-Engine",
            },
        },
        function (res) {
            res.resume();
            res.on("end", function () {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    finish(null, res.statusCode);
                } else {
                    finish(new Error("finder answered " + res.statusCode), res.statusCode);
                }
            });
        }
    );
    req.on("timeout", function () {
        req.destroy(new Error("finder did not answer"));
    });
    req.on("error", function (err) {
        finish(err);
    });
    req.end(data);
}

// One pass: send a check-in if one is due. `force` sends regardless of timing.
function tick(force, callback) {
    callback = callback || function () {};
    var config = require("./config");
    var engineConfig = config.engine;
    if (!engineConfig || !isEnabled(engineConfig.get("find_my_tool"))) {
        lastAddresses = "";
        return callback(null, "off");
    }
    var version = "";
    try {
        version = (require("./engine").version || {}).number || "";
    } catch (e) {
        // version is a nicety
    }
    var report = buildReport(
        {
            engine_id: engineConfig.get("engine_id"),
            machine_name: engineConfig.get("machine_name"),
            server_port: engineConfig.get("server_port"),
        },
        os.networkInterfaces(),
        os.hostname(),
        version
    );
    if (!report) {
        lastAddresses = "";
        return callback(null, "nothing to report");
    }
    var addresses = JSON.stringify(report.addresses) + report.name;
    var due = Date.now() - lastSent >= CHECKIN_INTERVAL_MS;
    if (!force && !due && addresses === lastAddresses) {
        return callback(null, "not due");
    }
    lastSent = Date.now();
    lastAddresses = addresses;
    post(engineConfig.get("find_my_tool_url") || DEFAULT_URL, report, function (err) {
        var outcome = err ? "failed: " + err.message : "ok";
        // Say so once per change, not every five minutes.
        if (outcome !== lastOutcome) {
            if (err) {
                log.info("Could not check in with the tool finder (" + err.message + ")");
            } else {
                log.info("Checked in with the tool finder");
            }
            lastOutcome = outcome;
        }
        callback(err, outcome);
    });
}

function start() {
    if (timer) {
        return;
    }
    setTimeout(function () {
        tick(true);
    }, FIRST_CHECKIN_MS).unref();
    timer = setInterval(function () {
        tick(false);
    }, WATCH_INTERVAL_MS);
    timer.unref();
}

function stop() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

exports.start = start;
exports.stop = stop;
exports.tick = tick;
exports.buildReport = buildReport;
exports.reportableAddresses = reportableAddresses;
exports.isPrivateIPv4 = isPrivateIPv4;
exports.isEnabled = isEnabled;
exports.DEFAULT_URL = DEFAULT_URL;
