/*
 * support_inbox.js
 *
 * Sends the diagnostic bundle (the zip behind "Download Diagnostic Logs") to
 * the support inbox service on labs, which emails it to ShopBot support.
 *
 * The tool has no mail account of its own. It uploads the zip over HTTPS and
 * the service does the emailing. When the tool cannot reach labs (no
 * internet on its side), the dashboard tries the same upload from the
 * browser, and failing that downloads the zip for the customer to email by
 * hand. See routes/log.js (POST /log/bundle/send) and the configuration
 * app's js/send_diagnostics.js.
 */
var http = require("http");
var https = require("https");
var url = require("url");

// Engine config `support_inbox_url` overrides this (testing against a local copy).
var DEFAULT_URL = "https://labs.shopbottools.com/support-inbox";
var UPLOAD_TIMEOUT_MS = 60 * 1000;

function clip(value, max) {
    return String(value === undefined || value === null ? "" : value)
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
        .trim()
        .slice(0, max);
}

// The address to upload to, with who-and-what in the query string.
//   meta - {machine, engine_id, version, name, email, note, filename}
function uploadUrl(base, meta) {
    meta = meta || {};
    var target = new url.URL(String(base || DEFAULT_URL).replace(/\/+$/, "") + "/v1/diagnostics");
    var fields = {
        machine: clip(meta.machine, 64),
        engine_id: clip(meta.engine_id, 64),
        version: clip(meta.version, 40),
        name: clip(meta.name, 80),
        email: clip(meta.email, 120),
        note: clip(meta.note, 1500),
        filename: clip(meta.filename, 120),
    };
    Object.keys(fields).forEach(function (key) {
        if (fields[key]) {
            target.searchParams.set(key, fields[key]);
        }
    });
    return target.toString();
}

// Upload a zip. callback(err) - err.message is fit to show the customer's log.
function upload(target, buffer, callback) {
    var parsed;
    try {
        parsed = new url.URL(target);
    } catch (e) {
        return callback(new Error("bad support inbox address"));
    }
    var transport = parsed.protocol === "http:" ? http : https;
    var done = false;
    function finish(err) {
        if (!done) {
            done = true;
            callback(err);
        }
    }
    var req = transport.request(
        {
            method: "POST",
            hostname: parsed.hostname,
            port: parsed.port || undefined,
            path: parsed.pathname + parsed.search,
            timeout: UPLOAD_TIMEOUT_MS,
            headers: {
                "Content-Type": "application/zip",
                "Content-Length": buffer.length,
                "User-Agent": "FabMo-Engine",
            },
        },
        function (res) {
            var chunks = [];
            res.on("data", function (chunk) {
                chunks.push(chunk);
            });
            res.on("end", function () {
                var answer = null;
                try {
                    answer = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                } catch (e) {
                    // not JSON: judged on the status code below
                }
                if (res.statusCode >= 200 && res.statusCode < 300 && answer && answer.status === "success") {
                    return finish(null);
                }
                finish(new Error((answer && answer.message) || "support inbox answered " + res.statusCode));
            });
        }
    );
    req.on("timeout", function () {
        req.destroy(new Error("support inbox did not answer"));
    });
    req.on("error", function (err) {
        finish(err);
    });
    req.end(buffer);
}

exports.DEFAULT_URL = DEFAULT_URL;
exports.uploadUrl = uploadUrl;
exports.upload = upload;
