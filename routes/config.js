var util = require("../util");
var machine = require("../machine").machine;
var config = require("../config");
var log = require("../log").logger("config-routes");
var engine = require("../engine");
var profiles = require("../profiles");
var recoveryLog = require("../config/recovery_log");
var snapshots = require("../snapshots");

const fs = require("fs");
const path = require("path");
const archiver = require("archiver");
const extract = require("extract-zip");
const { spawn } = require("child_process");
const { runtime } = require("webpack");

const macrosDir = "/opt/fabmo/macros/";
const tempDir = "/tmp/";
const backupFile = path.join(tempDir, "fabmo_macros_backup.zip");
const macros = require("../macros");

/**
 * @api {get} /status Engine status
 * @apiGroup Status
 * @apiDescription Get a system status report, which includes tool position, IO states, current job, progress, etc.
 * @apiSuccess {String} status `success`
 * @apiSuccess {Object} data Response data
 * @apiSuccess {Object} data.status Status info
 * @apiSuccess {String} data.status.state `idle` | `running` | `paused` | `stopped`
 * @apiSuccess {Number} data.status.posx X Position
 * @apiSuccess {Number} data.status.posy Y Position
 * @apiSuccess {Number} data.status.posz Z Position
 * @apiSuccess {Number} data.status.posa A Position
 * @apiSuccess {Number} data.status.posb B Position
 * @apiSuccess {Number} data.status.posc C Position
 * @apiSuccess {Object} data.status.job Current Job | `null`
 * @apiSuccess {String} data.status.job.state `pending` | `running` | `finished` | `cancelled`
 * @apiSuccess {String} data.status.job.name Human readable job name
 * @apiSuccess {String} data.status.job.description Job description
 * @apiSuccess {Number} data.status.job.created_at Time job was added to the queue (UNIX timestamp)
 * @apiSuccess {Number} data.status.job.started_at Time job was started (UNIX timestamp)
 * @apiSuccess {Number} data.status.job.finished_at Time job was finished (UNIX timestamp)
 */
// eslint-disable-next-line no-unused-vars
var get_status = function (req, res, next) {
    var answer = {
        status: "success",
        data: { status: machine.status },
    };
    res.json(answer);
};

/**
 * @api {get} /config Get Engine configuration
 * @apiGroup Config
 * @apiDescription Dictionary
 * @apiSuccess {String} status `success`
 * @apiSuccess {Object} data Response data
 * @apiSuccess {Object} data.engine Key-value map of all engine settings
 * @apiSuccess {Object} data.driver Key-value map of all G2 driver settings
 * @apiSuccess {Object} data.opensbp Key-value map of all OpenSBP runtime settings
 */
// eslint-disable-next-line no-unused-vars
var get_config = function (req, res, next) {
    var retval = {};
    retval.engine = config.engine.getData();
    // The hotspot password is only for people who have logged in.
    if (!require("../authentication").isTrustedRequest(req)) {
        retval.engine = Object.assign({}, retval.engine);
        delete retval.engine.password;
    }
    retval.driver = config.driver.getData();
    retval.opensbp = config.opensbp?.getData();
    retval.machine = config.machine.getData();
    retval.profiles = config.profiles.getData();
    var answer = {
        status: "success",
        data: { config: retval },
    };
    res.json(answer);
};

/**
 * @api {post} /variables/lookup Look up the current value of an OpenSBP variable
 * @apiGroup Config
 * @apiDescription Resolves a single variable reference (`&name`, `$name`, `%(N)`, or
 *   `%config.path.to.thing`) against live engine state. Returns the current value,
 *   or `defined:false` if the variable is not set / not recognized. Used by the
 *   editor to show hover tooltips with current values.
 * @apiParam {String} name Variable reference text (e.g. `"$TOOLDIAM"`, `"%(1)"`).
 */
var post_variable_lookup = function (req, res, next) {
    var name = req.params && req.params.name;
    if (typeof name !== "string" || !name.trim()) {
        return res.json({ status: "fail", message: "Missing 'name'" });
    }
    name = name.trim();

    var parser = require("../runtime/opensbp/sbp_parser");
    var SBPRuntime = require("../runtime/opensbp").SBPRuntime;

    var ast;
    try {
        ast = parser.parse("&__lookup__=" + name);
    } catch (e) {
        return res.json({ status: "fail", message: "Parse error: " + e.message });
    }
    var expr = ast && ast.expr;
    if (!expr || typeof expr !== "object" || !expr.type) {
        return res.json({ status: "fail", message: "Not a variable expression" });
    }

    // Build a minimal SBPRuntime-shaped object so we can call its read-only
    // variable lookup methods without booting a full runtime. evaluateSystemVariable
    // reads from this.driver/this.machine/config, and _getVariableValue reads
    // straight from config caches.
    var stub = Object.create(SBPRuntime.prototype);
    stub.driver = machine.driver;
    stub.machine = machine;
    stub.pc = 0;
    stub.simulation_mode = false;
    stub.simulated_inputs = {};

    var type = null;
    var defined = true;
    var value = null;
    var partial = false;
    var partialReason = null;

    function lookupVar(e) {
        if (e.type === "user_variable" || e.type === "persistent_variable") {
            return stub._getVariableValue(e);
        }
        if (e.type === "system_variable") {
            return stub.evaluateSystemVariable(e);
        }
        throw new Error("Not a variable: " + name);
    }

    try {
        if (expr.type === "user_variable") type = "user";
        else if (expr.type === "persistent_variable") type = "persistent";
        else if (expr.type === "system_variable") type = "system";
        else return res.json({ status: "fail", message: "Not a variable: " + name });

        try {
            value = lookupVar(expr);
        } catch (firstErr) {
            // If a $foo[&i] / $foo.bar access path failed (e.g. index variable
            // not yet defined), fall back to the base variable so the hover
            // still shows something useful at edit time.
            if ((expr.type === "user_variable" || expr.type === "persistent_variable")
                && expr.access && expr.access.length) {
                try {
                    var baseExpr = { type: expr.type, name: expr.name, access: [] };
                    value = lookupVar(baseExpr);
                    partial = true;
                    partialReason = firstErr.message;
                } catch (baseErr) {
                    defined = false;
                    value = null;
                }
            } else {
                defined = false;
                value = null;
            }
        }
        if (value === undefined) {
            defined = false;
            value = null;
        }
    } catch (e) {
        defined = false;
        value = null;
    }

    res.json({
        status: "success",
        data: {
            name: name,
            type: type,
            defined: defined,
            value: value,
            partial: partial,
            partialReason: partialReason,
        },
    });
};

