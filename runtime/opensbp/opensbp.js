/*
 * runtime/opensbp/opensbp.js
 *
 * This module defines SBPRuntime which is the runtime responsible for
 * running OpenSBP files.  The SBPRuntime interprets OpenSBP code, generating
 * g-code and streaming it to the motion controller when appropriate.
 *
 * OpenSBP is a more feature-rich language than "strict" g-code.
 * It is essentially an answer to the "vendor extensions" to g-code that other
 * systems apply to allow for complex constructs like expression parsing, program control flow,
 * and control of systems not conventionally accessible to the g-code canonical machine.
 */

// Turn on "####="" logging for execution flow details
// Turn on "####+" logging for evaulating expressions
// Turn on " line:" logging for line-by-line execution details

var parser = require("./parser");
var fs = require("fs");
var log = require("../../log").logger("sbp");
var sb3_commands = require("./sb3_commands");
var sysvars = require("./sysvars");
var events = require("events");
var tform = require("./transformation");
var macros = require("../../macros");
var Leveler = require("./commands/leveler").Leveler;
var u = require("../../util");
var util = require("util");
var config = require("../../config");
var keepoutRouter = require("../keepout_router");
var stream = require("stream");
var ManualDriver = require("../manual").ManualDriver;

// Maximum program lines a simulation run will expand before bailing out.
// `simulateString` / `runFile` in non-driver mode loop through GOTO/GOSUB
// the same way real execution does, with no natural backpressure — an
// infinite loop in user code (e.g. `START:\nJA,1\nJA,0\nGOTO START`) would
// otherwise peg the engine. Hitting this budget ends the run cleanly,
// keeps whatever gcode was produced, and surfaces `info.partial = true`
// to the simulateString callback so the bounds/previewer paths can warn
// rather than refuse.
//
// This is the allowance for looping, on top of the length of the program
// itself: a long file with no loops at all (a 3D or rotary finishing pass
// runs to hundreds of thousands of lines) must never be cut short.
var MAX_SIM_LINES = 200000;

// Constructor for the OpenSBP runtime
// The SBPRuntime object is responsible for running OpenSBP code.
// For more info and command reference: http://www.opensbp.com/
// Note that not ALL of the OpenSBP standard listed at the above URL is supported.
// FabMo supports a limited subset of the original standard, as not all commands make sense
// to use in the FabMo universe.
function SBPRuntime() {
    // Handle Inheritance
    events.EventEmitter.call(this);
    this.connected = false;
    this.ok_to_disconnect = true;
    this.stack = [];
    this.program = [];
    this.pc = 0;
    this.start_of_the_chunk = 0;
    this.label_index = {};
    this.stack = [];
    this.file_stack = [];

    this.output = [];
    this.running = false;
    this.quit_pending = false;
    this.cmd_result = 0;
    this.cmd_posx = undefined; // tracker for new commanded positions as file is processed
    this.cmd_posy = undefined;
    this.cmd_posz = undefined;
    this.cmd_posa = undefined;
    this.cmd_posb = undefined;
    this.cmd_posc = undefined;

    this.jogspeed_xy = 0;
    this.jogspeed_y = 0;
    this.jogspeed_z = 0;
    this.jogspeed_a = 0;
    this.jogspeed_b = 0;
    this.jogspeed_c = 0;
    this.maxjerk_xy = 100;
    this.maxjerk_y = 100;
    this.maxjerk_z = 50;
    this.maxjerk_a = 20;
    this.maxjerk_b = 20;
    this.maxjerk_c = 20;
    this.cmd_StartX = 0;
    this.cmd_StartY = 0;
    this.cmd_StartZ = 0;
    this.cmd_StartA = 0;
    this.cmd_StartB = 0;
    this.cmd_StartC = 0;
    this.paused = false;
    this.feedhold = false;
    this.resumeAllowed = true;
    this.lastNoZPullup = 0;
    this.continue_callback = null;
    // One-shot latch for output-change notification: pc of the SO command
    // whose notify-pause has already been shown, so re-execution after
    // resume drives the output instead of pausing again.
    this._notifiedPC = null;
    this._notifyAfter = null;
    // "Once per cut" bookkeeping: keys ("<n>:on" / "<n>:off") that have
    // already notified during the current top-level run.
    this._notifiedOnce = {};
    // Whether the spindle output (out1) was ON during the most recent
    // running status report — a feedhold pauses it (g2core spph) and resume
    // silently re-engages it, which the output-change notification must
    // surface. Snapshotted while running because by the time STAT_HOLDING
    // is handled the firmware has already dropped out1.
    this._spindleOnWhileRunning = false;
    // Latches: the restart warning has been shown for the current hold /
    // SK keypad, so the next resume or exit press proceeds.
    this._resumeNotifyShown = false;
    this._skExitNotifyShown = false;
    // Timer handle for the pending-gcodes deadlock guard (_armPendingGcodeNudge)
    this._pendingNudgeTimer = null;
    // Stop confirmation (_confirmStop): _emitSeq counts emit_gcode calls; _stopQuery is the in-flight
    // {stat:null} query (or null); _stopAwaitingAcks is set while a stop is on hold for G2 acknowledgements.
    this._emitSeq = 0;
    this._stopQuery = null;
    this._stopQueryTimer = null;
    this._stopAwaitingAcks = false;
    this._stopAwaitingSince = 0;
    this.vs_change = 0;
    this.absoluteMode = true;

    this.lastFilename = "";

    // Physical machine state
    this.machine = null;
    this.driver = null;

    this.inManualMode = false;

    // Input simulation (debug mode) — set by caller before runFile/executeCode
    this.simulation_mode = false;
    this.simulated_inputs = {};
    // When non-null, SBP user/system variable reads & writes route here instead
    // of the process-global config.opensbp._cache. Set for the duration of a
    // simulation (see simulateString) so a sim can never clobber the variables a
    // concurrently-running live job depends on. See _varStore().
    this._isolatedVars = null;
    // sim_probe is null when no probe is active. Otherwise:
    //   { input, feed, axes, phase: "probing"|"tripping"|"returning", trip_pos }
    this.sim_probe = null;
}

util.inherits(SBPRuntime, events.EventEmitter);

SBPRuntime.prototype.toString = function () {
    return "[SBPRuntime]";
};

// This must be called at least once before instantiating an SBPRuntime object
SBPRuntime.prototype.loadCommands = function (callback) {
    var commands = require("./commands").load();
    var proto = Object.getPrototypeOf(this);
    for (var attr in commands) {
        proto[attr] = commands[attr];
    }
    callback(null, this);
};

// Connect this runtime to the machine model
//    machine - The machine model to connect
SBPRuntime.prototype.connect = function (machine) {
    this.machine = machine;
    this.driver = machine.driver;
    this.status_handler = this._onG2Status.bind(this);
    this.driver.on("status", this.status_handler);
    this.response_handler = this._onG2Response.bind(this);
    this.driver.on("response", this.response_handler);
    this.status_report = {};
    this.machine.status.line = null;
    this.machine.status.nb_lines = null;

    this.init();
    this._update();
    this.cmd_posx = this.posx;
    this.cmd_posy = this.posy;
    this.cmd_posz = this.posz;
    this.cmd_posa = this.posa;
    this.cmd_posb = this.posb;
    this.cmd_posc = this.posc;
    this.cmd_StartX = this.posx;
    this.cmd_StartY = this.posy;
    this.cmd_StartZ = this.posz;
    this.cmd_StartA = this.posa;
    this.cmd_StartB = this.posb;
    this.cmd_StartC = this.posc;

    this.connected = true;
    this.ok_to_disconnect = false; ////## remove; this is a temp fix for cannot-disconnect ?
    //log.info("####=Connected OpenSBP runtime.");
};

// Disconnect this runtime from the machine model.
// Throws an exception if the runtime can't be disconnected.
// (Runtime can't be disconnected when it is busy running a file)
SBPRuntime.prototype.disconnect = function () {
    if (!this.machine) {
        return;
    }

    if (this.ok_to_disconnect) {
        this.driver.removeListener("status", this.status_handler);
        this.driver.removeListener("response", this.response_handler);
        this.machine = null;
        this.driver = null;
        this.connected = false;
        //log.info("####=Disconnected OpenSBP runtime.");
    } else {
        throw new Error("Cannot disconnect OpenSBP runtime.");
    }
};

// Execute the provided code
// If the code is a string, interpret it as OpenSBP code
// If it is an object, interpret it as a manual drive command
//          s - The command to execute (string or object)
//   callback - Called once the command is issued (or with error if error) - NOT when the command is done executing
SBPRuntime.prototype.executeCode = function (s, callback) {
    //log.info("####=.executeCode");
    //this.init();

    log.info("MANUAL CODE - from in FILE!!");
    // log.debug(JSON.stringify(s)); // logs file

    if (typeof s === "string" || s instanceof String) {
        // Plain old string interprets as OpenSBP code segment
        this.runString(s, callback);
    } else {
        // If we're in manual mode, interpret an object as a command for that mode
        // The OpenSBP runtime can enter manual mode with the 'SK' command so we have this code here to mimick that mode
        if (this.inManualMode) {
            // The code here is essentially taken from the manual runtime, and uses the same underlying helper class,
            // ManualDriver (/runtime/manual/driver.js) to actually manage the machine state
            // TODO:  If this is duplicating manual runtime both should access shared functions for this behavior.
            switch (s.cmd) {
                case "enter":
                    this.enter();
                    break;
                default:
                    //
                    if (!this.helper) {
                        log.warn("Can't accept command '" + s.cmd + "' - not entered.");
                        this.machine.setState(this, "idle"); // switching to idle sometimes seems to create issues ?
                        return;
                    }
                    switch (s.cmd) {
                        case "exit":
                            // Closing an SK keypad lets the file continue, which
                            // re-engages a spindle that was running before the SK
                            // (firmware restart — no SO command involved). If
                            // notify applies and the spindle is currently off,
                            // the first EXIT press shows the warning on the
                            // keypad; the next press actually exits.
                            if (this._skExitNotifyShown) {
                                this._skExitNotifyShown = false;
                            } else {
                                var skMsg = this._resumeRestartNotify("Press EXIT again to close the keypad.");
                                if (skMsg && this.driver.status.out1 !== 1) {
                                    this._skExitNotifyShown = true;
                                    this.machine.setState(this, "manual", { message: skMsg });
                                    break;
                                }
                            }
                            this.helper.fromFile = true; // flag that this is SK invoked in file; will surpress M30/stat:4
                            this.helper.exit();
                            break;

                        case "start":
                            this.machine.status.currentCmd = s.cmd; // needed to update client display in a File
                            this.machine.status.running = true;
                            this.machine.emit("status", this.machine.status);
                            this.helper.startMotion(s.axis, s.speed, s.second_axis, s.second_speed);
                            break;

                        case "stop":
                            this.helper.stopMotion();
                            break;

                        case "quit":
                            this.helper.quitMove();
                            break;

                        case "resume":
                            this.helper.resumeMove();
                            this.machine.status.state = "manual";
                            break;

                        case "maint":
                            this.helper.maintainMotion();
                            break;

                        case "goto":
                            this.machine.status.currentCmd = s.cmd; // needed to update client display in a File
                            this.machine.status.stat = 5;
                            this.machine.status.running = true;
                            this.machine.emit("status", this.machine.status);
                            this.helper.goto(s.move);
                            break;

                        case "set":
                            this.helper.set(s.move);
                            break;

                        case "fixed":
                            if (s.dist == null) {
                                break;
                            }
                            if (!this.helper) {
                                this.enter();
                            }
                            this.helper.nudge(s.axis, s.speed, s.dist, s.second_axis, s.second_dist);
                            break;

                        case "output":
                            if (!s.out || typeof s.out !== "object") {
                                log.error("Invalid 'out' field in the command:", s);
                                return;
                            }
                            // this is a little awkward using the raw system here too, but it's the best way to get the output
                            this.helper.output(s.out.output, s.out.value);
                            break;

                        default:
                            log.error("Don't know what to do with '" + s.cmd + "' in manual command.");
                            break;
                    }
            }
        }
    }
};

// Check whether the code needs auth
// There are lots of SBP commands that need not require authorization to run,
// but we've kept it simple here and only green-lit Zeroing (Z) commands
SBPRuntime.prototype.needsAuth = function (s) {
    var lines = s.split("\n");
    lines = lines.filter(Boolean);
    for (var i = 0, x = lines.length; i < x; i++) {
        if (lines[i].toUpperCase().charAt(0) !== "Z") {
            return true;
        }
    }
    return false;
};

// Run the provided string in OpenSBP format.
// Unfortunately, because of operations that require the WHOLE file to be analyzed (analyzing labels, mainly)
// the entire file has to be read into memory and processed before motion can start.  This causes substantial slowdown
// for big files that really isn't necessary.
// Returns
// TODO The "load the whole file" thing can be fixed, or at least worked around.  It's been suggested that subroutines
//      are typically at the beginning and end of a file, so prefetching the last N lines of code from a file to fish labels out of it
//      might provide a way for *most* files to work properly, falling back to slower behavior only on truly weird files, which are rare
//      enough not to count at all.
// TODO At the very least, this function should simply take the string provided and stream it into runStream - they do the same thing.
//          s - The string to run
//   callback - Called when the program has ended
SBPRuntime.prototype.runString = function (s) {
    this.currentFilename = "direct input";
    this._endCalled = false; // Reset for new run so errors before _run() aren't suppressed
    // Sim-mode runaway guard counters. Reset here (not in init()) because
    // _end() calls init() as part of cleanup, which would otherwise clear
    // sim_budget_exceeded before simulateString's "end" callback reads it.
    this.sim_lines_executed = 0;
    this.sim_line_budget = MAX_SIM_LINES;
    this.sim_budget_exceeded = false;
    //log.info("####=.runString");
    try {
        // Initialize the program
        this.pc = 0;
        this.program = [];
        // Break the string into lines
        var lines = s.split("\n");

        // The machine status `nb_lines` indicates the total number of lines in the currently running file
        // If this is a "top level" file (that is, the file being directly run and not a macro being called) set that value
        if (this.machine) {
            if (this.file_stack.length === 0) {
                this.machine.status.nb_lines = lines.length - 1;
            }
        }

        // Parse the program.  Bail with a useful error message if parsing fails.
        // "Useful" is relative.  The PegJS errors are pretty arcane... TODO - we could probably do better.
        // We catch parse errors separately from other errors because the *parser reports line numbers differently* than
        // they will be accessed once the program has been parsed (and we want to report the line number always when we have an error)
        try {
            this.program = parser.parse(s);
        } catch (e) {
            log.error(e);
            const filePrefix = this.currentFilename ? `[${this.currentFilename}] ` : '';
            e.message = `${filePrefix}Error@line-${e.line}(${e.location.start.column}): ${e.message}`;
            this._end(e.message);
            return;
        }

        // Configure affine transformations on the file
        this._setupTransforms();

        // Initialize the runtime state
        this.init();

        // Copy the general config settings into runtime memory
        this._loadConfig();

        // Build a map of labels to line numbers
        // This step unfortunately requires the whole file
        this._analyzeLabels();
        log.debug("Labels analyzed...");

        // Check all the GOTO/GOSUBs against the label table
        this._analyzeGOTOs();
        log.debug("GOTOs analyzed...");

        // Start running the actual code, now that everything is prepped
        return this._run();
    } catch (e) {
        // A failure at any stage (except parsing) will land us here
        if (this.isInSubProgram()) {
            log.error(e);
            this._abort(e);
        } else {
            log.error(e);
            this._end(e.message);
        }
    }
};

// Run the provided stream of text in OpenSBP
// See documentation above for runString - this works the same way.
//   callback - Called when run is complete or with error if there was an error.
SBPRuntime.prototype.runStream = function (text_stream) {
    this._endCalled = false; // Reset for new run so errors before _run() aren't suppressed
    //log.info("####=.runStream");
    try {
        // Tear down any prior parser/input stream still bound to this runtime.
        // Without this, pending `data` events from an interrupted prior parse
        // can fire AFTER we reset this.program=[] and push leaked entries into
        // the new program — yielding bogus duplicate-label errors. The data
        // handler captures `this`, not `this.program`, so the leak follows
        // whatever this.program currently points at.
        this._destroyActiveParse();

        // Initialize the program
        this.pc = 0;
        this.program = [];
        // Even though we're "streaming" in this function, we still have to parse
        // the entire body of data before we can continue processing the file.
        // That's why the business end of this function occurs in the 'end' handler
        var st = parser.parseStream(text_stream);
        this._activeInputStream = text_stream;
        this._activeParser = st;

        // The stream produced by parser.parseStream produces fully parsed program lines,
        // which can just be added to the program as they come in.
        st.on(
            "data",
            function (data) {
                this.program.push(data);
            }.bind(this)
        );

        // Stream is fully processed
        st.on(
            "end",
            function () {
                try {
                    // Clear active-parse references — this parser is done and
                    // any further events are spurious.
                    if (this._activeParser === st) {
                        this._activeParser = null;
                        this._activeInputStream = null;
                    }
                    log.tock("Parse file");

                    // The machine status `nb_lines` indicates the total number of lines in the currently running file
                    // If this is a "top level" file (that is, the file being directly run and not a macro being called) set that value
                    // TODO I've never liked nb_lines as a name
                    var lines = this.program.length;
                    if (this.machine) {
                        if (this.file_stack.length === 0) {
                            this.machine.status.nb_lines = lines;
                        }
                    }

                    // Configure affine transformations on the file
                    this._setupTransforms();

                    // Initialize the runtime state
                    this.init();

                    // Copy the general config settings into runtime memory
                    this._loadConfig();

                    log.tick();
                    // Build a map of labels to line numbers
                    // This step unfortunately requires the whole file
                    this._analyzeLabels();
                    log.tock("Labels analyzed...");
                    var labelCount = Object.keys(this.label_index || {}).length;
                    log.info("[macro-trace] LOADED depth=" + this.file_stack.length +
                             "  filename=" + this.currentFilename +
                             "  program.length=" + this.program.length +
                             "  labels=" + labelCount);

                    // Check all the GOTO/GOSUBs against the label table
                    this._analyzeGOTOs();
                    log.debug("GOTOs analyzed...");
                    log.tock("Analyzed GOTOs");

                    // Start running the actual code, now that everything is prepped
                    return this._run();
                } catch (e) {
                    if (this.isInSubProgram()) {
                        log.error(e);
                        this._abort(e);
                    } else {
                        log.error(e);
                        this._end(e);
                    }
                }
            }.bind(this)
        );

        // Add error handling for the stream
        st.on(
            "error",
            function (e) {
                if (this.isInSubProgram()) {
                    log.error(e);
                    this._abort(e);
                } else {
                    log.error(e);
                    this._end(e);
                }
            }.bind(this)
        );

        return undefined;
    } catch (e) {
        if (this.isInSubProgram()) {
            log.error(e);
            this._abort(e);
        } else {
            log.error(e);
            this._end(e);
        }
    }
};

