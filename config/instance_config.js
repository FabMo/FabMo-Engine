/* eslint-disable no-unused-vars */
/* eslint-disable no-undef */
/*
 * instance_config.js
 *
 * This module defines the instance config, which might be better called the "runtime state"
 * Currently, it is used to save the machine position/offsets when the tool stops.
 * (and restore it when the engine is restarted)
 */
Config = require("./config").Config;
var log = require("../log").logger("instance_config");

// The InstanceConfig object keeps track of runtime settings - they aren't set by the user and are used for things like positional memory, etc.
InstanceConfig = function (driver) {
    Config.call(this, "instance");
    this.driver = driver;
};
util.inherits(InstanceConfig, Config);

// The instance update function is pretty basic for now,
// but if new values provoke a reconfiguration of the application, this is where it will be done.
InstanceConfig.prototype.update = function (data, callback) {
    try {
        for (var key in data) {
            this._cache[key] = data[key];
        }
    } catch (e) {
        if (callback) {
            return setImmediate(callback, e);
        }
    }
    this.save(function (err, result) {
        if (err) {
            typeof callback === "function" && callback(e);
        } else {
            typeof callback === "function" && callback(null, data);
        }
    });
};

// Apply this configuration - set the machine position to the saved value
//   callback - called once the values have been restored (or error)
//       Instance is a config that is checked twice during intialization for corruption and correctness
//       1. First (as for other configs) for whether the json is appropriately formed (previously)
//       2. Second here for completeness, with the idea that if some values are missing, we are not getting the proper data
InstanceConfig.prototype.apply = function (callback) {
    try {
        var position = this.get("position");
        var keys = Object.keys(position);
        if (keys.length < 6) {
            // this should be 9, but we are only using 6 axes from G2 at the moment and a config might have been truncated
            log.debug(
                "Unable to Recover Previous Location! Setting Base Locations to 0.0"
            );
            position = {
                x: 0,
                y: 0,
                z: 0,
                a: 0,
                b: 0,
                c: 0,
            };
        }
        var rebase = this._rotaryRebase(position);
        if (!rebase) {
            return this.driver.setMachinePosition(position, callback);
        }
        // Order matters. The reduced position goes to G2 first; the offsets are shifted
        // only once G2 has taken it. If the restore fails (controller holding, deadline)
        // nothing else is touched: on a reconnect G2 still has its old position, and
        // shifting the offsets alone would move the work position by whole turns.
        this.driver.setMachinePosition(
            rebase.position,
            function (err) {
                if (err) {
                    return callback(err);
                }
                this._cache.position = rebase.position;
                rebase.driverConfig.setMany(
                    rebase.offsets,
                    function (err2) {
                        if (err2) {
                            log.error(
                                "Rotary offsets not updated after reducing machine position: " + (err2.message || err2)
                            );
                        }
                        this.save(function () {
                            callback(err2 || null);
                        });
                    }.bind(this)
                );
            }.bind(this)
        );
    } catch (e) {
        callback(e);
    }
};

// Work out whether any rotary axis in a saved position should have whole turns taken out
// of its machine position before it is restored (see rotaryRebase in util.js).
//   position - saved machine position, eg: {x:0, y:0, z:0, a:0, b:-131600, c:0}
// Returns null if there is nothing to do, else
//   { position: the position to restore, offsets: the g55 values that keep the work
//     position unchanged, eg: {g55b: 9051}, driverConfig: the G2 config to set them on }
InstanceConfig.prototype._rotaryRebase = function (position) {
    var driverConfig;
    try {
        driverConfig = require("./index").driver; // required at call time: config loads this module
    } catch (e) {
        return null;
    }
    if (!driverConfig || !driverConfig._cache) {
        return null;
    }
    var fabmoUtil = require("../util");
    var newPosition = {};
    var offsets = {};
    var changed = false;
    Object.keys(position).forEach(function (axis) {
        newPosition[axis] = position[axis];
    });
    ["a", "b", "c"].forEach(function (axis) {
        var offset = driverConfig._cache["g55" + axis];
        if (!fabmoUtil.isRotaryAxisMode(driverConfig._cache[axis + "am"])) {
            return;
        }
        if (typeof offset !== "number" || !isFinite(offset)) {
            return; // without a known offset the work position could not be kept
        }
        var rebase = fabmoUtil.rotaryRebase(position[axis]);
        if (rebase) {
            log.info(
                "Rotary " + axis.toUpperCase() + " machine position " + position[axis] +
                    " reduced to " + rebase.position + "; offset shifted to match."
            );
            newPosition[axis] = rebase.position;
            // work = machine - offset; both come down by the same whole turns
            offsets["g55" + axis] = Number((offset - (position[axis] - rebase.position)).toFixed(5));
            changed = true;
        }
    });
    return changed ? { position: newPosition, offsets: offsets, driverConfig: driverConfig } : null;
};

exports.InstanceConfig = InstanceConfig;
