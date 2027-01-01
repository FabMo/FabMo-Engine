/* eslint-disable prettier/prettier */
/* eslint-disable no-unused-vars */
/* eslint-disable no-undef */

const { truncate } = require("fs");

/*
 * g2_config.js
 *
 * This module defines the configuration object that manages the settings in G2.
 * Note that for Units to update correctly modified _am items must be read first in config lists
 * (e.g. aam, bam, etc) before distance-related current values are calculated.
 * Put list in correct order starting in default profiles.
 */
async = require("async");
util = require("util");
Config = require("./config").Config;

var log = require("../log").logger("g2config");

// A G2Config is the configuration object that stores the configuration values for G2.
// G2 configuration data is *already* JSON formatted, so G2Config objects are easy to create from config files using `load()`
// A G2Config object is bound to a driver, which gets updated when configuration values are loaded/changed.
G2Config = function (driver) {
    Config.call(this, "g2");
};
util.inherits(G2Config, Config);

G2Config.prototype.init = function (driver, callback) {
    this.driver = driver;

    // init() is called again on this same instance every time the controller
    // reconnects (machine._restoreAfterReconnect -> config.configureDriver),
    // and nothing stops two reconnects from overlapping (USB flapping).
    //
    // An init already running: wait for it instead of starting a second one.
    // Two interleaved inits defeat the not-loaded guard below - the first
    // one's default-profile load finishes and marks the config loaded while
    // the second is still pushing defaults, which then get saved.
    if (this._initWaiters) {
        this._initWaiters.push(callback);
        return;
    }
    // Already initialized: the cache holds the user's settings, and it is
    // more current than the file. Push it to the controller and stop there.
    // Re-running the full init would send the whole default profile to the
    // controller first (reversed motors until the user pass catches up, and
    // for good if the link drops in between), and would have to switch
    // saving off meanwhile, silently discarding any setting changed during
    // those seconds.
    if (this._initialized) {
        log.info("G2 config already initialized - sending the current settings to the controller");
        return this.restore(function (restoreErr) {
            callback(restoreErr || null);
        });
    }
    this._initWaiters = [callback];
    callback = function (err) {
        var waiters = this._initWaiters;
        this._initWaiters = null;
        if (!err) {
            this._initialized = true;
        }
        waiters.forEach(function (waiter) {
            waiter(err);
        });
    }.bind(this);

    // Add debug logging for G2 config loading
    var profileDef = require("./profile_definition");
    var definition = profileDef.read();
    var skipRecovery = profileDef.isChangeInProgress() || profileDef.hasAutoProfileDefinition();
    
    // log.info("=== G2 CONFIG INIT DEBUG ===");
    //log.info("Skip recovery (auto-profile active): " + skipRecovery);
    //if (definition && definition.auto_profile) {
    //    log.info("Target profile from definition: " + definition.auto_profile.profile_name);
    //}
    
    var Config = require("./config").Config;
    //log.info("Current profile from Config.getCurrentProfile(): " + Config.getCurrentProfile());
    //log.info("G2 config file path: " + this.getConfigFile());

    // The parent init loads the DEFAULT profile's g2.json first, and update()
    // saves whenever the config is marked loaded. On a first init it is not,
    // so that pass only fills the cache. If it is (a retry after an init that
    // failed part-way), the defaults would be written over the user's
    // g2.json, read back as the "user" file and pushed to the controller
    // (reversed motors, wrong steps per unit) - which is what a reconnect did
    // before it stopped coming through here (see above).
    // Start every full init as not-loaded so the default pass is never saved.
    var wasLoaded = this._loaded;
    this._loaded = false;

    // Call parent init which should use our enhanced load method
    Config.prototype.init.call(this, function(initErr) {
        if (initErr) {
            // Do not leave saving switched off if the re-init failed.
            this._loaded = this._loaded || wasLoaded;
            return callback(initErr);
        }
        
        // CRITICAL FIX: Save the loaded config to disk after init
        // This ensures the profile-loaded config is persisted
        if (skipRecovery) {
            log.info("Auto-profile active - saving G2 config to disk after profile load");
            this.save(function(saveErr) {
                if (saveErr) {
                    log.warn("Failed to save G2 config after profile load: " + saveErr.message);
                } else {
                    log.info("G2 config saved successfully after profile load");
                }
                callback(saveErr);
            });
        } else {
            // Normal startup - no special save needed
            callback(null);
        }
    }.bind(this));
};