// Internal function to copy config settings to local fields of this runtime
// We consult/update local fields rather than manipulating the configuration directly
// This prevents changes made to critical settings in files from being permanent (unless we want them to be)
SBPRuntime.prototype._loadConfig = function () {
    var settings = config.opensbp.getMany([
        "movexy_speed",
        "movez_speed",
        "movea_speed",
        "moveb_speed",
        "movec_speed",
        "jogxy_speed",
        "jogy_speed",
        "jogz_speed",
        "joga_speed",
        "jogb_speed",
        "jogc_speed",
        "xy_maxjerk",
        "y_maxjerk",
        "z_maxjerk",
        "a_maxjerk",
        "b_maxjerk",
        "c_maxjerk",
        "safeZpullUp",
    ]);
    this.movespeed_xy = settings.movexy_speed;
    this.movespeed_y = settings.movexy_speed; // Y is a place holder that follows XY (as for jog speed and jerk)
    this.movespeed_z = settings.movez_speed;
    this.movespeed_a = settings.movea_speed;
    this.movespeed_b = settings.moveb_speed;
    this.movespeed_c = settings.movec_speed;
    this.jogspeed_xy = settings.jogxy_speed;
    this.jogspeed_y = settings.jogxy_speed;
    this.jogspeed_z = settings.jogz_speed;
    this.jogspeed_a = settings.joga_speed;
    this.jogspeed_b = settings.jogb_speed;
    this.jogspeed_c = settings.jogc_speed;
    this.maxjerk_xy = settings.xy_maxjerk;
    this.maxjerk_y = settings.xy_maxjerk;
    this.maxjerk_z = settings.z_maxjerk;
    this.maxjerk_a = settings.a_maxjerk;
    this.maxjerk_b = settings.b_maxjerk;
    this.maxjerk_c = settings.c_maxjerk;
    this.safeZpullUp = settings.safeZpullUp;
    this.limits_on = config.machine.get("limits_on");  // ← add this line
    // Software (file) limit checking: stays undefined unless SF changes it in this run
    // (then SV stores it, see _saveDriverSettings).
    this.softlimits_on = undefined;
    // Junction time and chordal tolerance live in the driver config. These stay undefined
    // unless VR changes them in this run (then SV stores them, see _saveDriverSettings).
    this.jt = undefined;
    this.chordalTol = undefined;

    // need these to control conversion or not of ABC axis for case of rotary mode
    var axis_types = config.driver.getMany(["aam", "bam", "cam"]);
    this.axis_a = axis_types.aam;
    this.axis_b = axis_types.bam;
    this.axis_c = axis_types.cam;
};

// Save runtime configuration settings to the opensbp settings file
//   callback - Called when config has been written
SBPRuntime.prototype._saveConfig = async function (callback) {
    var sbp_values = {};
    sbp_values.movexy_speed = this.movespeed_xy;
    sbp_values.movez_speed = this.movespeed_z;
    sbp_values.movea_speed = this.movespeed_a;
    sbp_values.moveb_speed = this.movespeed_b;
    sbp_values.movec_speed = this.movespeed_c;
    sbp_values.jogxy_speed = this.jogspeed_xy; // nb special case
    sbp_values.jogy_speed = this.jogspeed_xy;
    sbp_values.jogz_speed = this.jogspeed_z;
    sbp_values.joga_speed = this.jogspeed_a;
    sbp_values.jogb_speed = this.jogspeed_b;
    sbp_values.jogc_speed = this.jogspeed_c;
    sbp_values.xy_maxjerk = this.maxjerk_xy; // nb special case
    sbp_values.y_maxjerk = this.maxjerk_xy;
    sbp_values.z_maxjerk = this.maxjerk_z;
    sbp_values.a_maxjerk = this.maxjerk_a;
    sbp_values.b_maxjerk = this.maxjerk_b;
    sbp_values.c_maxjerk = this.maxjerk_c;
    sbp_values.safeZpullUp = this.safeZpullUp;
    try {
        await config.opensbp.setManyWrapper(sbp_values);
        callback();
    } catch (error) {
        log.error(error);
    }
};

// Save runtime driver settings to settings files
//   callback - Called when config has been written
SBPRuntime.prototype._saveDriverSettings = async function (callback) {
    var g2_values = {};

    // Save lim to g2 driver config (g2.json) so restoreDriverState respects it after file end
    if (this.limits_on !== undefined) {
        g2_values.lim = this.limits_on ? 1 : 0;
    }
    // jt / ct changed by VR in this run: store them, or restoreDriverState puts the old ones back
    if (this.jt !== undefined) {
        g2_values.jt = this.jt;
    }
    if (this.chordalTol !== undefined) {
        g2_values.ct = this.chordalTol;
    }

    try {
        await config.driver.setManyWrapper(g2_values);

        // Also persist limits_on to machine config (machine.json) — the machine-level owner.
        // machine.update() re-sends the limit inputs' G2 actions from the persisted value,
        // so the VN override is now redundant: clear it so file end does not revert it.
        if (this.limits_on !== undefined) {
            await new Promise(function (resolve, reject) {
                config.machine.update({ limits_on: this.limits_on }, function (err) {
                    if (err) { reject(err); } else { resolve(); }
                });
            }.bind(this));
            if (this.machine) {
                this.machine.limitsOverride = null;
            }
        }

        // softlimits_on changed by SF in this run: store it in machine config. Once stored, the
        // override has nothing left to do: clear it so file end does not put the old value back.
        if (this.softlimits_on !== undefined) {
            await new Promise(function (resolve, reject) {
                config.machine.update({ softlimits_on: this.softlimits_on }, function (err) {
                    if (err) { reject(err); } else { resolve(); }
                });
            }.bind(this));
            if (this.machine) {
                this.machine.softLimitsOverride = null;
            }
        }

        callback();
    } catch (error) {
        log.error(error);
        callback(error);
    }
};

// Tear down any in-flight parser pipeline bound to this runtime. After an
// abnormal end (STOP/motor-fault/driver-disconnect), pending `data` events
// from the prior parse can still fire AFTER we reset this.program — pushing
// leaked entries into the new array and yielding spurious duplicate-label
// errors. The runStream `data` handler captures `this` (not this.program),
// so the leak target is whatever this.program currently points at.
SBPRuntime.prototype._destroyActiveParse = function () {
    if (this._activeParser) {
        try { this._activeParser.removeAllListeners("data"); } catch (e) { /* ignore */ }
        try { this._activeParser.removeAllListeners("end"); } catch (e) { /* ignore */ }
        try { this._activeParser.destroy(); } catch (e) { /* ignore */ }
        this._activeParser = null;
        log.info("[macro-trace] destroyed in-flight parser stream");
    }
    if (this._activeInputStream) {
        try { this._activeInputStream.destroy(); } catch (e) { /* ignore */ }
        this._activeInputStream = null;
    }
};

// Defensive reset for the singleton runtime at the top of a new top-level job.
// A prior job that ended abnormally (E-stop, motor fault, driver disconnect)
// can leave file_stack frames, label_index, pc, etc. populated. The next run
// would then POP into a stale frame and contaminate this.program. Logs what
// it found so we can confirm if/when this guard is masking a real leak.
SBPRuntime.prototype._resetForTopLevelRun = function () {
    // Kill any leaked parser stream first — that's the bug mechanism behind
    // the duplicate-label crash; state cleanup alone doesn't address it.
    this._destroyActiveParse();
    var stale = [];
    if (this.file_stack && this.file_stack.length) stale.push("file_stack[" + this.file_stack.length + "]");
    if (this.stack && this.stack.length) stale.push("stack[" + this.stack.length + "]");
    if (this.program && this.program.length) stale.push("program[" + this.program.length + "]");
    if (this.label_index && Object.keys(this.label_index).length) stale.push("label_index[" + Object.keys(this.label_index).length + "]");
    if (this.pc) stale.push("pc=" + this.pc);
    if (this.currentFilename) stale.push("currentFilename=" + this.currentFilename);
    if (stale.length) {
        log.warn("[macro-trace] FRESH-RUN found stale state: " + stale.join(", "));
    } else {
        log.info("[macro-trace] FRESH-RUN clean state");
    }
    this.file_stack = [];
    this.stack = [];
    this.program = [];
    this.label_index = {};
    this.pc = 0;
    this.currentFilename = null;
    this.paused = false;
    this.feedhold = false;
    this.resumeAllowed = true;
    this.end_message = undefined;
    this.quit_pending = false;
    this._notifiedPC = null;
    this._notifyAfter = null;
    this._notifiedOnce = {};
    this._spindleOnWhileRunning = false;
    this._resumeNotifyShown = false;
    this._skExitNotifyShown = false;
};

// Run a file on disk.
//   filename - Full path to file on disk
//   callback - Called when file is done running or with error if error
SBPRuntime.prototype.runFile = function (filename) {
    //log.info("####=.runFile");
    this.lastFilename = filename;

    // Only set currentFilename if not already set (by machine._runFile)
    if (!this.currentFilename) {
        this.currentFilename = require('path').basename(filename);
    }

    log.debug(`[Filename Tracking] runFile currentFilename: ${this.currentFilename}`);

    var st = fs.createReadStream(filename);
    this.runStream(st);
};

// Force a simulated input value while running in debug/simulation mode.
// IF INPUT(n) and other expression reads of %(51)..%(63) will see the forced
// value via evaluateSystemVariable. If a sim probe is currently in flight on
// this input, a rising-edge transition triggers a "probe trip": the in-flight
// motion is feedheld, the queue is flushed, and a corrective G1 is emitted to
// the position captured at click time — mimicking a real probe.
//   inp - input number (1-based)
//   state - boolean
SBPRuntime.prototype.setSimulatedInput = function (inp, state) {
    if (!this.simulation_mode) {
        log.warn("setSimulatedInput called but runtime is not in simulation_mode");
        return;
    }
    var prev = !!this.simulated_inputs[inp];
    var next = !!state;
    this.simulated_inputs[inp] = next;
    log.info("SIM input " + inp + " = " + (next ? "ON" : "OFF"));
    if (this.machine) {
        this.machine.status.simulated_inputs = this.simulated_inputs;
        this.machine.emit("status", this.machine.status);
    }

    // Probe trip: rising edge during a probe move on the matching input
    if (next && !prev && this.sim_probe && this.sim_probe.phase === "probing" && this.sim_probe.input === inp) {
        this.sim_probe.phase = "tripping";
        this.sim_probe.trip_pos = {
            X: this.driver.status.posx,
            Y: this.driver.status.posy,
            Z: this.driver.status.posz,
            A: this.driver.status.posa,
            B: this.driver.status.posb,
            C: this.driver.status.posc,
        };
        log.info("SIM probe trip on input " + inp + " at " + JSON.stringify(this.sim_probe.trip_pos));
        this.driver.feedHold();
    }
};

// Simulate the provided file, returning the result as g-code string
////## A primary spot for preview enhancement ???
// TODO - this function could return a stream, and you could stream this back to the client to speed up simulation
//          s - OpenSBP string to run
//   callback - Called with the g-code output or with error if error
SBPRuntime.prototype.simulateString = function (s, x, y, z, callback) {
    this.cmd_StartX = x; // need to capture these for processing commands outside of runtime
    this.cmd_StartY = y;
    this.cmd_StartZ = z;
    // Isolate all SBP variable state for the lifetime of this simulation. Without
    // this, the sim writes &tool/$vars into the process-global cache that a
    // concurrently-running live job reads — e.g. the background soft-limit
    // bounds pre-check (analyzeJobBounds) clobbering &tool while a C9 toolchange
    // is mid-flight, which on long files picks up the wrong tool. Teardown must
    // run on every exit path below.
    this._enterIsolatedVars();
    var self = this;
    if (this.ok_to_disconnect) {
        this.disconnect();
        var st;
        try {
            st = this.runString(s);
        } catch (err) {
            log.error("simulateString: runString threw: " + err.message);
            this._exitIsolatedVars();
            return callback(err);
        }
        if (!st) {
            log.error("simulateString: runString returned undefined");
            this._exitIsolatedVars();
            return callback(new Error("Failed to start simulation: runString returned no stream."));
        }
        var chunks = [];
        var done = false; // guard: 'end' and 'error' are mutually exclusive, but
        // never let isolation teardown / callback fire twice if both arrive.
        st.on("data", function (chunk) {
            chunks.push(chunk);
        });
        st.on("end", function () {
            if (done) return;
            done = true;
            // info.partial signals truncated simulation (e.g. infinite loop
            // hit MAX_SIM_LINES). Callers that care can warn/badge; callers
            // that don't (legacy 2-arg) silently get the truncated gcode,
            // which is still strictly better than hanging.
            var info = { partial: !!self.sim_budget_exceeded };
            self._exitIsolatedVars();
            callback(null, chunks.join(""), info);
        });
        st.on("error", function (err) {
            if (done) return;
            done = true;
            self._exitIsolatedVars();
            callback(err);
        });
    } else {
        this._exitIsolatedVars();
        callback(new Error("Cannot simulate while OpenSBP runtime is busy."));
    }
};

// Handler for G2 status reports
//   status - The status report as sent by G2 to the host
SBPRuntime.prototype._onG2Status = function (status) {
    // This was happening at some point, so this was mostly for debug - keep an eye out.
    if (!this.connected) {
        log.warn("OpenSBP runtime got a status report while disconnected.");
        return;
    }

    // If we die then we are dead.
    // The first rule of tautology club is the first rule of tautology club.
    //TODO: Should Interlock be treated as Dead? ... Probaby, yes. This is unsupported G2 interlock, not FabMo interlock.
    switch (status.stat) {
        case this.driver.STAT_INTERLOCK:
        case this.driver.STAT_SHUTDOWN:
        case this.driver.STAT_PANIC:
            return this.machine.die("A G2 exception has occurred. You must reboot your tool.");
    }

    // Track the spindle output for the resume-restart notification. ON at
    // any time arms it. OFF clears it — unless the OFF happened during a
    // hold, which is precisely the g2core spph pause that resume will
    // silently undo, so that one must stay armed. This also self-corrects
    // after quits and file-driven spindle stops at stat:3, which never
    // produce a running report.
    if ("out1" in status) {
        if (status.out1 === 1) {
            this._spindleOnWhileRunning = true;
        } else if (this.driver.status.stat !== this.driver.STAT_HOLDING && !this.inManualMode) {
            // Not cleared during an SK keypad either: toggling out1 off from
            // the keypad doesn't clear the g2 spindle model, so the file
            // continuing after exit still re-engages it.
            this._spindleOnWhileRunning = false;
        }
    }

    // Update the machine of the driver status
    // TODO: separation of concerns dictates this should be part of an update method on the machine.
    for (var key in this.machine.status) {
        if (key in status) {
            this.machine.status[key] = status[key];
        }
    }
    // Update the machine copy of g2 status variables
    for (key in status) {
        this.status_report[key] = status[key];
    }

    // TODO: separation of concerns dictates this should be part of an update method on the machine.
    this.machine.emit("status", this.machine.status);
};

// Update the internal state of the runtime with data from the tool
SBPRuntime.prototype._update = function () {
    if (this.machine) {
        var status = this.machine.status || {};
    } else {
        status = {};
    }
    this.posx = status.posx || 0.0;
    this.posy = status.posy || 0.0;
    this.posz = status.posz || 0.0;
    this.posa = status.posa || 0.0;
    this.posb = status.posb || 0.0;
    this.posc = status.posc || 0.0;
    this.cmd_StartX = status.posx || 0.0;
    this.cmd_StartY = status.posy || 0.0;
    this.cmd_StartZ = status.posz || 0.0;
    this.cmd_StartA = status.posa || 0.0;
    this.cmd_StartB = status.posb || 0.0;
    this.cmd_StartC = status.posc || 0.0;
};

// Evaluate a list of arguments provided (for commands)
// Returns a scrubbed list of evaluated arguments to be passed to command handlers
//   command - The two-character mnemonic for the command, as a string (eg MX,J3,etc)
//      args - A list of the arguments that were provided with the command by the user (as strings)
// Parameter types in sb3_commands.json whose values must evaluate to a number.
// Option lists (opt), check boxes (ck), strings and the odd legacy types are not checked here.
var NUMERIC_PARAM_TYPES = /^(dist|distm|distmz|distma|distmb|distmc|dista|distb|distr|distra|sng|int)$/;

SBPRuntime.prototype._evaluateArguments = function (command, args) {
    // Scrub the argument list:  extend to the correct length, mark undefined values as undefined
    // Previously, the "prm" file (sb3_commands.json) was used to substitute default values for commands, but now, that is mostly done by
    // the command handlers themselves.  Still, this is a good place to throw an exception if an argument doesn't pass a sanity check.
    //
    // Two checks are made against the command table (runtime/opensbp/sb3_commands.json):
    //   1. Count - a value beyond the command's last defined parameter is an error.  Empty trailing
    //      slots ("MX, " or "M2, , ,") are fine: an omitted parameter means "not given", as in SB3.
    //   2. Type - a value given for a numeric parameter must evaluate to a number.
    // Both throw; _executeCommand turns the throw into a line-numbered error that ends the file.
    //
    // The parser rewrites '#' in a mnemonic to '_POUND' so command handlers
    // can be plain identifiers (C# -> C_POUND, see sbp_parser.pegjs), but
    // the command table keeps the SB3 spelling. Translate back for table
    // lookups - otherwise C#,90 found no table entry, its argument list
    // was scrubbed to [], and the macro call failed with "Macro not found".
    if (typeof command === "string" && !(command in sb3_commands) && command.indexOf("_POUND") !== -1) {
        command = command.replace("_POUND", "#");
    }
    var scrubbed_args = [];
    if (command in sb3_commands) {
        var params = sb3_commands[command].params || [];

        // Ignore empty trailing slots (the PEG parser gives "", fastParse gives undefined)
        var given = args.length;
        while (given > 0 && (args[given - 1] === "" || args[given - 1] === undefined)) {
            given--;
        }
        if (given > params.length) {
            throw new Error(
                command +
                    " was given " +
                    given +
                    " value" +
                    (given === 1 ? "" : "s") +
                    " but takes " +
                    (params.length === 0 ? "none" : "at most " + params.length)
            );
        }

        for (var i = 0; i < params.length; i++) {
            if (args[i] !== undefined && args[i] !== "") {
                // Arguments that have meat to them are added into the scrubbed list
                scrubbed_args.push(args[i]);
            } else {
                // Arguments that aren't are added as 'undefined'
                scrubbed_args.push(undefined);
            }
        }
    } else {
        // TODO - is this really the right behavior here?
        scrubbed_args = [];
    }

    // Actually evaluate the arguments and return the list
    var retval = [];
    for (i = 0; i < scrubbed_args.length; i++) {
        retval.push(this._eval(scrubbed_args[i]));
    }

    // Type check (after evaluation, so variables and expressions are checked by their value)
    if (command in sb3_commands) {
        for (i = 0; i < retval.length; i++) {
            var v = retval[i];
            if (v === undefined || v === "") {
                continue;
            }
            var p = sb3_commands[command].params[i];
            if (p && NUMERIC_PARAM_TYPES.test(p.type) && (typeof v === "boolean" || isNaN(parseFloat(v)))) {
                throw new Error(
                    command + " parameter " + (i + 1) + " (" + p.name + ") must be a number, got " + JSON.stringify(v)
                );
            }
        }
    }
    return retval;
};