/**
 * @api {post} /config Update engine configuration
 * @apiGroup Config
 * @apiDescription Incorporate the POSTed object into the engine configuration.  Configuration updates take effect immediately.
 * @apiParam {Object} engine Key-value map of updates to engine settings
 * @apiParam {Object} driver Key-value map of updates to G2 driver settings
 * @apiParam {Object} opensbp Key-value map of updates to OpenSBP settings
 * @apiParam {Object} machine Key-value map of updates to Machine settings
 */
// eslint-disable-next-line no-unused-vars
var post_config = function (req, res, next) {
    var answer;
    var final_result = {};
    log.debug("client request for config update" + JSON.stringify(req.params));
    var setMany_remaining = 0;
    ["engine", "driver", "opensbp", "machine"].forEach(function (each) {
        if (each in req.params) {
            setMany_remaining += 1;
        }
    });

    if ("engine" in req.params) {
        config.engine.setMany(
            util.fixJSON(req.params.engine),
            // eslint-disable-next-line no-unused-vars
            function (err, result) {
                if (!setMany_remaining) return;
                config.engine.apply(function (err, result) {
                    if (!setMany_remaining) return;
                    if (err) {
                        answer = {
                            status: "fail",
                            data: {
                                body: "the configuration data you submitted is not valid",
                            },
                        };
                        res.json(answer);
                        setMany_remaining = 0;
                        return;
                    } else {
                        final_result.engine = result;
                        setMany_remaining--;
                        if (!setMany_remaining) {
                            answer = {
                                status: "success",
                                data: final_result,
                            };
                            res.json(answer);
                        }
                    }
                });
            }
        );
    }

    if ("driver" in req.params) {
        config.driver.setMany(util.fixJSON(req.params.driver), function (err, result) {
            if (!setMany_remaining) return;
            if (err) {
                answer = {
                    status: "fail",
                    data: {
                        body: "the configuration data you submitted is not valid",
                    },
                };
                res.json(answer);
                setMany_remaining = 0;
                return;
            } else {
                final_result.driver = result;
                setMany_remaining--;
                if (!setMany_remaining) {
                    answer = {
                        status: "success",
                        data: final_result,
                    };
                    res.json(answer);
                }
            }
        });
    }

    if ("opensbp" in req.params) {
        config.opensbp.setMany(
            util.fixJSON(req.params.opensbp),
            function (err, result) {
                if (!setMany_remaining) return;
                if (err) {
                    answer = {
                        status: "fail",
                        data: {
                            body: "the configuration data you submitted is not valid",
                        },
                    };
                    res.json(answer);
                    setMany_remaining = 0;
                    return;
                } else {
                    final_result.opensbp = result;
                    setMany_remaining--;
                    if (!setMany_remaining) {
                        answer = {
                            status: "success",
                            data: final_result,
                        };
                        res.json(answer);
                    }
                }
            },
            true
        );
    }

    if ("machine" in req.params) {
        if (!setMany_remaining) return;
        config.machine.setMany(
            util.fixJSON(req.params.machine),
            // eslint-disable-next-line no-unused-vars
            function (err, result) {
                if (!setMany_remaining) return;
                config.machine.apply(function (err, result) {
                    if (err) {
                        answer = {
                            status: "fail",
                            data: {
                                body: "the configuration data you submitted is not valid",
                            },
                        };
                        res.json(answer);
                        setMany_remaining = 0;
                        return;
                    } else {
                        final_result.machine = result;
                        setMany_remaining--;
                        if (!setMany_remaining) {
                            answer = {
                                status: "success",
                                data: final_result,
                            };
                            res.json(answer);
                        }
                        // Request a fresh status report so the position DRO
                        // refreshes immediately after a config restore/apply
                        // without the user needing to make a move first.
                        if (machine && machine.driver && machine.isConnected()) {
                            machine.driver.requestStatusReport(function () {});
                        }
                        // If opensbp values were also part of this request,
                        // setPreferredUnits (called by machine apply above) will
                        // have re-loaded them via _loadConfig() and then
                        // unit-converted them -- treating already-correct restored
                        // mm values as if they were in inches and multiplying by
                        // 25.4.  Re-apply the original opensbp data now that the
                        // unit-change chain has fully settled, then reload the
                        // runtime's in-memory state so it is consistent with disk.
                        if ("opensbp" in req.params) {
                            config.opensbp.update(
                                util.fixJSON(req.params.opensbp),
                                function (reErr) {
                                    if (reErr) {
                                        log.warn("post_config: opensbp re-apply after machine apply failed: " + reErr);
                                    }
                                    if (machine.sbp_runtime && typeof machine.sbp_runtime._loadConfig === "function") {
                                        machine.sbp_runtime._loadConfig();
                                    }
                                },
                                true
                            );
                        }
                    }
                });
            }
        );
    }
};

