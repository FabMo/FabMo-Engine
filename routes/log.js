var log = require("../log");
var fs = require('fs');
var path = require('path');

// Rate limiting for log saves to prevent excessive disk writes
var lastLogSave = 0;
var LOG_SAVE_COOLDOWN = 30000; // 30 seconds minimum between saves

// Excessive polling detection (warns clients polling too frequently without nosave=1)
var pollingTracker = {}; // { ip: { count: N, firstSeen: timestamp, lastWarned: timestamp } }
var POLLING_WINDOW = 10000; // 10 second window
var POLLING_THRESHOLD = 8;   // More than 8 requests in 10 seconds = excessive
var POLLING_WARN_COOLDOWN = 300000; // Warn once every 5 minutes per IP

/**
 * @apiGroup Log
 * @api {get} /log Get log
 * @apiDescription Get the contents of the debug log and save it to disk (rate-limited).
 *   A timestamped log file is created in /opt/fabmo/log, but no more than once per 30 seconds.
 *   Logs are automatically rotated to keep the 10 most recent files.
 *   For immediate saves without rate limiting, use POST /log/save.
 *   To skip auto-save entirely (e.g., for polling/monitoring), add ?nosave=1 query parameter.
 * 
 * @apiParam {String} [nosave] If "1" or "true", skip auto-save and only return log buffer
 */
// eslint-disable-next-line no-unused-vars
var getLog = function (req, res, next) {
    var now = Date.now();
    var nosave = req.query.nosave === '1' || req.query.nosave === 'true';
    var shouldSave = !nosave && (now - lastLogSave) > LOG_SAVE_COOLDOWN;
        // Track polling frequency to warn about excessive polling
    var ip = req.connection.remoteAddress || 'unknown';
    if (!nosave && ip !== 'unknown') {
        if (!pollingTracker[ip]) {
            pollingTracker[ip] = { count: 1, firstSeen: now, lastWarned: 0 };
        } else {
            var tracker = pollingTracker[ip];
            
            // Reset counter if window has expired
            if (now - tracker.firstSeen > POLLING_WINDOW) {
                tracker.count = 1;
                tracker.firstSeen = now;
            } else {
                tracker.count++;
                
                // Warn if excessive polling detected (and not warned recently)
                if (tracker.count > POLLING_THRESHOLD && (now - tracker.lastWarned) > POLLING_WARN_COOLDOWN) {
                    log.logger('routes').warn(
                        'EXCESSIVE LOG POLLING detected from ' + ip + ': ' + tracker.count + 
                        ' requests in ' + (now - tracker.firstSeen) + 'ms. ' +
                        'This may cause G2 disconnects! Use ?nosave=1 and reduce polling frequency to 10+ seconds.'
                    );
                    tracker.lastWarned = now;
                }
            }
        }
    }
        // Log who's requesting (for debugging excessive polling)
    var userAgent = req.headers['user-agent'] || 'unknown';
    var saveReason = nosave ? 'NO - nosave param' : (shouldSave ? 'YES' : 'NO - cooldown active');
    log.logger('routes').debug('Log request from: ' + (req.connection.remoteAddress || 'unknown') + 
                                ' UA: ' + userAgent.substring(0, 50) +
                                ' (save: ' + saveReason + ')');
    
    // Get log buffer to return
    var body = log.getLogBuffer();
    
    // Save log to disk asynchronously (but only if cooldown elapsed)
    if (shouldSave) {
        lastLogSave = now;
        log.logger('routes').info('Log request received - saving log to disk');
        
        try {
            var dir = require('../config').getDataDir('log');
            var fn = 'fabmo-' + Date.now() + '-log.txt';
            var filename = path.join(dir, fn);
            
            fs.writeFile(filename, body, function(err) {
                if (err) {
                    log.logger('routes').error("Failed to save log on GET: " + err);
                } else {
                    log.logger('routes').info("Log saved to " + filename);
                    
                    // Rotate logs asynchronously (keeps 10 most recent)
                    log.rotateLogs(30, function(rotateErr) {
                        if (rotateErr) {
                            log.logger('routes').error("Error rotating logs: " + rotateErr);
                        }
                    });
                }
            });
        } catch(e) {
            log.logger('routes').error("Exception saving log on GET: " + e);
        }
    }
    
    // Return log buffer immediately (don't wait for save to complete)
    res.setHeader("content-type", "text/plain");
    res.send(body);
    next();
};

