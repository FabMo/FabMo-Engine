var log = require("../../../log").logger("sbp");
var config = require("../../../config");
var u = require("../../../util");
var workOffsets = require("../../work_offsets");
var offsets = require("./location").offsets;

/* SETTINGS */

// Set to Absolute coordinates
exports.SA = function (args, callback) {
    this.absoluteMode = true;
    this.emit_gcode("G90");
    callback();
};

// SC and SD both end the same way: work out the coordinates that should be
// in force (`change`, given machine.coordinates, returns the new one), store
// them, and give G2 the total as its G55 offset - the same way the zeroing
// commands set it, so it stays in force after the file and through macro
// calls until another SC changes it.
// The table and what is in force are machine.coordinates; the rules are in
// runtime/work_offsets.js.
function changeCoordinates(change, callback) {
    var fail = function (msg) {
        log.error(msg);
        setImmediate(
            function () {
                this._abort(new Error(msg));
                callback();
            }.bind(this)
        );
    }.bind(this);

    var AXES = workOffsets.AXES;
    var stored = config.machine && typeof config.machine.get === "function" ? config.machine.get("coordinates") : null;

    if (!this.machine) {
        // Headless simulation (preview, bounds check): nothing is stored or
        // sent. The position the file is at is carried into the new
        // coordinates so the moves that follow start from the right place.
        var sim = this._simCoordinates || workOffsets.normalize(stored);
        var simNext;
        try {
            simNext = change(sim);
        } catch (e) {
            return fail(e.message);
        }
        var was = workOffsets.total(sim);
        var now = workOffsets.total(simNext);
        AXES.forEach(
            function (ax) {
                var shift = was[ax] - now[ax];
                ["cmd_pos" + ax, "pos" + ax].forEach(
                    function (key) {
                        if (typeof this[key] === "number") this[key] += shift;
                    }.bind(this)
                );
            }.bind(this)
        );
        this._simCoordinates = simNext;
        return callback();
    }

    // Zeroing since the last SC went straight into G55: credit it to the
    // base in force before changing anything.
    var g55 = {};
    AXES.forEach(function (ax) {
        g55[ax] = config.driver.get("g55" + ax) || 0;
    });
    var next;
    try {
        next = change(workOffsets.settle(stored, g55));
    } catch (e) {
        return fail(e.message);
    }
    var total = workOffsets.total(next);

    var store = function () {
        config.machine.update({ coordinates: next }, function (err) {
            if (err) return fail("Could not store the coordinate system: " + (err.message || err));
            callback();
        });
    };

    var unchanged = AXES.every(function (ax) {
        return Math.abs(total[ax] - g55[ax]) < 0.000005;
    });
    if (unchanged) return store();

    this.driver.get(
        "mpo",
        function (err, MPO) {
            if (err || !MPO) return fail("Could not read the machine position.");
            // Same units as the offsets function in location.js: mpo is always mm.
            var conv = config.machine.get("units") === "in" ? 0.039370079 : 1;
            var modes = config.driver.getMany(["aam", "bam", "cam"]) || {};
            var convBy = {
                x: conv,
                y: conv,
                z: conv,
                a: u.isLinearAxisMode(modes.aam) ? conv : 1,
                b: u.isLinearAxisMode(modes.bam) ? conv : 1,
                c: u.isLinearAxisMode(modes.cam) ? conv : 1,
            };
            // offsets() takes the position each axis should read and works
            // G55 out from it; give it the position that yields our total.
            var readings = AXES.map(function (ax) {
                return (Number(MPO[ax]) || 0) * convBy[ax] - total[ax];
            });
            offsets.call(this, readings, store);
        }.bind(this)
    );
}

// Set the working Coordinate system, or add / take off an offset
//   args[0]: 0 = table base, 1 = user zero, 2 and up = an entry in the offset table
//   args[1]: empty = make it the working coordinate system (dropping any added offsets)
//            1 = add the offset to the current working coordinates, 0 = take it off
exports.SC = function (args, callback) {
    changeCoordinates.call(
        this,
        function (c) {
            return workOffsets.select(c, args[0], args[1]);
        },
        callback
    );
};

