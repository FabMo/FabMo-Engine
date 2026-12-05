var log = require("../../../log").logger("sbp");
var config = require("../../../config");

const { offsets } = require("./location");
//const { machineLoc } = require("./location");

/* VALUES */

exports.VA = function (args, callback) {
    // VA Command is complex because in gcode terms it is two commands: the lower "args" register of 6 parameters emits a
    //   ... G10 L2 P2 (setting g55 offsets) and the upper register emits a G28.3 (setting axes to absolute locations,
    //   ... optionally zero). If it has changes, the upper register is executed first; then changes to the g55 values
    //   ... are applied, if there are any.
    // New values included in the command replace existing G55 values.
    // Note that the number entered into the offset register is not the new g55 value itself, but is the new desired
    //   ... location, from which a new g55 is computed.
    log.debug("Calling offsets for VA");
    offsets.call(this, args, callback);
};

exports.VC = function (args, callback) {
    var sbp_values = {};

    if (args[0] !== undefined) {
        //args[0] = sbp_settings.cutterDia	// Cutter Diameter
        sbp_values.cutterDia = args[0];
    }
    // args[1] = Obsolete
    // args[2] = Obsolete
    if (args[3] !== undefined) {
        //Safe Z Pull Up
        sbp_values.safeZpullUp = args[3];
    }
    // args[4] = Plunge Direction (obsolete)
    if (args[5] !== undefined) {
        // % Pocket Overlap for CR and CG commands
        sbp_values.pocketOverlap = args[5];
    }
    if (args[6] !== undefined) {
        // Safe A Pull Up
        sbp_values.safeApullUp = args[6];
    }
    // Not implemented (these are notes, not code -- as code they throw and VC fails):
    //   args[7]  triggered output switch
    //   args[8]  trigger ON threshold
    //   args[9]  trigger OFF threshold
    //   args[10] vertical axis monitored
    //   args[11] triggered output switch #

    // eslint-disable-next-line no-unused-vars
    config.opensbp.setMany(sbp_values, function (err, values) {
        log.debug("VC-sbp_values = " + JSON.stringify(sbp_values));
        callback();
    });
};

exports.VL = async function (args, callback) {
    var g2_VL = {};

    // X - Low Limit
    if (args[0] !== undefined) {
        g2_VL.xtn = args[0];
    }
    // X - High Limit
    if (args[1] !== undefined) {
        g2_VL.xtm = args[1];
    }
    // Y - Low Limit
    if (args[2] !== undefined) {
        g2_VL.ytn = args[2];
    }
    // Y - High Limit
    if (args[3] !== undefined) {
        g2_VL.ytm = args[3];
    }
    // Z - Low Limit
    if (args[4] !== undefined) {
        g2_VL.ztn = args[4];
    }
    // Z - High Limit
    if (args[5] !== undefined) {
        g2_VL.ztm = args[5];
    }
    // A - Low Limit
    if (args[6] !== undefined) {
        g2_VL.atn = args[6];
    }
    // A - High Limit
    if (args[7] !== undefined) {
        g2_VL.atm = args[7];
    }
    // B - Low Limit
    if (args[9] !== undefined) {
        g2_VL.btn = args[9];
    }
    // B - High Limit
    if (args[10] !== undefined) {
        g2_VL.btm = args[10];
    }
    // C - Low Limit
    if (args[12] !== undefined) {
        g2_VL.ctn = args[12];
    }
    // C - High Limit
    if (args[13] !== undefined) {
        g2_VL.ctm = args[13];
    }
    // Software Limit Checking ON/OFF
    if (args[14] !== undefined) {
        g2_VL.file_limit_checking = args[14];
    }
    // Number of Axes to Check
    if (args[15] !== undefined) {
        g2_VL.num_axes_to_check = args[15];
    }

    try {
        await config.driver.setManyWrapper(g2_VL);
        callback();
    } catch (error) {
        callback(error);
    }
};

exports.VN = function (args, callback) {
    // args[0]: Hardware Limits on/off — 1=on, 0=off
    // Transient change: stored on runtime for SV to persist later (like movespeed_xy/VS)
    if (args[0] !== undefined) {
        var limits_on = parseFloat(args[0]) !== 0;
        this.limits_on = limits_on;
        // G2's "lim" flag does nothing in our firmware; the real on/off is the input action
        // (feedhold vs none) on every input assigned "limit". Transient: restoreDriverState
        // reverts it at file end unless SV persists limits_on to machine.json.
        if (this.machine) {
            this.machine.limitsOverride = limits_on;
        }
        config.machine.applyLimitInputActions(limits_on);
    }
    // REST OF INPUT DEFINITION for OpenSBP
    // args[1]: potential Switch 4 Type
    // args[2]: potential Laser Control
    // args[3]: BEGINNING OF INPUT DEFS
    // args[4]: unused for now
    // args[5]: unused for now
    // args[6]: unused for now
    // args[7]: unused for now
    // args[8]: unused for now
    // args[9]: unused for now
    // args[10]: unused for now
    // args[11]: unused for now
    // args[12]: unused for now
    // args[13]: unused for now
    // args[14]: unused for now
    // args[15]: BEGINNING OF OUTPUT DEFS
    // continue ...
    // end unused args
    callback();
};