// Returns true if the provided command breaks the stack
// A stack-breaking command is the shopbot term for a command that must wait for any running commands to complete execution before
// they are able to execute.  It is similar to the difference in g-code between M100 and M101.  Any command, expression evaluation, or
// comparison that needs to read the position of the tool breaks the stack.  Certain control flow statements break the stack.
// Macro calls break the stack.  Currently conditional evaluations break the stack (IF statements) even though they should really only
// break the stack if the expression being evaluated breaks the stack.
//      * We should distinguish between the two meanings of "command" here - the cmd argument to this function is the object
//        that represents a single line of the program but isn't necessarily one of the two-character OpenSBP commands. (Could be an IF
//        statement or GOTO or whatever)  The command type "cmd" refers specifically to the two-character OpenSBP commands.
// Returns true if the command breaks the stack, false otherwise
//   cmd - Command object to evaluate
SBPRuntime.prototype._breaksStack = function (cmd) {
    var result;
    // Any command that has an expression in one of its arguments that breaks the stack, breaks the stack.
    if (cmd.args) {
        for (var i = 0; i < cmd.args.length; i++) {
            if (this._exprBreaksStack(cmd.args[i])) {
                log.warn("STACK BREAK for an expression: " + JSON.stringify(cmd.args[i]));
                return true;
            }
        }
    }

    switch (cmd.type) {
        case "cmd":
            // Commands have a means of automatically specifying whether or not they break the stack.  If their command handler
            // accepts a second argument (presumed to be a callback) in addition to their argument list, they are stack breaking.
            var name = cmd.cmd;
            if (name in this && typeof this[name] == "function") {
                var f = this[name];
                if (f && f.length > 1) {
                    return true;
                }
            }
            // VS does not break the stack when it changes move speeds only (its handler
            // takes no callback, for exactly that reason). A VS that gives a jog speed
            // (places 7-12) must: jog speeds are G2 settings, and G2 acts on a setting
            // ahead of moves still queued, so the machine has to finish them first.
            if (name === "VS") {
                for (var vs_i = 6; vs_i < cmd.args.length; vs_i++) {
                    if (cmd.args[vs_i] !== "" && cmd.args[vs_i] !== undefined) {
                        return true;
                    }
                }
            }
            // An SO command targeting an output configured with "Notify for
            // ON/OFF" breaks the stack: the machine must come to a stop before
            // we pause and show the notification modal (see case "cmd" in
            // _execute).
            // While a "notify after" SO is between driving its output and
            // showing the modal (_notifyAfter), it must still break the
            // stack even though a "once" policy no longer matches: the
            // revisit has to wait for G2 to finish executing the output
            // change.
            if (name === "SO" && (this._notifyAfter || this._soNotifyPolicy(cmd.args))) {
                return true;
            }
            // Check if the command itself contains any expressions that break the stack
            if (cmd.args) {
                for (i = 0; i < cmd.args.length; i++) {
                    if (this._exprBreaksStack(cmd.args[i])) {
                        log.warn("STACK BREAK for an expression in command: " + JSON.stringify(cmd.args[i]));
                        return true;
                    }
                }
            }
            result = false;
            break;

        case "dialog":
        case "pause":
            return true;

        case "cond":
            // Check the expression for a stack break, as well as the .stmt
            if (this._exprBreaksStack(cmd.cmp) || this._exprBreaksStack(cmd.stmt)) {
                return true;
            }
            return true;

        case "weak_assign":
        case "assign":
            // Check if the assignment involves expressions that break the stack
            if (this._exprBreaksStack(cmd.var) || this._exprBreaksStack(cmd.expr)) {
                return true;
            }
            result = true;
            break;

        case "custom":
            // Macro calls should break the stack
            result = true;
            break;

        case "return":
        case "goto":
        case "gosub":
            result = false;
            break;

        case "open":
            result = true;
            break;

        case "event":
            result = true; // TODO DEPRECATE
            break;

        case "fail":
        case "quit":
        case "endall":
        case "end":
            // These statements update the system state and need to wait for the machine to stop to execute
            result = true;
            break;

        default:
            result = false;
            break;
    }
    //log.info("####=._breaksStack? " + cmd.type + " = " + result);
    return result;
};

// Returns true if this expression breaks the stack.
// System variable evaluation breaks the stack.  No other expressions do.
SBPRuntime.prototype._exprBreaksStack = function (expr) {
    if (!expr) {
        return false;
    }
    if (expr.op === undefined) {
        //####+
        //log.debug("Evaluating expression: " + JSON.stringify(expr));
        if (typeof expr === "string") {
            return expr[0] == "%"; // For now, all system variable evaluations are stack-breaking
        } else if (typeof expr === "object" && expr.type === "system_variable") {
            return true; // System variable evaluations are stack-breaking
        } else {
            return false;
        }
    } else {
        return this._exprBreaksStack(expr.left) || this._exprBreaksStack(expr.right);
    }
};

// Normalize a notify_on/notify_off config value to one of the three modes.
// Legacy boolean/numeric values (early builds of this feature) map onto
// "always"/"never".
function soNotifyMode(v) {
    if (v === "once" || v === "always") return v;
    if (v === true || v === 1) return "always";
    return "never";
}

// Output-change notification (machine.outputs.<n>.notify_on / notify_off,
// modes "never" | "once" | "always"): returns { message, once, key, after } if this
// SO command's target output should notify for the state it's being set to,
// else null. "once" means once per cut — suppressed if this output+direction
// already notified during the current top-level run (see _notifiedOnce; the
// caller records the key when the pause is actually shown). Only literal-
// constant args participate — the stack-break decision has to be made before
// argument evaluation, so SO with computed args skips notification. Never
// throws; inert in simulation and when detached from a machine.
SBPRuntime.prototype._soNotifyPolicy = function (args) {
    if (!this.machine || this.simulation_mode) return null;
    if (!args || args.length < 2) return null;
    var n = Number(args[0]);
    var state = Number(args[1]);
    if (!isFinite(n) || !isFinite(state)) return null;
    var outputs;
    try {
        outputs = config.machine.get("outputs");
    } catch (e) {
        return null;
    }
    var p = outputs && outputs[String(n)];
    if (!p) return null;

    var side = state === 1 ? "on" : state === 0 ? "off" : null;
    if (!side) return null;
    var mode = soNotifyMode(side === "on" ? p.notify_on : p.notify_off);
    if (mode === "never") return null;

    var key = n + ":" + side;
    if (mode === "once" && this._notifiedOnce && this._notifiedOnce[key]) return null;

    var label = p.label || "Output " + n;
    // Timing (notify_on_timing / notify_off_timing): "before" pauses and then
    // changes the output on resume; "after" changes the output first and then
    // pauses. "after" is for spindles that also need a manual start button:
    // the operator sees the spindle start while the message is still up.
    var after = (side === "on" ? p.notify_on_timing : p.notify_off_timing) === "after";
    var msg = ((side === "on" ? p.notify_on_message : p.notify_off_message) || "").trim();
    if (!msg) {
        msg = after
            ? label + " is now " + side.toUpperCase() + ". Resume to continue."
            : label + " will turn " + side.toUpperCase() + " when you resume.";
    }
    return { message: msg, once: mode === "once", key: key, after: after };
};

// Pause the program with the output-change notification modal (standard
// PAUSE modal: Resume / Quit).
SBPRuntime.prototype._pauseForOutputNotify = function (message) {
    var notifyModal = u.packageModalParams({
        message: message,
        input: { name: null, type: null },
        okText: null,
        cancelText: null,
    });
    this.paused = true;
    this.machine.driver.pause_hold = true;
    this.machine.setState(this, "paused", notifyModal);
};

// The counterpart of _soNotifyPolicy for firmware-driven output changes:
// a feedhold pauses the spindle (g2core spph → out1 off) and resume silently
// re-engages it, and the same restart happens when a file continues after an
// SK keypad. No SO command is involved, so the SO notify hook never sees
// these. If out1 was ON while running and its notify_on mode is "once" or
// "always", return the message to show, else null. Unlike the SO hook,
// "once" is not suppressed per cut here — the restart is a distinct hazard
// at every resume/exit. defaultSuffix is the context-specific instruction
// appended to the default message (a custom notify_on_message is used
// verbatim).
SBPRuntime.prototype._resumeRestartNotify = function (defaultSuffix) {
    if (!this.machine || this.simulation_mode) return null;
    if (!this._spindleOnWhileRunning) return null;
    var outputs;
    try {
        outputs = config.machine.get("outputs");
    } catch (e) {
        return null;
    }
    var p = outputs && outputs["1"];
    if (!p) return null;
    if (soNotifyMode(p.notify_on) === "never") return null;
    var msg = (p.notify_on_message || "").trim();
    if (!msg) {
        msg = (p.label || "Output 1") + " will turn ON. " + defaultSuffix;
    }
    return msg;
};

// Start the stored program running; manage changes
// Return the stream of g-codes that are being run, which will be *fed by the asynchronous running process*.
// This function is called ONCE at the beginning of a program, and is not called again until the program
// completes, except if a macro (subprogram) is encountered, in which case it is called for that program as well.
SBPRuntime.prototype._run = function () {
    // Set state variables to kick things off
    //log.info("####=._run");
    this._endCalled = false;

    // Save the unit system at the start of the run so we can restore it later
    this._preRunUnits = config.machine.get("units");
    if (this.machine) {
        this.machine._preRunUnits = this._preRunUnits;
        // Also save machine config snapshot if not already saved by _runFile
        if (!this.machine._preRunMachineConfig) {
            try {
                this.machine._preRunMachineConfig = {
                    envelope: JSON.parse(JSON.stringify(config.machine.get("envelope") || {})),
                    manual: JSON.parse(JSON.stringify(config.machine.get("manual") || {})),
                    units: config.machine.get("units"),
                    last_units: config.machine.get("last_units")
                };
                log.debug("_run: saved preRunMachineConfig snapshot (not set by _runFile)");
            } catch (e) {
                log.warn("_run: failed to save preRunMachineConfig: " + e);
            }
        }
    }
    log.debug("_run: captured _preRunUnits=" + this._preRunUnits);
    log.debug("_run: config.machine.get('units')=" + config.machine.get("units"));

    this.started = true;
    this.waitingForStackBreak = false;
    this.gcodesPending = false;
    this.probingInitialized = false;
    this.probingPending = false;
    this.probingActive = false;
    this.probingHeld = false;
    this.probePin = null;
    this.on_input_watcher = null;

    // Reset spindle authorization at program start
    try {
        config.opensbp.setVariable(
            { name: "SPINDLEAUTHORIZED", type: "persistent_variable", access: [] }, 
            false,
            function(err) {
                if (err) {
                    log.error("Failed to set $spindleAuthorized: " + err);
                } else {
                    log.debug("Reset $spindleAuthorized to false for new program");
                }
            }
        );
    } catch (err) {
        log.error("Error setting spindle authorization variable: " + err);
    }


    log.info("Starting OpenSBP program {SBPRuntime.proto._run}");
    if (this.machine) {
        this.machine.setState(this, "running");
    }

    // Create a stat handler that does a few things:
    // 1. Call _executeNext when the motion system is out of moves to feed it more program
    // 2. Set the machine state to paused or running based on the state of the motion system
    // 3. Handle a feedhold edge case (feedhold issued while system was not executing motion)
    var onStat = function (stat) {
        if (!this.driver) {
            log.warn("OpenSBP Runtime got a status report while disconnected.");
            return;
        }
        log.debug("onSTAT ..." + stat);
        if (this.inManualMode) {
            return;
        }
        switch (stat) {
            case this.driver.STAT_STOP:
                // For probing we do not turn off the pending if we have not passed the Initialization phase
                if (this.driver.resumePending) {
                    log.debug("Awaiting RESUME PENDING ...");
                    this.driver.resumePending = false;
                    break;
                }
                if ((this.probingPending && !this.probingInitialized) || this.driver.status.targetHit) {
                    var tripped = !!this.driver.status.targetHit;
                    this.driver.status.targetHit = false;
                    this.probingPending = false;
                    this.probingActive = false;
                    this.probingHeld = false;

                    // ON INPUT armed: each emit_move sends a G38.3 with prbin=N.
                    // On trip → execute the deferred stmt and disarm. On no-trip
                    // (G38.3 completed naturally) → keep watcher armed for the next move.
                    if (this.on_input_watcher) {
                        if (tripped) {
                            var watcher = this.on_input_watcher;
                            log.info(
                                "ON INPUT(" + watcher.input + "," + watcher.state +
                                ") tripped — executing deferred stmt (type=" +
                                (watcher.stmt && watcher.stmt.type) + ")"
                            );
                            this._disarmOnInput();
                            this._execute(
                                watcher.stmt,
                                function () {
                                    this._executeNext();
                                }.bind(this)
                            );
                        } else {
                            log.debug("ON INPUT: G38.3 completed without trip; watcher remains armed");
                            this._executeNext();
                        }
                        break;
                    }

                    if (this.sim_probe) {
                        // Sim probe never set prbin; just clear sim state.
                        // Phase tells us whether this was a "miss" (probing → end of move)
                        // or a completed trip cycle (returning → end of corrective backup).
                        log.info("SIM probe cycle complete (phase=" + this.sim_probe.phase + ")");
                        this.sim_probe = null;
                    } else {
                        this.emit_gcode('M100.1("{prbin:0}")'); // turn off probing targets
                        this.prime();
                    }
                    log.info("COMPLETED PENDING PROBING =(cleared)============####");
                    this._executeNext();
                    break;
                }
                if (this.gcodesPending) {
                    // A stat:3 alone does not prove that what we emitted has run (see _confirmStop)
                    this._confirmStop();
                    break;
                }
                break;

            case this.driver.STAT_HOLDING:
                // Sim probe trip: hijack the hold sequence to flush the in-flight probe move
                // and emit a corrective G1 back to the trip position. We bypass the normal
                // "machine state → paused" transition entirely so the file appears to flow
                // through naturally, like a real probe trip.
                if (this.sim_probe && this.sim_probe.phase === "tripping") {
                    var probeRuntime = this;
                    log.info("SIM probe: STAT_HOLDING — flushing queue, queueing corrective backup");
                    this.driver.queueFlush(function () {
                        var simCmd = ["G1"];
                        for (var i = 0; i < probeRuntime.sim_probe.axes.length; i++) {
                            var ax = probeRuntime.sim_probe.axes[i];
                            simCmd.push(ax + probeRuntime.sim_probe.trip_pos[ax].toFixed(5));
                        }
                        simCmd.push("F" + probeRuntime.sim_probe.feed.toFixed(3));
                        log.info("SIM probe: corrective backup: " + simCmd.join(" "));
                        probeRuntime.sim_probe.phase = "returning";
                        probeRuntime.emit_gcode(simCmd.join(" "));
                        probeRuntime.prime();
                        probeRuntime.driver.resume();
                    });
                    return;
                }

                this.feedhold = true;
                // A new hold gets a fresh restart-warning gate — a latch left
                // set by a quit-during-warning must not carry over.
                this._resumeNotifyShown = false;

                // Handle feedhold during probing - distinguish between active probe and post-completion
                if (this.probingPending && this.probingInitialized) {
                    // Feedhold arrived before G2 even entered probe mode (between cmd send and STAT_PROBE)
                    log.info("Feedhold during probe initialization - preserving probe state for resume");
                    this.probingHeld = true;
                } else if (this.probingPending && this.probingActive) {
                    // Feedhold during active probe motion (G2 was in STAT_PROBE)
                    // Do NOT clean up probe state - probe input must remain active for resume
                    log.info("Feedhold during active probe motion - probe state preserved for resume");
                    this.probingHeld = true;
                } else if (this.probingPending && !this.probingInitialized && !this.probingActive) {
                    // Probe completed (STAT_PROBE cleared probingActive via STAT_STOP path) but
                    // feedhold arrived before cleanup finished
                    log.warn("Probe completion interrupted by feedhold - cleaning up probe state");
                    this.probingPending = false;
                    this.emit_gcode('M100.1("{prbin:0}")');
                    this.prime();
                    log.info("PROBE POST-COMPLETION INTERRUPTED - cleaned up, hold: " + this.driver.status.hold + " ============####");
                }

                // Now handle the normal paused state
                if (this.machine.pauseTimer) {
                    clearTimeout(this.machine.pauseTimer);
                    this.machine.pauseTimer = false;
                    this.machine.setState(this, "paused", {
                        message: "Paused by user.",
                    });
                } else {
                    this.machine.setState(this, "paused");
                }
                break;

            case this.driver.STAT_PROBE:
                //log.debug("PROBING INITIALIZATION COMPLETED; BUT still PENDING =====####");
                this.probingInitialized = false;
                this.probingActive = true;
                this.machine.setState(this, "probing");
                break;

            case this.driver.STAT_RUNNING:
                if (!this.inManualMode) {
                    if (this.machine.status.state != "running") {
                        //Do not set state to running until opensbp pause is complete
                        if (this.paused) {
                            return;
                        }
                        this.machine.setState(this, "running");
                        if (this.pendingFeedhold) {
                            this.pendingFeedhold = false;
                            this.driver.feedHold();
                            this.machine.status.inFeedHold = false;
                        }
                    }
                }
                break;
            // TODO: Can we rely on STAT_END only showing up when ending a cycle and always showing up when ending a cycle.
            //      Enabiling this appears to lead to extra and pre-mature attempts to activate _end().
            // case this.driver.STAT_END:
            //     this._end();
            //     break;
            default:
                log.warn("OpenSBP Runtime Unhandled Stat: " + stat);
        }
    };

    if (this.isInSubProgram()) {
        // If this function was called and we're in a subprogram, just execute the next instruction
        log.debug("Running Subprogram");
        this._executeNext();
    } else {
        // If this is a top level run, create a pass-through stream to receive the data
        // and start executing with it.  As the program is processed the stream will be fed
        this.stream = new stream.PassThrough();
        if (this.driver) {
            this.driver
                .runStream(this.stream)
                .on("stat", onStat.bind(this))
                .then(
                    function () {
                        // This ensures we run _end on driver stream end
                        this.file_stack = [];
                        this._end();
                    }.bind(this)
                );
        }

        // Actually begin program execution
        this._executeNext();
    }

    // This function returns the pass-through stream (but it's also saved as this.stream)
    return this.stream;
};

// Return true if this is not the "top level" program (ie: we're in a macro call.)
SBPRuntime.prototype.isInSubProgram = function () {
    return this.file_stack.length > 0;
};

