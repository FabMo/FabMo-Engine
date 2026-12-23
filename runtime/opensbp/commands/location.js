var log = require("../../../log").logger("sbp");
var config = require("../../../config");
var u = require("../../../util");

// location.js provides 2 functions for the manipulation of location by several different commands
// These functions serve the VA Command, all the ZERO Commands, and ST
// ... Calls from the manual Keypad to to "Set Location" or "Zero" are still handled from there because of its quirkiness
// These functions are initiated with raw MPO values for location to be most universal
// In files, location requests from system variables are based on the immediate update to locations from here
// ... and do not depend on return of the updated location from G2.
// NOTES:
// {"mpo":""}  return absolute machine positions fox XYZABC axes.
// !!!!!!!!!!!! Always in mm, regardless of G20/G21 setting
// {"pos":""}  return work coordinate positions fox XYZABC axes.
//              In mm or inches depending on G20 or G21
// {"g55":""}  returns the current offset to the UCS origin
//              In mm or inches depending on G20 or G21

// A rotary axis is never homed, so its machine position just accumulates winding, and G2
// (32-bit floats) loses step precision once that gets large -- see rotaryRebase in util.js.
// Zeroing or setting the location of a rotary axis is a safe moment to take the whole turns
// back out: the reduced machine position goes into the upper register, exactly as if the
// user had given it in a VA, and the offset is then computed from it as usual. The work
// position asked for and the physical angle are unaffected.
//   args     - the 12-parameter location array; the upper-register slot is filled in here
//   MPO      - machine positions from G2; the axis value is replaced with the reduced one
//   axis     - "a", "b" or "c"
//   axisMode - G2 axis mode for that axis (aam/bam/cam)
function rebaseRotary(args, MPO, axis, axisMode) {
    var lower = { a: 3, b: 4, c: 5 }[axis];
    var upper = lower + 6;
    if (args[lower] === undefined || args[upper] !== undefined || !u.isRotaryAxisMode(axisMode)) {
        return; // axis not named, user is setting the machine position themselves, or not rotary
    }
    var rebase = u.rotaryRebase(MPO[axis]);
    if (rebase) {
        log.info("Rotary " + axis.toUpperCase() + " machine position " + MPO[axis] + " reduced to " + rebase.position);
        args[upper] = rebase.position;
    }
}

// ZR - drop the whole turns from the location of a rotary axis. The axis keeps its angle
// (36 degrees stays 36 degrees) but is no longer 2, or 26, turns away from zero, so a move
// back to 0 is less than a turn instead of an unwind. Nothing moves.
// The current location is worked out from the same machine position read that the offset
// will be computed from (location = machine position - offset), not from a status report.
//   args     - the 12-parameter location array; the location slot is filled in here
//   MPO      - machine positions from G2
//   axis     - "a", "b" or "c"
//   axisMode - G2 axis mode for that axis (aam/bam/cam)
//   offset   - the current g55 offset for that axis
function dropTurns(args, MPO, axis, axisMode, offset) {
    var lower = { a: 3, b: 4, c: 5 }[axis];
    if (!u.isRotaryAxisMode(axisMode) || typeof offset !== "number" || !isFinite(offset)) {
        return;
    }
    var split = u.rotaryAngleTurns(MPO[axis] - offset);
    if (split && split.turns !== 0) {
        log.info("Rotary " + axis.toUpperCase() + ": dropping " + split.turns + " turn(s); location now " + split.angle);
        args[lower] = split.angle;
    }
}