// eslint-disable-next-line no-unused-vars
var get_version = function (req, res, next) {
    var answer = {
        status: "success",
        data: { version: engine.version },
    };
    res.json(answer);
};

// eslint-disable-next-line no-unused-vars
var get_info = function (req, res, next) {
    engine.getInfo(function (err, info) {
        res.json({
            status: "success",
            data: { info: info },
        });
    });
};

// eslint-disable-next-line no-unused-vars
var getProfiles = function (req, res, next) {
    res.json({
        status: "success",
        data: { profiles: profiles.getProfiles() },
    });
};

// Backup Macros
const backup_macros = function (req, res, next) {
    const output = fs.createWriteStream(backupFile);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", function () {
        // Set headers for file download
        res.setHeader("Content-Disposition", 'attachment; filename="fabmo_macros_backup.zip"');
        res.setHeader("Content-Type", "application/zip");

        // Stream the file to the client
        const fileStream = fs.createReadStream(backupFile);
        fileStream.pipe(res);

        fileStream.on("end", function () {
            log.info("Macros backup sent successfully.");
            next(); // Call next to complete the Restify request lifecycle
        });

        fileStream.on("error", function (err) {
            log.error("Failed to send backup file:", err);
            res.status(500);
            res.json({ status: "error", message: "Failed to send backup file." });
            next();
        });
    });

    archive.on("error", function (err) {
        log.error("Failed to create backup:", err);
        res.status(500);
        res.json({ status: "error", message: "Failed to create backup." });
        next();
    });

    archive.pipe(output);
    archive.directory(macrosDir, false);
    archive.finalize();
};

// Job history export: produce a .zip containing the jobs/files metadata
// from /opt/fabmo/db/ AND the actual cut files from /opt/fabmo/files/,
// plus a manifest.json. Uses the system `zip` command so we don't load
// hundreds of MB into the Node process. The zip is built in /tmp/ and
// streamed back to the client.
const FABMO_ROOT = "/opt/fabmo";
const HISTORY_EXPORT_FILE = path.join(tempDir, "fabmo_history_export.zip");

const export_history = function (req, res, next) {
    var manifestPath = path.join(tempDir, "fabmo_history_manifest.json");
    var jobsPath = path.join(FABMO_ROOT, "db/jobs");
    var filesDir = path.join(FABMO_ROOT, "files");

    // Best-effort counts for the manifest. Treat missing inputs as zero
    // so an export from a brand-new machine still succeeds.
    var jobCount = 0, fileCount = 0;
    try {
        if (fs.existsSync(jobsPath)) {
            jobCount = fs
                .readFileSync(jobsPath, "utf8")
                .split("\n")
                .filter(function (l) { return l.trim().length > 0; }).length;
        }
    } catch (e) { /* ignore */ }
    try {
        if (fs.existsSync(filesDir)) {
            fileCount = fs.readdirSync(filesDir).length;
        }
    } catch (e) { /* ignore */ }

    var machineName = "";
    try {
        machineName = (config.engine && config.engine.get && config.engine.get("machine_name")) || "";
    } catch (e) { /* ignore */ }

    var manifest = {
        kind: "fabmo_history_export",
        version: 1,
        exported_at: new Date().toISOString(),
        machine_name: machineName,
        job_count: jobCount,
        file_count: fileCount
    };

    try {
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    } catch (e) {
        log.error("history export: failed to write manifest: " + e.message);
        res.send(500, { status: "error", message: "Failed to write manifest" });
        return next();
    }

    // Stale archive from a prior export — rebuild fresh every time.
    try { fs.unlinkSync(HISTORY_EXPORT_FILE); } catch (e) { /* ignore */ }

    // zip args: -r recursive, -q quiet, -X strip extra file attrs. Run
    // from FABMO_ROOT so paths inside the zip are relative (db/, files/).
    // We include the manifest by copying it into FABMO_ROOT briefly.
    var manifestInRoot = path.join(FABMO_ROOT, "manifest.json");
    try {
        fs.copyFileSync(manifestPath, manifestInRoot);
    } catch (e) {
        log.warn("history export: manifest copy failed (continuing): " + e.message);
    }

    var args = ["-rqX", HISTORY_EXPORT_FILE, "db", "files", "manifest.json"];
    var proc = spawn("zip", args, { cwd: FABMO_ROOT });

    var stderrBuf = "";
    proc.stderr.on("data", function (chunk) { stderrBuf += chunk.toString(); });

    proc.on("error", function (err) {
        try { fs.unlinkSync(manifestInRoot); } catch (e) {}
        log.error("history export: zip spawn failed: " + err.message);
        res.send(500, { status: "error", message: "zip command not available" });
        next();
    });

    proc.on("close", function (code) {
        try { fs.unlinkSync(manifestInRoot); } catch (e) {}
        if (code !== 0) {
            log.error("history export: zip exited " + code + " stderr=" + stderrBuf);
            res.send(500, { status: "error", message: "Archive creation failed" });
            return next();
        }
        res.setHeader("Content-Disposition", 'attachment; filename="fabmo_history_export.zip"');
        res.setHeader("Content-Type", "application/zip");
        var stream = fs.createReadStream(HISTORY_EXPORT_FILE);
        stream.pipe(res);
        stream.on("end", function () {
            log.info("history export: streamed " + jobCount + " jobs, " + fileCount + " files");
            next();
        });
        stream.on("error", function (err) {
            log.error("history export: stream failed: " + err.message);
            next();
        });
    });
};