// Continue running the current program (until the next stack break)
// _executeNext() will dispatch the next chunk if appropriate, once the current chunk is finished
SBPRuntime.prototype._executeNext = function () {
    // Copy values from the machine to our local state variables
    //log.info("####=._executeNext");
    this._update();

    // _executeNext is only for resuming an already running program.  It's not a substitute for _run()
    if (!this.started) {
        log.warn("Got a _executeNext() but not started");
        return;
    }

    // do not continue execution if there is a pending error
    if (this.pending_error || this.end_message) {
        log.warn("got a _execute next with pending Error or in Fail condition");
        return;
    }

    // If _executeNext is called but we're paused, stay paused. (We'll call _executeNext again on resume)
    if (this.paused) {
        log.info("Program is paused.");
        return;
    }

    if (this.feedhold) {
        log.info("Program is in feedhold.");
        return;
    }

    // Sim-mode runaway guard. Only enforced when there's no driver attached
    // (i.e. we're being driven by simulateString / preview / bounds-check, not
    // executing on real hardware). A program with `GOTO` back to a label would
    // otherwise loop forever and peg the engine. Once tripped, skip further
    // counting so we don't re-log on the EOF-handling tail recursions.
    if (!this.driver && !this.sim_budget_exceeded) {
        this.sim_lines_executed++;
        // Budget = the longest program seen this run (the file, not a macro
        // it calls) plus the looping allowance.
        var budget = MAX_SIM_LINES + this.program.length;
        if (budget > this.sim_line_budget) this.sim_line_budget = budget;
        if (this.sim_lines_executed > this.sim_line_budget) {
            log.warn("Simulation budget exhausted at " + this.sim_line_budget + " lines — likely infinite loop in source. Truncating.");
            this.sim_budget_exceeded = true;
            // Jump past end-of-program so the existing EOF handling in
            // _executeNext flushes output and calls _end() cleanly. Avoids
            // having to call _end() reentrantly from here.
            this.pc = this.program.length;
            return setImmediate(this._executeNext.bind(this));
        }
    }

    if (this.pc >= this.program.length) {
        log.info("End of program reached. (pc = " + this.pc + ")");
        // Here we've reached the end of the program, but there's possibly not enough
        // g-codes queued up for the driver to want to send them out, so go ahead and prime it
        // to send out those last few.
        this.prime();

        // this.gcodesPending gets set when we emit_gcode, and cleared when the tool reaches the STAT_STOP
        // state (because it's run everything that it's recieved) - If pending is true, that means there's
        // more work to do before finishing out the program.  We prime()d above, so those instructions will
        // get executed (and the stat handler will call _executeNext again once the machine stops moving)
        if ((this.gcodesPending && this.driver) || (this.probingPending && this.driver)) {
            log.debug("GCodes or Probing is still pending...");
            this._armPendingGcodeNudge();
            return;
        }

        // Handle the end of program differently if we're a subprogram
        if (this.isInSubProgram()) {
            log.debug("This is a nested end.  Popping the file stack.");
            // Pop the stack (which will restore the program state, including pc to the calling program)
            this._popFileStack();
            // Increment the pc and execute, as normal
            this.pc += 1;
            setImmediate(this._executeNext.bind(this));
            return;
        } else {
            log.debug("This is not a nested end.  No stack.");

            // This ends the machining cycle

            // If no driver, we just go straight to the _end() (as in simulation)
            if (!this.driver) {
                this._end();
            } else {
                if (!this.quit_pending) {
                    // ... quit_pending is a local runtime flag to prevent multiple M30s etc
                    this.quit_pending = true;
                    // EOF: end the cycle the way the gcode runtime does — write
                    // the M30 directly (sendM30) instead of streaming it. We only
                    // get here once gcodesPending has cleared, i.e. g2core is
                    // parked at stat:3, and a STREAMED M30 arriving at a parked
                    // g2core can be swallowed (the documented quirk G2.sendM30
                    // exists for): no stat:4 ever comes, the cycle context never
                    // tears down, and the next run dies with "@line-1: Cannot
                    // create a new cycle context."
                    this.driver.sendM30();
                    // ... _end triggers exit from this runtime
                    this._end();
                }
            }
            return;
        }
    }

    // Below here we're NOT at the end of the program,
    // so it's time to actually execute the next instruction
    // Pull the current line of the program from the list
    var line = this.program[this.pc];
    var breaksTheStack = this._breaksStack(line);

    if (breaksTheStack) {
        log.debug("Stack break: " + JSON.stringify(line));
        this.prime();

        // Broadly, if the next instruction is a stack breaking command, we're only
        // allowed to execute it if everything up till now has finished executing
        // (there are no instructions pending in the motion system)
        // We request a status report, just to catch the case where there are non-motion
        // g-codes executing, and we might not have gotten a report that indicates that the machine
        // has stopped executing stuff.  Of course we only do that if there's a driver (we're not simulating)

        if (this.probingPending && this.driver) {
            log.debug("Deferring because still PROBING ......");
            return; // We can return knowing that we'll be called again when the system enters STAT_STOP
        } else if (this.driver && this.driver.resumePending) {
            log.debug("Deferring because RESUME PENDING ......");
            return; // We can return knowing that we'll be called again when the system enters STAT_STOP
        } else if (this.gcodesPending && this.driver) {
            log.debug("Deferring because g-codes PENDING ......");
            this._armPendingGcodeNudge();
            return; // We can return knowing that we'll be called again when the system enters STAT_STOP
        } else {
            // G2 is stopped. If this line is about to act on an input, get a full status report first
            // (see _refreshStatusBeforeInputLine); we come back here when it has arrived.
            if (this._refreshStatusBeforeInputLine(line)) {
                return;
            }
            // Execute stack breaking command now
            try {
                this._execute(line, this._executeNext.bind(this));
                return;
            } catch (e) {
                // log error and trigger abort
                log.error(e);
                return this._abort(e);
            }
        }
    } else {
        // If this is a non-stack-breaking command, go ahead and execute it.
        // Mostly, these commands will call emit_gcode, which will push instructions into the stream
        // that drives the motion controller.
        try {
            this._execute(line);
            // Keep on executing!  No reason not to.
            setImmediate(this._executeNext.bind(this));
        } catch (e) {
            // log error and trigger abort
            log.error(e);
            return this._abort(e);
        }
    }
};

// The probe commands (commands/probe.js). Each starts a move that ends on an input.
var PROBE_COMMANDS = /^P[XYZABC2345]$/;

// True if this expression might read an input: %(51)..%(70), or a system variable whose number is
// itself computed (e.g. %($sb_proxCk.z)) and so cannot be ruled out here.
function exprMayReadInput(expr) {
    if (expr === null || expr === undefined) {
        return false;
    }
    if (typeof expr === "string") {
        return expr[0] === "%";
    }
    if (typeof expr !== "object") {
        return false;
    }
    if (expr.type === "system_variable") {
        if (expr.configPath) {
            return false; // %machine.envelope.zmax and the like: config, not an input
        }
        if (typeof expr.expr === "number") {
            return expr.expr >= 51 && expr.expr <= 70;
        }
        return true;
    }
    if (expr.op !== undefined) {
        return exprMayReadInput(expr.left) || exprMayReadInput(expr.right);
    }
    return false;
}

// True if running this program line depends on the current state of an input: a probe, an ON INPUT,
// or any line that reads an input in an expression (including the statement after an IF ... THEN).
SBPRuntime.prototype._lineReadsInputs = function (line) {
    if (!line) {
        return false;
    }
    var i;
    switch (line.type) {
        case "event":
            return true;
        case "cmd":
            if (PROBE_COMMANDS.test(line.cmd)) {
                return true;
            }
            break;
        case "cond":
            if (exprMayReadInput(line.cmp) || this._lineReadsInputs(line.stmt)) {
                return true;
            }
            break;
        case "assign":
        case "weak_assign":
            if (exprMayReadInput(line.expr)) {
                return true;
            }
            break;
    }
    if (line.args) {
        for (i = 0; i < line.args.length; i++) {
            if (exprMayReadInput(line.args[i])) {
                return true;
            }
        }
    }
    return false;
};

// Before a line that acts on an input runs, make sure our copy of G2's status is complete.
//
// THE PROBLEM: G2 reports an input change once, in a report that carries only what changed. If that
// report does not reach driver.status, the input reads wrong here until it changes again. A probe
// then starts (or refuses to start), or an IF takes the wrong branch, on a state the controller is
// not in. (Suspected on a tool, Dec 2026: Z prox read as still ON after the pull-back from it.)
//
// THE RULE: such a line runs only after G2 has answered a {sr:null} sent AFTER the machine stopped
// for it. That reply lists every field, so driver.status is whole when the line reads it.
//
// Returns true if the line must wait: the caller returns, and _executeNext() is called again when
// the reply is in. Returns false if the line can run now.
//
// WHAT FIRES IN WHAT ORDER:
//   line reads an input -> ask G2, return true. The reply updates driver.status (and emits a stat:3,
//     which the STAT_STOP handler ignores: nothing is pending) and then calls _executeNext().
//   _executeNext() reaches this line again -> _statusFreshForLine is set -> return false, line runs.
// IF THE ORDER FLIPS:
//   - _executeNext() is called by something else while we wait (a resume): returns true again without
//     asking twice; the reply in flight continues the program.
//   - the program is paused or held when the reply arrives: _executeNext() returns early and the
//     flag is dropped; the line asks again when the program gets back to it.
//   - no reply within the driver's timeout: log a warning and run the line on what we have, rather
//     than hang the file.
//   - the run ends or is quit meanwhile: _cancelStatusRefresh() drops the request; a late reply does
//     nothing.
//   - the line is the first thing in a run (G2 still at stat:4): not refreshed at all; see below.
SBPRuntime.prototype._refreshStatusBeforeInputLine = function (line) {
    if (!this.driver || typeof this.driver.refreshStatus !== "function" || this.simulation_mode) {
        return false;
    }
    // Only ask while G2 is at program stop (stat:3) inside this run. At the very start of a run G2
    // is still at stat:4 (END) from the run before: the start-up g-codes that take it to stat:3
    // have been written but not yet run. A full report requested then comes back saying stat:4,
    // and the driver takes a stat:4 as the end of the cycle -- it ended the run that had just
    // started, while the line itself (a probe typed in the Console, say) was still sent to G2 and
    // ran with no program watching it. So a line that is the first thing in a run is not refreshed.
    if (!this.driver.status || this.driver.status.stat !== this.driver.STAT_STOP) {
        return false;
    }
    if (this._statusFreshForLine) {
        this._statusFreshForLine = false;
        return false;
    }
    if (!this._lineReadsInputs(line)) {
        return false;
    }
    if (this._statusRefreshRequest) {
        return true; // Already asked; the reply continues the program
    }
    var request = {};
    this._statusRefreshRequest = request;
    this.driver.refreshStatus(
        function (err) {
            if (this._statusRefreshRequest !== request) {
                return; // Cancelled
            }
            this._statusRefreshRequest = null;
            if (err) {
                log.warn("Could not refresh status before an input-dependent line (" + err.message + ") - continuing");
            }
            this._statusFreshForLine = true;
            try {
                this._executeNext();
            } finally {
                this._statusFreshForLine = false;
            }
        }.bind(this)
    );
    return true;
};

// Drop a status refresh that is in flight (the run is ending). A late reply is then ignored.
SBPRuntime.prototype._cancelStatusRefresh = function () {
    this._statusRefreshRequest = null;
    this._statusFreshForLine = false;
};

// Prime the driver associated with this runtime, if it exists.
SBPRuntime.prototype.prime = function () {
    //log.info("####=.prime");
    if (this.driver) {
        this.driver.prime();
    }
};

// Deadlock guard for the gcodesPending defers in _executeNext. Dispatch
// normally continues when G2 reports STAT_STOP after draining the queued
// g-codes — but a g-code that produces no state change at all (e.g. a
// zero-length move: G1 to the current position is discarded by g2core
// without any status report) leaves gcodesPending set forever. While
// pending, periodically check: if G2 still claims to be stopped, request a
// fresh status report — its stat:3 flows through the normal STAT_STOP path
// ("COMPLETED PENDING GCODES") and dispatch continues. While real motion is
// running (stat 5/6) this sends nothing and just re-checks later.
SBPRuntime.prototype._armPendingGcodeNudge = function () {
    if (this._pendingNudgeTimer) return;
    this._pendingNudgeTimer = setTimeout(
        function () {
            this._pendingNudgeTimer = null;
            if (!this.gcodesPending || !this.driver || this.probingPending) {
                return;
            }
            if (this.driver.status.stat === this.driver.STAT_STOP) {
                log.debug("Pending g-codes but G2 reports stopped - requesting status report");
                this.driver.command({ sr: null });
            }
            this._armPendingGcodeNudge();
        }.bind(this),
        500
    );
};

// Decide whether a stat:3 (stop) from G2 really means "everything this runtime has emitted has run", and
// only then clear gcodesPending and continue the program. Called from the STAT_STOP handler.
//
// THE PROBLEM: gcodesPending is one flag, and a stat:3 does not say which line it belongs to. G2 reports
// stat:3 for an M0 (the zero commands send one), at the end of a probe cycle, and after any JSON command.
// So a stop belonging to an EARLIER line can arrive just after a LATER move has been emitted, and before
// G2 has started it. Accepting that stop runs the next stack-breaking command before the move has happened.
// (Seen on a tool, Nov 2026: in homing, the stop for ZY's M0 released the second PY before the pull-back
// jog had started, so PY found the prox still on and errored.)
//
// THE RULE: a stop only counts when
//   1. everything emitted has been written to G2 and acknowledged by it, and
//   2. G2, asked AFTER that point, says it is stopped ({stat:null} -> 3), and
//   3. nothing more was emitted while we were asking.
//
// WHAT FIRES IN WHAT ORDER:
//   stat:3 arrives -> not everything acknowledged yet -> set _stopAwaitingAcks and return. Each G2 response
//     ("r") re-runs this via _onG2Response until the acknowledgements are all in.
//   all acknowledged -> send {stat:null}. G2 has by now planned any move we sent, so it answers 5 (running)
//     if there is motion still to do, 3 if there is not.
//   reply 3 -> clear gcodesPending, _executeNext().
//   reply not 3 -> do nothing; the stat:3 at the real end of that motion brings us back here.
// IF THE ORDER FLIPS:
//   - another stat:3 arrives while a query is in flight: ignored; the reply in flight decides. A stop that
//     G2 reports AFTER sending that reply arrives after it on the wire, so it is not lost.
//   - the reply is lost: _stopQueryTimer clears the query after 1s; the _armPendingGcodeNudge timer then
//     produces a fresh stat:3 and we start over.
//   - acknowledgements never arrive (accounting drifted): after 3s with G2 reporting stopped and no
//     feedhold, we log a warning and ask anyway rather than hang the file.
//   - the run ends or is quit meanwhile: _cancelStopConfirm() drops the query and a late reply is ignored.
SBPRuntime.prototype._confirmStop = function () {
    if (!this.gcodesPending || !this.driver) {
        return;
    }
    if (this._stopQuery) {
        return; // A query is in flight; its reply decides
    }

    if (!this._emittedGcodeAcknowledged()) {
        var now = Date.now();
        if (!this._stopAwaitingAcks) {
            this._stopAwaitingAcks = true;
            this._stopAwaitingSince = now;
        }
        var stuck =
            now - this._stopAwaitingSince > 3000 &&
            this.driver.status.stat === this.driver.STAT_STOP &&
            !this.driver.pause_flag;
        if (!stuck) {
            log.debug("Stop reported but emitted g-codes not yet acknowledged by G2 - holding");
            return;
        }
        log.warn("G-codes still unacknowledged 3s after G2 reported stopped - confirming stop anyway");
    }
    this._stopAwaitingAcks = false;

    var query = { seq: this._emitSeq };
    this._stopQuery = query;
    this._stopQueryTimer = setTimeout(
        function () {
            if (this._stopQuery === query) {
                log.warn("No reply to stop-confirmation query - will retry on the next stop report");
                this._stopQuery = null;
                this._stopQueryTimer = null;
            }
        }.bind(this),
        1000
    );
    this.driver.get(
        "stat",
        function (err, stat) {
            if (this._stopQuery !== query) {
                return; // Cancelled, timed out, or superseded
            }
            clearTimeout(this._stopQueryTimer);
            this._stopQueryTimer = null;
            this._stopQuery = null;
            if (!this.gcodesPending || !this.driver) {
                return;
            }
            if (err) {
                log.warn("Stop-confirmation query failed: " + err);
                return;
            }
            if (this._emitSeq !== query.seq) {
                // More g-code was emitted while we were asking, so this answer does not cover it
                return this._confirmStop();
            }
            if (stat === this.driver.STAT_STOP) {
                this.gcodesPending = false;
                log.info("COMPLETED PENDING GCODES =(cleared)============####");
                this._executeNext();
            } else {
                log.debug("Stop not confirmed (G2 stat=" + stat + ") - motion still to run");
            }
        }.bind(this)
    );
};

// True when every g-code this runtime has emitted has reached G2 and been acknowledged by it
SBPRuntime.prototype._emittedGcodeAcknowledged = function () {
    if (this.stream && this.stream.readableLength > 0) {
        return false; // still in our own stream, not yet handed to the driver
    }
    return this.driver.allGcodeAcknowledged();
};

// Every response from G2 may be the acknowledgement a held stop is waiting for (see _confirmStop)
SBPRuntime.prototype._onG2Response = function () {
    if (this._stopAwaitingAcks && this.gcodesPending && this.driver) {
        this._confirmStop();
    }
};

// Drop any stop confirmation in progress (end of run, quit, abort). A late reply is then ignored.
SBPRuntime.prototype._cancelStopConfirm = function () {
    if (this._stopQueryTimer) {
        clearTimeout(this._stopQueryTimer);
        this._stopQueryTimer = null;
    }
    this._stopQuery = null;
    this._stopAwaitingAcks = false;
    this._cancelStatusRefresh();
};

// Pick a feedrate to use when rewriting a G0 rapid as a G38.3 under an armed
// ON INPUT watcher. Z-only moves use jogspeed_z; everything else uses jogspeed_xy.
// Returns IPM/MMPM (units/min) — matches the F-word convention emitted by the
// move commands (movespeed_xy * 60, etc.).
SBPRuntime.prototype._jogFeedrateFor = function (pt) {
    var hasZ = pt && pt.Z !== undefined;
    var hasXY = pt && (pt.X !== undefined || pt.Y !== undefined);
    var rate;
    if (hasZ && !hasXY) {
        rate = this.jogspeed_z || this.movespeed_z;
    } else {
        rate = this.jogspeed_xy || this.movespeed_xy;
    }
    return (rate || 1) * 60;
};

// Tear down an armed ON INPUT watcher: clear the watcher, restore prbin in
// firmware, and clear any leftover probe-cycle flags. Safe to call multiple times.
SBPRuntime.prototype._disarmOnInput = function () {
    if (!this.on_input_watcher) {
        return;
    }
    var inp = this.on_input_watcher.input;
    this.on_input_watcher = null;
    this.probingPending = false;
    this.probingInitialized = false;
    this.probingActive = false;
    this.probingHeld = false;
    if (!this.simulation_mode && this.stream && this.driver) {
        this.emit_gcode('M100.1("{prbin:0}")');
        this.prime();
    }
    log.info("ON INPUT disarmed (was watching input#" + inp + ")");
};

// Set a pending error and end the stream feeding the motion system
// The pending error is picked up by _executeNext and the program is ended as a result.
//   error - The error message
SBPRuntime.prototype._abort = function (error) {
    this._end(error);
};

// End the program
// This restores the state of both the runtime and the driver, and sets the machine state appropriately
//   error - (optional) If the program is ending due to an error, this is it.  Can be string or error object.
SBPRuntime.prototype._end = function (error) {
    // Prevent double-end from overwriting restored state
    if (this._endCalled) {
        log.debug("_end already called, skipping duplicate");
        return;
    }
    this._endCalled = true;
    this.pendingZLift = 0; // a ghost-run lift never outlives its run
    var error_msg;
    if (!error && this.pending_error) {
        error = this.pending_error;
    }

    // CRITICAL: Only exit early if we're being called recursively AND there's already an error
    if (this.pending_error && error && this.pending_error !== error) {
        log.error("Recursive call to _end() detected - already processing: " + this.pending_error);
        log.debug("Exiting _end method on ABORT");
        return;
    }
    
    // Set pending_error NOW (after recursive check)
    if (error && !this.pending_error) {
        this.pending_error = error;
    }

    // Capture final line info on the job before cleanup clears it.
    // Prefer G2's reported line (N-word value, which emit_gcode sets to the
    // top-level SBP pc + 20) — the SBP runtime's pc races ahead of G2 because
    // GCode is queued, so pc+1 can land past the program end while G2 is still
    // executing an earlier statement. Convert pc (0-based) to 1-based source
    // line. Fall back to pc+1 if G2 hasn't reported.
    if (this.machine && this.machine.status.job) {
        var g2line = this.machine.status.line;
        var lineFromG2 = g2line ? g2line - 20 + 1 : null;
        if (lineFromG2 && lineFromG2 >= 1) {
            this.machine.status.job.final_line = lineFromG2;
        } else {
            this.machine.status.job.final_line = this.pc + 1;
        }
        this.machine.status.job.nb_lines = this.machine.status.nb_lines;
    }

    // Normalize the error message
    if (error) {
        if (error instanceof Error) {
            const filePrefix = this.currentFilename ? `[${this.currentFilename}] ` : '';
            if (error.message && error.message.startsWith('@line-')) {
                error_msg = `${filePrefix}${error.message}`;
            } else if (Object.prototype.hasOwnProperty.call(error, "offset")) {
                if (error.column !== undefined) {
                    error_msg = `${filePrefix}@line-${error.offset}(${error.column}): ${error.message}`;
                } else {
                    error_msg = `${filePrefix}@line-${error.offset}: ${error.message}`;
                }
            } else if (Object.prototype.hasOwnProperty.call(error, "message")) {
                error_msg = `${filePrefix}@line-${this.pc + 1}:  ${error.message}`;
            } else {
                error_msg = filePrefix + error;
            }
        } else {
            const filePrefix = this.currentFilename ? `[${this.currentFilename}] ` : '';
            error_msg = filePrefix + error;
        }
    }

    // Fail command message
    if (!error_msg && this.end_message) {
        error_msg = this.end_message;
    }
    
    log.debug("Calling the non-nested (toplevel) end");
    
    if (error) {
        log.error(error);
    }

    // Disarm any active ON INPUT watcher before we tear down the stream/driver
    // so the M100.1 prbin:0 reset still gets sent.
    try {
        this._disarmOnInput();
    } catch (e) {
        log.warn("Error disarming ON INPUT during _end: " + e);
    }

    // Clear runtime state
    this.resetRuntimeState();
    this.init();
    this.currentFilename = null;

    // Handle machine state restoration
    if (this.machine) {
        this.resumeAllowed = false;
        var self = this;
        
        // restoreDriverState is callback-based — use it directly, no Promise needed
        var timeout = setTimeout(function () {
            log.warn("restoreDriverState timed out after 10s");
            self._finishEnd(error_msg);
        }, 10000);
        
        this.machine.restoreDriverState(function (err) {
            clearTimeout(timeout);
            if (err) {
                log.error("Error in restoreDriverState: " + err);
            }
            self._finishEnd(error_msg);
        });
    } else {
        log.warn("No machine available during SBPRuntime._end - likely due to disconnection");
        if (this.stream) {
            this.stream.end();
        }
        this.emit("end", this);
    }
};