// Process G55 Offsets for a location change
//   * Started first, but this function completed only after Machine Base Location (from upper register) is set with G28.3
//   ... because the final offset needs to be applied after machine zeroing or location setting (e.g. ZT requires both)
function offsets(args, callback) {
    log.debug("Initiating location changes by getting CONFIG.MPO");
    //  this.driver.get(
    this.driver.get(
        //machine.driver??
        "mpo",
        async function (err, MPO) {
            log.debug("First part of  Offset Work");
            var setVA_G2 = {};
            var unitConv = 1;
            let updtG55axes = "";
            if (this.config.machine._cache.units === "in") {
                unitConv = 0.039370079;
            }
            // Unit conversion for ABC, which can be disabled(0);rotary(1);linear(2);radius(3).
            // Only a linear axis is a length; G2 takes every other mode in degrees, unconverted.
            var unitConvA = u.isLinearAxisMode(this.config.driver._cache.aam) ? unitConv : 1;
            var unitConvB = u.isLinearAxisMode(this.config.driver._cache.bam) ? unitConv : 1;
            var unitConvC = u.isLinearAxisMode(this.config.driver._cache.cam) ? unitConv : 1;

            // ZR: work out the new location of each rotary axis first (fills args[3..5])
            if (args.dropTurns) {
                dropTurns(args, MPO, "a", this.config.driver._cache.aam, this.config.driver._cache.g55a);
                dropTurns(args, MPO, "b", this.config.driver._cache.bam, this.config.driver._cache.g55b);
                dropTurns(args, MPO, "c", this.config.driver._cache.cam, this.config.driver._cache.g55c);
            }

            // Take whole turns out of the machine position of any rotary axis being set (fills args[9..11])
            rebaseRotary(args, MPO, "a", this.config.driver._cache.aam);
            rebaseRotary(args, MPO, "b", this.config.driver._cache.bam);
            rebaseRotary(args, MPO, "c", this.config.driver._cache.cam);

            // Set up the G55 offsets to be set
            if (args[0] !== undefined) {
                // offset X location
                if (args[6] !== undefined) MPO.x = args[6] / unitConv;
                //                if (typeof args[6] === "number" && isFinite(args[6])) MPO.x = args[6] / unitConv;  // First handle any G28.3 adjustments from upper register
                setVA_G2.g55x = Number((MPO.x * unitConv - args[0]).toFixed(5));
                log.debug("   NEW g55X" + JSON.stringify(setVA_G2.g55x));
                updtG55axes += "X" + setVA_G2.g55x + " "; // start building axis request for G10 call
                this.cmd_posx = this.posx = args[0];
            }
            if (args[1] !== undefined) {
                //Y location
                if (args[7] !== undefined) MPO.y = args[7] / unitConv;
                setVA_G2.g55y = Number((MPO.y * unitConv - args[1]).toFixed(5));
                updtG55axes += "Y" + setVA_G2.g55y + " ";
                this.cmd_posy = this.posy = args[1];
            }
            if (args[2] !== undefined) {
                //Z locationz
                if (args[8] !== undefined) MPO.z = args[8] / unitConv;
                setVA_G2.g55z = Number((MPO.z * unitConv - args[2]).toFixed(5));
                updtG55axes += "Z" + setVA_G2.g55z + " ";
                this.cmd_posz = this.posz = args[2];
            }
            if (args[3] !== undefined) {
                //A location
                if (args[9] !== undefined) MPO.a = args[9] / unitConvA;
                setVA_G2.g55a = Number((MPO.a * unitConvA - args[3]).toFixed(5));
                updtG55axes += "A" + setVA_G2.g55a + " ";
                this.cmd_posa = this.posa = args[3];
            }
            if (args[4] !== undefined) {
                //B location
                if (args[10] !== undefined) MPO.b = args[10] / unitConvB;
                setVA_G2.g55b = Number((MPO.b * unitConvB - args[4]).toFixed(5));
                updtG55axes += "B" + setVA_G2.g55b + " ";
                this.cmd_posb = this.posb = args[4];
            }
            if (args[5] !== undefined) {
                //C location
                if (args[11] !== undefined) MPO.c = args[11] / unitConvC;
                setVA_G2.g55c = Number((MPO.c * unitConvC - args[5]).toFixed(5));
                updtG55axes += "C" + setVA_G2.g55c + " ";
                this.cmd_posc = this.posc = args[5];
            }

            try {
                await machineLoc(args); // Do the upper register updates first if there are any!
                log.debug("Completed machine location setting");
                if (updtG55axes != "") {
                    this.CUR_RUNTIME.emit_gcode("G10 L2 P2 " + updtG55axes);
                    this.CUR_RUNTIME.gcodesPending = false;
                    await config.driver.setManyWrapper(setVA_G2); // syncs FabMo and G2 configs
                }
                this.CUR_RUNTIME.emit_gcode("M0");
                // Notify the dashboard that offsets / machine base changed so consumers
                // (e.g. job-manager soft-limit badges) can re-evaluate against fresh g55.
                // Required at call-time to avoid circular load with machine.js.
                try {
                    require("../../../machine").machine.emit("change", "offsets");
                } catch (e) {
                    log.debug("offsets change emit skipped: " + e.message);
                }
                if (callback) {
                    callback(log.debug("Completed offsets setting"));
                }
            } catch (error) {
                log.error(error);
            }
            return;
        }
    );
}

// Process Machine Base Location to set Zero or other Value
//   * This (upper register) function completed first in a location change call before final offsetting (lower register)
async function machineLoc(args) {
    log.debug("STARTING machineLoc change - UPPER Register > " + args);
    // Process Upper Register for Setting Machine Location (needs to be done before offsets if there are any)
    const subArgs = args.slice(6, 12); // Check to see if there are any values in top of array
    if (subArgs.some((val) => val !== undefined)) {
        log.debug("Found Machine Base Changes now being Processed First!");
        let updtMachineLoc = "";

        if (args[6] !== undefined) {
            // set X Machine Base Coordinate
            updtMachineLoc += "X" + args[6];
        }
        if (args[7] !== undefined) {
            // set Y Machine Base Coordinate
            updtMachineLoc += "Y" + args[7];
        }
        if (args[8] !== undefined) {
            // set Z Machine Base Coordinate
            updtMachineLoc += "Z" + args[8];
        }
        
        // ABC must be managed as G2 converts ABC assuming rotary based on units
        if (args[9] !== undefined) {
            // set A Machine Base Coordinate
            updtMachineLoc += "A" + args[9];
        }
        if (args[10] !== undefined) {
            // set B Machine Base Coordinate
            updtMachineLoc += "B" + args[10];
        }
        if (args[11] !== undefined) {
            // set C Machine Base Coordinate
            updtMachineLoc += "C" + args[11];
        }

        try {
            await this.CUR_RUNTIME.emit_gcode("G28.3 " + updtMachineLoc);
            this.CUR_RUNTIME.emit_gcode("M0");
        } catch (error) {
            log.debug(error);
        }
    } else {
        log.debug("--> No Machine Base Value Changes in this location command");
    }
}

exports.offsets = offsets;
exports.machineLoc = machineLoc;