/**
 * @apiGroup Log
 * @api {post} /log/save Save current log
 * @apiDescription Save the current log buffer to disk as fabmo-user-saved-<timestamp>-log.txt.
 *   Saves are rate-limited to one per 30 seconds: a request inside the cooldown succeeds
 *   without writing and returns the previous file with `throttled: true`.
 *   Logs ending a run in error are saved by the engine itself (fabmo-error-*), not by clients.
 * @apiSuccess {String} status `success`
 * @apiSuccess {Object} data `filename`, `path`, and `throttled`
 */
var saveLog = function (req, res, next) {
    log.logger('routes').info('Explicit save log request received');
    log.saveCurrentLogThrottled('user-saved', LOG_SAVE_COOLDOWN, function (err, filename, throttled) {
        if (err) {
            log.logger('routes').error("Failed to save log: " + err);
            res.json({
                status: 'error',
                message: 'Failed to save log: ' + err.message
            });
        } else {
            if (throttled) {
                log.logger('routes').info("Save log request inside cooldown - not saved again");
            } else {
                log.logger('routes').info("User explicitly saved log to " + filename);
            }
            res.json({
                status: 'success',
                data: {
                    filename: filename ? path.basename(filename) : null,
                    path: filename,
                    throttled: throttled
                }
            });
        }
        next();
    });
};

/**
 * @apiGroup Log
 * @api {get} /flight Get log
 * @apiDescription Get the contents of the debug log
 */
// eslint-disable-next-line no-unused-vars
var getFlightLog = function (req, res, next) {
    try {
        res.json(log.getFlightLog());
    } catch (e) {
        res.send(503, e.message);
    }
    next();
};

/**
 * @apiGroup Log
 * @api {delete} /log Clear log
 * @apiDescription Clear the debug log.
 * @apiSuccess {String} status `success`
 * @apiSuccess {Object} data null
 */
// eslint-disable-next-line no-unused-vars
var clearLog = function (req, res, next) {
    var answer = {
        status: "success",
        data: null,
    };
    log.clearLogBuffer();
    res.json(answer);
    next();
};

// Settings files that go into the diagnostic bundle under config/. Support
// needs these to read a log: which inputs are Limit/Stop, whether limits are
// on, the stored $variables, what G2 was last told. Deliberately a fixed
// list: user.json (password hashes) and auth_secret never leave the tool.
var BUNDLE_CONFIG_FILES = [
    "machine.json",
    "g2.json",
    "opensbp.json",
    "instance.json",
    "macros_meta.json",
    "engine.json",
    "updater.json",
];
// Only these can hold credentials (engine password, saved wifi networks);
// they go in only after redaction, never as raw text.
var BUNDLE_CONFIG_REDACTED = { "engine.json": true, "updater.json": true };
var SENSITIVE_KEY = /pass|secret|token|psk|credential|wifi_networks|^key$|_key$/i;

// Copy of a settings object with anything that could be a credential replaced.
function redactConfig(value) {
    if (Array.isArray(value)) {
        return value.map(redactConfig);
    }
    if (value && typeof value === "object") {
        var out = {};
        Object.keys(value).forEach(function (k) {
            out[k] = SENSITIVE_KEY.test(k) ? "[removed]" : redactConfig(value[k]);
        });
        return out;
    }
    return value;
}

// Add the settings files to the zip. A file that is not valid JSON goes in
// as-is (that damage is itself the finding) unless it is one that can hold
// credentials, which is then left out and noted.
function addConfigToBundle(zip, configDir, skipped) {
    BUNDLE_CONFIG_FILES.forEach(function (name) {
        var text;
        try {
            text = fs.readFileSync(path.join(configDir, name), "utf8");
        } catch (e) {
            if (e.code !== "ENOENT") {
                skipped.push("config/" + name + " (" + e.message + ")");
            }
            return;
        }
        if (BUNDLE_CONFIG_REDACTED[name]) {
            try {
                text = JSON.stringify(redactConfig(JSON.parse(text)), null, 2);
            } catch (e) {
                skipped.push("config/" + name + " (not valid JSON; left out because it can hold passwords)");
                return;
            }
        }
        zip.addFile("config/" + name, Buffer.from(text));
    });
}