// Second half of _end, called after restoreDriverState completes
SBPRuntime.prototype._finishEnd = function (error_msg) {
    this.resumeAllowed = true;

    // End of run — clear input simulation state so the next run starts clean
    // and the dashboard's sim input row hides.
    if (this.simulation_mode) {
        this.simulation_mode = false;
        this.simulated_inputs = {};
        this.sim_probe = null;
        if (this.machine && this.machine.status) {
            this.machine.status.simulation_mode = false;
            this.machine.status.simulated_inputs = {};
        }
    }

    var self = this;

    var doSetState = function () {
        if (self.machine && typeof self.machine.setState === 'function') {
            if (error_msg) {
                self.machine.setState(self, "idle", { error: error_msg });
            } else {
                self.machine.setState(self, "idle");
            }
        } else {
            log.warn("Machine or setState method not available during _end cleanup");
        }
        self.emit("end", self);
    };

    if (this.machine && this.machine.status.job) {
        var job = this.machine.status.job;
        this.machine.status.job = null;
        var done = function (err) {
            if (err) log.error("Error finalizing job: " + err);
            doSetState();
        };
        // If the user quit/cancelled (or the job errored), record it as
        // cancelled/failed — not finished. Otherwise auto-restart logic
        // attached to a clean finish (e.g. repeat mode) would fire on what
        // was effectively an abort.
        if (job.pending_cancel) {
            job.cancel(done);
        } else if (error_msg) {
            job.fail(done);
        } else {
            // finish() returns a Promise — chain it without async
            var finishResult = job.finish();
            if (finishResult && typeof finishResult.then === 'function') {
                finishResult.then(function () { doSetState(); }, done);
            } else {
                doSetState();
            }
        }
    } else {
        doSetState();
    }
};

SBPRuntime.prototype.resetRuntimeState = function () {
    // Clear paused and feedhold states
    //log.info("####=.resetRuntimeState");
    this.paused = false;
    this.feedhold = false;
    this.pending_error = null;
    this.pendingFeedhold = false;
    this.quit_pending = false;
    this.resumeAllowed = true;
    this.ok_to_disconnect = true;
    this._spindleOnWhileRunning = false;
    this._resumeNotifyShown = false;
    this._skExitNotifyShown = false;
    this._notifyAfter = null;
    if (this._pendingNudgeTimer) {
        clearTimeout(this._pendingNudgeTimer);
        this._pendingNudgeTimer = null;
    }
    this._cancelStopConfirm();

    if (this.machine) {
        this.machine.status.inFeedHold = false;
        if (this.machine.driver) {
            this.machine.driver.pause_hold = false;
        }
    }
};

// Execute the specified command
//    command - The command object to execute
//   callback - Called when execution is complete or with error if error
SBPRuntime.prototype._executeCommand = function (command, callback) {
    if (command.cmd in this && typeof this[command.cmd] == "function") {
        // Command is valid and has a registered handler
        
        // Evaluate the command arguments and extract the handler
        let args;
        try {
            args = this._evaluateArguments(command.cmd, command.args);
        } catch (evalError) {
            // Error evaluating arguments (likely undefined variable)
            const errorMsg = `@line-${this.pc + 1}: ${evalError.message}`;
            log.error(`[${this.currentFilename || 'unknown'}] ${errorMsg}`);
            
            this.pc += 1;
            this._abort(new Error(errorMsg));
            return true;
        }
        
        var f = this[command.cmd].bind(this);

        if (f.length > 1) {
            // Stack breakers have the callback passed in, to be called when done.
            try {
                f(
                    args,
                    function commandComplete() {
                        this.pc += 1;
                        callback();
                    }.bind(this)
                );
            } catch (e) {
                log.error("Error in a stack-breaking command");
                var e_more = e + " (in [" + command.cmd + "] Line-" + this.pc + ").";
                log.error(e_more);
                throw e_more;
            }
            return true;
        } else {
            // This is NOT a stack breaker, run immediately, increment PC, call the callback.
            try {
                f(args);
            } catch (e) {
                log.error("Error in a non-stack-breaking command");
                log.error(e);
                throw e;
            }
            this.pc += 1;
            if (callback != undefined) {
                setImmediate(callback);
            }
            return false;
        }
    } else {
        this._unhandledCommand(command);
        this.pc += 1;
        return false;
    }
};

// Run a custom cut (macro).  This function can be called from within another program or to start one.
//     number - The macro number to run
//   callback - Hmm.  Callback is called in simulation (and the macro is simply skipped) but not in for real times
SBPRuntime.prototype.runCustomCut = function (number, callback) {
    if (this.machine) {
        var macro = macros.get(number);
        if (macro) {
            // TODO: Should this just display the macro identifier or name?
            // log.debug("Running macro: " + JSON.stringify(macro));
            this._pushFileStack();
            // Set the current filename to the macro name for better error messages
            this.currentFilename = `C${number} (${macro.name})`;
            this.runFile(macro.filename);
        } else {
            throw new Error("Can't run custom cut (macro) C" + number + ": Macro not found at " + (this.pc + 1));
        }
    } else {
        this.pc += 1;
        callback();
    }
    return true;
};

// Execute the provided command
// Returns true if execution breaks the stack (and calls the callback upon command completion)
// Returns false if execution does not break the stack (and callback is never called)
//   command - A single parsed line of OpenSBP code