// Job history import: accept a .zip produced by export_history above and
// unpack it back into /opt/fabmo/db/ and /opt/fabmo/files/. Same upload
// pattern as the macros restore — restify drops the file in /tmp/ as
// upload_xxx and we find the most recent zip there. Caller is expected
// to restart fabmo afterwards so the in-memory DB picks up the new state.
function handleHistoryImport(req, res, next) {
    log.info("History import endpoint hit");

    var recentFiles = findRecentlyModifiedFiles(tempDir);
    var candidates = recentFiles.filter(function (f) {
        return f.size > 0 && isZipFile(f.path) && f.name.startsWith("upload_");
    });
    if (candidates.length === 0) {
        log.error("history import: no zip upload found");
        res.send(400, { status: "error", message: "No valid ZIP file in upload" });
        return next();
    }
    var zipPath = candidates[0].path;
    log.info("history import: using " + zipPath + " (" + candidates[0].size + " bytes)");

    // unzip -o overwrite, -q quiet, -d target dir
    var args = ["-oq", zipPath, "-d", FABMO_ROOT];
    var proc = spawn("unzip", args);

    var stderrBuf = "";
    proc.stderr.on("data", function (chunk) { stderrBuf += chunk.toString(); });

    proc.on("error", function (err) {
        log.error("history import: unzip spawn failed: " + err.message);
        res.send(500, { status: "error", message: "unzip command not available" });
        next();
    });

    proc.on("close", function (code) {
        try { fs.unlinkSync(zipPath); } catch (e) { /* ignore */ }
        if (code !== 0) {
            log.error("history import: unzip exited " + code + " stderr=" + stderrBuf);
            res.send(500, { status: "error", message: "Archive extraction failed" });
            return next();
        }
        log.info("history import: extracted into " + FABMO_ROOT + ". Restart required.");
        res.send(200, {
            status: "success",
            message: "Job history imported. Restart FabMo to load the new history.",
            restart_required: true
        });
        next();
    });
}

// Function to check if a file is a ZIP file
function isZipFile(filePath) {
    try {
        // Read the first 4 bytes to check for ZIP signature
        const fd = fs.openSync(filePath, "r");
        const buffer = Buffer.alloc(4);
        fs.readSync(fd, buffer, 0, 4, 0);
        fs.closeSync(fd);

        // Check for ZIP signature (PK\x03\x04)
        return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
    } catch (err) {
        log.error(`Error checking if ${filePath} is a ZIP file:`, err);
        return false;
    }
}

// Function to find recently modified files in a directory
function findRecentlyModifiedFiles(directory, secondsAgo = 10) {
    const files = fs.readdirSync(directory);
    const now = Date.now();
    const recentFiles = [];

    for (const file of files) {
        const filePath = path.join(directory, file);
        try {
            const stats = fs.statSync(filePath);
            // Check if file was created/modified within the last few seconds
            if ((now - stats.mtime.getTime()) / 1000 < secondsAgo) {
                recentFiles.push({
                    path: filePath,
                    name: file,
                    size: stats.size,
                    mtime: stats.mtime,
                });
            }
        } catch (err) {
            // Skip files we can't access
            log.warn(`Could not stat file ${filePath}:`, err);
        }
    }

    // Sort by modification time (newest first)
    return recentFiles.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
}

// Handler function for the macros restore endpoint
function handleMacrosRestore(req, res, next) {
    log.info("Macro restore endpoint hit");
    log.info("Content-Type:", req.headers["content-type"]);

    // Look for recently modified files in the temp directory
    const recentFiles = findRecentlyModifiedFiles(tempDir);
    log.info(`Found ${recentFiles.length} recently modified files in temp directory`);

    // Filter for ZIP files with non-zero size
    const zipCandidates = recentFiles.filter(
        (file) => file.size > 0 && isZipFile(file.path) && file.name.startsWith("upload_")
    );

    log.info(`Found ${zipCandidates.length} potential ZIP files`);

    if (zipCandidates.length === 0) {
        log.error("No valid ZIP files found in recent uploads");
        res.send(400, { status: "error", message: "No valid ZIP files found in upload" });
        return next();
    }

    // Use the most recently modified ZIP file
    const zipFile = zipCandidates[0];
    log.info(`Using ZIP file: ${zipFile.path} (${zipFile.size} bytes)`);

    // Try to get the original filename from form data if available
    let originalFilename = "macros_backup.zip"; // Default name

    // If req.files is available (indicates a bodyParser has processed the upload)
    if (req.files && Object.keys(req.files).length > 0) {
        const fileField = Object.keys(req.files)[0];
        const fileInfo = req.files[fileField];

        if (fileInfo && fileInfo.name) {
            originalFilename = fileInfo.name;
            log.info(`Got original filename from request: ${originalFilename}`);
        }
    }
    // If the body has a file field with a name property
    else if (req.body && req.body.file && req.body.file.name) {
        originalFilename = req.body.file.name;
        log.info(`Got original filename from request body: ${originalFilename}`);
    }

    // Extract the ZIP file directly
    extractAndProcess(zipFile.path, originalFilename, res, next);
}