/**
 * @apiGroup Log
 * @api {get} /log/bundle Download diagnostic bundle
 * @apiDescription Download a zip of everything support needs to diagnose a
 *   problem (notably G2 disconnects): every file in the log directory —
 *   including the fabmo-g2-disconnect-* log/flight/system captures — plus
 *   the CURRENT in-memory log buffer and a fresh system snapshot taken at
 *   download time, and the settings files under config/ (passwords,
 *   saved wifi networks and the user list are left out). The customer clicks one button in the config app and
 *   emails the resulting file.
 */
// Build the diagnostic zip. callback(err, {filename, buffer})
function buildLogBundle(callback) {
    var AdmZip = require("adm-zip");
    var diagnostics = require("../diagnostics");
    var config = require("../config");

    diagnostics.captureSystemSnapshot(function (snapErr, snapshotText) {
        try {
            var zip = new AdmZip();
            var dir = config.getDataDir("log");
            var skipped = [];
            fs.readdirSync(dir).forEach(function (f) {
                var full = path.join(dir, f);
                try {
                    if (fs.statSync(full).isFile()) {
                        zip.addLocalFile(full);
                    }
                } catch (e) {
                    skipped.push(f + " (" + e.message + ")");
                }
            });
            zip.addFile("current-log.txt", Buffer.from(log.getLogBuffer() || ""));
            zip.addFile("system-snapshot-now.txt", Buffer.from(snapshotText || "snapshot failed"));
            // How manual jog gestures have been ending (lost-release
            // backstops firing); the per-event history is the
            // manual-gesture-anomalies.log picked up from the log dir above.
            try {
                zip.addFile(
                    "manual-gestures.txt",
                    Buffer.from(require("../runtime/manual/gesture_log").summary())
                );
            } catch (e) {
                skipped.push("manual-gestures.txt (" + e.message + ")");
            }
            // Pi supply dips and engine/Pi restarts; the history across
            // reboots is power-events.log, picked up from the log dir above.
            try {
                zip.addFile("power-events.txt", Buffer.from(require("../power_log").summary()));
            } catch (e) {
                skipped.push("power-events.txt (" + e.message + ")");
            }
            // The settings the log was produced under (credentials removed).
            try {
                addConfigToBundle(zip, config.getDataDir("config"), skipped);
            } catch (e) {
                skipped.push("config/ (" + e.message + ")");
            }
            // Which machine profile this tool was assigned.
            try {
                zip.addFile("config/fabmo-def.json", fs.readFileSync("/fabmo-def/fabmo-def.json"));
            } catch (e) {
                if (e.code !== "ENOENT") {
                    skipped.push("config/fabmo-def.json (" + e.message + ")");
                }
            }
            if (skipped.length) {
                zip.addFile("bundle-warnings.txt", Buffer.from("Files skipped:\n" + skipped.join("\n")));
            }

            var machineName = "fabmo";
            try {
                machineName = (config.engine.get("machine_name") || "fabmo")
                    .replace(/[^a-zA-Z0-9_-]+/g, "_");
            } catch (e) {
                /* default stands */
            }
            var stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
            var filename = "fabmo-diagnostics-" + machineName + "-" + stamp + ".zip";
            // Network state and history: link drops, wifi, DHCP mode, and when
            // browsers connected and dropped (network_diagnostics.js).
            require("../network_diagnostics").captureNetworkSnapshot(function (netErr, networkText) {
                try {
                    zip.addFile("network-snapshot.txt", Buffer.from(networkText || "network snapshot failed"));
                    callback(null, { filename: filename, buffer: zip.toBuffer() });
                } catch (e) {
                    callback(e);
                }
            });
        } catch (e) {
            callback(e);
        }
    });
}