exports.VR = function (args, callback) {
    // Parameters, and where each value lives (sysvar number in parentheses):
    //   1-6   max jerk X(Y), Y, Z, A, B, C   (141-146)  runtime fields -> G2 now; SV saves to opensbp config
    //   7-8   keypad (manual) jerk XY, Z     (148-149)  machine config "manual" (read on entering the keypad)
    //   9-10  junction time, chordal tol.    (151-152)  runtime fields -> G2 now; SV saves to driver config
    // A parameter left out is left alone.
    //
    // Like the speeds (MS/VS), the jerk, jt and ct values are changed for the file only: when the
    // file ends machine.restoreDriverState puts the stored values back in G2, unless SV has stored
    // the new ones. (The Console adds SV to a VR entered at the command line.)
    // The keypad jerks are not used while a file runs, so they are stored right away.
    //
    // Headless simulation (gcode preview, bounds check) has no machine: nothing is sent or stored.
    var driver = this.machine && this.machine.driver;

    // X(Y) Jerk Limit
    // For present purposes the X value is the XY value: an X assignment sets Y as well.
    if (args[0] !== undefined) {
        this.maxjerk_xy = args[0];
        this.maxjerk_y = args[0];
        if (driver) {
            driver.command({ xjm: this.maxjerk_xy });
            driver.command({ yjm: this.maxjerk_xy });
        }
    }
    // Y Jerk Limit -- kept as a separate parameter for potential future use; not sent to G2
    if (args[1] !== undefined) {
        this.maxjerk_y = args[1];
    }
    // Z Jerk Limit
    if (args[2] !== undefined) {
        this.maxjerk_z = args[2];
        if (driver) driver.command({ zjm: this.maxjerk_z });
    }
    // A Jerk Limit
    if (args[3] !== undefined) {
        this.maxjerk_a = args[3];
        if (driver) driver.command({ ajm: this.maxjerk_a });
    }
    // B Jerk Limit
    if (args[4] !== undefined) {
        this.maxjerk_b = args[4];
        if (driver) driver.command({ bjm: this.maxjerk_b });
    }
    // C Jerk Limit
    if (args[5] !== undefined) {
        this.maxjerk_c = args[5];
        if (driver) driver.command({ cjm: this.maxjerk_c });
    }

    // [JT] Junction Integration Time
    if (args[8] !== undefined) {
        this.jt = args[8];
        if (driver) driver.command({ jt: this.jt });
    }
    // [CT] Chordal Tolerance
    if (args[9] !== undefined) {
        this.chordalTol = args[9];
        if (driver) driver.command({ ct: this.chordalTol });
    }

    // XY and Z Jerk Limits for the Manual Keypad
    // These are machine config values, not G2 settings: the manual runtime sends them to G2
    // each time the keypad is entered.
    var manual = {};
    if (args[6] !== undefined) {
        manual.xy_jerk = args[6];
    }
    if (args[7] !== undefined) {
        manual.z_jerk = args[7];
    }
    if (!this.machine || Object.keys(manual).length === 0) {
        return callback();
    }
    config.machine.update({ manual: manual }, function (err) {
        if (err) {
            log.error("VR: could not store keypad jerk: " + err);
        }
        callback();
    });
};

exports.VS = function (args, callback) {
    // VS is the full form of MS and JS, with the Y place holders that those two leave out:
    //   1-6    move speed XY, Y, Z, A, B, C   (system variables 121-126)
    //   7-12   jog speed  XY, Y, Z, A, B, C   (127-132)
    // The work is done by MS and JS, so the three commands cannot drift apart. As with the jerk
    // values (VR), an XY value sets Y as well; a Y value alone is kept but has no effect on motion.
    // Speeds are changed for the file only unless stored with SV.
    var move = require("./move");
    var jog = require("./jog");

    move.MS.call(
        this,
        [args[0], args[2], args[3], args[4], args[5]],
        function () {
            if (args[0] !== undefined) {
                this.movespeed_y = args[0];
            }
            if (args[1] !== undefined) {
                this.movespeed_y = args[1];
            }
            jog.JS.call(
                this,
                [args[6], args[8], args[9], args[10], args[11]],
                function () {
                    if (args[6] !== undefined) {
                        this.jogspeed_y = args[6];
                    }
                    if (args[7] !== undefined) {
                        this.jogspeed_y = args[7];
                    }
                    callback();
                }.bind(this)
            );
        }.bind(this)
    );
};