// Set up (Define) an offset for SC to use
//   args[0]: the offset's number, 2 and up. It is made if it is not there.
//   args[1..6]: X, Y, Z, A, B, C of the point that is to be zero when the
//            offset is applied, in the working coordinates in force now.
//            SD,2,%(1),%(2),%(3) is "where the tool is now". An axis left
//            empty is one SC leaves alone when it applies the offset.
// What is in force does not change, unless it is this offset that is in
// force: then the working coordinates move to the new values straight away.
exports.SD = function (args, callback) {
    changeCoordinates.call(
        this,
        function (c) {
            return workOffsets.define(c, args[0], args.slice(1, 7));
        },
        callback
    );
};

// Set File (software) limit checking on/off
//   args[0]: 1 = on, 0 = off                    (48)  machine config "softlimits_on"
// For the file only, the same way VN handles the limit switches: the value is held on the runtime
// and as machine.softLimitsOverride, and machine.restoreDriverState drops it when the file ends,
// so the stored setting is back in force. SV stores it (see _saveDriverSettings). The Console adds
// SV to an SF entered at the command line.
// Headless simulation (gcode preview, bounds check) has no machine: only the runtime value is set.
exports.SF = function (args, callback) {
    if (args[0] !== undefined) {
        var softlimits_on = parseFloat(args[0]) !== 0;
        this.softlimits_on = softlimits_on;
        if (this.machine) {
            this.machine.softLimitsOverride = softlimits_on;
        }
    }
    callback();
};

// Set/Open Manual Keypay (for calling up in files)
exports.SK = function (args, callback) {
    this.manualEnter(args[0], callback);
};

// cLear all user (&) variables
// The homed marks (&XYHOMED, &ZHOMED) are left as they are: FabMo keeps those itself (the homing
// macros, a drive fault, the Console's homed indicators), the tool is no less homed for an SL, and
// macro 99 reads &XYHOMED without setting it first, so it would stop with "used but not defined".
// Persistent ($) variables are not touched.
// Takes a callback so that it breaks the stack, as an assignment does: lines ahead of it have
// finished with their variables before these are removed.
// In a simulation (preview, bounds check) _varStore is the simulation's own copy: nothing real
// is cleared.
exports.SL = function (args, callback) {
    var store = this._varStore();
    var old = store.tempVariables || {};
    var kept = {};
    ["XYHOMED", "ZHOMED"].forEach(function (name) {
        if (name in old) {
            kept[name] = old[name];
        }
    });
    store.tempVariables = kept;
    callback();
};

//  Set to Relative coordinates  ////## made stack-breaking, see SA above
exports.SR = function (args, callback) {
    this.absoluteMode = false;
    this.emit_gcode("G91");
    callback();
};

// Set (restore) table (machine) base coordinates by zeroing G55s
exports.ST = function (args, callback) {
    if (!this.machine) {
        // Headless simulation: zeroing machine base offsets is a live-tool
        // operation with no meaning for a preview; skip it.
        return callback();
    }
    this.machine.driver.get(
        "mpo",
        async function (err, MPO) {
            log.debug("ST-MPO = " + JSON.stringify(MPO));
            if (err) {
                return callback(err);
            }
            var g55Before = {};
            workOffsets.AXES.forEach(function (ax) {
                g55Before[ax] = config.driver.get("g55" + ax) || 0;
            });
            var stObj = {};
            stObj.g55x = 0.0;
            stObj.g55y = 0.0;
            stObj.g55z = 0.0;
            stObj.g55a = 0.0;
            stObj.g55b = 0.0;
            stObj.g55c = 0.0;
            try {
                await config.driver.setManyWrapper(stObj);
                // ST is table base with no offsets, as SC,0. What was in
                // force keeps its values for the next SC that selects it.
                var coords = workOffsets.select(workOffsets.settle(config.machine.get("coordinates"), g55Before), 0);
                await config.machine.setManyWrapper({ coordinates: coords });
                this.cmd_posx = this.posx = stObj.g55x;
                this.cmd_posy = this.posy = stObj.g55y;
                this.cmd_posz = this.posz = stObj.g55z;
                this.cmd_posa = this.posa = stObj.g55a;
                this.cmd_posb = this.posb = stObj.g55b;
                this.cmd_posc = this.posc = stObj.g55c;
                callback();
            } catch (error) {
                callback(error);
            }
        }.bind(this)
    );
};

