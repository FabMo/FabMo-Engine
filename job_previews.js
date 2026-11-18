/*
 * job_previews.js
 *
 * Top-down toolpath previews for job files, shown on hover in the job lists
 * (Job Manager history, Console Jobs card).
 *
 * One SVG per job FILE, not per job: re-runs of a file share its file_id, so
 * every history entry for it shares one preview. Previews live in their own
 * directory rather than on the job record because the jobs database is loaded
 * whole at startup and a full-detail drawing is far larger than the decimated
 * polyline kept there for keep-out checks.
 *
 * They are made in the background when a job is submitted, from the same
 * pass over the file that computes its bounds (routes/jobs.js
 * analyzeJobBounds). A file with no preview (submitted before this existed,
 * or /opt/fabmo wiped by an update) gets one the first time it is asked for,
 * but only while the machine is idle: expanding a large file is real work
 * and must not compete with a running cut.
 *
 * A zero-length file marks "looked at this file, nothing to draw" (no XY
 * motion), so it is not re-examined on every hover.
 */
"use strict";

var fs = require("fs");
var path = require("path");
var log = require("./log").logger("previews");
var config = require("./config");
var JobPreview = require("./dashboard/static/js/libs/job_preview.js");

// Rendered at twice the size it is shown at, so it stays sharp on dense
// displays.
var WIDTH = 440;
var HEIGHT = 340;
// Points closer together than this (px, at render size) are merged. If the
// drawing is still too large, the tolerance is doubled until it fits.
var SIMPLIFY_PX = 0.5;
var MAX_BYTES = 200 * 1024;

var inFlight = {}; // file_id -> [callbacks] while a preview is being made

function dir() {
    return config.getDataDir("previews");
}

function fileFor(fileId) {
    // file ids are numeric (tingodb); keep anything else out of the path
    return path.join(dir(), String(fileId).replace(/[^A-Za-z0-9_-]/g, "") + ".svg");
}

// Render a full toolpath ([[x, y, z, cut], ...]) to SVG text. Returns "" when
// there is nothing to draw from above.
function render(fullPath) {
    var tol = SIMPLIFY_PX;
    var svg = "";
    for (var attempt = 0; attempt < 6; attempt++) {
        svg = JobPreview.svg({ path: fullPath }, { width: WIDTH, height: HEIGHT, simplifyPx: tol }) || "";
        if (svg.length <= MAX_BYTES) break;
        tol *= 2;
    }
    return svg;
}

// Save the preview for a file from its full toolpath. Best effort: a preview
// is a convenience and must never fail the caller.
function save(fileId, fullPath, callback) {
    callback = callback || function () {};
    var svg;
    try {
        svg = fullPath && fullPath.length >= 2 ? render(fullPath) : "";
    } catch (e) {
        log.warn("Preview render failed for file " + fileId + ": " + e.message);
        return callback(e);
    }
    var target = fileFor(fileId);
    var tmp = target + ".tmp";
    fs.mkdir(dir(), { recursive: true }, function (err) {
        if (err) return callback(err);
        fs.writeFile(tmp, svg, function (err) {
            if (err) return callback(err);
            fs.rename(tmp, target, function (err) {
                if (!err) log.debug("Saved preview for file " + fileId + " (" + svg.length + " bytes)");
                callback(err, target);
            });
        });
    });
}

// Find the preview for a file, making it if there is none and `canCompute`
// is true. Calls back (err, svgPath | null); null means "none, and not made
// now" or "nothing to draw".
//   file       - the db File ({ _id, path })
//   canCompute - whether it is acceptable to expand the file right now
function get(file, canCompute, callback) {
    var target = fileFor(file._id);
    fs.stat(target, function (err, st) {
        if (!err) return callback(null, st.size > 0 ? target : null);
        if (!canCompute) return callback(null, null);
        var key = String(file._id);
        if (inFlight[key]) return inFlight[key].push(callback);
        inFlight[key] = [callback];
        function done(err, result) {
            var waiting = inFlight[key] || [];
            delete inFlight[key];
            waiting.forEach(function (cb) {
                cb(err, result);
            });
        }
        // Lazy require: runtime/bounds pulls in the OpenSBP runtime.
        var bounds = require("./runtime/bounds");
        bounds.computeFileBounds(
            file.path,
            function (err, result) {
                if (err) {
                    log.warn("Preview: could not read toolpath of file " + key + ": " + (err.message || err));
                    return done(null, null);
                }
                save(file._id, result.fullPath, function (err, saved) {
                    if (err) return done(null, null);
                    fs.stat(saved, function (err, st) {
                        done(null, !err && st.size > 0 ? saved : null);
                    });
                });
            },
            { fullPath: true }
        );
    });
}

// Remove a file's preview (the file itself was deleted).
function remove(fileId) {
    fs.unlink(fileFor(fileId), function () {});
}

exports.save = save;
exports.get = get;
exports.remove = remove;
exports.render = render;
exports.fileFor = fileFor;