// Function to extract and process the ZIP file
async function extractAndProcess(zipFilePath, originalFilename, res, next) {
    try {
        log.info(`Starting extraction of ${zipFilePath}`);
        log.info(`Original filename: ${originalFilename}`);

        // Ensure macros directory exists
        if (!fs.existsSync(macrosDir)) {
            fs.mkdirSync(macrosDir, { recursive: true });
            log.info(`Created macros directory: ${macrosDir}`);
        }

        try {
            // Extract the ZIP file
            await extract(zipFilePath, { dir: macrosDir });
            log.info("Extraction completed successfully");

            // List extracted files
            try {
                const files = fs.readdirSync(macrosDir);
                log.info(`Files in macros directory after extraction: ${files.join(", ")}`);
                macros.load(function (err) {
                    if (err) {
                        log.error(`Error loading macros: ${err.message}`);
                        //return res.status(500).json({status: "error", message: err.message});
                    }
                    log.info("Macros loaded successfully");
                    //res.json({status: "success"});
                });
            } catch (e) {
                log.warn(`Could not list files in macros directory: ${e.message}`);
            }

            // Send success response
            res.send(200, {
                status: "success",
                message: "Macros restored successfully",
                filename: originalFilename,
            });
            return next();
        } catch (extractErr) {
            log.error(`Error extracting ZIP file: ${extractErr.message}`);
            res.send(500, { status: "error", message: "Error extracting ZIP file: " + extractErr.message });
            return next();
        }
    } catch (err) {
        log.error(`Error in extractAndProcess: ${err.message}`);
        res.send(500, { status: "error", message: "Error processing ZIP file: " + err.message });
        return next();
    }
}

// Auto-profile status endpoint
// eslint-disable-next-line no-unused-vars
var get_auto_profile_status = function (req, res, next) {
    try {
        if (fs.existsSync("/opt/fabmo/config/.auto_profile_applied")) {
            var marker = JSON.parse(fs.readFileSync("/opt/fabmo/config/.auto_profile_applied", "utf8"));
            res.json({
                status: "success",
                data: {
                    auto_applied: true,
                    profile_name: marker.profile_applied,
                    applied_at: marker.applied_at,
                },
            });
        } else {
            res.json({
                status: "success",
                data: { auto_applied: false },
            });
        }
    } catch (err) {
        log.error("Error reading auto-profile status: " + err.message);
        res.json({
            status: "success",
            data: { auto_applied: false, error: err.message },
        });
    }
    next();
};

// Manual profile change endpoint
// eslint-disable-next-line no-unused-vars
var post_manual_profile_change = function (req, res, next) {
    var targetProfile = req.params.profile;

    if (!targetProfile) {
        return res.json({
            status: "error",
            message: "No profile specified",
        });
    }

    log.info("Manual profile change requested: " + targetProfile);

    var profileDef = require("../config/profile_definition");
    var ConfigClass = require("../config/config").Config;
    var targetDirName = ConfigClass.resolveProfileDirectory(targetProfile);

    // profiles.apply() takes the additive auto-profile path (apps only, no
    // config copy - so the engine restarts back on the old profile) whenever
    // a change is marked in progress or an unapplied auto-profile definition
    // exists. Clear that state before applying, and if it can't be cleared,
    // fail loudly rather than let the change silently revert.
    neutralizeAutoProfileState(profileDef, targetDirName, function (neutErr) {
        if (profileDef.isChangeInProgress() || profileDef.hasAutoProfileDefinition()) {
            log.error(
                "Auto-profile state could not be cleared - aborting manual profile change" +
                    (neutErr ? ": " + neutErr.message : ""),
            );
            return res.json({
                status: "error",
                message:
                    "Could not disable auto-profile (is " +
                    profileDef.applied_marker +
                    " writable?) - profile change aborted because it would be reverted on restart",
            });
        }
        applyManualProfileChange(targetProfile, res, next);
    });
};

// Clear any auto-profile state that would hijack a manual profile change:
// a stale in_progress marker left by a crashed auto-profile run, a marker
// lost to an /opt wipe while fabmo-def.json is still active, or a
// force_reapply flag in fabmo-def.json. Writes a completed applied marker
// for the target profile, matching the profile_name that
// applyManualProfileChange is about to record in fabmo-def.json. No-op if
// nothing needs clearing.
function neutralizeAutoProfileState(profileDef, targetDirName, callback) {
    if (!profileDef.isChangeInProgress() && !profileDef.hasAutoProfileDefinition()) {
        return callback(null);
    }
    log.info("Auto-profile state is active - disabling it for manual profile change");

    var definition = profileDef.read(true);
    var mustClearForce = !!(definition && definition.auto_profile && definition.auto_profile.force_reapply);

    function writeMarker(forceErr) {
        profileDef.markAsApplied(targetDirName, function (markErr) {
            if (markErr) {
                log.warn("Could not write applied marker: " + markErr.message);
            }
            callback(forceErr || markErr || null);
        });
    }

    if (mustClearForce) {
        profileDef.clearForceReapply(function (err) {
            if (err) {
                log.warn("Could not clear force_reapply: " + err.message);
            }
            writeMarker(err);
        });
    } else {
        writeMarker(null);
    }
}

