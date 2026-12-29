/*
 * engine.js
 *
 * Defines the Engine object, which is the top level application singleton that represents this running engine instance.
 *
 * The engine object is primarily defined by its start() method, which defines most of the startup configuration
 * activities for the engine.
 */
var restify = require("restify");
var util = require("./util");
var events = require("events");
var async = require("async");
var process = require("process");
var machine = require("./machine");
var config = require("./config");
var OS = process.platform;
var PLATFORM = process.env.PLATFORM;
var logModule = require("./log");
var log = logModule.logger("engine");
//developer adjust next:, comment, un-comment as needed to track startup at deepest level
// ... also see enginge_config.js, last section, for another set point that can create a log level at start
//require("./log").setGlobalLevel("g2");

// Rotate logs on startup to prevent accumulation (note there is also a limit in the log module; not coordinated)
logModule.rotateLogs(30, function(err) {
    if (err) {
        log.error("Failed to rotate logs on startup: " + err);
    } else {
        log.info("Startup log rotation completed");
    }
});

var db = require("./db");
var macros = require("./macros");
var dashboard = require("./dashboard");
var network = require("./network");
var glob = require("glob");
var argv = require("minimist")(process.argv);
var fs = require("fs");
var sessions = require("client-sessions");
var authentication = require("./authentication");
var profiles = require("./profiles");
var bootSplash = require("./boot_splash");
var crypto = require("crypto");
var moment = require("moment");
//other util
var Util = require("util");
var configWatcher = require("./config_watcher"); // Import the config_watcher module

var PACKAGE_CHECK_DELAY = 30; // Seconds

// The engine object has a few high level properties and some key methods that define the application lifecycle
// Most of the important stuff is in the start() method.
var Engine = function () {
    this.version = null;
    this.time_synced = false;
    this.firmware = {
        build: null,
        config: null,
        version: null,
    };
    // is istavailable to the client via HTTP endpoint and websocket
    this.status = {
        online: false,
    };

    // The default network manager is the generic one (until the network module has been asked to load one specific to this platform)
    this.networkManager = network.Generic;
    //TO-DO file should not be emiting (bring these into seperate modules)
    events.EventEmitter.call(this);
};

Util.inherits(Engine, events.EventEmitter);

/*
 * Configure the engine for the first time.
 * This function is typically called when an engine configuration does not exist.
 * It sets some defaults in the engine config (by way of the config module) based on system platform.
 * Mainly this amounts to configuring appropriate serial port paths and http hosting ports
 * for different types of machines.
 */
function EngineConfigFirstTime(callback) {
    if (PLATFORM) {
        log.info("Setting platform to " + PLATFORM);
        config.engine.set("platform", PLATFORM);
    }

    switch (OS) {
        case "linux":
            var ports = {
                control_port_linux: "/dev/fabmo_g2_motion",
            };
            config.engine.update(ports, function () {
                callback();
            });
            break;
        case "darwin":
            config.engine.set("server_port", 9876);
            glob.glob("/dev/cu.usbmodem*", function (err, files) {
                if (files.length >= 1) {
                    var ports = {
                        control_port_osx: files[0],
                    };
                    config.engine.update(ports, function () {
                        callback();
                    });
                } else {
                    callback();
                }
            });
            break;

        default:
            callback();
            break;
    }
}

/*
 * Set the current system time to the provided value.
 * obj - an object with a 'utc' property that coresponds to the current UTC time
 */
Engine.prototype.setTime = function (time) {
    if (this.time_synced) {
        log.warn("Not accepting an externally provided time.  Local time is trusted.");
        return;
    } else {
        var m = moment.unix(time / 1000.0);
        var t = m.utc().format("YYYY-MM-DD HH:mm:ss");
        var cmd = "timedatectl set-time " + t + "; timedatectl";
        util.doshell(
            cmd,
            function (stdout) {
                log.debug("Time Set To:  " + stdout);
                // Latch: accept one external time, then trust the local clock.
                // (This callback was unbound, so the flag was set on the wrong
                // object and every POST /time re-set the clock.)
                this.time_synced = true;
            }.bind(this)
        );
    }
};

/*
 * Stop this engine instance.
 * Basically does cleanup activities before shutting the engine down.
 */
Engine.prototype.stop = function (reason, callback) {
    this.machine.disconnect(reason);
    this.machine.setState(this.machine, "stopped");
    callback(null);
};

/*
 * Get the version of this engine.
 * Honor semver numbering:
 * For working dev version tag in branch from most recent; use ODD numbers just for redundancy
 * For production builds, tag with the next EVEN number in MASTER.
 * The Release Version is codified by a version.json that defines a version object that includes:
 *     hash - A hash for the build, typically a commit SHA (may not exist in a release type build)
 *     number - The semver version number
 *     type - The type of release, either 'dev', 'rc', or 'release'
 *
 * If that file exists and can be parsed, return a version object that reflects its contents.
 * If it does not exist, use git (if available on the system) to read out working version information instead
 * (See: example-version.json)
 */
Engine.prototype.getVersion = function (callback) {
    // grab the version and abbreviated SHA (if one)
    util.doshell(
        "git describe",
        function (data) {
            this.version = {};
            this.version.number = (data || "").trim();

            // Our version tags in git are prefixed with "v",
            // The rrequirement is to display without the "v"
            // We have old versions without the "v" prefix
            if (this.version.number.substring(0, 1) === "v") {
                this.version.number = this.version.number.substring(1);
            }

            this.version.debug = "debug" in argv;
            // then see if we have an official release version# in json file
            // see: version-example.json
            fs.readFile(
                "version.json",
                "utf8",
                function (err, data) {
                    if (err) {
                        log.debug(" ... no version file ... using git and dev info");
                        this.version.type = "dev";
                        this.version.number = this.version.number + "-dev";
                        var random = Math.floor(Math.random() * (99999 - 10000)) + 10000;
                        log.info("Adding random prefix to dev engine version");
                        this.version.number = random.toString() + "-" + this.version.number;
                        return callback(null, this.version);
                    }
                    try {
                        log.debug(" ... found json version file ... this is a RELEASE VERSION");
                        data = JSON.parse(data);
                        if (data.number) {
                            this.version.number = data.number;
                            this.version.type = "release";
                        }
                    } catch (e) {
                        log.debug(" ... can't parse version file!");
                        this.version.number = this.version.number + "-dev-fault";
                        this.version.type = "dev";
                        // eslint-disable-next-line no-redeclare
                        var random = Math.floor(Math.random() * (99999 - 10000)) + 10000;
                        log.info("Adding random prefix to dev engine version");
                        this.version.number = random.toString() + "-" + this.version.number;
                    } finally {
                        callback(null, this.version);
                    }
                }.bind(this)
            );
        }.bind(this)
    );
};