// Change the current unit system to the provided value.
//  newUnits - The new unit system (0=mm, 1=in)
//  note that the units are set by setting the 'unit' parameter; which was originally a unique FabMo
//  ... variant of G2; with successive versions was represented in g2; and with edge preview, started misbehaving
G2Config.prototype.changeUnits = function (newUnits, callback) {
    this.driver.get(
        "unit",
        function (err, currentUnits) {
            if (err) {
                callback(err);
            } else {
                if (parseInt(newUnits) === parseInt(currentUnits)) {
                    callback();
                } else {
                    this.driver.setUnits(
                        newUnits,
                        function (err, data) {
                            if (err) {
                                callback(err);
                            } else {
                                this.getFromDriver(
                                    function (err, g2_values) {
                                        if (err) {
                                            callback(err);
                                        } else {
                                            this.setMany(g2_values, callback);
                                        }
                                    }.bind(this)
                                );
                            }
                        }.bind(this)
                    );
                }
            }
        }.bind(this)
    );
};

// A g2.json with no settings in it is damaged, not empty by choice. It is what
// was left behind when a controller in alarm rejected every value at startup
// (each key saved as undefined, so the file became "{}") - and because that is
// valid JSON it loaded "successfully", the machine came up on the default
// profile's motor settings, and the backup mirror was overwritten with the
// same empty file. Refuse it, so the recovery chain (backup mirror, default
// snapshot, profile) supplies the settings and the event is recorded.
//   data - the parsed contents of a config file
// Returns a reason if the data is unusable, or null.
G2Config.prototype.validateLoadedData = function (data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        return "G2 configuration is not an object";
    }
    var hasValue = Object.keys(data).some(function (key) {
        return data[key] !== null && data[key] !== undefined;
    });
    return hasValue ? null : "G2 configuration contains no settings";
};

// Retrieve all of the configuration parameters from G2.
// Keys to retrieve are taken from the cache
//   callback - Called with an object containing all values retrieved
G2Config.prototype.getFromDriver = function (callback) {
    var keys = Object.keys(this._cache);
    this.driver.get(keys, function (err, values) {
        if (err) {
            callback(err);
        } else if (!values || keys.length !== values.length) {
            callback(new Error("Mismatch between keys and values length"));
        } else {
            var obj = {};
            for (var i = 0; i < keys.length; i++) {
                //log.debug(`Retrieved from driver: ${keys[i]} = ${values[i]}`);
                obj[keys[i]] = values[i];
            }
            callback(null, obj);
        }
    });
};

// Get values from G2, set in the cache and on disk.
//       keys - List of keys to retrieve
//   callback - Called with updated data, or error
G2Config.prototype.reverseUpdate = function (keys, callback) {
    this.driver.get(
        keys,
        function (err, values) {
            if (err) {
                callback(err);
            } else if (!values || keys.length !== values.length) {
                callback(new Error("Mismatch between keys and values length"));
            } else {
                keys.forEach(
                    function (key, i) {
                        //log.debug(`Updating cache: ${key} = ${values[i]}`);
                        this._cache[key] = values[i];
                    }.bind(this)
                );
                this.save(callback);
            }
        }.bind(this)
    );
};