// Helper function for manual profile changes
//
// IMPORTANT FLOW NOTE: config.engine.set("profile", ...) routes through
// EngineConfig.update which detects a profile change, calls
// profiles.apply(), and then synchronously calls process.exit(0) (see
// config/engine_config.js). Control never returns to its callback. Any
// bookkeeping we want to do for this manual change therefore has to
// happen BEFORE we call config.engine.set - including updating
// fabmo-def.json so /opt-loss recovery picks up the new profile.
function applyManualProfileChange(profileName, res, next) {
    var profileDef = require("../config/profile_definition");
    var ConfigClass = require("../config/config").Config;
    var snapshots = require("../snapshots");
    var profileDirName = ConfigClass.resolveProfileDirectory(profileName);

    log.info(
        "Updating fabmo-def.profile_name: '" + profileName + "' -> '" + profileDirName + "'"
    );

    // Step 1: update fabmo-def.profile_name (the vanilla fallback).
    profileDef.setProfileName(profileDirName, function (pdErr) {
        if (pdErr) {
            log.warn("Could not update fabmo-def.json profile_name: " + pdErr.message);
        }

        // Step 2: clear any previously-blessed user-default snapshot.
        // The user has explicitly picked a new baseline, so the old
        // snapshot is no longer the right fallback. clearDefault
        // removes snapshot_name from fabmo-def, deletes the
        // /fabmo-def/snapshots/<name>/ mirror, and clears the in-/opt
        // .default pointer. The operational snapshot at
        // /opt/fabmo_snapshots/<name>/ stays so the user can re-bless
        // it later if they want.
        snapshots.clearDefault(function (cdErr) {
            if (cdErr) {
                log.warn("Could not clear user-default snapshot after profile change: " + cdErr.message);
            } else {
                log.info("Profile change superseded any previously-blessed user-default snapshot");
            }

            // Send the response before triggering the engine-exiting
            // call. The dashboard treats the subsequent connection
            // loss as the "engine restarting" signal.
            res.json({
                status: "success",
                message: "Profile change initiated",
            });
            log.info("fabmo-def updated; handing off to engine profile-change pipeline");
            res.end();
            next();

            // Step 3: actually trigger the profile change. engine_config
            // will call profiles.apply and then process.exit(0) - we
            // don't expect this callback to fire on the happy path.
            config.engine.set("profile", profileName, function (err) {
                if (err) {
                    log.error("Failed to set manual profile: " + err.message);
                    return;
                }
                log.info("Manual profile change completed: " + profileName);
                // Fallback restart in case engine_config didn't exit
                // (e.g. "not default profile" branch). Restart=always
                // in systemd handles bringing us back.
                setTimeout(function () {
                    log.info("Restarting for manual profile change...");
                    process.exit(0);
                }, 2000);
            });
        });
    });
}

// Get backup restore status
var get_backup_restore_status = function (req, res, next) {
    var configWatcher = require("../config_watcher");
    
    try {
        if (configWatcher.hasPreAutoProfileBackup()) {
            configWatcher.getPreAutoProfileBackupInfo(function(err, info) {
                if (err) {
                    res.json({
                        status: "error", 
                        message: err.message
                    });
                    return next();
                }
                
                var shouldPrompt = false;
                
                // Check if user has already made a choice about this backup
                try {
                    if (fs.existsSync("/opt/fabmo/config/.auto_profile_applied")) {
                        var marker = JSON.parse(fs.readFileSync("/opt/fabmo/config/.auto_profile_applied", "utf8"));
                        
                        // Don't show modal if backup was already restored
                        if (marker.backup_restored === true) {
                            log.debug("Backup was already restored - not showing modal");
                            shouldPrompt = false;
                        }
                        // Don't show modal if user already chose to keep new config  
                        else if (marker.user_choice === "keep_new_config") {
                            log.debug("User already chose to keep new config - not showing modal");
                            shouldPrompt = false;
                        }
                        else {
                            // Auto-profile marker exists but no choice made yet - show modal
                            shouldPrompt = true;
                            log.info("Auto-profile backup restore available - showing modal");
                        }
                    } else {
                        // No auto-profile marker, but backup exists - show modal
                        shouldPrompt = true;
                        log.info("Backup available without auto-profile marker - showing modal");
                    }
                } catch (markerErr) {
                    log.debug("Could not read auto-profile marker: " + markerErr.message);
                    // If we can't read the marker, but backup exists, show modal
                    shouldPrompt = true;
                }
                
                res.json({
                    status: "success",
                    data: {
                        backup_available: true,
                        backup_info: info,
                        should_prompt: shouldPrompt
                    }
                });
                next();
            });
        } else {
            res.json({
                status: "success",
                data: {
                    backup_available: false,
                    should_prompt: false
                }
            });
            next();
        }
    } catch(err) {
        res.json({
            status: "error",
            message: "Error checking backup: " + err.message
        });
        next();
    }
};

var get_backup_status = function (req, res, next) {
    var configWatcher = require("../config_watcher");
    
    try {
        var status = configWatcher.getBackupStatus();
        res.json({
            status: "success",
            data: status
        });
    } catch (err) {
        log.error("Error getting backup status: " + err.message);
        res.json({
            status: "error",
            message: "Failed to get backup status: " + err.message
        });
    }
    next();
};

var dismiss_backup_restore = function (req, res, next) {
    log.info("User dismissed backup restore modal - cleaning up markers");
    
    try {
        // Update the marker to indicate user chose to keep new config
        const markerPath = "/opt/fabmo/config/.auto_profile_applied";
        if (fs.existsSync(markerPath)) {
            const existingMarker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
            
            // Update marker to show user chose to keep new config
            existingMarker.user_choice = "keep_new_config";
            existingMarker.choice_made_at = new Date().toISOString();
            
            fs.writeFileSync(markerPath, JSON.stringify(existingMarker, null, 2));
            log.info("Updated marker to indicate user chose to keep new config");
        }
        
        res.json({
            status: "success",
            message: "Backup restore dismissed"
        });
        next();
        
    } catch (err) {
        log.error("Error dismissing backup restore: " + err.message);
        res.json({
            status: "error",
            message: "Error dismissing backup restore: " + err.message
        });
        next();
    }
};