/*
 * Return "info" about this engine, which currently is just version data for the engine and the firmware
 */
Engine.prototype.getInfo = function (callback) {
    callback(null, {
        firmware: this.firmware,
        version: this.version,
    });
};

// Set the online flag (indicates whether the engine is online) to the provided value
//   online - true to indicate that the engine can see the network.  False otherwise.
Engine.prototype.setOnline = function (online) {
    this.status.online = online;
    this.emit("status", this.status);
};

// ##############################################################################
/*
 * This function is the primary content of the Engine object.  It is called on application launch, and is
 * sort of the "main thread" of execution.  It executes a bunch of startup/configuration functions, and
 * then sets up the http server to listen on the appropriate port.  Setup happens first so the user doesn't
 * connect to the engine before it is ready to accept connections.
 */
Engine.prototype.start = function (callback) {
    async.series(
        [
            // AFTER LOADING SOME Config data and info
            // We will:
            //    Configure the engine data directories
            //    Create the folder structure (typically) in /opt/fabmo
            //    ... eg: /opt/fabmo/config, /opt/fabmo/macros, etc...

            // TODO - This seems like a duplication of the same step below
            ////## BUT testing shows that for some start scenarios,
            //     ... both versions seem necessary 1/2/21

            function setup_application(callback) {
                log.info("#START# --> Checking engine data directory tree...");
                config.createDataDirectories(callback);
            },

            // Load the engine configuration from disk.
            function load_engine_config(callback) {
                log.info("Loading engine configuration...");
                bootSplash.setStatus("Loading configuration…");
                config.configureEngine(callback);
            },

            // The user's machine name is also kept in /fabmo-def/fabmo-def.json so that
            // it survives updates. A name there supersedes engine.json. This runs before
            // the network setup, which takes hostname and SSID from engine.machine_name.
            function apply_def_machine_name(callback) {
                var profileDef = require("./config/profile_definition");
                var defName = profileDef.getMachineName();
                var name = config.engine.get("machine_name");
                var id = config.engine.get("machine_id");
                if (defName && defName !== name) {
                    log.info("Restoring machine_name from fabmo-def: " + defName);
                    profileDef.syncMarkerMachineName();
                    return config.engine.update({ machine_name: defName }, function (err) {
                        if (err) {
                            log.warn("Could not restore machine_name: " + err.message);
                        }
                        callback();
                    });
                }
                if (!defName && name && id && name !== id) {
                    // A tool named before names were kept in fabmo-def: record it there now.
                    log.info("Recording existing machine_name in fabmo-def: " + name);
                    return profileDef.setMachineName(name, function () {
                        callback(); // best-effort; failure already logged
                    });
                }
                profileDef.syncMarkerMachineName();
                callback();
            },

            // Determine if we're configuring the engine for the first time ever.
            // If so, populate the engine configuration with defaults that are sensible for this platform.
            function check_engine_config(callback) {
                if (!config.engine.get("init")) {
                    log.info("Configuring the engine for the first time...");
                    this.first_run = true; // used below to auto-configure accessories
                    EngineConfigFirstTime(function () {
                        config.engine.set("init", true);
                        callback();
                    });
                } else {
                    callback();
                }
            }.bind(this),

            // Load profiles.  See the profiles module for what this entails.
            function load_profiles(callback) {
                // eslint-disable-next-line no-unused-vars
                profiles.load(function (err, profiles) {
                    if (err) {
                        log.error(err);
                    }
                    callback();
                });
            },

            // Load users.  See config/user_config.js for what this entails.
            function load_users(callback) {
                log.info("Loading users....");
                config.configureUser(function () {
                    callback();
                });
            },

            // Read the selected profile from the engine config.
            // If the engine config doesn't specify a profile, look in /fabmo/site/.default
            // If /fabmo/site/.default exists and has content, interpret its content as the selected profile.
            // If neither of these strategies yields a profile, just choose the 'Default' profile.
            function profile_shim(callback) {
                var profile = config.engine.get("profile");
                var def = "";
                if (profile) {
                    return callback();
                } else {
                    fs.readFile("../site/.default", "utf8", function (err, content) {
                        if (err) {
                            def = "default";
                        } else {
                            def = content;
                        }
                        config.engine.set("profile", def, callback);
                    });
                }
            }.bind(this),

            // Check for automatic profile application
            function check_auto_profile(callback) {
                var configWatcher = require("./config_watcher");
                
                // FIRST: Always ensure user backup exists
                configWatcher.copyBackupAtStart(function(backupErr) {

                    if (backupErr) {
                        log.warn("Failed to create user backup: " + backupErr.message);
                    } else {
                        log.info("User backup created/verified before auto-profile check");
                    }
                    
                    // NOW: Check if auto-profile should actually run
                    var profileDef = require("./config/profile_definition");
                    var definition = profileDef.shouldApplyProfile();

                    if (!definition) {
                        log.debug("No auto-profile definition found");
                        return callback();
                    }

                    var targetProfile = definition.auto_profile.profile_name;
                    var currentProfile = config.engine.get("profile") || "default";

                    log.info("Auto-profile requested: " + targetProfile);
                    log.info("Current profile directory: " + currentProfile);

                    // Check if auto-profile has already been applied/disabled
                    if (profileDef.isApplied(targetProfile)) {
                        log.info("Auto-profile already applied or disabled - skipping");
                        return callback();
                    }

                    // ONLY NOW: Create pre-auto-profile backup because we're actually going to apply profile
                    configWatcher.createPreAutoProfileBackup(function(preErr) {
                        if (preErr) {
                            log.warn("Failed to create pre-auto-profile backup: " + preErr.message);
                        } else {
                            log.info("Pre-auto-profile backup created from user data");
                        }
                        
                        // Continue with auto-profile logic (profile matching checks, etc.)
                        var profiles = require("./profiles");
                        var allProfiles = profiles.getProfiles();
                        var targetDisplayName = null;
                        var isCurrentProfileMatchingTarget = false;

                        // Find the display name for our target directory
                        Object.keys(allProfiles).forEach(function (displayName) {
                            if (allProfiles[displayName].dir.endsWith("/" + targetProfile)) {
                                targetDisplayName = displayName;
                            }
                        });

                        // Check if current profile matches target (by display name or directory name)
                        var currentProfileLower = currentProfile.toLowerCase();
                        var targetProfileLower = targetProfile.toLowerCase();

                        if (currentProfileLower === targetProfileLower) {
                            // Direct directory name match
                            isCurrentProfileMatchingTarget = true;
                        } else if (targetDisplayName && currentProfile === targetDisplayName) {
                            // Display name match
                            isCurrentProfileMatchingTarget = true;
                            log.info(
                                "Current profile display name matches target directory: " +
                                    currentProfile +
                                    " = " +
                                    targetProfile
                            );
                        }

                        if (isCurrentProfileMatchingTarget) {
                            log.info("Profile already matches target - scheduling auto-profile application for macros/apps [engine]");
                            this.pending_profile_change = {
                                target: targetProfile,
                                definition: definition,
                                isProfileMatch: true,
                                skipRestart: true,   // <-- profile match: config already loaded, no restart needed
                            };
                            
                            this.backup_restore_pending = true;
                            log.info("Auto-profile scheduled (profile match) - backup restore will be offered on dashboard load");
                            return callback();
                        }

                        // If this is not the first run and doesn't match target, it's a manual change
                        if (currentProfileLower !== "default" && !isCurrentProfileMatchingTarget) {
                            log.info("Manual profile change detected (" + currentProfile + ") - disabling auto-profile");
                            profileDef.markAsApplied(targetProfile); // Disable auto-profile
                            return callback();
                        }

                        // First run detected - schedule auto-profile application
                        if (currentProfileLower === "default") {
                            log.info("First run detected - will apply profile after baseline setup");
                            this.pending_profile_change = {
                                target: targetProfile,
                                definition: definition,
                                skipRestart: true,   // <-- first run: also no restart, engine will start clean next time
                            };
                            
                            // Set flag that backup restore should be offered after auto-profile completion
                            this.backup_restore_pending = true;
                            log.info("Auto-profile scheduled - backup restore will be offered on dashboard load");
                            
                            return callback();
                        }

                        // If we get here, continue with normal startup
                        callback();
                    }.bind(this));
                }.bind(this));
            }.bind(this),

            function get_version(callback) {
                log.info("Getting engine version...");
                this.getVersion(
                    function (err, version) {
                        if (err) {
                            log.error("Could not get engine version: " + err);
                        } else {
                            log.info("Got engine version: " + JSON.stringify(version));
                        }
                        callback(null);
                    }.bind(this)
                );
            }.bind(this),

            // The approot should be cleared if:
            //   - We're running in 'debug' mode (and might be making changes to system apps)
            //   - The version of the engine has changed since the last time we run it.
            // So, we check those things, and clear the approot accordingly.
            // See dashboard/app_manager.js for more about the approot.
            function clear_approot(callback) {
                var flg_clr_approot = false;
                var last_time_version = (config.engine.get("version") || "").trim();
                var this_time_version = (this.version.hash || this.version.number || "").trim();
                log.debug("Previous engine version: " + last_time_version);
                log.debug(" Current engine version: " + this_time_version);
                if (last_time_version != this_time_version) {
                    log.info("Engine version has changed - flag to clear the approot.");
                    flg_clr_approot = true;
                    this.version_changed = true; // first start after an update: used below to auto-configure accessories
                } else {
                    log.info("Engine version is unchanged since last run.");
                    //callback();
                }
                if ("debug" in argv) {
                    log.info("Running in debug mode - flag to clear the approot.");
                    flg_clr_approot = true;
                }
                if (flg_clr_approot) {
                    config.clearAppRoot(function (err, stdout) {
                        log.info("Clearing the approot ...");
                        config.engine.set("version", this_time_version);
                        if (err) {
                            log.error(err);
                        } else {
                            log.debug("   @flg_cr_approot- " + stdout);
                        }
                        callback();
                    });
                } else {
                    callback();
                }
            }.bind(this),

            // First start after an update: restart the camera services. They
            // run /fabmo/dashboard/apps/video.fma/camera-server directly and
            // are separate systemd units, so an update replaces the script on
            // disk while the old one keeps running until the next reboot. The
            // camera app's Scan Table then fails ("camera refused connection")
            // because the old server doesn't send the CORS header the capture
            // needs, even though the live view works. try-restart only touches
            // units that are running; not waited on, so startup isn't delayed.
            function restart_camera_servers(callback) {
                if (this.version_changed) {
                    log.info("Engine version has changed - restarting camera services.");
                    util.doshell("systemctl try-restart camera-server-1.service camera-server-2.service", function () {});
                }
                callback();
            }.bind(this),

            // First start after an update: additively reconcile the on-tool
            // config with what the updated profiles ship — NEW keys are
            // added (machine.json, g2.json, opensbp.json), existing values
            // are never touched (see profile_reconcile.js). Runs before the
            // machine/driver/opensbp configs load so they read the result.
            function reconcile_profile_config(callback) {
                if (!this.version_changed) {
                    return callback();
                }
                var reconcile = require("./profile_reconcile");
                reconcile.run(config.engine.get("profile") || "default", function (err) {
                    if (err) {
                        log.warn("Profile config reconcile failed (continuing): " + err.message);
                    }
                    callback();
                });
            }.bind(this),

            function create_data_directories(callback) {
                log.debug("Create_data_directories ...");
                config.createDataDirectories(callback);
            }.bind(this),

            // "Apply" the engine configuration, that is, take the configuration values loaded and actually
            // set up the application based on them. See config/engine_config.js to see what this entails.
            function apply_engine_config(callback) {
                log.info("Applying engine configuration...");
                config.engine.apply(callback);
            },

            // Configure the DB see db.js to see what this entails.
            function setup_database(callback) {
                log.info("Configuring database...");
                db.configureDB(callback);
            },

            // Cleanup the DB.  This is to clear jobs that may be "dangling" after a crash, or other inconsistencies.
            // See db.js for more details.
            function clean_database(callback) {
                log.info("Cleaning up database...");
                db.cleanup(callback);
            },

            // Connect to G2 and initialize machine runtimes.  See machine.js for what this entails.
            function connect(callback) {
                log.info("Connecting to G2...");
                bootSplash.setStatus("Connecting to motion controller…");
                // eslint-disable-next-line no-unused-vars
                machine.connect(function (err, machine) {
                    if (err) {
                        log.error("!!!!!!!!!!!!!!!!!!!!!!!!");
                        log.error("Could not connect to G2.");
                        log.error("(" + err + ")");
                        log.error("!!!!!!!!!!!!!!!!!!!!!!!!");
                        return callback(null);
                    }
                    // A controller left in alarm (it stays powered when the
                    // engine or the Pi goes down) rejects everything the next
                    // steps send it: the machine and G2 configuration, and the
                    // position restore. Clear it first.
                    // (`machine` here is the connected Machine passed to this
                    // callback, not the module.)
                    var driver = machine && machine.driver;
                    if (driver && machine.isConnected() && typeof driver.clearAlarmIfAlarmed === "function") {
                        return driver.clearAlarmIfAlarmed(function () {
                            callback(null);
                        });
                    }
                    callback(null);
                });
            }.bind(this),

            // Apply the "machine" configuration - see config/machine_config.js for details
            function load_machine_config(callback) {
                this.machine = machine.machine;
                log.info("Loading the machine configuration...");
                // eslint-disable-next-line no-unused-vars
                config.configureMachine(this.machine, function (err, result) {
                    if (err) {
                        log.warn(err);
                    }
                    callback(null);
                });
            }.bind(this),

            // The default unit system is specified in the machine configuration.  It requires
            // special care to apply - see g2.js for details.
            function set_units(callback) {
                if (this.machine.isConnected()) {
                    this.machine.driver.setUnits(config.machine.get("units"), callback);
                } else {
                    callback(null);
                }
            }.bind(this),

            // Configure G2 by loading all its json settings and static configuration parameters
            function load_driver_config(callback) {
                if (this.machine.isConnected()) {
                    log.info("Configuring G2...");
                    config.configureDriver(
                        machine.machine.driver,
                        // eslint-disable-next-line no-unused-vars
                        function (err, data) {
                            if (err) {
                                log.error("There were problems loading the G2 configuration.");
                            }
                            callback(null);
                        }
                    );
                } else {
                    log.warn("Skipping G2 configuration due to no connection.");
                    // eslint-disable-next-line no-unused-vars
                    config.configureDriver(null, function (err, data) {
                        callback(null);
                    });
                    callback(null);
                }
            }.bind(this),

            // Retrieve the firmware version from G2.  This is done only once, and the value
            // is cached as a property of the Engine object.
            function get_g2_version(callback) {
                if (this.machine.isConnected()) {
                    log.info("Getting G2 firmware version...");
                    this.machine.driver.get(
                        ["fb", "fbs", "fbc"],
                        function (err, value) {
                            if (err) {
                                log.error("Could not get the G2 firmware build. (" + err + ")");
                            } else {
                                log.info("G2 Firmware Information: " + value);
                                this.firmware.build = value[0];
                                this.firmware.version = value[1];
                                this.firmware.config = value[2];

                                // Our version tags in git are prefixed with "v",
                                // The rrequirement is to display without the "v"
                                // We have old versions without the "v" prefix
                                if (this.firmware.version.substring(0, 1) === "v") {
                                    this.firmware.version = this.firmware.version.substring(1);
                                }
                            }
                            callback(null);
                        }.bind(this)
                    );
                } else {
                    log.warn("Skipping G2 firmware version check due to no connection.");
                    callback(null);
                }
            }.bind(this),

            // This is a shim that clears some obsolete entries from the configuration that have been
            // known to cause errors with modern versions of G2.
            // TODO - this is the sort of thing that might be better done by the updater as part of the
            //        installation process.  It is typical for such processes to "migrate" config files to latest version.
            function g2_shim(callback) {
                log.debug("Running G2 Shim...");
                var entries = [
                    "1sa",
                    "1tr",
                    "1mi",
                    "2sa",
                    "2tr",
                    "2mi",
                    "3sa",
                    "3tr",
                    "3mi",
                    "4sa",
                    "4tr",
                    "4mi",
                    "5sa",
                    "5tr",
                    "5mi",
                    "6sa",
                    "6tr",
                    "6mi",
                    "ja",
                ];
                var do_shim = false;
                for (var i = 0; i < entries.length; i++) {
                    if (config.driver.has(entries[i])) {
                        do_shim = true;
                    }
                }
                if (do_shim) {
                    log.debug("Deleting obsolete entries in G2 config");
                    // eslint-disable-next-line no-unused-vars
                    config.driver.deleteMany(entries, function (err, data) {
                        config.driver.restore(function () {
                            callback();
                        });
                    });
                } else {
                    log.debug("No obsolete entries in G2 config.");
                    callback();
                }
            }.bind(this),

            // Load commands which are populated dynamically from the contents of a folder
            // in the openSBP runtime.  See runtime/opensbp/opensbp.js for what this entails.
            function load_opensbp_commands(callback) {
                if (!this.machine.isConnected()) {
                    log.warn("Not loading SBP Commands due to no connection to motion system.");
                    return callback(null);
                }
                log.info("Loading OpenSBP Commands...");
                this.machine.sbp_runtime.loadCommands(callback);
            }.bind(this),

            // Apply the OpenSBP runtime config.  See config/opensbp_config.js for what this entails.
            function load_opensbp_config(callback) {
                if (!this.machine.isConnected()) {
                    log.warn("Not configuring SBP due to no connection to motion system.");
                    return callback(null);
                }
                log.info("Configuring OpenSBP runtime...");
                config.configureOpenSBP(callback);
            }.bind(this),

            // Do Update to get opensbp elements to G2 at startup; could be more efficient
            function save_opensbp_update(callback) {
                if (!config.opensbp) {
                    log.warn("Skipping OpenSBP configuration update due to no connection to motion system.");
                    return callback(null);
                }
                log.info("Updating/Synchronizing Elements of OpenSBP configuration...");
                config.opensbp.update({}, function (err) {
                    if (err) {
                        log.error("Failed to save opensbp.json: " + (err && err.message ? err.message : err));
                    } else {
                        log.info("opensbp.json saved successfully");
                    }
                    // Continue startup regardless of save result
                    callback(null);
                });
            }.bind(this),

            // Apply the machine config.  See config/machine_config.js for what this entails
            function apply_machine_config(callback) {
                log.info("Applying machine configuration...");
                config.machine.apply(callback);
            }.bind(this),

            // Setup the dashboard.  See dashboard/index.js and dashboard/app_manager.js for what this entails.
            function configure_dashboard(callback) {
                log.info("Configuring dashboard...");
                dashboard.configure(callback);
            },

            // Load the apps, see dashboard/app_manager.js for what this entails.
            function load_apps(callback) {
                log.info("Loading dashboard apps...");
                dashboard.loadApps(function (err, result) {
                    callback(null, result);
                });
            },

            // Install any shipped macros that aren't present yet (common set +
            // feature sets enabled by machine.features + profile overrides),
            // then load macros from disk.  See macros.js
            function load_macros(callback) {
                log.info("Installing/loading macros...");
                macros.installProfile(function (err) {
                    if (err) {
                        log.warn("Could not install shipped macros: " + err);
                    }
                    macros.load(function (loadErr) {
                        // Self-heal the base hashes every boot (getStatus
                        // re-records a macro's base whenever installed ==
                        // default). Keeping bases current while a machine is
                        // stock is what lets installProfile auto-apply the
                        // NEXT update's defaults to unmodified macros.
                        try {
                            macros.getStatus();
                        } catch (e) {
                            log.warn("Macro status self-heal failed: " + e.message);
                        }
                        callback(loadErr);
                    });
                });
            },

            // Load and apply the 'instance' configuration.  This is the dynamic machine state, like the current position,
            // which is saved periodically in order to preserve state if the tool is power cycled.
            // See config/instance_config.js for more details.
            function load_instance_config(callback) {
                if (!this.machine.isConnected()) {
                    log.warn("Not configuring instance due to no connection to motion system.");
                    return callback(null);
                }
                log.info("Loading instance info...");
                config.configureInstance(this.machine.driver, callback);
            }.bind(this),

            function apply_instance_config(callback) {
                if (!this.machine.isConnected()) {
                    log.warn("Not applying instance config due to no connection to motion system.");
                    return callback(null);
                }
                log.info("Applying instance configuration...");
                // A position that could not be restored (controller holding or
                // stuck in a cycle) must not stop the engine from starting:
                // the dashboard is how the user gets out of that state.
                config.instance.apply(function (err) {
                    if (err) {
                        log.error("Last known position was not restored: " + (err.message || err));
                    }
                    callback(null);
                });
            }.bind(this),

            // The secret key is used for authentication.  It is persistent, stored with other config files.
            function generate_auth_key(callback) {
                log.info("Configuring secret key...");
                var secret_file = config.getDataDir() + "/config/auth_secret";
                fs.readFile(
                    secret_file,
                    "utf8",
                    function (err, data) {
                        // If there's already a secret key from disk, use it
                        if (!err && data && data.length == 512) {
                            log.info("Secret key already exists, using that.");
                            this.auth_secret = data;
                            return callback();
                        }

                        // If not, generate, save and use a new one
                        log.info("Generating a new secret key.");
                        this.auth_secret = crypto.randomBytes(256).toString("hex");
                        fs.writeFile(
                            secret_file,
                            this.auth_secret,
                            // eslint-disable-next-line no-unused-vars
                            function (err, data) {
                                callback();
                            }.bind(this)
                        );
                    }.bind(this)
                );
            }.bind(this),

            // Initialize the network module
            function setup_network(callback) {
                bootSplash.setStatus("Starting network…");
                var machine_id = config.engine.get("machine_id");
                log.info("machine_id is - " + machine_id);
                network.createNetworkManager(
                    machine_id,
                    // eslint-disable-next-line no-unused-vars
                    function (err, nm) {
                        this.networkManager = nm;
                        this.networkManager.on(
                            "network",
                            function (evt) {
                                if (evt.mode === "station" || evt.mode === "ethernet") {
                                    // 30 Second delay is used here to make sure timesyncd has enough time to update network time
                                    // before trying to pull an update (https requests will fail with an inaccurate system time)
                                    log.info(
                                        "Network is possibly available:  Going to check for packages in " +
                                            PACKAGE_CHECK_DELAY +
                                            " seconds."
                                    );
                                    setTimeout(
                                        function () {
                                            // log.info('Running package check due to network change');
                                            // this.runAllPackageChecks();
                                        }.bind(this),
                                        PACKAGE_CHECK_DELAY * 1000
                                    );
                                }
                            }.bind(this)
                        );

                        // Call the network manager init function, which actually starts looking for networks, etc.
                        log.info("Setting up the network...");
                        try {
                            this.networkManager.init();
                            log.info("Network manager started.");
                        } catch (e) {
                            log.error(e);
                            log.error("Problem starting network manager:" + e);
                        }
                        return callback(null);
                    }.bind(this)
                );
            }.bind(this),

            // Start the accessories (spindle speed controller, etc.)
            // Deliberately not awaited: VFD bring-up (and the probe, on a
            // first/clean start or the first start after an update) can take
            // several seconds and must not hold up the rest of startup.
            function add_accessories(callback) {
                this.machine.startAccessories({
                    autoConfigureSpindle: !!(this.first_run || this.version_changed),
                });
                callback();
            }.bind(this),

            // Record this engine start, and watch the Pi's under-voltage alarm, in a log
            // that survives a reboot (power-events.log; goes out in the diagnostic bundle).
            function start_power_log(callback) {
                try {
                    require("./power_log").start();
                } catch (e) {
                    log.warn("Power log not started: " + e.message);
                }
                callback(null);
            },

            // Note in the engine and G2 flight logs when the engine, or the file threads it
            // shares with the G2 serial port, are held up (see stall_log.js).
            function start_stall_log(callback) {
                try {
                    require("./stall_log").start();
                } catch (e) {
                    log.warn("Stall log not started: " + e.message);
                }
                callback(null);
            },

            // Tell the tool finder on labs where this tool is, so people on the
            // same network can find it from a web page (see find_my_tool.js).
            function start_find_my_tool(callback) {
                try {
                    require("./find_my_tool").start();
                } catch (e) {
                    log.warn("Tool finder check-in not started: " + e.message);
                }
                callback(null);
            },

            // Start the USB-drive manager to track whether there is a USB drive inserted;
            // ... presence or absence will be used to set the search location for job file loading.
            function start_usb_drive_manager(callback) {
                log.info("Starting USB drive manager...");
                try {
                    this.machine.startUSBDriveManager();
                    log.info("USB drive manager started.");
                    return callback(null);
                } catch (e) {
                    log.error("Exception while starting USB drive manager: " + e.message);
                    log.error(e.stack);
                    return callback(null); // Proceed with startup despite the exception
                }
            }.bind(this),

            // Open any connected pendants / USB input devices (XHC pendant,
            // gamepads, etc.). Non-fatal: if no device is connected or node-hid
            // isn't installed, this logs and continues.
            function start_pendant(callback) {
                try {
                    var pendant = require("./pendant");
                    pendant.start(this.machine);
                } catch (e) {
                    log.error("Pendant subsystem failed to start: " + e.message);
                }
                return callback(null);
            }.bind(this),

            /**
             * Apply auto-profile if one is pending from the check_auto_profile step.
             * This runs after the engine has completed baseline startup to ensure
             * a stable system before profile changes are applied.
             * @param {Function} callback - Called when complete or on error
             */
            function apply_auto_profile_if_needed(callback) {
                if (!this.pending_profile_change) {
                    return callback();
                }

                var targetProfile = this.pending_profile_change.target;
                var profileDef = require("./config/profile_definition");
                var profiles = require("./profiles");

                log.info("Applying auto-profile: " + targetProfile);

                var currentProfileDir = config.engine.get("profile") || "default";
                log.info("Current profile directory: " + currentProfileDir + ", Target: " + targetProfile);

                profileDef.markAsInProgress(targetProfile, function (err) {
                    if (err) {
                        log.error("Failed to mark profile change in progress: " + err.message);
                        return callback(err);
                    }

                    // Find target display name
                    var allProfiles = profiles.getProfiles();
                    var targetDisplayName = null;
                    for (var name in allProfiles) {
                        var dirName = require("path").basename(allProfiles[name].dir);
                        if (dirName === targetProfile) {
                            targetDisplayName = name;
                            break;
                        }
                    }

                    if (!targetDisplayName) {
                        log.error("Could not find display name for profile: " + targetProfile);
                        return callback(new Error("Profile not found: " + targetProfile));
                    }

                    log.info("Found target profile: " + targetDisplayName);
                    log.info("Applying profile: " + targetDisplayName);

                    profiles.apply(targetDisplayName, function (err) {
                        if (err) {
                            log.error("Failed to apply profile: " + err);
                            return callback(err);
                        }

                        config.engine.set("profile", targetDisplayName, function (err) {
                            if (err) {
                                log.warn("Failed to update engine config: " + err.message);
                            }

                            profileDef.markAsApplied(targetProfile, function (markErr) {
                                if (markErr) {
                                    log.warn("Could not mark profile as applied: " + markErr.message);
                                }

                                // /opt-loss recovery: if fabmo-def names a
                                // user-default snapshot AND its mirror at
                                // /fabmo-def/snapshots/<name>/ exists AND
                                // the in-/opt .default pointer is absent
                                // (i.e. there's no operational default in
                                // /opt right now), restore the snapshot
                                // from the mirror over the just-applied
                                // profile defaults. We force a restart
                                // instead of using the in-process reload
                                // so the engine reads the restored files
                                // cleanly.
                                var definition = this.pending_profile_change &&
                                                 this.pending_profile_change.definition;
                                var snapshotName = definition &&
                                                   definition.auto_profile &&
                                                   definition.auto_profile.snapshot_name;
                                var defaultPointer = "/opt/fabmo_snapshots/.default";
                                var mirrorDir = snapshotName
                                    ? "/fabmo-def/snapshots/" + snapshotName
                                    : null;
                                var shouldRecover = !!(
                                    snapshotName &&
                                    mirrorDir &&
                                    fs.existsSync(mirrorDir) &&
                                    !fs.existsSync(defaultPointer)
                                );

                                if (shouldRecover) {
                                    log.info(
                                        "Mirror snapshot present and no operational default in /opt; recovering '" +
                                            snapshotName +
                                            "' from " +
                                            mirrorDir
                                    );
                                    var snapshotsModule = require("./snapshots");
                                    snapshotsModule.recoverFromMirror(snapshotName, function (recErr) {
                                        if (recErr) {
                                            log.warn(
                                                "Mirror recovery failed (continuing with profile-only state): " +
                                                    recErr.message
                                            );
                                        }
                                        // Our snapshot recovery is the canonical restore for this
                                        // boot. Remove any pre-auto-profile-backup that the
                                        // auto-profile flow may have just created (e.g. from stale
                                        // /opt/fabmo_backup left over after a partial /opt wipe).
                                        // Without this, the dashboard's backup-restore modal would
                                        // fire on the next page load and offer to re-restore that
                                        // older state, racing with the snapshot we just put down.
                                        var configWatcher = require("./config_watcher");
                                        configWatcher.cleanupPreAutoProfileBackup(function (cuErr) {
                                            if (cuErr) {
                                                log.warn(
                                                    "Could not clean up pre-auto-profile backup after recovery: " +
                                                        cuErr.message
                                                );
                                            }
                                            log.info("Restarting after /opt-loss recovery...");
                                            setTimeout(function () {
                                                process.exit(0);
                                            }, 2000);
                                        });
                                    });
                                    return;
                                }

                                // The profile-match path (the normal post-update
                                // case) no longer touches config or macros —
                                // profiles.apply replaces only apps, and the
                                // additive reconcile has already added any new
                                // keys. Nothing was lost, so the "keep new /
                                // restore old settings" prompt would be pure
                                // confusion: remove the pre-auto-profile backup
                                // so the dashboard never offers it. First-run
                                // setup keeps its backup (and prompt) as a
                                // safety net.
                                if (this.pending_profile_change && this.pending_profile_change.isProfileMatch) {
                                    require("./config_watcher").cleanupPreAutoProfileBackup(function (cuErr) {
                                        if (cuErr) {
                                            log.warn(
                                                "Could not remove pre-auto-profile backup after non-destructive apply: " +
                                                    cuErr.message
                                            );
                                        }
                                    });
                                }

                                // Skip restart if flagged - config was already loaded correctly
                                // OR this is a first run where next startup will load profile fresh
                                var skipRestart = this.pending_profile_change &&
                                                  this.pending_profile_change.skipRestart;

                                if (skipRestart) {
                                    log.info("Auto-profile applied - recreating dirs and reloading apps/macros in-process.");
                                    // profiles.apply() calls clearAppRoot() which deletes /opt/fabmo/approot entirely.
                                    // Recreate the directory structure before copying apps back in.
                                    config.createDataDirectories(function (dirErr) {
                                        if (dirErr) {
                                            log.warn("Failed to recreate data dirs after auto-profile: " + dirErr);
                                        } else {
                                            log.info("Data directories recreated after auto-profile apply.");
                                        }
                                        // Now copy system apps into the freshly recreated approot
                                        dashboard.loadApps(function (loadErr) {
                                            if (loadErr) {
                                                log.warn("App reload after auto-profile failed: " + loadErr);
                                            } else {
                                                log.info("Apps reloaded after auto-profile apply.");
                                            }
                                            macros.installProfile(function (instErr) {
                                                if (instErr) {
                                                    log.warn("Macro install after auto-profile failed: " + instErr);
                                                }
                                                macros.load(function (macroErr) {
                                                    if (macroErr) {
                                                        log.warn("Macro reload after auto-profile failed: " + macroErr);
                                                    } else {
                                                        log.info("Macros reloaded after auto-profile apply.");
                                                    }
                                                    log.info("Auto-profile in-process reload complete - continuing startup.");
                                                    return callback(null);
                                                });
                                            });
                                        });
                                    });
                                    return;
                                }

                                log.info("Profile application completed - restarting...");
                                setTimeout(function () {
                                    process.exit(0);
                                }, 2000);
                            }.bind(this));
                        }.bind(this));
                    }.bind(this));
                }.bind(this));
            }.bind(this),

            // Kick off the server if all of the above went OK.
            function start_server(callback) {
                log.info("Setting up the webserver...");
                bootSplash.setStatus("Starting web services…");

                // Initialize a server and attach it to the application
                var server = restify.createServer({ name: "FabMo Engine" });
                this.server = server;

                // Allow JSON over Cross-origin resource sharing
                log.info("Configuring cross-origin requests...");
                server.use(function crossOrigin(req, res, next) {
                    res.header("Access-Control-Allow-Origin", "*");
                    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
                    res.header("Access-Control-Allow-Headers", "Content-Type, X-Requested-With, Authorization");
                    // A page on a public site (the tool finder on labs) asking a
                    // browser to reach this tool on the local network: Chrome's
                    // preflight asks for this, and refuses the request without it.
                    if (req.header("Access-Control-Request-Private-Network")) {
                        res.header("Access-Control-Allow-Private-Network", "true");
                    }
                    return next();
                });
                // Respond to CORS preflight requests from the updater (port+1); headers already set by crossOrigin middleware
                server.opts('/*', function(req, res, next) {
                    res.send(200);
                    return next();
                });

                // Introduce deliberate latency for testing.  You can activate this by
                // passing the --slow switch when running server.js (must include --debug too)
                ////## 7/20/23th Had trouble getting this to trigger in scripted start
                ////## Not sure how useful it is in anycase
                if ("debug" in argv && argv.debug === "slow") {
                    // not working this way for current vscode scripting
                    log.warn("Configuring deliberate LATENCY FOR TESTING ...");
                    server.use(function latency(req, res, next) {
                        setTimeout(next, 500 * Math.random());
                    });
                } else {
                    log.info("NORMAL EXEC ! Not configuring deliberate latency.");
                }

                // If in 'debug' mode, do some extra logging of HTTP requests
                if ("debug" in argv) {
                    server.use(function debug(req, res, next) {
                        // temporarily removed because making hard to read manual mode action
                        // log.debug(req.method + ' ' + req.url);
                        next();
                    });
                }

                // The query parser does just that - map query params to an object for convenience
                server.use(
                    restify.plugins.queryParser({
                        mapParams: true,
                    })
                );

                /*
                 * The engine URL scheme includes a software version number that performs a
                 * cache-busting function:  When the engine is updated, the version number in the
                 * URL is revised, and the cache is thus busted.
                 * 404 errors are handled in two different ways depending on their content:
                 */
                server.on("NotFound", function (req, res) {
                    var current_hash = config.engine.get("version");
                    var url_arr = req.url.split("/");
                    // If a URL contains a hash that doesn't match the current version hash:
                    // Replace the URL's hash with the current one, and redirect.
                    if (url_arr[1] !== current_hash) {
                        url_arr.splice(1, 1, current_hash);
                        var newPath = url_arr.join("/");
                        res.redirect(newPath, function () {
                            return;
                        });
                    } else {
                        // If the URL contains a current hash, and simply points to a bogus resource,
                        // just redirect to the root.
                        res.redirect("/", function () {
                            return;
                        });
                    }
                });

                // Catch-all handler that responds gracefully when an internal server error occurs.
                server.on("uncaughtException", function (res, err) {
                    log.uncaught(err);
                    var answer = {
                        status: "error",
                        message: err.message,
                    };
                    res.json(answer);
                });

                // log.info("Configuring upload directory...");
                server.use(
                    restify.plugins.bodyParser({
                        uploadDir: config.engine.get("upload_dir") || "/tmp",
                        maxBodySize: 100 * 1024 * 1024, // 100MB
                        mapParams: true,
                        multiples: true,
                        deleteUploadedFilesOnEnd: true,
                    })
                );

                server.on("restifyError", function (req, res, err, callback) {
                    console.error("Unhandled server error:", err);
                    return callback();
                });

                // TODO: What is this path sanitizer doing?
                server.pre(restify.pre.sanitizePath());

                // Configure authentication
                log.info("Configuring authentication...");
                server.cookieSecret = this.auth_secret;
                server.use(
                    sessions({
                        // cookie name dictates the key name added to the request object
                        cookieName: "session",
                        // should be a large unguessable string
                        secret: server.cookieSecret, // REQUIRE HTTPS SUPPORT !!!
                        // how long the session will stay valid in ms
                        duration: 31 * 24 * 60 * 60 * 1000,
                        cookie: {
                            maxAge: 31 * 24 * 60 * 60 * 1000, // duration of the cookie in milliseconds, defaults to duration above
                            ephemeral: false,
                            httpOnly: true, // page scripts never read it; keeps an injected script from stealing the login
                            sameSite: "lax", // not sent with POSTs from other sites
                            secure: false, // when true, cookie will only be sent over SSL. use key 'secureProxy' instead if you handle SSL not in your node process
                        },
                    })
                );
                server.use(authentication.passport.initialize());
                server.use(authentication.passport.session());
                // Operator accounts: refuse settings-changing routes (see
                // operatorGate in authentication.js). Must sit after
                // passport.session() so req.user is populated.
                server.use(authentication.apiGate);
                server.use(authentication.operatorGate);

                // gzipping is a typical way to speed up network operations
                // We enable it on the server, so that supporting clients can use it
                log.info("Enabling gzip for transport...");
                server.use(restify.plugins.gzipResponse());

                // Import the routes module and apply the routes to the server
                // Routes are loaded dynamically. See routes/routes.js for details.
                log.info("Loading routes...");

                server.io = require("socket.io")(server.server);
                // eslint says routes is unused, but removing it breaks fabmo
                // eslint-disable-next-line no-unused-vars
                var routes = require("./routes")(server);

                var serverPort = config.engine.get("server_port");

                // Kick off the server listening for connections.
                // 0.0.0.0 causes us to listen on ALL interfaces (so the engine can be seen over ethernet, wifi, etc.)
                // Release the boot-splash server first so this one can bind the
                // port. The handoff has a brief window where the splash has
                // closed but restify has not yet bound; if the OS has not freed
                // the socket in time, retry a few times on EADDRINUSE.
                var listenAttempts = 0;
                var listened = false;
                function listenWithRetry() {
                    server.listen(serverPort, "0.0.0.0", function () {
                        listened = true;
                        log.info(server.name + " listening at " + server.url);
                        callback(null, server);
                    });
                }
                // Only relevant during the listen phase; once we're listening,
                // later socket errors must not re-enter the startup callback.
                function onListenError(err) {
                    if (listened) {
                        return;
                    }
                    if (err && err.code === "EADDRINUSE" && listenAttempts < 10) {
                        listenAttempts++;
                        log.warn(
                            "Web port " + serverPort + " busy during boot-splash handoff — retry " +
                            listenAttempts + "/10"
                        );
                        setTimeout(listenWithRetry, 250);
                    } else {
                        server.server.removeListener("error", onListenError);
                        log.error("Web server listen error: " + (err && err.message));
                        callback(err);
                    }
                }
                server.server.on("error", onListenError);
                bootSplash.stop(function () {
                    listenWithRetry();
                });

                // TODO - should this be done after server.listen, or before? (or does it matter?)
                authentication.configure();
            }.bind(this),

            // Copy backup at the start of the session and then start the watcher
            function copy_backup_and_start_watcher(callback) {
                var configWatcher = require("./config_watcher");
                
                log.info("Copying backup and starting watcher...");
                const engineVersion = this.version ? this.version.number : "unknown";
                
                configWatcher.copyBackupAtStart(function (err) {
                    if (err) {
                        log.error("Error copying backup at start: " + err.message);
                    }
                    configWatcher.startWatcher();
                    callback();
                }, engineVersion); // Pass the version here
            }.bind(this),

            // If this engine build bundles a newer FabMo-Updater package,
            // hand it to the updater for a background self-install a few
            // minutes after boot, when the machine is idle. Invisible to
            // the user; see updater_bundle.js. Fire-and-forget.
            function start_updater_bundle_check(callback) {
                try {
                    require("./updater_bundle").start(this.machine);
                } catch (e) {
                    log.warn("Could not start bundled-updater check: " + e.message);
                }
                callback();
            }.bind(this),
        ],

        // Print some kind of sane debugging information if anything above fails
        // eslint-disable-next-line no-unused-vars
        function (err, results) {
            if (err) {
                log.stack();
                log.error(err);
                // If startup failed before the real server bound the port, the
                // boot-splash may still be up — surface the error on it so the
                // browser shows what happened instead of a dead page.
                if (bootSplash.isActive()) {
                    bootSplash.setError(
                        "FabMo could not finish starting.",
                        String((err && err.message) || err)
                    );
                }
                typeof callback === "function" && callback(err);
            } else {
                typeof callback === "function" && callback(null, this);
            }
        }.bind(this)
    );
};

// This module IS the engine object, but instantiating the object does virtually nothing:
// It is the call to start() that kicks off all the real work of running the application.
module.exports = new Engine();