SBPRuntime.prototype._execute = function (command, callback) {
    switch (command.type) {
        case "data_send":
            // Evaluate the channel
            var channel = this._eval(command.channel);
            
            // Evaluate all arguments (this will get current system variable values)
            var evaluatedArgs = [];
            if (command.args) {
                evaluatedArgs = command.args.map(function(arg) {
                    return this._eval(arg);
                }.bind(this));
            }
            
            // Emit the data_send event to the machine
            if (this.machine) {
                var message = {
                    channel: channel,
                    data: evaluatedArgs,
                    timestamp: Date.now()
                };
                
                this.machine.emit('data_send', message);
                log.debug('Emitted DATA_SEND: channel=' + channel + ', args=' + JSON.stringify(evaluatedArgs));
            }
            
            // Always increment PC and continue immediately
            // System variables have already been evaluated above
            this.pc += 1;
            if (callback) {
                setImmediate(callback);
            }
            // DATA_SEND does NOT break the stack - evaluation happens inline
            return false;

        case "print":
            // PRINT emits one persistent line to the dashboard output panel.
            // Args are evaluated now (so &vars/system vars resolve) and
            // concatenated SB3-style with no separator -- the author controls
            // spacing via the literal strings. Reuses the data_send bus on a
            // reserved "print" channel, so no extra socket plumbing is needed.
            var printParts = (command.args || []).map(function (arg) {
                var v = this._eval(arg);
                return v === undefined || v === null ? "" : String(v);
            }.bind(this));
            var printLine = printParts.join("");
            if (this.machine) {
                this.machine.emit("data_send", {
                    channel: "print",
                    data: [printLine],
                    timestamp: Date.now(),
                });
                log.debug("PRINT: " + printLine);
            }
            this.pc += 1;
            if (callback) {
                setImmediate(callback);
            }
            return false;

        case "print_clear":
            // CLEARPRINT empties the dashboard output panel via the same bus.
            if (this.machine) {
                this.machine.emit("data_send", {
                    channel: "print_clear",
                    data: [],
                    timestamp: Date.now(),
                });
                log.debug("CLEARPRINT");
            }
            this.pc += 1;
            if (callback) {
                setImmediate(callback);
            }
            return false;

        case "event":
            // ON INPUT(N,1) <stmt>: arm a one-shot rising-edge watcher. While
            // armed, emit_move rewrites every G0/G1 as G38.3 with prbin=N. On
            // trip, motion stops at the trip point (firmware probe path) and
            // <stmt> executes. STAT_STOP handles trip detection.
            //
            // ON INPUT(N,0): disarm whatever watcher is currently armed (SB3
            // convention). Any trailing stmt is ignored. Falling-edge arming
            // (state=0 with a stmt) is not yet supported.
            var sw = command.sw;
            var st = command.state;
            if (st === 0) {
                this._disarmOnInput();
                log.info("ON INPUT(" + sw + ",0) explicit disarm");
                this.pc += 1;
                return false;
            }
            if (st !== 1) {
                this.pc += 1;
                throw new Error(
                    "ON INPUT(" + sw + "," + st + "): state must be 0 (disarm) or 1 (arm). Line: " + (this.pc + 1)
                );
            }
            if (!command.stmt) {
                this.pc += 1;
                throw new Error(
                    "ON INPUT(" + sw + ",1): rising-edge arm requires a trailing statement (e.g. GOTO LABEL). Line: " + (this.pc + 1)
                );
            }
            if (!this.simulation_mode) {
                var inputAction = config.machine.get("di" + sw + "ac");
                if (inputAction === "stop" || inputAction === "faststop" || inputAction === "interlock") {
                    this.pc += 1;
                    throw new Error(
                        "ON INPUT: Input#" + sw + " is assigned to action (" + inputAction +
                        ") and cannot be used as an event trigger. Line: " + (this.pc + 1)
                    );
                }
                // Read from driver.status, not machine.status, which is one status report behind when
                // we are running synchronously from the "stat" (STAT_STOP) handler (see note in commands/probe.js).
                if ((this.driver ? this.driver.status : this.machine.status)["in" + sw]) {
                    this.pc += 1;
                    throw new Error(
                        "ON INPUT: Input#" + sw + " is already active (ON) so cannot arm rising-edge watch. Line: " + (this.pc + 1)
                    );
                }
            } else {
                if (this.simulated_inputs && this.simulated_inputs[sw]) {
                    this.pc += 1;
                    throw new Error(
                        "ON INPUT: Input#" + sw + " is already active (ON) in sim so cannot arm rising-edge watch. Line: " + (this.pc + 1)
                    );
                }
            }
            // A second ON INPUT replaces any prior one. Disarm first (clears
            // state and emits M100.1 prbin:0), then arm the new watcher.
            if (this.on_input_watcher) {
                this._disarmOnInput();
            }
            this.on_input_watcher = {
                input: sw,
                state: st,
                stmt: command.stmt,
                armed_pc: this.pc,
            };
            if (!this.simulation_mode) {
                this.emit_gcode('M100.1("{prbin:' + sw + '}")');
            }
            log.info("ON INPUT(" + sw + "," + st + ") armed; stmt type=" + (command.stmt && command.stmt.type));
            this.pc += 1;
            return false;

        case "cmd":
            // Output-change notification: an SO command whose target output is
            // configured with "Notify for ON/OFF" pauses with a modal.
            // _breaksStack returned true for this command, so the machine is
            // already stopped when we get here.
            //
            // Timing "before" (default): pause BEFORE driving the output. The
            // pc is NOT advanced: after the user resumes, this same command
            // executes again, the latch below skips the pause, and the output
            // changes.
            //
            // Timing "after": three visits to this same pc.
            //   1. drive the output now, keep the pc here (_notifyAfter
            //      "driven"). The revisit breaks the stack, so it waits until
            //      G2 has actually executed the change.
            //   2. show the modal and pause ("shown").
            //   3. after resume: step past the command without running it
            //      again.
            if (command.cmd === "SO") {
                if (this._notifyAfter && this._notifiedPC === this.pc) {
                    if (this._notifyAfter.stage === "driven") {
                        this._notifyAfter.stage = "shown";
                        this._pauseForOutputNotify(this._notifyAfter.message);
                        return true;
                    }
                    // "shown": resumed. The output was driven on visit 1.
                    this._notifyAfter = null;
                    this._notifiedPC = null;
                    this.pc += 1;
                    if (callback != undefined) {
                        setImmediate(callback);
                    }
                    return false;
                }
                this._notifyAfter = null;
                if (this._notifiedPC === this.pc) {
                    this._notifiedPC = null; // resumed — fall through and drive the output
                } else {
                    var notify = this._soNotifyPolicy(command.args);
                    if (notify) {
                        this._notifiedPC = this.pc;
                        if (notify.once) {
                            this._notifiedOnce[notify.key] = true;
                        }
                        if (notify.after) {
                            var soPC = this.pc;
                            // No callback: we schedule the revisit ourselves.
                            if (this._executeCommand(command)) {
                                // Argument error — the run is aborting.
                                this._notifiedPC = null;
                                return true;
                            }
                            this.pc = soPC;
                            this._notifyAfter = { stage: "driven", message: notify.message };
                            this.prime();
                            if (callback != undefined) {
                                setImmediate(callback);
                            }
                            return false;
                        }
                        this._pauseForOutputNotify(notify.message);
                        return true;
                    }
                }
            }
            var broke = this._executeCommand(command, callback);
            if (!broke) {
                if (callback != undefined) {
                    setImmediate(callback);
                }
            }
            return broke;

        // A C# command (custom cut)
        case "custom":
            this.runCustomCut(command.index, callback);
            return true;

        // A line of raw g-code
        case "gcode":
            log.debug("Running raw gcode in opensbp context.");
            log.debug(command.gcode);
            this.emit_gcode(command.gcode);
            this.pc += 1;
            return false;

        case "return":
            if (this.stack.length) {
                this.pc = this.stack.pop();
                // After making goto and gosub non-stackbreaking, this seems no longer needed
                //  setImmediate(callback);
                return true;
            } else {
                throw new Error("Runtime Error: Return with no GOSUB at " + (this.pc + 1));
            }

        case "end":
            //this.pc = this.program.length;
            //setImmediate(callback);

            if (this.isInSubProgram()) {
                // If in a subprogram, exit the subprogram
                this._popFileStack();
                this.pc += 1; // Move to the next instruction in the main program
                this._executeNext();
            } else {
                // If in the main program, end the runtime
                try {
                    this._end();
                } catch (err) {
                    log.error("Error during _end:", err);
                }
            }
            return true;

        case "endall":
            // Terminate the entire runtime
            try {
                this._end();
            } catch (err) {
                log.error("Error during _end:", err);
            }

            return true;

        case "fail":
            this.pc = this.program.length;
            if (command.message) {
                this.end_message = command.message;
                const filePrefix = this.currentFilename ? `[${this.currentFilename}] ` : "";
                const errorMsg = `${filePrefix}@line-${this.pc + 1}: ${this.end_message}`;
                this._abort(new Error(errorMsg));
            } else {
                this._end();
            }
            return true;

        case "goto":
            if (command.label in this.label_index) {
                var pc = this.label_index[command.label];
                log.debug("Hit a GOTO: Going to line " + pc + "(Label: " + command.label + ")");
                this.pc = pc;
                if (typeof callback === "function") {
                    setImmediate(callback);
                } else {
                    log.debug("Callback is not a function in GOTO command");
                }
                return true;
            } else {
                const filePrefix = this.currentFilename ? `[${this.currentFilename}] ` : '';
                throw new Error(
                    `${filePrefix}@line-${this.pc + 1}: ` +
                    `Can't GOTO ${command.label}: Label does not exist in this program.`
                );
            }

        case "gosub":
            if (command.label in this.label_index) {
                this.stack.push(this.pc + 1);
                log.debug("Pushing the current PC onto the stack (" + (this.pc + 1) + ")");
                this.pc = this.label_index[command.label];
                if (typeof callback === "function") {
                    setImmediate(callback);
                } else {
                    log.debug("Callback is not a function in GOSUB command");
                }
                return true;
            } else {
                throw new Error("Runtime Error: Unknown Label '" + command.label + "' at line " + (this.pc + 1));
            }

        case "assign":
            try {
                var value = this._eval(command.expr);
                // _assign may return a Promise (for system variables that need config updates)
                // Handle it without making _execute async
                var assignResult = this._assign(command.var, value);
                
                if (assignResult && typeof assignResult.then === 'function') {
                    // It's a Promise — handle asynchronously
                    assignResult.then(
                        function () {
                            this.pc += 1;
                            if (callback) {
                                callback();
                            }
                        }.bind(this),
                        function (assignError) {
                            var errorMsg = '@line-' + (this.pc + 1) + ': ' + assignError.message;
                            log.error('[' + (this.currentFilename || 'unknown') + '] ' + errorMsg);
                            this.pc += 1;
                            if (!this.pending_error && this.started) {
                                this._abort(new Error(errorMsg));
                            }
                        }.bind(this)
                    );
                } else {
                    // Synchronous assignment (user variables, etc.)
                    this.pc += 1;
                    if (callback) {
                        callback();
                    }
                }
            } catch (assignError) {
                var errorMsg = '@line-' + (this.pc + 1) + ': ' + assignError.message;
                log.error('[' + (this.currentFilename || 'unknown') + '] ' + errorMsg);
                this.pc += 1;
                if (!this.pending_error && this.started) {
                    this._abort(new Error(errorMsg));
                }
                return true;
            }
            return true;

        case "weak_assign":
            if (!this._varExists(command.var)) {
                try {
                    var value = this._eval(command.expr);
                    var weakAssignResult = this._assign(command.var, value);
                    
                    if (weakAssignResult && typeof weakAssignResult.then === 'function') {
                        weakAssignResult.then(
                            function () {
                                this.pc += 1;
                                if (callback) {
                                    callback();
                                }
                            }.bind(this),
                            function (assignError) {
                                var errorMsg = '@line-' + (this.pc + 1) + ': ' + assignError.message;
                                log.error('[' + (this.currentFilename || 'unknown') + '] ' + errorMsg);
                                this.pc += 1;
                                if (!this.pending_error && this.started) {
                                    this._abort(new Error(errorMsg));
                                }
                            }.bind(this)
                        );
                    } else {
                        this.pc += 1;
                        if (callback) {
                            callback();
                        }
                    }
                } catch (assignError) {
                    var errorMsg = '@line-' + (this.pc + 1) + ': ' + assignError.message;
                    log.error('[' + (this.currentFilename || 'unknown') + '] ' + errorMsg);
                    this.pc += 1;
                    if (!this.pending_error && this.started) {
                        this._abort(new Error(errorMsg));
                    }
                    return true;
                }
            } else {
                this.pc += 1;
                setImmediate(callback);
            }
            return true;

        case "cond":
            try {
                if (this._eval(command.cmp)) {
                    // Conditional is true - execute the statement
                    if (command.stmt && command.stmt.type === "return") {
                        var result = this._execute(command.stmt, callback);
                        if (result === true) {
                            setImmediate(callback);
                            return result;
                        }
                    } else {
                        return this._execute(command.stmt, callback);
                    }
                } else {
                    this.pc += 1;
                    setImmediate(callback);
                    return true;
                }
            } catch (evalError) {
                var errorMsg = '@line-' + (this.pc + 1) + ': ' + evalError.message;
                log.error('[' + (this.currentFilename || 'unknown') + '] ' + errorMsg);
                this.pc += 1;
                this._abort(new Error(errorMsg));
                return true;
            }
            break;

        case "comment":
            var comment = command.comment.join("").trim();
            if (comment != "") {
                //this.emit_gcode('( ' + comment + ' )') // TODO allow for comments in gcode
            }
            this.pc += 1;
            return false;

        case "label":
        case undefined:
            this.pc += 1;
            return false;

        case "dialog":
        case "pause":
            try {
                var arg = command.expr ? this._eval(command.expr) : null;
            } catch (evalError) {
                const errorMsg = `@line-${this.pc + 1}: ${evalError.message}`;
                log.error(`[${this.currentFilename || 'unknown'}] ${errorMsg}`);
                
                this.pc += 1;
                this._abort(new Error(errorMsg));
                return true;
            }
            
            this.pc += 1;
            
            var input_var = command.var;
            var params = command.params || {};

            if (!this.machine) {
                setImmediate(callback);
                return true;
            }

            var message = arg;
            if (u.isANumber(arg)) {
                message = "Paused for " + arg + " seconds.";
            }

            // Normalize the parameter structure
            let normalizedParams = {};
            if (params) {
                Object.keys(params).forEach((key) => {
                    try {
                        const paramValue = params[key];
                        if (typeof paramValue === 'object' && (paramValue.type === 'user_variable' || 
                            paramValue.type === 'persistent_variable' || paramValue.type === 'system_variable')) {
                            normalizedParams[key.toLowerCase()] = this._eval(paramValue);
                        } else {
                            normalizedParams[key.toLowerCase()] = paramValue;
                        }
                    } catch (evalError) {
                        log.debug(`[PAUSE/DIALOG PARAM DEBUG] Error in param ${key}: ${evalError.message}`);
                        
                        const errorMsg = `@line-${this.pc}: Error evaluating ${key} parameter: ${evalError.message}`;
                        log.error(`[${this.currentFilename || 'unknown'}] ${errorMsg}`);
                        
                        const error = new Error(errorMsg);
                        log.debug(`[PAUSE/DIALOG PARAM DEBUG] Created param error: ${error.message}`);
                        
                        this._abort(error);
                        return true;
                    }
                });
            }

            var modalParams = {
                message: null,
                input: {
                    name: null,
                    type: null,
                },
                okText: null,
                cancelText: null,
            };

            if (u.isANumber(arg)) {
                normalizedParams.timer = arg;
            }
            if (normalizedParams.message) {
                message = normalizedParams.message;
            }
            modalParams.message = message;

            // Ensure a bare PAUSE always has a message so the client displays the modal
            // If there's a preceding comment LINE, use it as the message
            if (!modalParams.message && modalParams.message !== 0) {
                // Check the previous program line (pc was already incremented, so pc-2 is the line before PAUSE)
                var prevLineIndex = this.pc - 2;
                var prevLine = prevLineIndex >= 0 ? this.program[prevLineIndex] : null;
                if (prevLine && prevLine.type === "comment" && prevLine.comment && prevLine.comment.length > 0) {
                    // Use the preceding comment line as the pause message
                    // Strip leading comment markers like "'" or ">"
                    var commentText = prevLine.comment.join(" ").trim();
                    commentText = commentText.replace(/^['>]\s*/, "");
                    if (commentText) {
                        modalParams.message = commentText;
                    } else {
                        modalParams.message = "Paused";
                    }
                } else {
                    modalParams.message = "Paused";
                }
            }

            if (input_var) {
                modalParams.input.name = input_var;
            } else if (normalizedParams.input) {
                if (normalizedParams.input[0] == "&") {
                    normalizedParams.type = "user_variable";
                    normalizedParams.input = normalizedParams.input.substring(1);
                } else if (normalizedParams.input[0] == "$") {
                    normalizedParams.type = "persistent_variable";
                    normalizedParams.input = normalizedParams.input.substring(1);
                } else {
                    const errorMsg = `@line-${this.pc}: Invalid variable name: ${normalizedParams.input}`;
                    log.error(`[${this.currentFilename || 'unknown'}] ${errorMsg}`);
                    
                    const error = new Error(errorMsg);
                    error.offset = this.pc;
                    
                    this._abort(error);
                    return true;
                }
                modalParams.input.type = normalizedParams.type;
                modalParams.input.name = normalizedParams.input;
            }

            modalParams.title = normalizedParams.title || null;
            modalParams.detail = normalizedParams.detail || null;
            modalParams.okText = normalizedParams.oktext || null;
            if (normalizedParams.okfunc != null) {
                modalParams.okFunc = normalizedParams.okfunc;
            }
            modalParams.cancelText = normalizedParams.canceltext || null;
            if (normalizedParams.cancelfunc != null) {
                modalParams.cancelFunc = normalizedParams.cancelfunc;
            }
            modalParams.noButton = normalizedParams.nobutton || false;

            if (normalizedParams.timer) {
                modalParams.timer = normalizedParams.timer;
            }

            modalParams = u.packageModalParams(modalParams);
            this.paused = true;

            this.machine.driver.pause_hold = true;
            this.machine.setState(this, "paused", modalParams);
            return true;

        // NOTE: `case "event"` is handled earlier in this switch (see ON INPUT
        // re-enablement). The duplicate that lived here was unreachable dead code.

        default:
            this.pc += 1;
            throw new Error("Unknown command: " + JSON.stringify(command));
    }
};

// Returns the variable store backing user (&) and system ($) variable reads
// and writes. Normally this is the process-global config.opensbp._cache, shared
// by every SBPRuntime. During a simulation it's an isolated per-instance copy
// (see _enterIsolatedVars) so the sim never mutates the variables a live job is
// reading — e.g. the soft-limit bounds pre-check expanding &tool out from under
// a running toolchange.
SBPRuntime.prototype._varStore = function () {
    return this._isolatedVars || config.opensbp._cache;
};

// Begin variable isolation: snapshot the current global variable store into a
// per-instance copy so the sim sees real starting values ($toolsUU, $ATC.*, etc.)
// but every assignment it makes stays local and is discarded at _exitIsolatedVars.
SBPRuntime.prototype._enterIsolatedVars = function () {
    var cache = config.opensbp._cache || {};
    function deepCopy(o) {
        try {
            return JSON.parse(JSON.stringify(o || {}));
        } catch (e) {
            return Object.assign({}, o);
        }
    }
    this._isolatedVars = {
        tempVariables: deepCopy(cache.tempVariables),
        variables: deepCopy(cache.variables),
    };
};

// End variable isolation: subsequent reads/writes go back to the global store.
SBPRuntime.prototype._exitIsolatedVars = function () {
    this._isolatedVars = null;
};

// Return true if the provided variable exists in the current program context
// &Tool is a weird case.  (literally) - it will be accepted as defined no matter what it's case
// &Tool == &TOOL == &TOoL
//   identifier - The identifier to check
SBPRuntime.prototype._varExists = function (identifier) {
    if (identifier.type == "user_variable" || identifier.type == "persistent_variable") {
        const variableName = identifier.name.toUpperCase();
        const accessPath = identifier.access || [];
        let variables;

        if (identifier.type == "user_variable") {
            variables = this._varStore()["tempVariables"];
        } else {
            variables = this._varStore()["variables"];
        }

        if (!(variableName in variables)) {
            return false;
        }

        // Check if this is a UU variable with unit placeholder
        const hasUnitPlaceholder = accessPath.some(part => part.type === "unit_placeholder");
        
        if (hasUnitPlaceholder) {
            // For UU variables with placeholder, we need to check the FULL path
            // by checking both [0] and [1] versions of the path
            let value = variables[variableName];
            
            // Build the paths for both units
            const pathBefore = [];
            const pathAfter = [];
            let foundPlaceholder = false;
            
            for (let part of accessPath) {
                if (part.type === "unit_placeholder") {
                    foundPlaceholder = true;
                    continue;
                }
                
                if (foundPlaceholder) {
                    pathAfter.push(part);
                } else {
                    pathBefore.push(part);
                }
            }
            
            // Navigate to the point before the placeholder
            for (let part of pathBefore) {
                let key;
                if (part.type === "index") {
                    key = this._eval(part.value);
                } else if (part.type === "property") {
                    key = part.name;
                }
                
                if (value && key in value) {
                    value = value[key];
                } else {
                    return false;
                }
            }
            
            // Check if both [0] and [1] exist at the placeholder level
            if (!(value && (0 in value) && (1 in value))) {
                return false;
            }
            
            // If there are properties after the placeholder, check both unit versions
            if (pathAfter.length > 0) {
                let value0 = value[0];
                let value1 = value[1];
                
                for (let part of pathAfter) {
                    let key;
                    if (part.type === "index") {
                        key = this._eval(part.value);
                    } else if (part.type === "property") {
                        key = part.name;
                    }
                    
                    // Both unit versions must have the full path
                    if (value0 && key in value0) {
                        value0 = value0[key];
                    } else {
                        return false;
                    }
                    
                    if (value1 && key in value1) {
                        value1 = value1[key];
                    } else {
                        return false;
                    }
                }
                
                // Both final values must be defined
                return value0 !== undefined && value1 !== undefined;
            }
            
            // No properties after placeholder - just check dual structure exists
            return true;
        }

        // Normal variable existence check (non-UU or no placeholder)
        let value = variables[variableName];
        for (let part of accessPath) {
            let key;
            if (part.type === "index") {
                key = this._eval(part.value);
            } else if (part.type === "property") {
                key = part.name;
            }
            if (value && key in value) {
                value = value[key];
            } else {
                return false;
            }
        }
        return value !== undefined;
    }
    return false;
};

// Helper function to round numeric values to specified decimal places based on configuration
SBPRuntime.prototype._roundNumeric = function(value) {
    const decimals = config.opensbp.get('variable_precision') || 5;
    // Handle null/undefined
    if (value === null || value === undefined) {
        return value;
    }
    
    // If it's a string or boolean, return as-is
    if (typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    
    // If it's an object or array, recursively round nested values
    if (typeof value === 'object') {
        if (Array.isArray(value)) {
            return value.map(item => this._roundNumeric(item, decimals));
        } else {
            const rounded = {};
            for (const key in value) {
                if (Object.prototype.hasOwnProperty.call(value, key)) {
                    rounded[key] = this._roundNumeric(value[key], decimals);
                }
            }
            return rounded;
        }
    }
    
    // Try to convert to number
    const num = Number(value);
    
    // If not a valid number, return original
    if (isNaN(num)) {
        return value;
    }
    
    // If it's an integer (no decimal part), return as-is
    if (Number.isInteger(num)) {
        return num;
    }
    
    // Round to specified decimal places
    const multiplier = Math.pow(10, decimals);
    return Math.round(num * multiplier) / multiplier;
};

// Assign a variable to a value
//   identifier - The variable to assign
//        value - The new value
// Supports Universal Unit variables (ending with 'UU')
SBPRuntime.prototype._assign = function (identifier, value) {
    try{
        // Don't process assignments if we're already in an error state OR ending
        if (this.pending_error || !this.started) {
            log.debug("Skipping assignment - runtime in error state or not started");
            return;
        }
        
        value = this._roundNumeric(value);
        
        let variableName;
        if (identifier.name) {
            variableName = identifier.name.toUpperCase();
        } else if (identifier.expr) {
            variableName = this._eval(identifier.expr).toUpperCase();
        } else {
            throw new Error("Invalid identifier: missing 'name' and 'expr'");
        }

        let accessPath = identifier.access || [];
        
        // Check if this is a Universal Unit variable (ends with "UU")
        const isUniversalUnit = variableName.endsWith('UU');
        
        // Check for unit placeholder in access path
        const hasUnitPlaceholder = accessPath.some(part => part.type === "unit_placeholder");
        
        // Validation: UU variables MUST use placeholder, non-UU variables MUST NOT
        if (isUniversalUnit && !hasUnitPlaceholder) {
            const errorMsg = `UU variable ${identifier.type === "user_variable" ? "&" : "$"}${variableName} requires [] placeholder (or [in]/[mm] for explicit units).`;
            log.error(errorMsg);
            throw new Error(errorMsg);
        }

        if (!isUniversalUnit && hasUnitPlaceholder) {
            const errorMsg = `[] placeholder requires UU suffix. Variable ${identifier.type === "user_variable" ? "&" : "$"}${variableName} must end with "UU"`;
            log.error(errorMsg);
            throw new Error(errorMsg);
        }    

        if (hasUnitPlaceholder) {
            // Handle Universal Unit assignment with explicit placeholder
            // Check if any placeholder has an explicit unit override
            const placeholderPart = accessPath.find(part => part.type === "unit_placeholder");
            
            let assignmentUnit;
            if (placeholderPart && placeholderPart.explicit_unit) {
                // Explicit unit specified: [in] or [mm]
                var explicitUnit = u.unitType(placeholderPart.explicit_unit); // normalizes to "in" or "mm"
                assignmentUnit = (explicitUnit === "in") ? 0 : 1;
            } else {
                // No explicit unit — use current system units (0 = inches, 1 = mm)
                assignmentUnit = this.evaluateSystemVariable({type: "system_variable", expr: 25});
            }
            
            // Calculate both unit values
            let inchValue, mmValue;
            if (assignmentUnit === 0) {
                // Value provided is in inches
                inchValue = value;
                mmValue = value * 25.4;
            } else {
                // Value provided is in mm
                mmValue = value;
                inchValue = value / 25.4;
            }

            // Determine which variable collection to use
            let variables;
            if (identifier.type === "user_variable") {
                variables = this._varStore()["tempVariables"];
            } else {
                variables = this._varStore()["variables"];
            }
            
            // Ensure base variable exists
            if (!(variableName in variables)) {
                variables[variableName] = {};
            }
            
            // Create paths for both units by replacing placeholder with actual indices
            const inchPath = accessPath.map(part => 
                part.type === "unit_placeholder" ? { type: "index", value: 0 } : part
            );
            const mmPath = accessPath.map(part => 
                part.type === "unit_placeholder" ? { type: "index", value: 1 } : part
            );
            
            // Evaluate any expressions in the access paths
            const evalInchPath = this._evaluateAccessPath(inchPath);
            const evalMmPath = this._evaluateAccessPath(mmPath);
            
            // Set both unit values using the existing nested value setter
            this._setNestedValue(variables[variableName], evalInchPath, inchValue);
            this._setNestedValue(variables[variableName], evalMmPath, mmValue);
            
        } else {
            // Normal variable assignment (existing code)
            accessPath = this._evaluateAccessPath(accessPath);
            
            let variables;
            if (identifier.type === "user_variable") {
                variables = this._varStore()["tempVariables"];
            } else {
                variables = this._varStore()["variables"];
            }
            
            if (!(variableName in variables)) {
                variables[variableName] = {};
            }
            
            if (accessPath.length === 0) {
                variables[variableName] = value;
            } else {
                this._setNestedValue(variables[variableName], accessPath, value);
            }
        }
    } catch (err) {
        log.error(`Error in _assign: ${ err.message}`);
        throw err; // Re-throw to be caught by caller
    }
};

SBPRuntime.prototype._evaluateAccessPath = function (access) {
    return access.map((part) => {
        if (part.type === "index") {
            const key = this._eval(part.value);
            return { type: part.type, value: key };
        } else if (part.type === "property") {
            return { type: part.type, value: part.name };
        } else {
            throw new Error("Unknown access part type: " + part.type);
        }
    });
};

SBPRuntime.prototype._setNestedValue = function (obj, accessPath, value) {
    let current = obj;
    for (let i = 0; i < accessPath.length - 1; i++) {
        const part = accessPath[i];
        const key = part.value;
        if (!(key in current)) {
            current[key] = {};
        }
        current = current[key];
    }
    const lastPart = accessPath[accessPath.length - 1];
    const lastKey = lastPart.value;
    current[lastKey] = value;
};

// Return the actual value of an expression.
// This function is for evaluating the leaves of the expression trees, which are either
// variables or constant numeric/string values.
//   expr - String that represents the leaf of an expression tree
SBPRuntime.prototype._eval_value = function (expr) {
    // log.debug("**-> Evaluating value: " + expr);
    if (typeof expr === "object" && (expr.type === "user_variable" || expr.type === "persistent_variable")) {
        return this._getVariableValue(expr);
    }
    if (typeof expr === "object" && expr.type === "system_variable") {
        return this.evaluateSystemVariable(expr);
    }
    if (typeof expr === "object" && expr.type === "func") {
        return this._evalFunction(expr);
    }
    if (typeof expr === "object" && expr.type === "const") {
        return this._evalConstant(expr);
    }
    var n = Number(String(expr));
    if (!isNaN(n)) {
        return n;
    }
    // If expr is a string that matches a command, return it as is
    if (typeof expr === "string" && this[expr]) {
        return expr;
    }
    return expr;
};

SBPRuntime.prototype._evalConstant = function (expr) {
    switch (expr.name) {
        case "PI": return Math.PI;
        default:
            throw new Error("Unknown constant: " + expr.name);
    }
};

// Built-in math functions for user expressions. Trig functions take and return
// degrees (matches angle convention elsewhere in OpenSBP, e.g. CG/CP).
SBPRuntime.prototype._evalFunction = function (expr) {
    var self = this;
    var args = expr.args.map(function (a) { return self._eval(a); });
    var name = expr.name;
    var DEG = Math.PI / 180;
    var requireArgs = function (min, max) {
        if (args.length < min || (max !== undefined && args.length > max)) {
            var range = (max === undefined || min === max) ? min : (min + "-" + max);
            throw new Error(name + "() expects " + range + " argument(s), got " + args.length);
        }
    };
    switch (name) {
        // basic numeric
        case "ABS":    requireArgs(1, 1); return Math.abs(args[0]);
        case "SQRT":   requireArgs(1, 1); return Math.sqrt(args[0]);
        case "POW":    requireArgs(2, 2); return Math.pow(args[0], args[1]);
        case "MIN":    requireArgs(1);    return Math.min.apply(null, args);
        case "MAX":    requireArgs(1);    return Math.max.apply(null, args);
        case "MOD":    requireArgs(2, 2); return args[0] % args[1];
        case "SIGN":   requireArgs(1, 1); return Math.sign(args[0]);
        // rounding
        case "ROUND":
            requireArgs(1, 2);
            if (args.length === 1) return Math.round(args[0]);
            var m = Math.pow(10, args[1]);
            return Math.round(args[0] * m) / m;
        case "FLOOR":  requireArgs(1, 1); return Math.floor(args[0]);
        case "CEIL":   requireArgs(1, 1); return Math.ceil(args[0]);
        case "TRUNC":  requireArgs(1, 1); return Math.trunc(args[0]);
        // trig (degrees in / degrees out)
        case "SIN":    requireArgs(1, 1); return Math.sin(args[0] * DEG);
        case "COS":    requireArgs(1, 1); return Math.cos(args[0] * DEG);
        case "TAN":    requireArgs(1, 1); return Math.tan(args[0] * DEG);
        case "ASIN":   requireArgs(1, 1); return Math.asin(args[0]) / DEG;
        case "ACOS":   requireArgs(1, 1); return Math.acos(args[0]) / DEG;
        case "ATAN":   requireArgs(1, 1); return Math.atan(args[0]) / DEG;
        case "ATAN2":  requireArgs(2, 2); return Math.atan2(args[0], args[1]) / DEG;
        // exp / log / random
        case "EXP":    requireArgs(1, 1); return Math.exp(args[0]);
        case "LN":     requireArgs(1, 1); return Math.log(args[0]);
        case "LOG10":  requireArgs(1, 1); return Math.log10(args[0]);
        case "RANDOM":
            if (args.length === 0) return Math.random();
            if (args.length === 1) return Math.random() * args[0];
            if (args.length === 2) return args[0] + Math.random() * (args[1] - args[0]);
            throw new Error("RANDOM() expects 0-2 arguments, got " + args.length);
        default:
            throw new Error("Unknown function: " + name + "()");
    }
};

SBPRuntime.prototype._getVariableValue = function (identifier) {
    const variableName = identifier.name.toUpperCase();
    const accessPath = identifier.access || [];
    let variables;

    if (identifier.type === "user_variable") {
        variables = this._varStore()["tempVariables"];
    } else {
        variables = this._varStore()["variables"];
    }

    if (!(variableName in variables)) {
        throw new Error(`Variable ${identifier.type === "user_variable" ? "&" : "$"}${variableName} is not defined.`);
    }

    let value = variables[variableName];
    value = this._navigateAccessPath(value, accessPath);
    return value;
};

SBPRuntime.prototype._navigateAccessPath = function (value, accessPath) {
    for (let part of accessPath) {
        let key;
        if (part.type === "index") {
            key = this._eval(part.value);
        } else if (part.type === "property") {
            key = part.name;
        }
        if (value && key in value) {
            value = value[key];
        } else {
            throw new Error(`Property or index '${key}' not found.`);
        }
    }
    return value;
};

// Evaluate an expression.  Return the result.
// TODO - Make this robust to undefined user variables
//   expr - The expression to evaluate.  This is a *parsed* expression object
SBPRuntime.prototype._eval = function (expr) {
    // log.debug("Evaluating expression: " + JSON.stringify(expr));
    if (expr === undefined) {
        return undefined;
    }

    if (expr.op === undefined) {
        // Expression is unary - no operation.  Just evaluate the value.
        return this._eval_value(expr);
    } else {
        // Do the operation specified in the expression object (recursively evaluating subexpressions)
        switch (expr.op) {
            case "+":
                return this._eval(expr.left) + this._eval(expr.right);
            case "-":
                return this._eval(expr.left) - this._eval(expr.right);
            case "*":
                return this._eval(expr.left) * this._eval(expr.right);
            case "/":
                return this._eval(expr.left) / this._eval(expr.right);
            case "MOD":
                return this._eval(expr.left) % this._eval(expr.right);
            case ">":
                return this._eval(expr.left) > this._eval(expr.right);
            case "<":
                return this._eval(expr.left) < this._eval(expr.right);
            case ">=":
                return this._eval(expr.left) >= this._eval(expr.right);
            case "<=":
                return this._eval(expr.left) <= this._eval(expr.right);
            case "==":
            case "=":
                return this._eval(expr.left) == this._eval(expr.right);
            case "<>":
            case "!=":
                return this._eval(expr.left) != this._eval(expr.right);

            default:
                throw "Unhandled operation: " + expr.op;
        }
    }
};

// Initialize the runtime (set its internal state variables to their startup states)
SBPRuntime.prototype.init = function () {
    this.pc = 0;
    this.coordinateSystem = "G55";
    this._simCoordinates = null; // SC during a simulation (see commands/setting.js)
    this.start_of_the_chunk = 0;
    this.stack = [];
    this.label_index = {};
    this.current_chunk = [];
    this.started = false;
    this.sysvar_evaluated = false;
    this.output = []; // Used in simulation mode only ??meaning??
    this.quit_pending = false; // this seems important for clean exit after quits
    this.end_message = null;
    this.paused = false;
    this.feedhold = false;
    this.units = config.machine.get("units");
    this.pending_error = null;
    this.pendingFeedhold = false;

    // Reset input-simulation state on each program start. simulation_mode itself
    // is preserved — it's set by the caller before runFile()/executeCode().
    this.simulated_inputs = {};
    this.sim_probe = null;
    this.on_input_watcher = null;

    if (this.transforms != null && this.transforms.level.apply === true) {
        this.leveler = new Leveler(this.transforms.level.ptDataFile);
    }
};

// Set the preferred units to the units provided.
// This function is called externally when the user changes the canonical system units.
//      units - The new unit system
//   callback - Called when the unit change has been made
SBPRuntime.prototype.setPreferredUnits = function (units, callback) {
    log.info("SBP runtime is setting the preferred units to " + units);
    this._loadConfig();
    this._setUnits(units);
    this._saveConfig(callback);
};

// Convert, Update, and Set parameters to the new current units
// (Converts internal state to the specified unit system; which is saved to disc)
SBPRuntime.prototype._setUnits = function (units) {
    log.debug("_setUnits called: units=" + units + " this.units=" + this.units);
    if (units === this.units) {
        log.debug("_setUnits: EARLY RETURN - units match, no conversion");
        return;
    }
    log.debug("_setUnits: proceeding with conversion from " + this.units + " to " + units);

    // UNIT Primary Value is machine.units (e.g. config.machine.get("units")); though internal state is represented in multiple objects for convenience
    this.units = config.machine.get("last_units"); // current preferred units from last update
    units = u.unitType(units); // new version of unitType

    if (units === this.units) {
        return;
    }

    // Handle the update to new units and their display; using OpenSBP runtime for convenience, even if user may not use OpenSBP
    var convert = units === "in" ? u.mm2in : u.in2mm;
    var convertR = units === "in" ? u.mm2inR : u.in2mmR; // Round to keep display of speeds clean
    this.movespeed_xy = convertR(this.movespeed_xy);
    this.movespeed_y = this.movespeed_xy;
    this.movespeed_z = convertR(this.movespeed_z);
    this.jogspeed_xy = convertR(this.jogspeed_xy);
    this.jogspeed_y = this.jogspeed_xy; // already converted; Y follows XY
    this.jogspeed_z = convertR(this.jogspeed_z);
    this.maxjerk_xy = convertR(this.maxjerk_xy);
    this.maxjerk_y = this.maxjerk_xy; // already converted; Y follows XY
    this.maxjerk_z = convertR(this.maxjerk_z);
    this.safeZpullUp = convertR(this.safeZpullUp);
    this.cmd_posx = convert(this.cmd_posx);
    this.cmd_posy = convert(this.cmd_posy);
    this.cmd_posz = convert(this.cmd_posz);
    // Only convert A, B, and C if they are in use as linear axes (#2)
    if (this.axis_a === 2) {
        this.movespeed_a = convertR(this.movespeed_a);
        this.jogspeed_a = convertR(this.jogspeed_a);
        this.maxjerk_a = convertR(this.maxjerk_a);
        this.cmd_posa = convert(this.cmd_posa);
        this.safeApullUp = convertR(this.safeApullUp);
    }
    if (this.axis_b === 2) {
        this.movespeed_b = convertR(this.movespeed_b);
        this.jogspeed_b = convertR(this.jogspeed_b);
        this.maxjerk_b = convertR(this.maxjerk_b);
        this.cmd_posb = convert(this.cmd_posb);
    }
    if (this.axis_c === 2) {
        this.movespeed_c = convertR(this.movespeed_c);
        this.jogspeed_c = convertR(this.jogspeed_c);
        this.maxjerk_c = convertR(this.maxjerk_c);
        this.cmd_posc = convert(this.cmd_posc);
    }
    this.units = units; // object representation of the current units
    config.machine.set("units", units); // Primary Storage of the current units in machine
    // See G2.js for call to update units display values
    config.machine.set("last_units", units);
};

// Compile an index of all the labels in the program
// this.label_index will map labels to line numbers
// An error is thrown on duplicate labels
SBPRuntime.prototype._analyzeLabels = function () {
    this.label_index = {};
    for (var i = 0; i < this.program.length; i++) {
        var line = this.program[i];
        if (line && line.type) {
            switch (line.type) {
                case "label":
                    if (line.value in this.label_index) {
                        const firstLine = this.label_index[line.value] + 1;
                        const duplicateLine = i + 1;
                        this._dumpDuplicateLabelDiagnostics(line.value, this.label_index[line.value], i);
                        throw new Error(`@line-${firstLine} and @line-${duplicateLine}: Duplicate labels "${line.value}"`);
                    }
                    this.label_index[line.value] = i;
                    break;
            }
        }
    }
};

// Diagnostic dump fired only when _analyzeLabels detects a duplicate.
// Logs runtime context, file_stack, every label in this.program, and the entries
// surrounding both occurrences — enough to reconstruct what this.program actually
// contains when the duplicate fires.
SBPRuntime.prototype._dumpDuplicateLabelDiagnostics = function (label, firstIdx, secondIdx) {
    try {
        var entryBrief = function (entry) {
            if (!entry) return "<null>";
            var t = entry.type || "?";
            if (t === "label") return "label:" + entry.value;
            if (t === "goto" || t === "gosub") return t + ":" + entry.label;
            if (t === "custom") return "custom:CN" + entry.index;
            if (t === "cmd") return "cmd:" + entry.cmd + (entry.args && entry.args.length ? "(" + entry.args.length + ")" : "");
            if (t === "gcode") return "gcode:" + (entry.gcode || "").slice(0, 30);
            return t;
        };
        log.error("=== DUPLICATE LABEL DIAGNOSTICS ===");
        log.error("label='" + label + "'  firstIdx=" + firstIdx + "  secondIdx=" + secondIdx +
                  "  gap=" + (secondIdx - firstIdx));
        log.error("currentFilename=" + this.currentFilename);
        log.error("program.length=" + this.program.length);
        log.error("file_stack depth=" + this.file_stack.length);
        for (var f = 0; f < this.file_stack.length; f++) {
            var fr = this.file_stack[f];
            log.error("  frame[" + f + "] filename=" + fr.filename +
                      "  program.length=" + (fr.program ? fr.program.length : "<none>"));
        }
        var allLabels = [];
        for (var j = 0; j < this.program.length; j++) {
            var e = this.program[j];
            if (e && e.type === "label") allLabels.push(j + ":" + e.value);
        }
        log.error("all labels in this.program (" + allLabels.length + "): " + allLabels.join(", "));
        var dumpRange = function (centerIdx, label) {
            var lo = Math.max(0, centerIdx - 8);
            var hi = Math.min(this.program.length, centerIdx + 9);
            log.error("--- entries around " + label + " (idx " + centerIdx + ") ---");
            for (var k = lo; k < hi; k++) {
                var marker = k === centerIdx ? " >>> " : "     ";
                log.error(marker + k + "  " + entryBrief(this.program[k]));
            }
        }.bind(this);
        dumpRange(firstIdx, "first");
        dumpRange(secondIdx, "second");
        log.error("=== END DUPLICATE LABEL DIAGNOSTICS ===");
    } catch (dumpErr) {
        log.error("Failed to dump duplicate-label diagnostics: " + dumpErr);
    }
};

// Check all the GOTOS/GOSUBS in the program and make sure their labels exist
// Throw an error for undefined labels.
// TODO: Adress Macro Line Numbering issue
SBPRuntime.prototype._analyzeGOTOs = function () {
    for (var i = 0; i < this.program.length; i++) {
        var line = this.program[i];
        if (line) {
            switch (line.type) {
                case "cond":
                    if (line.stmt.type != "goto" && line.stmt.type != "gosub") {
                        break;
                    }
                    line = line.stmt;
                // No break: fall through in case of this being a label call
                case "goto":
                case "gosub":
                    if (line.label in this.label_index) {
                        // pass
                    } else {
                        const filePrefix = this.currentFilename ? `[${this.currentFilename}] ` : '';
                        throw new Error(
                            `${filePrefix}@line-${i + 1}: Undefined label ${line.label}`
                        );
                    }
                    break;
                default:
                    //pass
                    break;
            }
        }
    }
};

// Return the value of the provided system variable.
//   v - System variable as a string, eg: "%(1)"
// The list of system variables is runtime/opensbp/sysvars.json (served to the apps at
// /opensbp/sysvars). For each number it gives:
//   runtime - the field of this runtime that holds the value in use during a run (speeds, jerks,
//             ...: loaded from config when the run starts, then changed by commands such as VS, VR)
//   config  - where the stored value lives in the config tree ("opensbp.xy_maxjerk")
//   status  - where the value is in the tool's status ("posx", "spindle.vfdDesgFreq")
//   code    - worked out in the switch below
//   units   - "linear": a length, speed or jerk kept in the current units (in or mm);
//             "axis_a" (_b, _c): the same, but only when that axis is set up as a linear axis
// A variable with "runtime" or "config" is evaluated from the list. One with "status" is read
// from the machine's status unless the switch below has its own case for it (positions and
// inputs do, for timing and simulation reasons).
// CURRENTLY a work in progress ...
SBPRuntime.prototype.evaluateSystemVariable = function (v) {
    if (v === undefined) {
        return undefined;
    }

    if (v.type != "system_variable") {
        return;
    }

    // Handle new dot notation config path format (e.g., %machine.envelope.xmax)
    if (v.configPath) {
        var configName = v.configPath[0].toLowerCase();
        var configObj = null;

        // Map config names to config objects
        switch (configName) {
            case 'machine':
                configObj = config.machine;
                break;
            case 'driver':
            case 'g2':
                configObj = config.driver;
                break;
            case 'opensbp':
                configObj = config.opensbp;
                break;
            case 'engine':
                configObj = config.engine;
                break;
            case 'instance':
                configObj = config.instance;
                break;
            default:
                throw new Error(`Unknown config object: ${configName}`);
        }

        // Navigate the property path
        var value = configObj._cache; // Start with the full cache
        for (var i = 1; i < v.configPath.length; i++) {
            var prop = v.configPath[i].toLowerCase();
            if (value && typeof value === 'object' && prop in value) {
                value = value[prop];
            } else {
                throw new Error(`Property ${v.configPath.slice(0, i + 1).join('.')} not found in config`);
            }
        }
        return value;
    }

    // SYSTEM VARIABLES ASSIGNMENT LIST
    // Handle traditional numeric system variables (e.g., %(71))
    var n = this._eval(v.expr);
    var def = sysvars[n];
    // An entry marked "code" is worked out in the switch below, even if it also names a config
    // value (which is then only there to tell the Fill-In sheet where the current value is).
    if (def && !def.code && (def.runtime || def.config)) {
        if (def.runtime && this[def.runtime] !== undefined) {
            return this[def.runtime];
        }
        var path = def.config.split(".");
        var stored = config[path[0]].get(path[1]);
        for (var j = 2; j < path.length; j++) {
            stored = stored === undefined || stored === null ? undefined : stored[path[j]];
        }
        // On/off settings are 1/0 in OpenSBP, however they are stored
        if (typeof stored === "boolean") {
            return stored ? 1 : 0;
        }
        return stored;
    }
    switch (n) {
        case 1: // X Location
            return this.driver.status.posx;

        case 2: // Y Location
            return this.machine.status.posy;

        case 3: // Z Location
            return this.driver.status.posz;

        case 4: // A Location
            return this.machine.status.posa;

        case 5: // B Location
            return this.machine.status.posb;

        case 6: // C Location
            return this.driver.status.posc;

        case 25:
            var units = config.machine.get("units");
            if (units === "in") {
                return 0;
            } else if (units === "mm") {
                return 1;
            } else {
                return -1;
            }

        case 46: // Limit switches on/off: as set by VN in this run, else the stored setting
            return (this.limits_on !== undefined ? this.limits_on : config.machine.get("limits_on")) ? 1 : 0;

        case 48: // Software limit checking on/off: as set by SF in this run, else the stored setting
            return (this.softlimits_on !== undefined ? this.softlimits_on : config.machine.get("softlimits_on"))
                ? 1
                : 0;

        case 51: // Note that these all fall through to the last
        case 52:
        case 53:
        case 54:
        case 55:
        case 56:
        case 57:
        case 58:
        case 59:
        case 60:
        case 61:
        case 62: 
        case 63:
        case 64:
        case 65:
        case 66:
        case 67:
        case 68: // End of current inputs at #18
        case 69:
        case 70: 
            if (this.simulation_mode) {
                return this.simulated_inputs[n - 50] ? 1 : 0;
            }
            // Read from driver.status, not machine.status, which is one status report behind when
            // we are running synchronously from the "stat" (STAT_STOP) handler (see note in commands/probe.js).
            return (this.driver ? this.driver.status : this.machine.status)["in" + (n - 50)];

        case 71: // Output 1
            return config.machine.get("output1");
        case 72: // Output 2
            return config.machine.get("output2");
        case 73: // Output 3
            return config.machine.get("output3");
        case 74: // Output 4
            return config.machine.get("output4");
        case 75: // Output 5
            return config.machine.get("output5");
        case 76: // Output 6
            return config.machine.get("output6");
        case 77: // Output 7
            return config.machine.get("output7");
        case 78: // Output 8
            return config.machine.get("output8");
        case 79: // Output 9
            return config.machine.get("output9");
        case 80: // Output 10
            return config.machine.get("output10");
        case 81: // Output 11
            return config.machine.get("output11");
        case 82: // Output 12
            return config.machine.get("output12");
        case 83: // Output 13
            return config.machine.get("output13");
        case 84: // Output 14
            return config.machine.get("output14");
        case 85: // Output 15
            return config.machine.get("output15");
        case 86: // Output 16
            return config.machine.get("output16");

        default:
            if (def && def.status) {
                var st = this.machine ? this.machine.status : undefined;
                def.status.split(".").forEach(function (part) {
                    st = st === undefined || st === null ? undefined : st[part];
                });
                return st;
            }
            //throw new Error("Unknown System Variable: " + JSON.stringify(v) + " on line " + (this.pc + 1));
            // Add one to the line number so they start at 1
            throw new Error(`@line-${this.pc + 1}: Unknown System Variable:` + JSON.stringify(v));
    }
};

// Return true if the provided expression is a variable
//   v - Value to check, eg: "&Tool" or "%(1)"
SBPRuntime.prototype._isVariable = function (v) {
    return this._isUserVariable(v) || this._isPersistentVariable(v) || this._isSystemVariable(v);
};

// Return true if the provided expression is a system variable
//   v - Value to check
SBPRuntime.prototype._isSystemVariable = function (v) {
    if (v.type == "system_variable") {
        return true;
    }
    return false;
};

// Return true if the provided expression is a user variable
//   v - Value to check
SBPRuntime.prototype._isUserVariable = function (v) {
    if (v.type == "user_variable") {
        return true;
    }
    return false;
};

// Return true if the provided expression is a persistent variable
//   v - Value to check
SBPRuntime.prototype._isPersistentVariable = function (v) {
    if (v.type == "persistent_variable") {
        return true;
    }
    return false;
};

// Return a string that indicates the type of the provided variable.  Either user,system, or persistent
//   v - Value to check
SBPRuntime.prototype._variableType = function (v) {
    if (this._isUserVariable(v)) {
        return "user";
    }
    if (this._isSystemVariable(v)) {
        return "system";
    }
    if (this._isPersistentVariable(v)) {
        return "persistent";
    }
};

// TODO: improve handling of undefined user vars per rmackie
// Return the value for the provided user variable
//   v - identifier to check, eg: '&Tool'
SBPRuntime.prototype.evaluateUserVariable = function (v) {
    if (v === undefined) {
        return undefined;
    }
    if (v.type != "user_variable") {
        return undefined;
    }
    if (v.name.toUpperCase() === "&TOOL") {
        v.name = "&TOOL";
    }
    return config.opensbp.getTempVariable({ name: v.name, access: v.access || [] });
};

// Return the value for the provided persistent variable
//   v - identifier to check, eg: '$Tool'
SBPRuntime.prototype.evaluatePersistentVariable = function (v) {
    if (v === undefined) {
        return undefined;
    }
    if (v.type != "persistent_variable") {
        return undefined;
    }
    return config.opensbp.getVariable({ name: v.name, access: v.access || [] });
};

// Called for any valid shopbot mnemonic that doesn't have a handler registered
//   command - The command mnemonic that is unidentified
SBPRuntime.prototype._unhandledCommand = function (command) {
    log.warn("Unhandled Command: " + JSON.stringify(command));
};

// Create an execution frame for the current program context and push it onto this.file_stack
// The program context here means things like which coordinate system, speeds, the current PC, etc.
SBPRuntime.prototype._pushFileStack = function () {
    var frame = {};
    frame.coordinateSystem = this.coordinateSystem;
    frame.movespeed_xy = this.movespeed_xy;
    frame.movespeed_z = this.movespeed_z;
    frame.pc = this.pc;
    frame.movexy;
    frame.program = this.program;
    frame.stack = this.stack;
    frame.end_message = this.end_message;
    frame.label_index = this.label_index;
    frame.filename = this.currentFilename;  // filename tracking for reporting
    // Loading the macro re-reads the transforms from the saved settings
    // (_setupTransforms), which would drop a ghost-run Z lift for the rest of
    // the calling file. Keep the caller's transforms to put back on return.
    frame.transforms = this.transforms;
    this.file_stack.push(frame);
    log.info("[macro-trace] PUSH depth=" + this.file_stack.length +
             "  saved filename=" + frame.filename +
             "  saved program.length=" + (frame.program ? frame.program.length : 0) +
             "  saved pc=" + frame.pc);
};

// Retrieve the execution frame on top of this.file_stack and restore the program context from it
// The program context here means things like which coordinate system, speeds, the current PC, etc.
SBPRuntime.prototype._popFileStack = function () {
    var leavingFilename = this.currentFilename;
    var leavingLength = this.program ? this.program.length : 0;
    var frame = this.file_stack.pop();
    this.movespeed_xy = frame.movespeed_xy;
    this.movespeed_z = frame.movespeed_z;
    this.pc = frame.pc;
    this.coordinateSystem = frame.coordinateSystem;
    this.emit_gcode(this.coordinateSystem);
    this.program = frame.program;
    this.stack = frame.stack;
    this.label_index = frame.label_index;
    this.end_message = frame.end_message;
    this.currentFilename = frame.filename;
    if (frame.transforms) {
        this.transforms = frame.transforms;
    }
    log.info("[macro-trace] POP  depth=" + this.file_stack.length +
             "  leaving=" + leavingFilename + " (program.length=" + leavingLength + ")" +
             "  restored=" + this.currentFilename + " (program.length=" + this.program.length +
             ", pc=" + this.pc + ")");
};    

// Emit a g-code into the stream of running codes
//   s - Can be any g-code but should not contain the N-word
SBPRuntime.prototype.emit_gcode = function (s) {
    // An N-Word is added to this code to indicate the line number in the original OpenSBP file
    // that generated these codes.  We only track line numbers for the top level program.
    if (this.file_stack.length > 0) {
        var n = this.file_stack[0].pc;
    } else {
        // eslint-disable-next-line no-redeclare
        var n = this.pc;
    }
    this.gcodesPending = true;
    this._emitSeq += 1;
    var temp_n = n + 20; ////## save low numbers for prepend/postpend; being done in util for gcode?
    var gcode = "N" + temp_n + " " + s;
    gcode = gcode + "\n";
    this.stream.write(gcode);
};

// Plan a keep-out detour for a jog targeting `pt` (absolute work coords).
// Returns an array of moves to emit instead (waypoints + the original
// target), or null when no detour is needed / rerouting is unavailable.
// An unroutable jog throws in a live run (the operator was warned at
// submit time); in simulation it falls through so the recorded path
// carries the violation for the pre-run check to report.
SBPRuntime.prototype._keepoutDetour = function (pt) {
    var zones, env, g55, units;
    try {
        var keepout = config.machine.get("keepout");
        zones = (keepout && keepout.zones) || [];
        if (!zones.length) return null;
        env = config.machine.get("envelope") || {};
        units = config.machine.get("units");
        g55 = {
            x: config.driver.get("g55x") || 0,
            y: config.driver.get("g55y") || 0,
            z: config.driver.get("g55z") || 0,
        };
    } catch (e) {
        return null; // config not loaded (tests, standalone tools)
    }
    // XY transforms would run downstream of the planned waypoints and
    // invalidate them — stand down and let the pre-run check do the warning
    var tr = this.transforms || {};
    var transformed = ["rotate", "scale", "move", "shearx", "sheary", "interpolate"].some(function (k) {
        return tr[k] && tr[k].apply;
    });
    if (transformed) return null;

    var num = function (v) {
        return typeof v === "number" && !isNaN(v) ? v : 0;
    };
    var start = { x: num(this.cmd_posx), y: num(this.cmd_posy), z: num(this.cmd_posz) };
    var end = {
        x: pt.X !== undefined ? pt.X : start.x,
        y: pt.Y !== undefined ? pt.Y : start.y,
        z: pt.Z !== undefined ? pt.Z : start.z,
    };
    var margin = units === "mm" ? 12 : 0.5;
    var plan = keepoutRouter.planJog(start, end, zones, env, g55, margin);
    if (!plan) return null;
    if (plan.blocked) {
        if (this.simulation_mode) return null;
        throw new Error(
            "Jog would enter keep-out zone" + (plan.zones.length === 1 ? " " : "s ") +
            plan.zones.join(", ") + " and no route around was found"
        );
    }
    log.info("keepout: rerouting jog around zone(s) " + plan.zones.join(", ") +
        " via " + plan.waypoints.length + " waypoint(s)");
    var moves = plan.waypoints.map(function (wp) {
        var m = { X: wp.x, Y: wp.y };
        if (pt.F !== undefined) m.F = pt.F;
        return m;
    });
    // The final leg restates X and Y explicitly: the original pt may have
    // left either implicit ("stay where you are"), but the detour moved us
    // — an implicit axis would strand the jog at the last waypoint.
    var final = Object.assign({}, pt);
    final.X = end.x;
    final.Y = end.y;
    moves.push(final);
    return moves;
};

// Helper function used by M_ commands that generates a movement code (G1,G0)
// on the specified position after having applied transformations to that position
// TODO - Gordon, provide some documentation here?
SBPRuntime.prototype.emit_move = function (code, pt) {
    // Keep-out jog rerouting: a jog (G0) is transport, not geometry — any
    // path to the destination completes it — so a jog whose straight line
    // would cross a keep-out zone is replaced by waypoints routed around.
    // Cutting moves (G1/G2/G3) always run as written; the pre-run job
    // check warns about those. Skipped while ON INPUT is armed (moves
    // become probes) and on the recursive waypoint legs, which the router
    // already validated.
    if (code === "G0" && !this.on_input_watcher && !this._keepoutRerouting) {
        var detourMoves = this._keepoutDetour(pt);
        if (detourMoves) {
            this._keepoutRerouting = true;
            try {
                // Simulation runs feed the previewer (/job/:id/gcode), which
                // colors rerouted legs differently — bracket them with marker
                // comments. Never emitted on the live G2 stream.
                if (this.simulation_mode) this.emit_gcode("(KO-REROUTE)");
                detourMoves.forEach(
                    function (m) {
                        this.emit_move("G0", m);
                    }.bind(this)
                );
                if (this.simulation_mode) this.emit_gcode("(KO-END)");
            } finally {
                this._keepoutRerouting = false;
            }
            return;
        }
    }
    // ON INPUT armed: rewrite every move as G38.3 (probe-toward, no-fault-on-miss)
    // so the firmware monitors prbin for an edge and stops at the trip point with
    // firmware-grade latency. G0 rapids get a jog-rate F injected since G38.3
    // requires a feedrate. Skipped in simulation mode — sim path uses the
    // simulated_inputs/sim_probe mechanism instead.
    if (this.on_input_watcher && !this.simulation_mode) {
        if (code === "G0") {
            pt = Object.assign({}, pt);
            if (pt.F === undefined) {
                pt.F = this._jogFeedrateFor(pt);
            }
        }
        code = "G38.3";
        // Mirror the flag pattern from probe.js so the existing STAT_PROBE/STAT_STOP
        // handlers fire the trip-detection path.
        this.probingPending = true;
        this.probingInitialized = true;
    }
    var gcode = code;

    ["X", "Y", "Z", "A", "B", "C", "I", "J", "K", "F"].forEach(
        function (key) {
            var c = pt[key];
            if (c !== undefined) {
                if (isNaN(c)) {
                    var err = new Error("Invalid " + key + " argument: " + c);
                    log.error(err);
                    throw err;
                }
                if (key === "X") {
                    this.cmd_posx = c;
                } else if (key === "Y") {
                    this.cmd_posy = c;
                } else if (key === "Z") {
                    this.cmd_posz = c;
                } else if (key === "A") {
                    this.cmd_posa = c;
                } else if (key === "B") {
                    this.cmd_posb = c;
                } else if (key === "C") {
                    this.cmd_posc = c;
                }
            }
        }.bind(this)
    );

    ////## Should probably depend on transforms being active; evaluate ???
    var tPt = this.transformation(pt);
    //console.log('call point transform, ')
    //console.log(tPt);

    var opFunction = function (Pt) {
        //Find a better name
        // for(key in tPt) {
        ["X", "Y", "Z", "A", "B", "C", "I", "J", "K", "F"].forEach(
            function (key) {
                var v = Pt[key];
                if (v !== undefined) {
                    if (isNaN(v)) {
                        var err = new Error("Invalid " + key + " argument: " + v);
                        log.error(err);
                        throw err;
                    }
                    gcode += key + parseFloat(v).toFixed(5);
                }
            }.bind(this)
        );
        this.emit_gcode(gcode);
    }.bind(this);

    if (this.transforms.level.apply === true) {
        if (this.leveler.triangulationFailed() === true) {
            log.error("Point cloud not triangulated, impossible to do levelling.");
            return;
        }
        var X = tPt.X === undefined ? this.cmd_posx : tPt.X;
        var Y = tPt.Y === undefined ? this.cmd_posy : tPt.Y;
        if (X === undefined) {
            X = 0;
        }
        if (Y === undefined) {
            Y = 0;
        }
        var theoriticalZ = tPt.Z === undefined ? this.cmd_posz : tPt.Z;
        if (theoriticalZ === undefined) {
            theoriticalZ = 0;
        }

        var relativeHeight = this.leveler.findHeight(X, Y);
        if (relativeHeight === false) {
            log.info("[Leveler] Point outside of point cloud boundaries.");
            relativeHeight = 0;
        }
        tPt.Z = theoriticalZ + relativeHeight;
        opFunction(tPt);
    } else {
        opFunction(tPt);
    }
};

// Load transform settings from the OpenSBP configuration
SBPRuntime.prototype._setupTransforms = function () {
    log.debug("_setupTransforms");
    if (config.opensbp) {
        this.transforms = JSON.parse(JSON.stringify(config.opensbp.get("transforms")));
    } else {
        log.warn("_setupTransforms: config.opensbp not available, using empty transforms");
        this.transforms = {};
    }
    // Ghost run: lift this one run in Z. The lift rides on top of the Move
    // transform for this run only; the saved transform settings are not
    // touched. One-shot — taken here and cleared so it cannot carry into the
    // next run.
    var lift = this.pendingZLift;
    this.pendingZLift = 0;
    if (typeof lift === "number" && isFinite(lift) && lift !== 0) {
        var mv = this.transforms.move;
        var on = !!(mv && mv.apply);
        this.transforms.move = {
            apply: true,
            x: on ? Number(mv.x) || 0 : 0,
            y: on ? Number(mv.y) || 0 : 0,
            z: (on ? Number(mv.z) || 0 : 0) + lift,
        };
        log.info("Ghost run: lifting this run by Z" + (lift > 0 ? "+" : "") + lift);
    }
};

// Transform the specified points within a motion command for a line or arc
// - by type of transform
// - to the tform function we are passing the to-be-transformed object and other parameters for calc
// - the possible presence of gcode arcs (with relative values and absent start point) makes this messy

let prevPt = {
    // for rotating an arc we need to have the starting point, the previous EndPt
    xIni: 0, // ... these should be initialized to current location
    yIni: 0,
    xRot: 0,
    yRot: 0,
};
SBPRuntime.prototype.transformation = function (TranPt) {
    if (this.transforms.rotate.apply != false) {
        if ("X" in TranPt || "Y" in TranPt) {
            if (!("X" in TranPt)) {
                TranPt.X = this.cmd_posx;
            }
            if (!("Y" in TranPt)) {
                TranPt.Y = this.cmd_posy;
            }
            log.debug("xy rot transformation TranPt: " + JSON.stringify(TranPt));
            var angle = this.transforms.rotate.angle;
            // var x = TranPt.X;
            // var y = TranPt.Y;
            var PtRotX = this.transforms.rotate.x;
            var PtRotY = this.transforms.rotate.y;
            TranPt = tform.rotate(TranPt, angle, PtRotX, PtRotY, prevPt);
            // save these for next pass in case it is an arc
            prevPt.xIni = this.cmd_posx;
            prevPt.yIni = this.cmd_posy;
            prevPt.xRot = TranPt.X;
            prevPt.yRot = TranPt.Y;
        }
    }
    if (this.transforms.shearx.apply != false) {
        if ("X" in TranPt && "Y" in TranPt) {
            log.debug("ShearX: " + JSON.stringify(this.transforms.shearx));
            angle = this.transforms.shearx.angle;
            TranPt = tform.shearX(TranPt, angle);
        }
    }
    if (this.transforms.sheary.apply != false) {
        if ("X" in TranPt && "Y" in TranPt) {
            log.debug("ShearY: " + JSON.stringify(this.transforms.sheary));
            angle = this.transforms.sheary.angle;
            TranPt = tform.shearY(TranPt, angle);
        }
    }
    if (this.transforms.scale.apply != false) {
        log.debug("Scale: " + JSON.stringify(this.transforms.scale));
        var ScaleX = this.transforms.scale.scalex;
        var ScaleY = this.transforms.scale.scaley;
        var ScaleZ = this.transforms.scale.scalez;
        var PtX = this.transforms.scale.x;
        var PtY = this.transforms.scale.y;
        var PtZ = this.transforms.scale.z;
        var PtI = this.transforms.scale.x;
        var PtJ = this.transforms.scale.y;

        TranPt = tform.scale(TranPt, ScaleX, ScaleY, ScaleZ, PtX, PtY, PtZ, PtI, PtJ);
    }
    if (this.transforms.move.apply != false) {
        log.debug("Move: " + JSON.stringify(this.transforms.move));
        TranPt = tform.translate(TranPt, this.transforms.move.x, this.transforms.move.y, this.transforms.move.z);
    }

    return TranPt;
};

// Pause the currently running program
SBPRuntime.prototype.pause = function () {

    // Block feedhold during probe completion window (after hit/finish, before cleanup)
    if (this.probingPending && !this.probingInitialized && !this.probingActive &&
        this.driver.status.stat === this.driver.STAT_STOP) {
        log.warn("Ignoring feedhold request - probe move completing (in STAT_STOP)");
        return;
    }

    // During active probing, only send one feedhold (avoid multiple rapid ! commands)
    if (this.probingActive && this.feedhold) {
        log.debug("Ignoring duplicate feedhold during probe - already held");
        return;
    }

    if (
        this.machine.driver.status.stat == this.machine.driver.STAT_END ||
        this.machine.driver.status.stat == this.machine.driver.STAT_STOP
    ) {
        // G2 is already stopped — there's no motion to feedhold against. Defer
        // a feedhold for the next motion command (pendingFeedhold), but ALSO halt
        // the runtime loop now: a no-motion polling loop (e.g. `IF INPUT(n) GOTO ...`)
        // would otherwise spin forever, since pendingFeedhold only fires inside the
        // STAT_RUNNING handler and STAT_RUNNING never arrives without motion.
        this.pendingFeedhold = true;
        this.feedhold = true;
        this.machine.status.inFeedHold = true;
        this.machine.setState(this, "paused");
    } else {
        //Send feedhold to driver
        this.machine.driver.feedHold();
        //Alert machine that we are in feedhold
        this.machine.status.inFeedHold = true;
        //Internal opensbp flag indicating we are in feedhold
        this.feedhold = true;
    }
};

// Quit the currently running program
// If the machine is currently moving it will be stopped immediately and the program abandoned
SBPRuntime.prototype.quit = function () {
    // Start the process of ending the runtime and send Quit message to g2.js driver.
    this._end(); // this seems important for clean exit after quits
    this.driver.quit();
};

// Resume a program from the paused state, covering the possibility of Y-N or a normal input varialbe
SBPRuntime.prototype.resume = function (input = false) {
    if (this.resumeAllowed) {
        if (this.paused) {
            try {
                if (input) {
                    // Dialog input arrives as a string from the HTML input field.
                    // Convert to number when possible to preserve arithmetic behavior.
                    var val = input.val;
                    if (typeof val === "string" && val.trim() !== "") {
                        var num = Number(val);
                        if (!isNaN(num)) {
                            val = num;
                        }
                    }
                    this._assign(input.var, val);
                }
                this.paused = false;
                // Resume the G2 driver first to clear the hold state.
                this.driver.resume();
                // CRITICAL: Clear resumePending BEFORE calling _executeNext.
                // driver.resume() sets resumePending=true to prevent the next STAT_STOP
                // from triggering _executeNext prematurely. But WE are about to call
                // _executeNext ourselves. If the next command breaks the stack (e.g., an
                // IF/cond that evaluates a system variable), _executeNext will defer
                // execution until STAT_STOP arrives. If resumePending is still true,
                // the onStat handler will consume that STAT_STOP instead of letting
                // _executeNext process it — causing a deadlock.
                this.driver.resumePending = false;
                // A hold can land while the program is waiting at its own PAUSE or DIALOG: an
                // input set to Stop or Limit that changes while G2 sits at stat:3 puts G2 in a
                // hold with nothing moving, and the STAT_HOLDING handler sets this.feedhold.
                // driver.resume() above has just released that hold, so the flag must go too.
                // Left set, _executeNext() returns at once ("Program is in feedhold") and no
                // later resume restarts the program: the run stays paused until it is quit.
                // (Seen on a tool, Dec 2026: Z-zero stuck at its last dialog.)
                if (this.feedhold) {
                    log.warn("Resuming from a pause with a feedhold also set - clearing the feedhold");
                    this.feedhold = false;
                    this.pendingFeedhold = false;
                    if (this.machine && this.machine.status) {
                        this.machine.status.inFeedHold = false;
                    }
                }
                this._executeNext();
            } catch (err) {
                log.error("Error during resume assignment: " + err);
                return this._abort(err);
            }
        } else {
            // Resuming from a feedhold re-engages the spindle in firmware
            // (g2core spph), with no SO command for the notify hook to catch.
            // If notify-ON applies, the first resume press shows the warning
            // and stays paused; the next press falls through and resumes.
            if (this._resumeNotifyShown) {
                this._resumeNotifyShown = false;
            } else {
                var restartMsg = this._resumeRestartNotify("Press RESUME again to continue.");
                if (restartMsg && this.driver.status.out1 !== 1) {
                    this._resumeNotifyShown = true;
                    this.machine.setState(this, "paused", { message: restartMsg });
                    return;
                }
            }
            // Boundary pause: the pause landed while G2 was already stopped
            // (stat:3 between commands), so no hold was ever engaged — there
            // is nothing driver-side to resume and no stat event will come to
            // restart dispatch. Clear the deferred hold and restart directly.
            if (this.pendingFeedhold) {
                this.pendingFeedhold = false;
                this.feedhold = false;
                this.machine.status.inFeedHold = false;
                this._executeNext();
                return;
            }
            // If we were held during an active probe, restore probing state for dashboard
            if (this.probingHeld && this.probingPending) {
                log.info("Resuming from probe feedhold - probe input still active");
                this.probingHeld = false;
            }
            this.driver.resume();
            this.machine.status.inFeedHold = false;
            this.feedhold = false;
        }
    }
};

// Enter the manual state
// This function is called by the SK command in order to bring up the keypad
//    message - The message for the top of the keypad display
//   callback - Called once the manual state is exited
SBPRuntime.prototype.manualEnter = function (message, callback) {
    this.inManualMode = true;
    this._update();

    if (this.machine) {
        this.machine.setState(this, "manual", message ? { message: message } : undefined);
        this.machine.authorize();
    }

    this.helper = new ManualDriver(this.driver, this.stream);
    this.helper.enter().then(
        function () {
            this.inManualMode = false;
            this.machine.setState(this, "running");
            this._update();
            if (this.absoluteMode) {
                this.emit_gcode("G90");
            }
            this.emit_gcode("G4 P0.1");
            callback();
        }.bind(this)
    );
};

exports.SBPRuntime = SBPRuntime;