// Restore from pre-auto-profile backup
var post_restore_backup = function (req, res, next) {
    var configWatcher = require("../config_watcher");
    
    log.info("User requested restore from pre-auto-profile backup");
    
    try {
        // FIRST: Preserve the current marker before restore
        let existingMarker = null;
        const markerPath = "/opt/fabmo/config/.auto_profile_applied";
        
        try {
            if (fs.existsSync(markerPath)) {
                existingMarker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
                log.info("Preserved existing auto-profile marker");
            }
        } catch (markerErr) {
            log.warn("Could not preserve existing marker: " + markerErr.message);
        }
        
        configWatcher.restoreFromPreAutoProfileBackup(function(err) {
            if (err) {
                log.error("Failed to restore from backup: " + err.message);
                res.json({
                    status: "error",
                    message: "Failed to restore backup: " + err.message
                });
                return next(); 
            }
            
            // Recreate/update the marker to indicate backup was restored
            try {
                // Create marker indicating backup was restored
                const restoredMarker = existingMarker || {
                    profile_applied: "unknown",
                    applied_at: new Date().toISOString(),
                    auto_applied: true
                };
                
                // Update marker to show backup was restored
                restoredMarker.backup_restored = true;
                restoredMarker.backup_restored_at = new Date().toISOString();
                restoredMarker.user_choice = "restore_backup";
                
                fs.writeFileSync(markerPath, JSON.stringify(restoredMarker, null, 2));
                log.info("Recreated marker to indicate backup was restored");
            } catch (markerErr) {
                log.warn("Could not recreate marker file: " + markerErr.message);
            }
            
            log.info("Pre-auto-profile backup restored successfully");
            res.json({
                status: "success",
                message: "Backup restored successfully - engine will restart"
            });
            
            next();
            
            // Restart after a short delay
            setTimeout(function() {
                log.info("Restarting engine after backup restore...");
                process.exit(0);
            }, 1000);
        });
    } catch(err) {
        res.json({
            status: "error",
            message: "Error during restore: " + err.message
        });
        next();
    }
};

// Return recovery events recorded when Config.load() fell back through
// its backup -> profile -> shipped-profile chain. The optional query
// parameter ?unacknowledged=1 filters to events the user hasn't dismissed.
var get_recovery_events = function (req, res, next) {
    var unackOnly = req.query && (req.query.unacknowledged === "1" || req.query.unacknowledged === "true");
    var events = recoveryLog.getEvents({ unacknowledgedOnly: !!unackOnly });
    res.json({ status: "success", data: { events: events } });
};

// Acknowledge a single event by id (POST body { id }) or all events if no id.
var post_acknowledge_recovery = function (req, res, next) {
    var id = req.body && req.body.id;
    var changed;
    if (id === undefined || id === null) {
        changed = recoveryLog.acknowledgeAll();
    } else {
        var nId = parseInt(id, 10);
        if (isNaN(nId)) {
            return res.json({ status: "error", message: "id must be a number" });
        }
        changed = recoveryLog.acknowledge(nId);
    }
    res.json({ status: "success", data: { changed: !!changed } });
};

// List all snapshots (user-created and auto), newest first.
var get_snapshots = function (req, res, next) {
    snapshots.list(function (err, list) {
        if (err) {
            return res.json({ status: "error", message: err.message });
        }
        res.json({ status: "success", data: { snapshots: list } });
    });
};

// Create a user snapshot. Body: { name, description? }.
var post_snapshot = function (req, res, next) {
    var name = req.body && req.body.name;
    var description = req.body && req.body.description;
    snapshots.create(name, description, function (err) {
        if (err) {
            return res.json({ status: "error", message: err.message });
        }
        res.json({ status: "success", data: { name: name } });
    });
};

// Restore a snapshot by name. Engine restarts shortly after.
// Optional JSON body:
//   parts       - {config, macros, apps, jobdb} booleans (default: all)
//   set_default - also bless this snapshot as the preferred fallback
var post_snapshot_restore = function (req, res, next) {
    var name = req.params && req.params.name;
    var parts = (req.body && req.body.parts) || null;
    var setDefault = !!(req.body && req.body.set_default);

    var doRestore = function (defaultErr) {
        snapshots.restore(name, parts, function (err, result) {
            if (err) {
                return res.json({ status: "error", message: err.message });
            }
            result = result || {};
            if (defaultErr) {
                result.set_default_error = defaultErr.message;
            }
            res.json({
                status: "success",
                data: result,
                message: "Snapshot restored - engine will restart",
            });
            setTimeout(function () {
                log.info("Restarting engine after snapshot restore...");
                process.exit(0);
            }, 1000);
        });
    };

    if (setDefault) {
        // Bless first — the restart that follows restore would otherwise
        // race the fabmo-def mirror copy. A blessing failure is reported
        // but doesn't abort the restore.
        snapshots.setDefault(name, function (err) {
            if (err) {
                log.warn("set-default before restore failed (continuing): " + err.message);
            }
            doRestore(err);
        });
    } else {
        doRestore(null);
    }
};

// Delete a user snapshot (auto-snapshots rotate themselves).
var delete_snapshot = function (req, res, next) {
    var name = req.params && req.params.name;
    snapshots.remove(name, function (err) {
        if (err) {
            return res.json({ status: "error", message: err.message });
        }
        res.json({ status: "success" });
    });
};

// Mark a snapshot as the user-default fallback. The recovery chain will
// reach for it after the auto-backup mirror but before the generic
// profile defaults.
var post_set_default_snapshot = function (req, res, next) {
    var name = req.params && req.params.name;
    snapshots.setDefault(name, function (err) {
        if (err) {
            return res.json({ status: "error", message: err.message });
        }
        res.json({ status: "success", data: { name: name } });
    });
};

// Clear the user-default fallback pointer (recovery falls back to
// profiles as before).
var post_clear_default_snapshot = function (req, res, next) {
    snapshots.clearDefault(function (err) {
        if (err) {
            return res.json({ status: "error", message: err.message });
        }
        res.json({ status: "success" });
    });
};