var getLogBundle = function (req, res, next) {
    var routeLog = log.logger("routes");
    buildLogBundle(function (err, bundle) {
        if (err) {
            routeLog.error("Could not build diagnostic bundle: " + err.message);
            res.json({ status: "error", message: "Could not build diagnostic bundle: " + err.message });
            return next();
        }
        routeLog.info("Serving diagnostic bundle " + bundle.filename + " (" + bundle.buffer.length + " bytes)");
        res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Disposition": 'attachment; filename="' + bundle.filename + '"',
            "Content-Length": bundle.buffer.length,
        });
        res.write(bundle.buffer);
        res.end();
        next();
    });
};

/**
 * @apiGroup Log
 * @api {post} /log/bundle/send Send the diagnostic bundle to ShopBot support
 * @apiDescription Builds the same zip as GET /log/bundle and uploads it to the
 *   support inbox on labs, which emails it to support. Body: {name, email,
 *   note}, all optional. Always answers "success"; `data.sent` says whether
 *   the tool got it there. When it did not (`sent: false`, typically no
 *   internet on the tool's side), `data.relay_url` is where the browser can
 *   upload the zip itself.
 */
var sendLogBundle = function (req, res, next) {
    var config = require("../config");
    var inbox = require("../support_inbox");
    var routeLog = log.logger("routes");
    var body = req.body && typeof req.body === "object" ? req.body : req.params || {};

    buildLogBundle(function (err, bundle) {
        if (err) {
            routeLog.error("Could not build diagnostic bundle: " + err.message);
            res.json({ status: "error", message: "Could not build diagnostic bundle: " + err.message });
            return next();
        }
        var version = "";
        try {
            version = (require("../engine").version || {}).number || "";
        } catch (e) {
            // a nicety
        }
        var target;
        try {
            target = inbox.uploadUrl(config.engine.get("support_inbox_url"), {
                machine: config.engine.get("machine_name"),
                engine_id: config.engine.get("engine_id"),
                version: version,
                name: body.name,
                email: body.email,
                note: body.note,
                filename: bundle.filename,
            });
        } catch (e) {
            res.json({ status: "error", message: "Could not address the support inbox: " + e.message });
            return next();
        }
        inbox.upload(target, bundle.buffer, function (sendErr) {
            if (sendErr) {
                routeLog.info("Diagnostic bundle not sent by the tool (" + sendErr.message + "); the browser may try");
                res.json({
                    status: "success",
                    data: { sent: false, reason: sendErr.message, relay_url: target, filename: bundle.filename },
                });
            } else {
                routeLog.info("Diagnostic bundle " + bundle.filename + " sent to ShopBot support");
                res.json({ status: "success", data: { sent: true, filename: bundle.filename } });
            }
            next();
        });
    });
};

// What a diagnosis starts from, in one read: the Pi's power events, the last
// of the flight recorder (the traffic with the motion controller), and which
// saved logs there are. Read-only; used by the Assistant's machine tools.
var getDiagnostics = function (req, res, next) {
    var out = {};
    try {
        out.power = require("../power_log").summary();
    } catch (e) {
        out.power = "not available (" + e.message + ")";
    }
    try {
        var flight = log.getFlightLog() || {};
        var records = flight.records || [];
        out.flight = { info: flight.info, records: records.slice(-150), total: records.length };
    } catch (e) {
        out.flight = { error: e.message };
    }
    try {
        var dir = require("../config").getDataDir("log");
        out.saved_logs = fs.readdirSync(dir).sort().slice(-20);
    } catch (e) {
        out.saved_logs = [];
    }
    res.json({ status: "success", data: out });
    next();
};

module.exports = function (server) {
    server.get("/log/diagnostics", getDiagnostics);
    server.get("/log", getLog);
    server.post("/log/save", saveLog);
    server.del("/log", clearLog);
    server.get("/flight", getFlightLog);
    server.get("/log/bundle", getLogBundle);
    server.post("/log/bundle/send", sendLogBundle);
};

// For tests.
module.exports.redactConfig = redactConfig;
module.exports.addConfigToBundle = addConfigToBundle;