// Set an Output On or Off (note M-codes only for output 1)
////## Experimentally allow sending outputs to 18 to allow using the enable line, etc
////## ... monitoring will need to be done via G2
exports.SO = function (args) {
    var outnum = parseInt(args[0]);
    var state = parseInt(args[1]);
    if (outnum >= 1 && outnum <= 18) {
        ////## allow outputs 1-18
        if (state == 1 || state == 0) {
            // Interlock check: turning on out1/out2 while an interlock input
            // is active is blocked. OFF writes pass through (allow clearing).
            if (this.machine && typeof this.machine.isSpindleStartBlocked === "function") {
                var blockReason = this.machine.isSpindleStartBlocked(outnum, state);
                if (blockReason) {
                    log.warn("SBP SO blocked: " + blockReason + " (out=" + outnum + " state=" + state + ")");
                    throw new Error(blockReason);
                }
            }
            if (outnum === 1) {
                if (state === 1) {
                    this.emit_gcode("M3");
                } else {
                    this.emit_gcode("M5");
                }
            } else {
                this.emit_gcode("M100 ({out" + outnum + ":" + state + "})");
            }
        } else {
            log.warn("Value passed to SO that's not a 1 or 0");
        }
    }
};

// Output a PWM Signal *not implemented in FabMo ???
exports.SP = function (args) {
    var outnum = parseInt(args[0]);
    var state = parseFloat(args[1]);
    if (outnum >= 0 && outnum <= 1) {
        outnum += 11;
        if (state >= 0.0 && state <= 1.0) {
            this.emit_gcode("M100 ({out" + outnum + ":" + state + "})");
        } else {
            log.warn("Value passed to SP that's not between 0 and 1");
        }
    } else {
        log.warn("PWM number passed to SP thats not 0 or 1");
    }
};

// Set Units
exports.SU = function (args, callback) {
    var units = ((args[0] || "in") + "").toLowerCase();

    switch (units) {
        case "in":
        case "inch":
        case "inches":
        case "0":
            this.emit_gcode("G20");
            this.emit_gcode("G4 P0.001");
            this._setUnits("in");
            this.machine.setPreferredUnits("in", this.units, function (err) {
                if (err) {
                    log.error("Error setting preferred units to in: " + err);
                }
                callback(err);
            });
            break;
        case "mm":
        case "millimeter":
        case "millimeters":
        case "1":
            this.emit_gcode("G21");
            this.emit_gcode("G4 P0.001");
            this._setUnits("mm");
            this.machine.setPreferredUnits("mm", this.units, function (err) {
                if (err) {
                    log.error("Error setting preferred units to mm: " + err);
                }
                callback(err);
            });
            break;
        default:
            log.warn("Unknown unit specified: " + units);
            callback();
            break;
    }
};

// Save driver settings to settings files  *Utility ???
exports.SV = function (args, callback) {
    this._saveDriverSettings(
        // eslint-disable-next-line no-unused-vars
        function (err, values) {
            if (err) {
                log.error(err);
            }
            this._saveConfig(
                // eslint-disable-next-line no-unused-vars
                function (err, values) {
                    if (err) {
                        log.error(err);
                    }
                    ////## this seemed to be an issue with individual commands & messing up units; WATCH
                    // config.machine.set(
                    //     "units",
                    //     this.units,
                    //     // eslint-disable-next-line no-unused-vars
                    //     function (err, data) {
                    callback();
                    //     }
                    // );
                }.bind(this)
            );
        }.bind(this)
    );
};