// Stream a snapshot directory back as a zip file. Same archiver pattern as
// backup_macros; output filename is `<name>.fmsnap.zip` so the import side
// can recognize it on extension alone.
var download_snapshot = function (req, res, next) {
    var name = req.params && req.params.name;
    var dir = snapshots.snapshotPath(name);
    if (!fs.existsSync(dir)) {
        res.send(404, { status: "error", message: "Snapshot not found: " + name });
        return next();
    }
    var safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "_");
    var fileName = safeName + ".fmsnap.zip";

    res.setHeader("Content-Disposition", 'attachment; filename="' + fileName + '"');
    res.setHeader("Content-Type", "application/zip");

    var archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", function (err) {
        log.error("snapshot download zip failed: " + err.message);
        try { res.json({ status: "error", message: err.message }); } catch (e) {}
        next();
    });
    archive.pipe(res);
    archive.directory(dir, false);
    // ?jobdb=1 bundles the cut files too, making the download a complete
    // backup. They are never stored in the on-tool snapshot (too big), so
    // they come straight from the live files dir.
    var includeFiles = req.query && (req.query.jobdb === "1" || req.query.jobdb === "true");
    var liveFilesDir = "/opt/fabmo/files";
    if (includeFiles && fs.existsSync(liveFilesDir)) {
        archive.directory(liveFilesDir, "files");
    }
    archive.finalize();
};

// Report the on-disk size of the job database (history metadata + cut
// files) so the client can show an estimate before offering to include it
// in a backup download.
var get_jobdb_size = function (req, res, next) {
    var dirs = { db: "/opt/fabmo/db", files: "/opt/fabmo/files" };
    var result = { db_bytes: 0, files_bytes: 0, file_count: 0 };
    try {
        Object.keys(dirs).forEach(function (key) {
            var dir = dirs[key];
            if (!fs.existsSync(dir)) {
                return;
            }
            fs.readdirSync(dir).forEach(function (f) {
                var st;
                try {
                    st = fs.statSync(path.join(dir, f));
                } catch (e) {
                    return;
                }
                if (!st.isFile()) {
                    return;
                }
                if (key === "db") {
                    result.db_bytes += st.size;
                } else {
                    result.files_bytes += st.size;
                    result.file_count++;
                }
            });
        });
    } catch (e) {
        return res.json({ status: "error", message: e.message });
    }
    result.total_bytes = result.db_bytes + result.files_bytes;
    res.json({ status: "success", data: result });
};

// Accept an uploaded snapshot zip and register it as a user snapshot. Uses
// the same temp-dir scavenge pattern as handleMacrosRestore — bodyParser
// drops the file in tempDir and we pull the most recent one out.
function handleSnapshotUpload(req, res, next) {
    log.info("Snapshot upload endpoint hit");

    var recentFiles = findRecentlyModifiedFiles(tempDir);
    var zipCandidates = recentFiles.filter(function (f) {
        return f.size > 0 && isZipFile(f.path) && f.name.indexOf("upload_") === 0;
    });
    if (zipCandidates.length === 0) {
        res.send(400, { status: "error", message: "No valid ZIP file found in upload" });
        return next();
    }
    var zipFile = zipCandidates[0];

    // Extract to a per-request temp dir so concurrent uploads don't collide.
    // Plain Node `fs` here (not fs-extra) — use recursive mkdir/rm rather
    // than fs.ensureDir/fs.remove.
    var extractDir = path.join(tempDir, "fabmo_snap_extract_" + Date.now() + "_" + process.pid);
    var cleanup = function () {
        fs.rm(extractDir, { recursive: true, force: true }, function () {});
    };
    fs.mkdir(extractDir, { recursive: true }, function (eErr) {
        if (eErr) {
            res.send(500, { status: "error", message: "Could not prep extract dir: " + eErr.message });
            return next();
        }
        extract(zipFile.path, { dir: extractDir })
            .then(function () {
                snapshots.importFromDir(extractDir, function (impErr, finalName) {
                    cleanup();
                    if (impErr) {
                        res.send(400, { status: "error", message: impErr.message });
                        return next();
                    }
                    res.send(200, { status: "success", data: { name: finalName } });
                    return next();
                });
            })
            .catch(function (xErr) {
                cleanup();
                res.send(400, { status: "error", message: "ZIP extract failed: " + xErr.message });
                return next();
            });
    });
}

module.exports = function (server) {
    server.post("/macros/restore", handleMacrosRestore);
    server.get("/macros/backup", backup_macros);
    server.get("/history/export", export_history);
    server.post("/history/import", handleHistoryImport);
    server.get("/status", get_status);
    server.get("/config", get_config);
    server.post("/config", post_config);
    server.post("/variables/lookup", post_variable_lookup);
    server.get("/version", get_version);
    server.get("/info", get_info);
    server.get("/profiles", getProfiles);
    server.get("/config/auto-profile-status", get_auto_profile_status);

    server.post("/profile/manual-change", post_manual_profile_change);

    server.get("/config/backup-status", get_backup_status);

    server.post('/config/dismiss-backup-restore', dismiss_backup_restore);
    server.get("/config/backup-restore-status", get_backup_restore_status);
    server.post("/config/restore-backup", post_restore_backup);

    server.get("/config/recovery-events", get_recovery_events);
    server.post("/config/recovery-events/acknowledge", post_acknowledge_recovery);

    server.get("/jobdb/size", get_jobdb_size);

    server.get("/snapshots", get_snapshots);
    server.post("/snapshots", post_snapshot);
    server.post("/snapshots/clear-default", post_clear_default_snapshot);
    // Register literal-path routes (upload) before :name-parameterized ones
    // so "upload" isn't mistaken for a snapshot name.
    server.post("/snapshots/upload", handleSnapshotUpload);
    server.get("/snapshots/:name/download", download_snapshot);
    server.post("/snapshots/:name/restore", post_snapshot_restore);
    server.post("/snapshots/:name/set-default", post_set_default_snapshot);
    server.del("/snapshots/:name", delete_snapshot);
};