// Update the configuration with the data provided.  Values set are synced with G2
//       data - Object mapping keys to update to values
//   callback - Called with an object mapping keys to all values updated (after sync with G2)
G2Config.prototype.update = function (data, callback) {
    const keys = Object.keys(data);
    async.mapSeries(
        keys,
        // Call driver.set() for each item in the collection of data that was passed in
        function iterator(key, cb) {
            if (this.driver) {
                var requested = data[key];
                this.driver.set(
                    key,
                    requested,
                    function (err, result) {
                        if (!err) {
                            return cb(null, result);
                        }
                        // The controller did not confirm this value. Storing what
                        // came back (null on a timeout, undefined on a rejection)
                        // wiped the setting from g2.json: null is later sent as a
                        // query instead of a value, and undefined drops the key
                        // from the file altogether.
                        //
                        // What to keep instead depends on where the value came from
                        // and on whether the command can still reach the controller:
                        //  - Loading a config file (startup, recovery): the file is
                        //    the setting. The cache holds the DEFAULT profile's value
                        //    at that point, so "keep what we had" would save the
                        //    defaults over the user's g2.json whenever the controller
                        //    refuses writes at startup (it does while in alarm:
                        //    status 204). Keep the file's value.
                        //  - Timeout while the driver is paused: the command is
                        //    still waiting in its queue (the driver sends nothing
                        //    during a hold), so the controller will get the
                        //    requested value. Keep it.
                        //  - Timeout otherwise (controller gone or not answering):
                        //    the command is not coming back - a reset throws the
                        //    queue away. Rejection: the controller kept what it
                        //    had. Either way keep the previous value, so the file
                        //    and the answer to the caller match the controller.
                        var previous = this._cache[key];
                        var isTimeout = err.message === "Timeout";
                        var stillQueued = isTimeout && !!this.driver.pause_flag;
                        var havePrevious = previous !== undefined && previous !== null;
                        var kept = this._loadingFile || stillQueued || !havePrevious ? requested : previous;
                        log.warn(
                            "G2 did not confirm " +
                                key +
                                "=" +
                                JSON.stringify(requested) +
                                " (" +
                                err.message +
                                "); keeping " +
                                JSON.stringify(kept)
                        );
                        cb(null, kept);
                    }.bind(this)
                );
            } else {
                cb(null);
            }
        }.bind(this),
        // Update the cache with all the values returned from the hardware
        function done(err, results) {
            if (err) {
                return callback(err);
            } else if (!results || keys.length !== results.length) {
                return callback(new Error("Mismatch between keys and results length"));
            }
            const retval = {};
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                const value = results[i];
                //log.debug(`Updating cache: ${key} = ${value}`);
                this._cache[key] = value;
                retval[key] = value;
            }
            this.save(
                function (err, result) {
                    if (err) {
                        callback(err);
                    } else {
                        callback(null, retval);
                    }
                }.bind(this)
            );
        }.bind(this)
    );
};

// Loading a config file runs every value in it through update(). Mark that, so
// update() can tell "this is what the file says" from "someone changed a
// setting" when the controller does not confirm a value (see update()).
G2Config.prototype.load = function (filename, callback) {
    this._loadingFile = (this._loadingFile || 0) + 1;
    Config.prototype.load.call(
        this,
        filename,
        function () {
            this._loadingFile -= 1;
            callback.apply(null, arguments);
        }.bind(this)
    );
};

// Write all cached values to G2
//   callback - Called with the updated cache, or error
G2Config.prototype.restore = function (callback) {
    this.update(this._cache, callback);
};

// Write only the list of provided values to G2
//       keys - list of keys to restore
//   callback - Called with an object containing the values updated
G2Config.prototype.restoreSome = function (keys, callback) {
    cache = {};
    keys.forEach(
        function (key) {
            cache[key] = this._cache[key];
        }.bind(this)
    );
    this.update(cache, callback);
};

// Configure the status reports (indicating to G2 what is to be reported)
//   callback - Called as soon as the command is issued (Does not wait for a response)
G2Config.prototype.configureStatusReports = function (callback) {
    // Added spc for spindle state
    // spc=0 [OFF]; =1 or =2 [ON]; =3 [PAUSED-OFF in hold]; =4 [RESUMING]
    //     * spc=3 and spc=4 don't seem to be working in G2
    // see g2 spindle.h (no other documentation)
    // also see DIO defs in g2core >gpio.h (for setting number and analog, PWM?)
    // fro is feed rate override
    // feed is current/last feed rate
    if (this.driver) {
        this.driver.command({
            sr: {
                posx: true,
                posy: true,
                posz: true,
                posa: true,
                posb: true,
                posc: true,
                vel: true,
                stat: true,
                hold: true,
                line: true,
                coor: true,
                unit: true,
                spc: true,
                in1: true,
                in2: true,
                in3: true,
                in4: true,
                in5: true,
                in6: true,
                in7: true,
                in8: true,
                in9: true,
                in10: true,
                in11: true,
                in12: true,
                in15: true,
                out1: true,
                out2: true,
                out3: true,
                out4: true,
                out5: true,
                out6: true,
                out7: true,
                out8: true,
                out9: true,
                out10: true,
                out11: true,
                out12: true,
                fro: true,
                feed: true,
                momo: true,
            },
        });
        this.driver.command({ qv: 0 });
        this.driver.command({ jv: 4 });
        this.driver.requestStatusReport();
        return callback(null, this);
    } else {
        return callback(null, this);
    }
};
exports.G2Config = G2Config;

// DIAGNOSTIC TESTING :: DEBUGGING ONLY
// Temporarily replace the last 9 for step counting (Matt version; see G2) --------------------------
// ... or just read with JSON; To clear all registers use {clc:0}
                // "1scn": true,
                // "1scu": true,
                // "1scd": true,
                // "2scn": true,
                // "2scu": true,
                // "2scd": true,
                // "3scn": true,
                // "3scu": true,
                // "3scd": true,
