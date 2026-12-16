/*
 * machine.js
 *
 * Defines the "machine model" which is an abstraction of the physical machine that lives
 * sort of one layer up from the G2 driver.  It maintains a "machine state" that is similar to, but
 * not the same as G2s internal state, and provides functions for high level machine operations.
 *
 * The machine model includes the important concept of runtimes, which are individual software components
 * that get control of the machine for performing certain actions.  Runtimes are important for compartmentalizing
 * different ways of controlling the machine.  Manually driving the machine with a pendant, for example is
 * a very different sort of activity from running a g-code file, so those two activities are implemented
 * by two separate runtimes that each get a chance to take control of the machine when it is time to perform
 * their respective tasks.
 *
 * This module also sort of "meta manages" the motion systems state.  An example
 * of this is that G2 has digital inputs defined, and can specify their input mode and basic function, but the
 * machine model layers some additional function on top of them, such as their higher-level application
 * - perhaps acting as a door interlock, a tool stop button, etc.
 *
 * The machine model is a singleton.  There is only ever one of them, which is instantiated by the connect() method.
 */
/*jshint esversion: 6 */
var g2 = require("./g2");
var util = require("util");
var events = require("events");
var PLATFORM = require("process").platform;
var fs = require("fs");
var path = require("path");
var db = require("./db");
var log = require("./log").logger("machine");
var logModule = require("./log");
var config = require("./config");
var updater = require("./updater");
var outputPolicy = require("./runtime/output_policy");
var outputTriggers = require("./runtime/output_triggers");
var workOffsets = require("./runtime/work_offsets");
var u = require("./util");
var async = require("async");
var canQuit = false;
var canResume = false;
var clickDisabled = false;
var interlockBypass = false;
var runtime = null;
var spindle = require("./spindle1");
var vfdProbe = require("./spindles/vfd_probe");

////## temp KLUDGES because of difficulty in figuring out a couple of quick comms between modules
global.CUR_RUNTIME;
global.CLIENT_DISCONNECTED = false; // Special purpose kludge to stop any ongoing keypad or keyboard actions if client disconnects

// Load up all the runtimes that are currently defined
// TODO - One day, a folder-scan and auto-registration process might be nice here, this is all sort of hand-rolled.
var GCodeRuntime = require("./runtime/gcode").GCodeRuntime;
var SBPRuntime = require("./runtime/opensbp").SBPRuntime;
var simService = require("./runtime/sim_service");
var ManualRuntime = require("./runtime/manual").ManualRuntime;
var PassthroughRuntime = require("./runtime/passthrough").PassthroughRuntime;
var IdleRuntime = require("./runtime/idle").IdleRuntime;

// Instantiate a machine, connecting to the serial port specified in the engine configuration.
// TODO: We probably don't need special keys in the config for each platform anymore.  Since the engine
//       does its first-time config platform-detecting magic (See engine.js) these ports are likely to
//       be filled with sensible defaults
function connect(callback) {
    var control_path = null;
    switch (PLATFORM) {
        case "linux":
            control_path = config.engine.get("control_port_linux");
            break;

        case "darwin":
            control_path = config.engine.get("control_port_osx");
            break;

        case "win32":
        case "win64":
            control_path = config.engine.get("control_port_windows");
            break;

        default:
            control_path = null;
            break;
    }
    if (control_path) {
        // TODO - I dunno, this is sort of a weird pattern
        exports.machine = new Machine(control_path, callback);
    } else {
        typeof callback === "function" && callback('No supported serial path for platform "' + PLATFORM + '"');
    }
}

function Machine(control_path, callback) {
    // Handle Inheritance
    events.EventEmitter.call(this);

    //    this.accessories = {};

    // Instantiate driver and connect to G2
    this.status = {
        state: "not_ready",
        posx: 0.0,
        posy: 0.0,
        posz: 0.0,
        posa: 0.0,
        posb: 0.0,
        posc: 0.0,
        in1: 1,
        in2: 1,
        in3: 1,
        in4: 1,
        in5: 1,
        in6: 1,
        in7: 1,
        in8: 1,
        in9: 1,
        in10: 1,
        in11: 1,
        in12: 1,
        in15: 1,
        spc: 0,
        out1: 0,
        out2: 0,
        out3: 0,
        out4: 0,
        out5: 0,
        out6: 0,
        out7: 0,
        out8: 0,
        out9: 0,
        out10: 0,
        out11: 0,
        out12: 0,
        fro: 1.0,
        feed: 0.0,
        // G2 motion mode (0=G0 rapid/jog, 1=G1 feed, 2/3=arc). Must be listed
        // here or _updateStatusFromDriver drops it before it reaches clients.
        // Default 1 (feed) so nothing reads as a rapid before the first report.
        momo: 1,
        job: null,
        info: null,
        unit: null,
        line: null,
        nb_lines: null,
        auth: false,
        hideKeypad: false,
        hold: 0,
        inFeedHold: false,
        resumeFlag: false,
        quitFlag: false,
        // Set when a Resume was refused because an input still blocks it:
        // { reason: "driverFault" | "stop" | "limit" | "interlock", id }.
        // The dashboard adds a line to the fault dialog so the press is not
        // silently swallowed. Cleared when an action goes ahead.
        resumeRefused: null,
        targetHit: false,
        lastState: null,
        clientDisconnected: false,
        softLimit: null,
        qr: null, // G2 planner queue report: remaining buffer slots (0-48)
        fabmo_gcode_queue: 0, // FabMo host gcode_queue length
    };

    this.fireButtonDebounce = false;
    this.APCollapseTimer = null;
    this.quit_pressed = 0;
    this.fireButtonPressed = 0;
    this.info_id = 0;
    this.action = null;
    this.interlock_action = null; // Continuing to use this as interlock/lock flag after allowing mult interlock defs
    this.overrideLimit = false;
    // Transient limit-switch enable from OpenSBP VN,0/VN,1 while a file runs.
    // null = follow config.machine.limits_on; true/false = VN override in effect.
    // Cleared by restoreDriverState at file end, or by SV persisting the value.
    this.limitsOverride = null;
    // The same for software limit checking, from OpenSBP SF,0/SF,1.
    // null = follow config.machine.softlimits_on. Read by softLimitsEnabled() in runtime/manual/driver.js.
    this.softLimitsOverride = null;
    this.pauseTimer = false;

    // Instantiate and connect to the G2 driver using the port specified in the constructor
    this.driver = new g2.G2();
    this.driver.on("error", function (err) {
        log.error(err);
    });

    // Position- and input-based output triggers listen directly on the
    // driver's status event; registered first so they evaluate ahead of the
    // heavier status fan-out below.
    outputTriggers.init(this);

    // Create runtimes up front so they exist even before G2 connects.
    // This allows the engine startup sequence to proceed (web server, etc.)
    // even while waiting for G2 to become available.
    this.gcode_runtime = new GCodeRuntime();
    this.sbp_runtime = new SBPRuntime();
    this.manual_runtime = new ManualRuntime();
    this.passthrough_runtime = new PassthroughRuntime();
    this.idle_runtime = new IdleRuntime();

    this.runtimes = [
        this.gcode_runtime,
        this.sbp_runtime,
        this.manual_runtime,
        this.passthrough_runtime,
        this.idle_runtime,
    ];

    this._control_path = control_path;

    this.driver.connect(
        control_path,
        function (err) {
            // Most of the setup of the machine happens here, AFTER we've successfully connected to G2
            if (err) {
                log.error(JSON.stringify(err));
                log.warn("Initial G2 connection failed — will keep retrying via reconnect");
                this.status.state = "not_ready";
                this.status.info = {
                    message: "Waiting for motion controller connection...",
                };
                this.emit("status", this.status);
                // Store the serial path and trigger the reconnect loop
                this.driver._serialPath = control_path;
                this.driver.reconnect();
                // Let the engine startup continue — the "reconnected" handler
                // will finish machine initialization when G2 comes online
                if (typeof callback === "function") {
                    return callback(null);
                }
                return;
            } else {
                this.status.state = "idle";
            }

            // Learn whether this firmware has the velocity-jog cycle (CYCLE_JGV)
            // so the manual driver can route keypad jogging through it.
            this._probeJGVSupport();

            // The machine only has one "active" runtime at a time.  When it's not doing anything else
            // the active runtime is the IdleRuntime (setRuntime(null) sets the IdleRuntime)
            this.setRuntime(
                null,
                function (err) {
                    if (err) {
                        typeof callback === "function" && callback(err);
                    } else {
                        this.driver.requestStatusReport(
                            function (result) {
                                if ("stat" in result) {
                                    switch (result.stat) {
                                        case g2.STAT_INTERLOCK:
                                        case g2.STAT_SHUTDOWN:
                                        case g2.STAT_PANIC:
                                            this.die("A G2 exception has occurred. You must reboot your tool.");
                                            break;
                                    }
                                }
                                typeof callback === "function" && callback(null, this);
                            }.bind(this)
                        );
                    }
                }.bind(this)
            );
        }.bind(this)
    );

    // If any of the axes in G2s configuration become enabled or disabled, we want to show or hide
    // them accordingly.  These change events happen even during the initial configuration load, so
    // right from the beginning, we will be displaying the correct axes.
    // And, Update status for client
    config.driver.on(
        "change",
        function (update) {
            ["x", "y", "z", "a", "b", "c"].forEach(
                function (axis) {
                    var mode = axis + "am";
                    var pos = "pos" + axis;
                    if (mode in update) {
                        if (update[mode] === 0) {
                            //log.debug("Disabling display for " + axis + " axis.");
                            delete this.status[pos];
                        } else {
                            //log.debug("Enabling display for " + axis + " axis.");
                            if (this.status[pos] === undefined) {
                                // Don't overwrite the position if it's already set
                                this.status[pos] = null;
                            }
                        }
                    }
                }.bind(this)
            );
            log.debug("G2 Driver change detected -- UPDATING STATUS");
            this.emit("status", this.status); // emit a status on any g2 driver change to deal with units, etc
        }.bind(this)
    );

    // This handler deals with inputs that are selected for special functions (authorize, ok, quit, etc)
    this.driver.on(
        "status",
        function (stat) {
            // First, update machine status from driver status (including transform check)
            this._updateStatusFromDriver(stat);

            // Surface interlock trigger immediately on rising edge so the
            // operator sees it during the firmware-feedhold pause rather than
            // waiting until they click Resume to discover the lockout.
            this._checkInterlockEdge();
            this._checkDriverFaultEdge();

            var auth_input = "in" + config.machine.get("auth_input");
            var quit_input = "in" + config.machine.get("quit_input");
            var ap_input = "in" + config.machine.get("ap_input");

            // If you press a button to pause, you're not allowed to resume or quit for at least a second
            // (To eliminate the chance of a double-tap doing something you didn't intend.)
            if (this.status.state === "paused") {
                setTimeout(function () {
                    canQuit = true;
                    canResume = true;
                }, 1000);
            } else {
                canQuit = false;
                canResume = false;
            }

            // Handle okay, cancel and fire buttons.
            this._handleButtonInputs(stat, auth_input, quit_input);

            // Other functions
            this.handleAPCollapseButton(stat, ap_input);
            this.status.clientDisconnected = global.CLIENT_DISCONNECTED;
            
            // Note: _updateStatusFromDriver already emitted the status,
            // so we don't need to emit it again here
        }.bind(this)
    );

    // Handle G2 serial disconnection — set machine to not_ready and prompt the
    // user to recover. Auto-reconnect was removed so disconnects aren't masked;
    // the dashboard surfaces a persistent modal with a "Reconnect" button that
    // POSTs to /reconnect (which calls G2.reconnect()).
    this.driver.on(
        "disconnect",
        function (payload) {
            log.warn("G2 driver reported disconnect — machine entering not_ready state");
            this.status.state = "not_ready";
            this.info_id += 1;
            var reason = (payload && payload.reason) || "unknown";
            var detail =
                "Reason: " + reason +
                (payload && payload.timeSinceLastData != null
                    ? "  •  Last data: " + payload.timeSinceLastData + " ms ago"
                    : "") +
                (payload && payload.lastStat != null
                    ? "  •  Last G2 stat: " + payload.lastStat
                    : "");
            var gaveUp = reason === "reconnect_gave_up";
            this.status.info = {
                id: this.info_id,
                message: gaveUp
                    ? "Could not reconnect to the motion controller. Check the USB cable and power — " +
                      "it will reconnect automatically when the controller comes back, or click Reconnect to retry now."
                    : "Motion controller disconnected. Check the USB cable / power, then click Reconnect to recover.",
                custom: {
                    title: "G2 Disconnected",
                    detail: detail,
                    ok: { text: "Reconnect", func: "reconnect" },
                    cancel: null,
                },
            };
            this.emit("status", this.status);
        }.bind(this)
    );

    // While the user-initiated retry loop is running, keep a modal up so the
    // user knows recovery is in progress (the disconnect modal was dismissed
    // by the Reconnect click before the connection actually came back).
    this.driver.on(
        "reconnecting",
        function (payload) {
            log.info("G2 driver entering reconnect retry loop — notifying dashboard");
            this.info_id += 1;
            var maxMin = payload && payload.maxTime
                ? Math.round(payload.maxTime / 60000)
                : 5;
            this.status.info = {
                id: this.info_id,
                message: payload && payload.auto
                    ? "Motion controller detected — reconnecting automatically…"
                    : "Reconnecting to motion controller… If the cable was unplugged, plug it back in now. " +
                      "Retrying for up to " + maxMin + " minutes.",
                custom: {
                    title: "Reconnecting…",
                    noButton: true,
                    ok: null,
                    cancel: null,
                },
            };
            this.emit("status", this.status);
        }.bind(this)
    );

    // After the first retry attempt fails (~1s after Reconnect was clicked),
    // swap the "Reconnecting…" modal for one that exposes a Cancel button.
    // The user clicks Reconnect, sees a brief Reconnecting modal, and within
    // a second knows whether to wait or cancel.
    this.driver.on(
        "reconnect-attempt-failed",
        function (payload) {
            var attempt = (payload && payload.attempt) || 1;
            // Only swap on the first failure — subsequent failures keep the
            // same modal up. (Updating info_id every retry would flicker.)
            if (attempt !== 1) {
                return;
            }
            log.info("First G2 reconnect attempt failed — offering Cancel");
            this.info_id += 1;
            this.status.info = {
                id: this.info_id,
                message:
                    "First reconnect attempt failed. Plug the cable in (or check power) and we'll keep retrying. " +
                    "Click Cancel to stop.",
                custom: {
                    title: "Reconnecting — first attempt failed",
                    ok: null,
                    cancel: { text: "Cancel", func: "cancelReconnect" },
                },
            };
            this.emit("status", this.status);
        }.bind(this)
    );

    // While the retry loop runs, the driver escalates to USB-level recovery
    // if the G2's device node stays absent (dropped off the bus). Keep the
    // modal text in step so the user can see recovery is being attempted.
    this.driver.on(
        "reconnect-escalation",
        function (payload) {
            var action = payload && payload.action;
            var message;
            if (action === "usb_rebind") {
                message =
                    "Motion controller is not responding — resetting its USB connection and retrying…";
            } else if (action === "usb_power_cycle") {
                message =
                    "Motion controller is still not responding — power-cycling its USB port and retrying…";
            } else {
                return;
            }
            log.info("G2 reconnect escalation: " + action);
            this.info_id += 1;
            this.status.info = {
                id: this.info_id,
                message: message,
                custom: {
                    title: "Reconnecting…",
                    ok: null,
                    cancel: { text: "Cancel", func: "cancelReconnect" },
                },
            };
            this.emit("status", this.status);
        }.bind(this)
    );

    // Handle G2 serial reconnection — restore configuration and return to idle
    this.driver.on(
        "reconnected",
        function () {
            log.info("G2 driver reconnected — restoring configuration");
            // Firmware can change between connects (BOSSA flash) — re-probe.
            this._probeJGVSupport();
            this._restoreAfterReconnect(function (err) {
                if (err) {
                    log.error("Failed to restore after reconnect: " + err);
                    this.die("Failed to restore G2 configuration after reconnect.");
                }
            }.bind(this));
        }.bind(this)
    );
}
util.inherits(Machine, events.EventEmitter);

// Ask the firmware for the velocity-jog watchdog setting ($jgvto). A valid
// response means CYCLE_JGV exists and the manual driver may route continuous
// keypad jogging through it; an error or timeout means legacy G1 segment
// streaming only. The result is cached on the driver object so the manual
// runtime (which gets a fresh ManualDriver per keypad session) can read it
// without re-probing.
Machine.prototype._probeJGVSupport = function () {
    this.driver.get(
        "jgvto",
        function (err, value) {
            this.driver.jgv_supported = !err && value !== undefined && value !== null;
            log.info(
                this.driver.jgv_supported
                    ? "Firmware velocity-jog cycle detected (jgvto=" + value + ") - keypad jog can use JGV"
                    : "Firmware has no velocity-jog cycle - keypad jog will use legacy G1 streaming"
            );
        }.bind(this)
    );
};

// Given the status report provided and the specified input, perform the AP Mode Collapse behavior if necessary
// The AP mode collapse is a network failsafe.  In the case that a tool gets "lost" on a network, it can be
// provoked back into AP mode by holding down a specific button for some time.  Both the input to use for the
// button and the hold-down duration are specified in the machine settings
Machine.prototype.handleAPCollapseButton = function (stat, ap_input) {
    // If the button has been pressed
    if (stat[ap_input] & 1) {
        var ap_collapse_time = config.machine.get("ap_time");
        // For the first time
        if (!this.APCollapseTimer) {
            // Do an AP collapse in ap_collapse_time seconds, if the button is never released
            log.debug("Starting a timer for AP mode collapse (AP button was pressed)");
            this.APCollapseTimer = setTimeout(
                function APCollapse() {
                    log.info("AP Collapse button held for " + ap_collapse_time + " seconds.  Triggering AP collapse.");
                    this.APCollapseTimer = null;
                    updater.APModeCollapse();
                }.bind(this),
                ap_collapse_time * 1000
            );
        }
    }
    // Otherwise
    else {
        // Cancel an AP collapse that is pending, if there is one.
        if (this.APCollapseTimer) {
            log.debug("Cancelling AP collapse (AP button was released)");
            clearTimeout(this.APCollapseTimer);
            this.APCollapseTimer = null;
        }
    }
};

// Act on the physical button inputs: Auth = OK / fire, Quit = Cancel.
//
// The Auth input is a button only while authorization is turned on (machine.auth_required). With it
// off there is no physical authorize step, and the input number left in the config (5 by default)
// is usually wired to something else -- on the PRS profiles it is the Z limit switch. Treated as a
// button there, the switch going ON while a program waited at a PAUSE or DIALOG was taken as the
// operator pressing OK and resumed the program.
//
// The Cancel input is its own setting (quit_input, 0 = none) and works either way.
Machine.prototype._handleButtonInputs = function (stat, auth_input, quit_input) {
    if (!config.machine.get("auth_required")) {
        this.handleCancelButton(stat, quit_input);
        return;
    }
    if (auth_input === quit_input) {
        this.handleOkayCancelDual(stat, auth_input);
    } else {
        this.handleOkayButton(stat, auth_input);
        this.handleCancelButton(stat, quit_input);
    }
    this.handleFireButton(stat, auth_input);
};

// Given the status report and specified input, process the okay/cancel behavior
// This function is called only when the ok button (authorize) and cancel button (quit)
// are assigned to the same input.  The behavior in that case is slightly
// different than if they were separate. (see below)
Machine.prototype.handleOkayCancelDual = function (stat, quit_input) {
    //this may be changed to user select wether to continue or to cancel
    if (!(stat[quit_input] & 1) && this.status.state === "paused" && canQuit && this.quit_pressed) {
        log.info("Cancel hit!");
        this.quit(function (err, msg) {
            if (err) {
                log.error(err);
            } else {
                log.info(msg);
            }
        });
    } else if (this.status.state === "interlock" && this.quit_pressed) {
        log.info("Okay hit, resuming from interlock");
        this.resume(function (err, msg) {
            if (err) {
                log.error(err);
            } else {
                log.info(msg);
            }
        });
    } else if (this.status.state === "driverFault" && this.quit_pressed) {
        log.info("Okay hit, resuming from driverFault");
        this.resume(function (err, msg) {
            if (err) {
                log.error(err);
            } else {
                log.info(msg);
            }
        });
    } else if (this.status.state === "lock" && this.quit_pressed) {
        log.info("Okay hit, resuming from lock");
        this.resume(function (err, msg) {
            if (err) {
                log.error(err);
            } else {
                log.info(msg);
            }
        });
    } else if (this.status.state === "limit" && this.quit_pressed) {
        log.info("Okay hit, resuming and over-riding from limit");
        this.resume(function (err, msg) {
            if (err) {
                log.error(err);
            } else {
                log.info(msg);
            }
        });
    }
    this.quit_pressed = stat[quit_input] & 1;
};

// Given the status report and specified input, process the "fire" behavior
// The machine has a state of being "armed" - either with an action, or when preparing to
// go into an authorized state.  Pressing "fire" while armed either executes the action, or
// puts the system in an authorized state for the authorization period.
Machine.prototype.handleFireButton = function (stat, auth_input) {
    if (this.fireButtonPressed && !(stat[auth_input] & 1) && this.status.state === "armed") {
        log.info("FIRE button hit!");
        this.fire();
    }
    this.fireButtonPressed = stat[auth_input];
};

// Given the status report and specified input process the "okay" behavior
// Hitting the "okay" button on the machine essentially causes it to behave as if you had
// hit the okay/resume in the dashboard UI.  It is a convenience that prevents you from
// having to return to the dashboard just to confirm an action at the tool.
Machine.prototype.handleOkayButton = function (stat, auth_input) {
    if (stat[auth_input] & 1) {
        if (clickDisabled) {
            log.info("Can't hit okay now");
            return;
        }

        if (this.status.state === "paused" && canResume) {
            log.info("Okay hit, resuming from pause");
            this.resume(function (err, msg) {
                if (err) {
                    log.error(err);
                } else {
                    log.info(msg);
                }
            });
            clickDisabled = true;
            setTimeout(function () {
                clickDisabled = false;
            }, 2000);
        } else if (this.status.state === "interlock") {
            log.info("Okay hit, resuming from interlock");
            this.resume(function (err, msg) {
                if (err) {
                    log.error(err);
                } else {
                    log.info(msg);
                }
            });
        } else if (this.status.state === "driverFault") {
            log.info("Okay hit, resuming from driverFault");
            this.resume(function (err, msg) {
                if (err) {
                    log.error(err);
                } else {
                    log.info(msg);
                }
            });
        } else if (this.status.state === "lock") {
            log.info("Okay hit, resuming from lock");
            this.resume(function (err, msg) {
                if (err) {
                    log.error(err);
                } else {
                    log.info(msg);
                }
            });
        }
    }
};

Machine.prototype.handleCancelButton = function (stat, quit_input) {
    if (stat[quit_input] & 1 && this.status.state === "paused" && canQuit) {
        log.info("Cancel hit!");
        this.quit(function (err, msg) {
            if (err) {
                log.error(err);
            } else {
                log.info(msg);
            }
        });
    }
};

/*
 * State Functions
 */
Machine.prototype.die = function (err, cause) {
    // Save log before dying
    var logModule = require('./log');
    logModule.saveCurrentLog('machine-die', function(saveErr) {
        if (saveErr) {
            log.error("Failed to save log on machine die: " + saveErr);
        }
    });
    
    cause = cause || "unknown";

    this.setState(this, "dead", {
        error: err || "A G2 exception has occurred. You must reboot your tool.",
    });
    
    this.emit("status", this.status);
};

// This function restores the driver configuration to what is stored in the g2 configuration on disk
// It is typically used after, for instance, a running file has altered the configuration in memory.
// This is used to ensure that when the machine returns to idle the driver is in a "known" configuration
Machine.prototype.restoreDriverState = function (callback) {
    var savedUnits = this._preRunUnits || config.machine.get("units");
    var currentUnits = config.machine.get("units");
    var preRunMachineConfig = this._preRunMachineConfig || null;

    // Clear the pre-run state now that we've captured it
    this._preRunUnits = null;
    this._preRunMachineConfig = null;

    // Drop any VN,0/VN,1 limit override from the file and put the limit inputs'
    // G2 actions back to what the persisted limits_on says. (G2's "lim" flag,
    // restored below with the rest of g2.json, is inert in our firmware.)
    if (this.limitsOverride !== null) {
        this.limitsOverride = null;
        config.machine.applyLimitInputActions();
    }
    // Drop any SF,0/SF,1 override from the file: the stored softlimits_on is back in force.
    this.softLimitsOverride = null;

    // First, restore the G2 driver config from disk
    this.driver.setUnits(
        savedUnits,
        function () {
            this.driver.requestStatusReport(
                function (status) {
                    for (var key in this.status) {
                        if (key in status) {
                            this.status[key] = status[key];
                        }
                    }
                    config.driver.restore(
                        function () {
                            if (currentUnits !== savedUnits) {
                                log.info(
                                    "Units changed during run (" +
                                        currentUnits +
                                        " -> " +
                                        savedUnits +
                                        "), performing full unit restore"
                                );

                                // Step 1: Reload opensbp config from disk
                                var opensbpPath = config.opensbp._filename;
                                try {
                                    var diskData = JSON.parse(require("fs").readFileSync(opensbpPath, "utf8"));
                                } catch (e) {
                                    log.warn("Could not reload opensbp config from disk: " + e);
                                    diskData = null;
                                }

                                // Step 2: Reset machine config units to pre-run values
                                config.machine._cache.units = savedUnits;
                                config.machine._cache.last_units = savedUnits;

                                // Step 3: Restore opensbp cache from disk data
                                if (diskData) {
                                    var sbpKeys = [
                                        "movexy_speed", "movez_speed", "movea_speed", "moveb_speed", "movec_speed",
                                        "jogxy_speed", "jogy_speed", "jogz_speed", "joga_speed", "jogb_speed", "jogc_speed",
                                        "xy_maxjerk", "y_maxjerk", "z_maxjerk", "a_maxjerk", "b_maxjerk", "c_maxjerk",
                                        "safeZpullUp"
                                    ];
                                    sbpKeys.forEach(function (key) {
                                        if (key in diskData) {
                                            config.opensbp._cache[key] = diskData[key];
                                        }
                                    });
                                }

                                // Step 4: Restore machine.json envelope and manual from pre-run snapshot
                                // (disk file was overwritten with converted values during the SU command)
                                if (preRunMachineConfig) {
                                    if (preRunMachineConfig.envelope) {
                                        config.machine._cache.envelope = preRunMachineConfig.envelope;
                                    }
                                    if (preRunMachineConfig.manual) {
                                        config.machine._cache.manual = preRunMachineConfig.manual;
                                    }
                                } else {
                                    log.warn("restoreDriverState: no preRunMachineConfig available, machine envelope may be incorrect");
                                }

                                // Step 5: Reload runtime from the now-correct cache
                                for (var rkey in this.runtimes) {
                                    var rt = this.runtimes[rkey];
                                    if (rt && rt._loadConfig) {
                                        rt._loadConfig();
                                    }
                                    if (rt && rt.units !== undefined) {
                                        rt.units = savedUnits;
                                    }
                                }

                                // Step 6: Send correct values to G2 and apply machine config
                                config.opensbp.update({}, function (err) {
                                    if (err) {
                                        log.error("Error updating opensbp after restore: " + err);
                                    }

                                    // Step 7: Apply machine config to send envelope/input values to G2
                                    // Use setMany to properly send values without triggering unit conversion
                                    config.machine.save(function () {
                                        // Send the envelope values to the driver directly
                                        // (machine config apply would trigger unit conversion again, so we do it manually)
                                        config.machine.sendEnvelopeToDriver();

                                        config.opensbp.save(function () {
                                            // Step 8: Trigger G2 position recalculation via the Z-jog hack
                                            // G2 firmware has a bug where it doesn't recalculate displayed
                                            // positions after a unit change. The updateMachinePosition hack
                                            // does a tiny Z jog to force it.
                                            this.driver.updateMachinePosition();

                                            // Step 9: Get fresh positions AFTER the Z-jog completes
                                            // The Z-jog generates async status reports, so we need to wait
                                            // for it to finish before requesting our final status.
                                            setTimeout(function () {
                                                this.driver.requestStatusReport(
                                                    function (freshStatus) {
                                                        for (var key in this.status) {
                                                            if (key in freshStatus) {
                                                                this.status[key] = freshStatus[key];
                                                            }
                                                        }
                                                        // Step 10: Save positions to instance
                                                        this.driver.get("mpo", function (mpoErr, mpo) {
                                                            if (!mpoErr && mpo && config.instance) {
                                                                config.instance.update(
                                                                    { position: mpo },
                                                                    function () {
                                                                        // Final status emit with correct position
                                                                        this.emit("status", this.status);
                                                                        if (callback) { callback(); }
                                                                    }.bind(this)
                                                                );
                                                            } else {
                                                                this.emit("status", this.status);
                                                                if (callback) { callback(); }
                                                            }
                                                        }.bind(this));
                                                    }.bind(this)
                                                );
                                            }.bind(this), 500); // Wait for Z-jog to complete
                                        }.bind(this));
                                    }.bind(this));
                                }.bind(this));
                            } else {
                                // No unit change, but still need to restore opensbp values to G2
                                // in case the file modified speeds/jerks
                                config.opensbp.update({}, function (err) {
                                    if (err) {
                                        log.error("Error updating opensbp after restore (no unit change): " + err);
                                    }
                                    if (callback) {
                                        callback();
                                    }
                                });
                            }
                        }.bind(this)
                    );
                }.bind(this)
            );
        }.bind(this)
    );
};

// Restore G2 configuration after a serial reconnection.
// Re-pushes all cached config to G2 (which may have lost its state),
// checks the G2 status, and transitions the machine back to idle.
Machine.prototype._restoreAfterReconnect = function (callback) {
    var self = this;
    var positionRestored = true;
    async.series(
        [
            // Step 0: an alarmed controller rejects every setting and g-code
            // line (status 204), so the steps below would all be refused and
            // never re-sent. Clear an alarm before sending anything. (The
            // check after the restore, further down, stays as a backstop.)
            function (cb) {
                if (typeof self.driver.clearAlarmIfAlarmed !== "function") {
                    return cb(null);
                }
                self.driver.clearAlarmIfAlarmed(function () {
                    cb(null);
                });
            },
            // Step 1: (Re-)initialize driver config and configure status reports.
            // This handles both the case where config.driver was a dummy (initial
            // connect failed) and where it was previously initialized (mid-session
            // reconnect). configureDriver() calls init(driver) + configureStatusReports().
            function (cb) {
                log.info("Reconnect: configuring G2 driver...");
                config.configureDriver(self.driver, function (err) {
                    if (err) {
                        log.error("Reconnect: error configuring driver: " + err);
                    }
                    cb(null);
                });
            },
            // Step 3: Restore unit system
            function (cb) {
                log.info("Reconnect: restoring units...");
                self.driver.setUnits(config.machine.get("units"), cb);
            },
            // Step 4: Re-push machine config (inputs, envelope, limits) to G2
            function (cb) {
                log.info("Reconnect: reapplying machine configuration...");
                config.machine.update({}, cb);
            },
            // Step 5: Restore last known position from instance.json
            function (cb) {
                log.info("Reconnect: restoring last known position...");
                if (config.instance) {
                    config.instance.apply(function (err) {
                        if (err) {
                            log.warn("Reconnect: could not restore position: " + err);
                            positionRestored = false;
                        }
                        cb(null);
                    });
                } else {
                    cb(null);
                }
            },
        ],
        function (err) {
            if (err) {
                log.error("Reconnect: error during config restore: " + err);
                return callback(err);
            }

            // Check G2 status after config restore
            self.driver.requestStatusReport(function (status) {
                if (status && status.stat !== undefined) {
                    switch (status.stat) {
                        case g2.STAT_INTERLOCK:
                        case g2.STAT_SHUTDOWN:
                        case g2.STAT_PANIC:
                            log.error("Reconnect: G2 in fatal state (stat=" + status.stat + ") after reconnect");
                            self.die("G2 is in an error state after reconnection. You must reboot your tool.");
                            return callback(new Error("G2 in fatal state after reconnect"));
                        case g2.STAT_ALARM:
                            log.warn("Reconnect: G2 in alarm state — clearing");
                            self.driver.clearAlarm();
                            break;
                    }
                }

                // Transition to idle with reconnection warning
                log.info("Reconnect: transitioning machine to idle");
                self.status.state = "idle";
                self.info_id += 1;
                self.status.info = {
                    id: self.info_id,
                    message: positionRestored
                        ? "Reconnected to motion controller after brief interruption. Last known position has been restored, but may not be accurate — please rehome your machine before continuing."
                        : "Reconnected to motion controller after brief interruption. The last known position could NOT be restored, so the position shown is wrong — rehome your machine before continuing.",
                };
                self.setRuntime(null, function () {
                    self.emit("status", self.status);
                    log.info("Machine restored to idle after reconnection");
                    callback(null);
                });
            });
        }
    );
};

//This is a decision making function for the arm function. It tells arm the next action to fire.
//If machine object properties are influenced, they are stored in the result_arm_object and
//returned to the arm function along with the next action. if an error should be thrown the error
// is placed in the result_obj and the next action is set to 'throw'.
// Note parameters that are simply read and modified as part of the decision making are suffixed with "_in"
//      parameters that are returned with new values to be used by the caller are suffixed with "_io"
function decideNextAction(
    require_auth_in,
    current_state_in,
    driver_status_interlock_in,
    interlock_required_io,
    interlock_action_io,
    driver_status_inFeedHold,
    current_action_io,
    bypass_in
) {
    let result_arm_obj = {
        interlock_required: null,
        interlock_action: null,
        current_action: null,
        next_action: null,
        error_thrown: null,
    };
    switch (current_state_in) {
        case "idle":
            result_arm_obj["interlock_action"] = current_action_io;
            break;
        case "limit":
            if (driver_status_inFeedHold === true) {
                // handle lock/interlock after software pause; in FeedHold
                result_arm_obj["interlock_action"] = current_action_io;
            } else {
                result_arm_obj["current_action"] = interlock_action_io || current_action_io;
            }
            break;
        case "lock":
        case "interlock":
        case "driverFault":
            if (driver_status_inFeedHold === true) {
                // handle lock/interlock after software pause; in FeedHold
                result_arm_obj["interlock_action"] = current_action_io;
            } else {
                result_arm_obj["current_action"] = interlock_action_io || current_action_io;
            }
            break;
        case "manual":
            if (
                current_action_io == null ||
                (current_action_io.type == "runtimeCode" && current_action_io.payload.name == "manual")
            ) {
                break;
            }
            result_arm_obj["error_thrown"] = new Error(
                "Cannot arm machine for " + current_action_io.type + " from the manual state"
            );
            break;
        case "paused":
        case "stopped":
            if (current_action_io.type === "resume" && driver_status_inFeedHold === false) {
                require_auth_in = false;
            } // Rules out Auth request on Timed Pause; no FeedHold
            if (current_action_io.type != "resume") {
                result_arm_obj["error_thrown"] = new Error(
                    "Cannot arm the machine for " + current_action_io.type + " when " + current_state_in
                );
            }
            break;
        default:
            result_arm_obj["error_thrown"] = new Error(
                "Cannot arm the machine from the " + current_state_in + " state."
            );
            break;
    }

    if ((current_action_io && current_action_io.payload && current_action_io.payload.name === "manual") || bypass_in) {
        result_arm_obj["interlock_required"] = false;
    }

    // Record correct action to take, start with cases that abort action
    if (result_arm_obj["error_thrown"]) {
        result_arm_obj["next_action"] = "throw";
        return result_arm_obj;
    }
    // "interlock"-kind inputs no longer abort the arm flow for fresh actions
    // (file runs, manual entries, etc.) — they only block turning on the
    // spindle outputs (out1/out2) at the runtime command sites, and are still
    // surfaced to G2 as a feedhold via the di#ac setting. Other lock kinds
    // (stop, faststop, halt, limit, driverFault) still abort here.
    //
    // Exception: resume is blocked even for plain "interlock". G2's spph
    // behavior re-energizes the spindle on feedhold-release, so resuming a
    // mid-job feedhold while the interlock input is still active would
    // restart the spindle. Operator must clear the input before resuming.
    if (interlock_required_io && driver_status_interlock_in) {
        var isResume = current_action_io && current_action_io.type === "resume";
        if (driver_status_interlock_in !== "interlock" || isResume) {
            result_arm_obj["next_action"] = "abort_due_to_interlock";
            return result_arm_obj;
        }
    }

    // Now we decide what the next action should be if we haven't already aborted for some reason

    if (current_action_io && current_action_io.payload && current_action_io.payload.name === "manual") {
        var cmd = current_action_io.payload.code.cmd;
        if (cmd == "set" || cmd == "exit" || cmd == "start" || cmd == "fixed" || cmd == "stop" || cmd == "goto") {
            result_arm_obj["next_action"] = "fire";
            return result_arm_obj;
        }
    }
    if (result_arm_obj["next_action"] == "abort_due_to_interlock") {
        return result_arm_obj;
    }
    if (require_auth_in) {
        result_arm_obj["next_action"] = "set_state_and_emit";
    } else {
        result_arm_obj["next_action"] = "fire";
    }
    return result_arm_obj;
}

//This function sets the timeout and records the state we were in before arming.
//That way we can fall back to it if the timer runs out.
function recordPriorStateAndSetTimer(thisMachine, armTimeout, status) {
    if (thisMachine._armTimer) {
        clearTimeout(thisMachine._armTimer);
    }

    thisMachine._armTimer = setTimeout(
        function () {
            log.info("Arm timeout (" + armTimeout + "s) expired.");
            thisMachine.disarm();
        }.bind(thisMachine),
        armTimeout * 1000
    );

    // The info object contains any dialogs that are displayed in the dash.
    delete thisMachine.status.info;
    thisMachine.preArmedInfo = null;
    // we may need to return to the prior state if the timer pops to disarm.
    thisMachine.preArmedState = status;
}

// Before beginning or resuming any runtime action also check for "locking/interlocking" inputs that may be ACTIVE
// Locking/Interlocking Inputs are inputs defined as Stop(stop), Stop-Fast(faststop), Stop-Immediate(halt), Interlock(interlock), or Limit(limit)
// These inputs are fucntionally similar as they produce a feedhold in G2 when effected, BUT they have different user displays and for LIMIT
// a different follow-on action -- so they are distinct for FabMo vs G2 (G2 has some similar functions we do not use because of conflicts)
// Input definitions are stored in machine.json and = "machine: di#ac" in the configuration tree
// ... but these input defs also need to be passed to G2 as current di#ac settings for feedhold (and variations)
// TABLE:
// interlock
// --state--       --action--  --locking?--     --message   --G2 di#ac settings (digital input actions)
//                -  (none)          -             -               0
//    stop        -  Stop           YES          Stop ON           1   [feedhold]
// faststop       -  Stop-Fast      YES          Stop ON           2   [feedhold w/HiJerk]; for use in ON INP ?
// interlock      -  Interlock      YES        Interlock ON        1   [feedhold]
//   limit        -  Limit          YES         Limit Hit          2   [feedhold w/HiJerk]; 0 (none) while limits are off
//                                                                      (machine.limits_on, or VN,0 in a file) -- G2's "lim"
//                                                                      flag is inert in our firmware; see machine_config.js
//halt(hard stop) - Stop-Immediate  YES          Stop ON           3   [feedhold instant]; for use in ON INP ?
// driverFault    -  DriverFault    YES       Drive Fault ON       1   [feedhold]; works like interlock but triggered by stepper driver fault on input 15

// We check for interlock state before any action that ARMS tool for action and with any general change in state
//   ignoreLimit - leave Limit inputs out of the check (see limitIsOnlyStanding)
function checkForInterlocks(thisMachine, action, ignoreLimit) {
    let getInterlockState = "";
    var limitsEnabled = thisMachine.getLimitsEnabled(); // read once; honors a VN override

    for (let pin = 1; pin < 16; pin++) {
        let checkAssignedInput = config.machine.get("di" + pin + "ac");
        // Check assignedInput for "none" in letters of any case; then set value to ""
        if (checkAssignedInput) {
            if (checkAssignedInput.toLowerCase() === "none") {
                checkAssignedInput = "";
            }
        }
        // If an "assigned" input pin is active, Set InterlockState to assigned action
        // ... if more than one, highest priority will be assigned to InterlockState
        // ... currently that is "stop" < "interlock" < "limit" ; This is where an INPUT gets LABELED
        // Related: If an input assigned to an interlock function is then selected for Probing [P*] in the opensbp runtime
        //      - for the case of Limit, the interlock function will be disabled for the duration of the probing and
        //         ... in G2, feedholds are automatically overridden during probing
        //         ... in the Dashboard, for this case the Limit messages will not be displayed (managed in fabmoui.js)
        //      - for the case of Stop, Faststop or Interlock, the opensbp runtime should generate an error with explanation
        if (checkAssignedInput) {
            // If this input is a limit switch and limits are disabled, skip it entirely
            if (checkAssignedInput === "limit" && (!limitsEnabled || ignoreLimit)) {
                continue;
            }
            if (thisMachine.driver.status["in" + pin]) {
                getInterlockState = checkAssignedInput;
            }
        }
        // Also check for driverFault on in15 even if no config entry exists for it yet
        if (pin === 15 && !checkAssignedInput && thisMachine.driver.status["in15"]) {
            getInterlockState = "driverFault";
        }
    }
    // When overrideLimit true and starting in manual, clear interlock state to produce override; one time only
    if (thisMachine.overrideLimit === true) {
        if (action?.payload?.name) {
            // if an action is defined
            if (action.payload.name === "manual") {
                getInterlockState = "";
                if (action.payload.code === "exit") {
                    thisMachine.overrideLimit = false; // clear overrideLimit on exiting manual
                }
            }
        }
    }
    return getInterlockState;
}

// True while a feedhold is in effect: G2 is holding, or a hold has been asked
// for. A limit switch tripped during a move always gets here, because the
// input's G2 action is a feedhold.
function feedholdInEffect(thisMachine) {
    var driver = thisMachine.driver || {};
    var dstat = driver.status || {};
    return !!(
        driver.pause_flag ||
        dstat.inFeedHold ||
        (driver.STAT_HOLDING !== undefined && dstat.stat === driver.STAT_HOLDING) ||
        (thisMachine.status && thisMachine.status.inFeedHold)
    );
}

// A Limit input that is ON while the tool stands still at a program's own
// PAUSE or DIALOG is not a limit hit: nothing was moving, and nothing stopped
// the tool. Treating it as one replaced the program's message with "Limit
// Hit!", whose only way out is Quit -- so a tool parked on its X or Y switch
// during a manual tool change lost the rest of the cut at the first dialog.
// With no feedhold in effect the program's pause is shown, and resumed, as
// written. A switch tripped in motion is unchanged.
function limitIsOnlyStanding(thisMachine) {
    return !feedholdInEffect(thisMachine);
}

// Effective limit-switch enable: the VN override while one is in effect,
// otherwise the persisted machine.limits_on setting.
Machine.prototype.getLimitsEnabled = function () {
    if (this.limitsOverride !== null && this.limitsOverride !== undefined) {
        return this.limitsOverride ? true : false;
    }
    return config.machine.get("limits_on") ? true : false;
};

// True iff any input currently assigned the "interlock" action is physically
// active. Distinct from checkForInterlocks(), which returns the highest-priority
// lock kind across all assigned-and-active inputs. This narrower check is what
// the spindle-start lockout uses: "interlock" inputs only restrict spindle ON,
// not motion or other outputs (motion is paused via the G2 firmware feedhold
// on the same input).
Machine.prototype.isInterlockInputActive = function () {
    for (let pin = 1; pin < 16; pin++) {
        let assigned = config.machine.get("di" + pin + "ac");
        if (!assigned || typeof assigned !== "string") continue;
        if (assigned.toLowerCase() !== "interlock") continue;
        if (this.driver.status["in" + pin]) return true;
    }
    return false;
};

// Edge-detect the interlock input across status updates so we can post a
// "triggered" message as soon as the operator-visible event happens, rather
// than waiting for them to click Resume and discover the lockout. Called
// from the driver "status" event handler after _updateStatusFromDriver().
Machine.prototype._checkInterlockEdge = function () {
    var active = this.isInterlockInputActive();
    if (active && !this._interlockWasActive) {
        // Only push a popup when there's an in-flight activity to interrupt.
        // At idle, the operator hasn't asked the machine to do anything, so a
        // modal is just noise. The DRO/input view shows the input state, and
        // any later action (spindle on, file run) will surface its own block.
        if (this.status.state !== "idle") {
            this.info_id += 1;
            this.status.info = {
                id: this.info_id,
                message: "Interlock disengaged — engage the interlock before resuming or starting the spindle.",
            };
            this.emit("status", this.status);
        }
    } else if (!active && this._interlockWasActive) {
        // Falling edge: clear only our own message, don't clobber unrelated info
        if (this.status.info && /interlock/i.test(this.status.info.message || "")) {
            this.status.info = null;
            this.emit("status", this.status);
        }
        // If the user clicked Resume while the interlock was still active, the
        // arm path will have transitioned state -> "interlock" to surface the
        // standard popup. Now that the input is clear, demote back to "paused"
        // so the next Resume runs through the normal paused-resume path
        // instead of getting consumed by _resume's case "interlock" handler
        // (which would otherwise eat the first click).
        if (this.status.state === "interlock") {
            this.setState(this, "paused");
        }
    }
    this._interlockWasActive = active;
};

// True iff a stepper-driver fault input is physically active: any input
// assigned the "driverFault" action, or input 15 when it has no assignment
// (the same fallback checkForInterlocks() applies).
Machine.prototype.isDriverFaultInputActive = function () {
    for (let pin = 1; pin < 16; pin++) {
        let assigned = config.machine.get("di" + pin + "ac");
        if (typeof assigned === "string" && assigned.toLowerCase() === "none") {
            assigned = "";
        }
        if (!this.driver.status["in" + pin]) continue;
        if (assigned && typeof assigned === "string" && assigned.toLowerCase() === "driverfault") return true;
        if (pin === 15 && !assigned) return true;
    }
    return false;
};

// A drive fault means a motor may have lost steps, so the machine's position
// can no longer be trusted. On the rising edge of the fault input, mark XY
// and Z as not homed — the same XYHOMED / ZHOMED temp variables the homing
// macros (2, 3, 9) maintain and the Console's Home buttons display. They are
// already absent after an engine start, so restart and drive fault now both
// leave the machine showing "not homed" until it is homed again.
Machine.prototype._checkDriverFaultEdge = function () {
    var active = this.isDriverFaultInputActive();
    if (active && !this._driverFaultWasActive) {
        log.warn("Driver fault input active — marking XY and Z as not homed.");
        config.opensbp.setTempVariable({ name: "XYHOMED" }, "false", function (err) {
            if (err) log.error("Could not clear XYHOMED after driver fault: " + err);
            config.opensbp.setTempVariable({ name: "ZHOMED" }, "false", function (err2) {
                if (err2) log.error("Could not clear ZHOMED after driver fault: " + err2);
                // table-base Z is no longer known either, so the Z ceiling
                // (bounds.zCeilingActive) stands down until Z is homed again
                config.opensbp.setTempVariable({ name: "ZTABLEBASESET" }, "false", function (err3) {
                    if (err3) log.error("Could not clear ZTABLEBASESET after driver fault: " + err3);
                });
            });
        });
    }
    this._driverFaultWasActive = active;
};

// Returns null if the (out, val) write is permitted, or a reason string if it
// must be blocked. Only blocks turning ON outputs 1 or 2 (the spindle relays)
// while an interlock input is active. OFF writes always pass.
Machine.prototype.isSpindleStartBlocked = function (out, val) {
    var outNum = Number(out);
    var valNum = Number(val);
    if (!(outNum === 1 || outNum === 2)) return null;
    if (!(valNum === 1 || valNum === true)) return null;
    if (!this.isInterlockInputActive()) return null;
    return "Spindle start blocked: the interlock is disengaged. Engage the interlock before starting the spindle.";
};

// True iff a gcode/SBP file string contains any command that would turn on
// the spindle. Patterns matched:
//   - g-code M3 / M03 / M4 / M04 (FC/CCW spindle-on, both zero-padded forms)
//   - SBP "SO 1,1" / "SO 2,1" (Set Output for the spindle relays)
//   - direct {out1:N} / {out2:N} writes where N != 0 (e.g. M100 ({out1:1}))
// Used to pre-reject jobs at runFile time when an interlock input is active.
// Comments stripped before matching M3/SO so commented-out lines don't false-
// trigger: gcode "( ... )" and ";...", SBP "'...". The {outN:N} pattern is
// scanned on the raw line because FabMo's M100 idiom wraps it in parens.
function fileContainsSpindleStart(contents) {
    if (!contents) return false;
    var lines = contents.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
        var raw = lines[i];
        if (!raw) continue;
        // Direct out1/out2 write to a non-zero value. Scan on raw line.
        if (/\{\s*out[12]\s*:\s*[1-9]/i.test(raw)) {
            // ...unless the whole line is commented out (; for gcode, ' for SBP)
            if (!/^\s*[;']/.test(raw)) return true;
        }
        // Strip comments before M3/SO checks.
        var line = raw
            .replace(/\([^)]*\)/g, "")
            .replace(/[;'].*$/, "")
            .trim();
        if (!line) continue;
        // G-code M3/M03/M4/M04 spindle-on
        if (/(^|\s)M0?[34](\s|$)/i.test(line)) return true;
        // SBP "SO 1,1" / "SO,1,1" / "SO 2,1" etc. -- spindle relay or out2
        // turned on. SBP accepts either whitespace or commas between the
        // command and its args.
        if (/^SO[\s,]+[12][\s,]+[1-9]/i.test(line)) return true;
    }
    return false;
}

// "Arm" the machine with the specified action. The armed state is abandoned after the timeout expires.
//  The "Interlocked" or "locked" status of an input is checked at start of this process
//   action - The action to execute when fire() is called.  Can be null.
//            If null, the action will be to "authorize" the tool for subsequent actions for the authorization
//            period which is specified in the settings.
//   timeout - The number of seconds that the system should remain armed
Machine.prototype.arm = function (action, timeout) {
    // It's a real finesse job to get authorize to play nice with interlock, etc. ...auth:R.Sturmer
    var requireAuth = config.machine.get("auth_required");

    var interlockRequired = true; // ... hard coded here; may need to manipulate at some point (no longer in configs)
    // Resuming a program's own PAUSE/DIALOG with the tool standing on a limit
    // switch is not blocked (see limitIsOnlyStanding).
    var standingResume =
        this.status.state === "paused" && action && action.type === "resume" && limitIsOnlyStanding(this);
    let isInterlocked = checkForInterlocks(this, action, standingResume); // check switches before arming

    var nextAction = null;
    let arm_obj = decideNextAction(
        requireAuth,
        this.status.state,
        isInterlocked,
        interlockRequired,
        this.interlock_action,
        this.status.inFeedHold,
        action,
        interlockBypass
    );
    // Implement side-effects that the result obj has returned so state is set correctly:
    if (arm_obj["interlock_required"]) {
        interlockRequired = arm_obj["interlock_required"];
    }
    if (arm_obj["interlock_action"]) {
        this.interlock_action = arm_obj["interlock_action"];
    }
    if (arm_obj["current_action"]) {
        action = arm_obj["current_action"];
    }
    if (arm_obj["next_action"]) {
        nextAction = arm_obj["next_action"];
    }

    this.action = action;
    log.info("ARMING the machine" + (action ? " for " + action.type : "(No action)"));

    switch (nextAction) {
        case "throw":
            throw arm_obj["error_thrown"];

        case "abort_due_to_interlock":
            if (action && action.type === "resume") {
                // The operator pressed Resume and nothing will happen. Say so:
                // without this the machine just re-enters the same fault state
                // and the press looks ignored.
                log.warn("Resume refused: the " + isInterlocked + " input is still active");
                this._resumeRefusedId = (this._resumeRefusedId || 0) + 1;
                this.status.resumeRefused = { reason: isInterlocked, id: this._resumeRefusedId };
            }
            if (isInterlocked === "limit") {
                this.setState(this, "limit");
            } else if (isInterlocked === "interlock") {
                this.setState(this, "interlock");
            } else if (isInterlocked === "driverFault") {
                this.setState(this, "driverFault");
            } else if (isInterlocked === "stop") {
                this.setState(this, "lock");
            }
            return;
        case "fire":
            this.status.resumeRefused = null;
            log.info("FIRING automatically since authorization is disabled.");
            recordPriorStateAndSetTimer(this, timeout, this.status.state);
            this.fire(true);
            return;
        case "set_state_and_emit":
            this.status.resumeRefused = null;
            recordPriorStateAndSetTimer(this, timeout, this.status.state);
            this.setState(this, "armed");
            this.emit("status", this.status);
            return;
        default:
            throw new Error("Unknown case");
    }
};

// Collapse out of the armed state.  Happens when the user hits cancel in the authorize dialog.
Machine.prototype.disarm = function () {
    if (this._armTimer) {
        clearTimeout(this._armTimer);
    }
    this.action = null;
    this.fireButtonDebounce = false;
};

// Execute the action in the chamber (the one passed to the arm() method)
Machine.prototype.fire = function (force) {
    if (this.fireButtonDebounce & !force) {
        log.debug("Fire button debounce reject.");
        log.debug("debounce: " + this.fireButtonDebounce + " force: " + force);
        return;
    }
    this.fireButtonDebounce = true;

    // Clear the timers related to authorization
    // (since we're either going to execute this thing or bounce, those will need to be reset)
    if (this._armTimer) {
        clearTimeout(this._armTimer);
    }
    if (this._authTimer) {
        clearTimeout(this._authTimer);
    }

    if (this.status.state != "armed" && !force) {
        throw new Error("Cannot fire: Not armed.");
    }

    // If no action, we're just authorizing for the next auth timeout
    if (!this.action) {
        this.authorize(config.machine.get("auth_timeout"));
        this.setState(this, "idle");
        return;
    }

    // We deauthorize the machine as soon as we're executing an action
    // that way, when the action is concluded, the user has to reauthorize again.
    // TODO - re-evaluate this decision.  The idea here is that once an action is kicked off, once it's
    //        completed there's a good chance that the user might not be close to the machine anymore.
    //        many actions take less than the authorization timeout, though, so in those cases, this causes
    //        incessant authorization prompts.
    this.deauthorize();

    var action = this.action;
    this.action = null;

    // Actually execute the action (finally!)
    switch (action.type) {
        case "nextJob":
            this._runNextJob(force, function () {});
            break;

        case "runtimeCode":
            var name = action.payload.name;
            var code = action.payload.code;
            this._executeRuntimeCode(name, code, action.payload.options);
            break;

        case "runFile":
            var filename = action.payload.filename;
            this._runFile(filename);
            break;

        case "resume":
            this._resume(action.input);
            break;
    }
};

// Authorize the machine for the specified period of time (or the default time if unspecified)
Machine.prototype.authorize = function (timeout) {
    timeout = timeout || config.machine.get("auth_timeout");

    if (config.machine.get("auth_required") && timeout) {
        log.info("Machine is authorized for the next " + timeout + " seconds.");
        if (this._authTimer) {
            clearTimeout(this._authTimer);
        }
        this._authTimer = setTimeout(
            function () {
                log.info("Authorization timeout (" + timeout + "s) expired.");
                this.deauthorize();
            }.bind(this),
            timeout * 1000
        );
    } else {
        if (!this.status.auth) {
            log.info("Machine is authorized indefinitely.");
        }
    }
    this.status.auth = true;

    // Once authorized, clear info (which contains the auth message)
    if (this.status.info && this.status.info.auth) {
        delete this.status.info;
    }

    // Report status back to the host (since the auth state has changed)
    this.emit("status", this.status);
};

// Clear the authorized state (forbid action without a reauthorize)
Machine.prototype.deauthorize = function () {
    if (!config.machine.get("auth_timeout")) {
        return;
    }
    if (this._authTimer) {
        clearTimeout(this._authTimer);
    }
    log.debug("Machine is deauthorized.");
    this.status.auth = false;
};

Machine.prototype.isConnected = function () {
    return this.status.state !== "not_ready" && this.status.state !== "dead";
};

Machine.prototype.disconnect = function (callback) {
    this.driver.disconnect(callback);
};

Machine.prototype.toString = function () {
    return "[Machine Model on '" + this.driver.path + "']";
};

// Run the provided Job object (see db.js)
Machine.prototype.runJob = function (job) {
    db.File.getByID(
        job.file_id,
        function (err, file) {
            if (err) {
                // TODO deal with no file found
            } else {
                log.info("Running file " + file.path);
                this.status.job = job;
                this._runFile(file.path);
            }
        }.bind(this)
    );
};

// Run a ghost (dry-run) pass. `job` is a transient Job (see db.js) that is
// never stored; `filename` is the file to run; `zLift` (optional, OpenSBP
// files only) raises this one run in Z without changing any saved setting.
Machine.prototype.runGhost = function (job, filename, zLift) {
    log.info("Ghost run of " + filename + (zLift ? " lifted Z" + zLift : ""));
    this.status.job = job;
    this._ghostZLift = zLift || 0;
    this._runFile(filename);
    // _runFile drops the job when it refuses to run (file missing,
    // interlock). Nothing else will end a ghost job then, so end it here
    // and let it clean up after itself.
    if (this.status.job !== job) {
        job.fail(function () {});
    }
};

// Set the preferred units to the provided value ('in' or 'mm')
// Changing the preferred units is a heavy duty operation. See below.
Machine.prototype.setPreferredUnits = async function (units, lastunits, callback) {
    let callbackCalled = false; // Flag to track if callback has been called

    const safeCallback = (err) => {
        if (!callbackCalled && callback) {
            callbackCalled = true;
            callback(err);
        }
    };

    try {
        // check to see whether the driver has a changeUnits argument that = null or undefined and if so, skip the change
        if (lastunits !== units && config.driver.changeUnits) {
            units = u.unitType(units); // Normalize units
            var uv = null;
            switch (units) {
                case "in":
                    log.info("Changing default units to INCH");
                    uv = 0;
                    break;

                case "mm":
                    log.info("Changing default units to MM");
                    uv = 1;
                    break;

                default:
                    log.warn('Invalid units "' + units + '" found in machine configuration.');
                    break;
            }
            if (uv !== null) {
                // Wrap asynchronous operations in a Promise to get updated G2 position dispaly at right time
                await new Promise((resolve, reject) => {
                    config.driver.changeUnits(
                        uv,
                        function () {
                            log.info("Done setting driver units");

                            async.eachSeries(
                                this.runtimes,
                                function runtime_set_units(item, callback) {
                                    log.info("Setting preferred units for " + item);
                                    if (item.setPreferredUnits) {
                                        return item.setPreferredUnits(units, callback);
                                    }
                                    callback();
                                }.bind(this),
                                function (err) {
                                    if (err) {
                                        reject(err);
                                    } else {
                                        log.debug("All runtimes have set units.");
                                        resolve();
                                    }
                                }
                            );
                        }.bind(this)
                    );
                });
                // After all async operations complete, trigger the update
                log.debug("Triggering machine position update after all configurations.");
                this.driver.updateMachinePosition();
            } else {
                safeCallback(null);
            }
        } else {
            safeCallback(null);
        }
        this.emit("status", this.status); // emit a status change
    } catch (e) {
        log.warn("Couldn't access driver configuration...");
        log.error(e);
        try {
            this.driver.setUnits(uv);
        } catch (e) {
            safeCallback(e);
        }
    }
    safeCallback(null);
};

// Retrieve the G-Code output for a specific file ID.
// If the file is a g-code file, just return its contents.
// If the file is a shopbot file, instantiate a SBPRuntime, run it in simulation, and return the result
Machine.prototype.getGCodeForFile = function (filename, callback) {
    var ext = null;
    fs.readFile(
        filename,
        "utf8",
        function (err, data) {
            if (err) {
                log.error("Error reading file " + filename);
                log.error(err);
                return;
            } else {
                ext = path.extname(filename).toLowerCase();

                if (ext == ".sbp") {
                    /*
				if(this.status.state != 'idle') {
					return callback(new Error('Cannot generate G-Code from OpenSBP while machine is running.'));
				}*/

                    //this.setRuntime(null, function() {});

                    // Because preview is not a real runtime, we need to insert and track start points for SBP commands
                    var tx = this.driver.status.posx;
                    var ty = this.driver.status.posy;
                    var tz = this.driver.status.posz;
                    // The simulation runs in a separate process (see
                    // runtime/sim_service.js) so a large file does not hold
                    // up the engine while its preview is prepared.
                    simService.simulate(
                        { kind: "sbp", code: data, start: { x: tx, y: ty, z: tz }, want: { gcode: true } },
                        function (err, result) {
                            if (result && result.partial) {
                                log.warn("Preview simulation truncated for " + filename + " (likely unbounded GOTO/loop); rendering partial result.");
                            }
                            callback(err, result && result.gcode);
                        }
                    );
                } else {
                    fs.readFile(filename, callback);
                }
            }
        }.bind(this)
    );
};

// Run a file given a filename on disk.  Choose the runtime that is appropriate for that file.
Machine.prototype._runFile = function (filename) {
    var ext = path.extname(filename).toLowerCase();

    // A ghost-run Z lift applies to this run only. Take it now, so that a
    // run refused below cannot leave it behind for the next one, and hand
    // it to the runtime on every run so a normal job always gets zero.
    var zLift = this._ghostZLift || 0;
    this._ghostZLift = 0;
    if (this.sbp_runtime) {
        this.sbp_runtime.pendingZLift = ext === ".sbp" ? zLift : 0;
    }

    // Guard: the file must actually exist on disk. A job whose file was removed
    // (e.g. an update wiped /opt/fabmo/files while the job DB survived) would
    // otherwise throw an uncaught ENOENT deep in the runtime and crash the
    // engine — and with an auto-running queue that becomes a crash loop. Fail
    // the job gracefully instead. This is the single chokepoint for both
    // direct runs and queued/auto-fired jobs.
    if (!fs.existsSync(filename)) {
        log.error("_runFile: job file not found on disk: " + filename);
        this.status.job = null;
        this.disarm();
        // Pass the message as stateinfo: setState with no stateinfo
        // DELETES status.info, which would silently eat this warning.
        this.setState(this, "idle", {
            message: "Job file not found on disk — it may have been removed. Please re-upload the file.",
        });
        this.emit("status", this.status);
        return;
    }

    // Interlock pre-scan. Both Machine.runFile (direct) and Machine.runNextJob
    // (queue) converge here, so this is the single chokepoint to refuse files
    // that would turn on the spindle while an interlock input is active.
    // Motion-only files still run -- the firmware feedhold pauses them until
    // the interlock clears.
    if (this.isInterlockInputActive() && !interlockBypass) {
        try {
            var contents = fs.readFileSync(filename, "utf8");
            if (fileContainsSpindleStart(contents)) {
                var msg = "Spindle start blocked: the interlock is disengaged. Engage the interlock before running a job that turns on the spindle.";
                log.warn("_runFile: refused -- interlock active and file contains spindle-start: " + filename);
                this.status.job = null;
                this.disarm();
                // Pass the message as stateinfo: setState with no stateinfo
                // DELETES status.info, which was silently eating this warning.
                this.setState(this, "idle", { message: msg });
                this.emit("status", this.status);
                return;
            }
        } catch (e) {
            log.warn("_runFile: pre-scan read failed (" + e.message + "); proceeding without scan");
        }
    }

    // Defensive: clear any stale per-job state on the SBP runtime singleton
    // before starting a new top-level job. A prior job that ended abnormally
    // (E-stop, motor fault, driver disconnect) can leave file_stack/program
    // populated, which would contaminate this run's _analyzeLabels.
    if (ext === ".sbp" && this.sbp_runtime && typeof this.sbp_runtime._resetForTopLevelRun === "function") {
        this.sbp_runtime._resetForTopLevelRun();
    }

    // Save pre-run state for restoration after the run
    this._preRunUnits = config.machine.get("units");
    
    // Deep-copy the machine config values that get modified by unit changes
    // so we can restore them after the run completes
    try {
        this._preRunMachineConfig = {
            envelope: JSON.parse(JSON.stringify(config.machine.get("envelope") || {})),
            manual: JSON.parse(JSON.stringify(config.machine.get("manual") || {})),
            units: config.machine.get("units"),
            last_units: config.machine.get("last_units")
        };
    } catch (e) {
        log.warn("_runFile: failed to save preRunMachineConfig: " + e);
        this._preRunMachineConfig = null;
    }

    // Set the user-friendly filename from the job object, if available
    if (this.status.job && this.status.job.name) {
        // Job name is the user-friendly name (e.g., "test36.sbp")
        // Don't overwrite if runtime has already set it
        if (!this.sbp_runtime.currentFilename && !this.gcode_runtime.currentFilename) {
            if (ext === ".sbp") {
                this.sbp_runtime.currentFilename = this.status.job.name;
            } else {
                this.gcode_runtime.currentFilename = this.status.job.name;
            }
        }
    }

    // Choose the appropriate runtime based on the file extension
    var runtime = this.gcode_runtime;
    if (ext === ".sbp") {
        runtime = this.sbp_runtime;
    }

    // Submitted jobs always run in normal (non-debug) mode — clear any
    // leftover sim flag from a previous /code debug run.
    if (this.sbp_runtime && "simulation_mode" in this.sbp_runtime) {
        this.sbp_runtime.simulation_mode = false;
        this.status.simulation_mode = false;
        this.status.simulated_inputs = {};
    }

    // Set the appropriate runtime
    this.setRuntime(runtime, function (err, runtime) {
        if (err) {
            return log.error(err);
        }
        runtime.runFile(filename);
    });
};

// Set the active runtime
// If the selected runtime is different than the current one,
// disconnect the current one, and connect the new one.
Machine.prototype.setRuntime = function (runtime, callback) {
    runtime = runtime || this.idle_runtime;
    try {
        if (runtime) {
            if (this.current_runtime != runtime) {
                if (this.current_runtime) {
                    this.current_runtime.disconnect();
                }
                this.current_runtime = runtime;
                runtime.connect(this);
                global.CUR_RUNTIME = runtime;
            }
        } else {
            this.current_runtime = this.idle_runtime;
            this.current_runtime.connect(this);
        }
    } catch (e) {
        log.error(e);
        setImmediate(callback, e);
    }
    setImmediate(callback, null, runtime);
};

// Return a runtime object given a name
// TODO - these names should be properties of the runtimes themselves, and we should look-up that way
//        (cleaner and better compartmentalized)
Machine.prototype.getRuntime = function (name) {
    switch (name) {
        case "gcode":
        case "nc":
        case "g":
            this.overrideLimit = false;
            return this.gcode_runtime;
        case "opensbp":
        case "sbp":
            this.overrideLimit = false;
            return this.sbp_runtime;
        case "manual":
            return this.manual_runtime;
        default:
            this.overrideLimit = false;
            return null;
    }
};

// Tell the user (once) when a rotary axis has wound so far from its table base position
// that G2 can no longer place it to the step -- see rotaryRebase in util.js. Called with
// the machine position read on arriving at idle. Zeroing or setting the axis takes the
// turns back out; the warning is re-armed once the axis is back inside the limit.
//   mpo - machine position object from G2
Machine.prototype._warnRotaryPrecision = function (mpo) {
    var past;
    try {
        past = u.rotaryAxesPastStepLimit(mpo, config.driver._cache);
    } catch (e) {
        return;
    }
    if (past.length === 0) {
        this._rotaryPrecisionWarned = false;
        return;
    }
    var names = past
        .map(function (p) {
            return p.axis + " (about " + p.turns + " turns)";
        })
        .join(", ");
    log.warn("Rotary axis beyond exact step range of the motion controller: " + JSON.stringify(past));
    // Shown only at idle and never over another message; if it cannot be shown now it is
    // left un-latched so the next arrival at idle tries again.
    if (this._rotaryPrecisionWarned || this.status.state !== "idle" || this.status.info) {
        return;
    }
    this._rotaryPrecisionWarned = true;
    this.info_id += 1;
    this.status.info = {
        id: this.info_id,
        message:
            "Rotary axis " + names + " has turned a long way from its Table Base position. " +
            "Beyond this the motion controller can no longer position it precisely and motion may become rough. " +
            "Zero the axis or set its location to reset the turn count; the axis will not move.",
    };
    this.emit("status", this.status);
};

// Change the overall machine state
// source - The runtime requesting the change
// newstate - The state to transition to
// stateinfo - The contents of the 'info' field of the status report, if needed.
Machine.prototype.setState = function (source, newstate, stateinfo) {
    var details_newstate = newstate;
    this.fireButtonDebounce = false;
    if (source === this || source === this.current_runtime) {
        if (newstate === "idle" || newstate === "running") {
            this.status.resumeRefused = null;
        }
        // Set the info field
        // status.info.id is the info field id - it helps the dash with display of dialogs
        if (stateinfo) {
            this.status.info = stateinfo;
            this.info_id += 1;
            this.status.info.id = this.info_id;
            // An error that will be shown to the user is worth a saved log. This is
            // the one place every such error passes through, so it replaces the
            // dashboard's per-browser auto-save (which fired once per tab, and
            // again on every page reload). Throttled in the log module.
            if (stateinfo.error) {
                logModule.saveCurrentLogThrottled("error", null, function (err, filename, throttled) {
                    if (!err && !throttled) {
                        log.info("Log saved on error: " + filename);
                    }
                });
            }
        } else {
            // If the info field is unspecified, we clear the one that's currently in place
            delete this.status.info;
        }

        switch (newstate) {
            case "idle":
                // Beginning a change to the idle state:
                // Go ahead and request the current machine position and write it to disk. This
                // ... is done regularly, so that if the machine is powered down it retains the current position
                if (this.status.quitFlag === true && this.current_runtime === this.manual_runtime) {
                    this.current_runtime.executeCode({ cmd: "exit" });
                } else {
                    switch (this.status.state) {
                        case "limit":
                        case "interlock":
                        case "driverFault":
                        case "lock":
                            log.debug("Initially skip cases of input-hit processing");
                            break;
                        default:
                            // [We should be in some state other than idle, but allow redundancy
                            // ... for a few cases such as coming out of probing on Stop input]
                            log.debug("... otherwise send final lines from machine");
                            // Spindle off at idle must be explicit and immediate. M30's own
                            // spindle_stop is queued in G2's planner (_exec_program_finalize) and
                            // executes ~2s later — and a new job started inside that window
                            // flushes it, carrying a live spindle into the next file. gc:"m5"
                            // clears G2's spindle model synchronously (so spph can't resume it);
                            // the direct out writes drop the physical outputs without waiting on
                            // the queue. out2 (Spindle 2) has no M30 semantics at all and would
                            // otherwise stay on indefinitely.
                            this.driver.command({ gc: "m5" });
                            this.driver.command({ out1: 0 });
                            this.driver.command({ out2: 0 });
                            this.driver.command({ out4: 0 }); // Permissive relay
                            outputPolicy.onFileEnd(this); // Configurable per-output file-end policy (skips 1/2/4)
                            this.driver.command({ gc: "m30" }); // Generate End
                            log.debug("call MPO from machine");
                            this.driver._primed = false; // * important to clear for unusual endings
                            this.driver.resumePending = false; // * important to clear for unusual endings
                            this.driver.get(
                                "mpo",
                                function (err, mpo) {
                                    if (config.instance) {
                                        config.instance.update({
                                            position: mpo,
                                        });
                                    }
                                    this._warnRotaryPrecision(mpo);
                                }.bind(this)
                            );
                            if (this.current_runtime != this.idle_runtime) {
                                this.setRuntime(null, function () {});
                            }
                            if (this.status.state === "manual") {
                                this.overrideLimit = false; // remove any temporary limit override
                            }
                            if (this.status.state === "probing") {
                                log.debug("Handle case of disrupted probe");
                                // this.status.quitFlag = true;
                            }
                    }
                    if (this.status.state === "manual") {
                        this.overrideLimit = false; // remove any temporary limit override
                    }
                }

                // Clear the fields that describe a running job
                this.status.nb_lines = null;
                this.status.line = null;

                // TODO - What's going on here?
                if (this.action) {
                    switch (this.action.type) {
                        case "nextJob":
                            break;
                        default:
                            this.authorize();
                            break;
                    }
                }
                this.action = null;

                break;
            case "paused":
                if (this.status.state != newstate) {
                    //set driver in paused state
                    this.driver.pause_hold = true;
                    // Save the position to the instance configuration.  See note above.
                    this.driver.get("mpo", function (err, mpo) {
                        if (config.instance) {
                            config.instance.update({ position: mpo });
                        }
                    });
                    // On a PAUSE (hold) check for specific input actions (stops and interlocks)
                    // Set a more detailed state processing for user displays and limit overrides
                    // ... will be immediately re-processed through here
                    var interlockRequired = true; // ... hard coded here; may need to manipulate at some point (no longer in configs)
                    // A program's own PAUSE/DIALOG with the tool standing on a
                    // limit switch stays a pause (see limitIsOnlyStanding).
                    var standing = limitIsOnlyStanding(this);
                    let isInterlocked = checkForInterlocks(this, undefined, standing); // check switches when setting machine state (parallels arming)
                    if (standing && checkForInterlocks(this) === "limit" && isInterlocked !== "limit") {
                        log.warn("Paused with a Limit input ON and no feedhold: tool is standing on a limit switch; not a limit hit.");
                    }
                    if (interlockRequired && isInterlocked && !interlockBypass) {
                        this.interlock_action = null;
                        this.driver.ok_to_disconnect = true;
                        switch (isInterlocked) {
                            case "limit":
                                details_newstate = "limit";
                                break;
                            case "interlock":
                                // "interlock" no longer transitions into a blocking state;
                                // it only restricts spindle-start outputs at the runtime
                                // command sites. Leave the paused state in place.
                                break;
                            case "driverFault":
                                details_newstate = "driverFault";
                                break;
                            case "stop":
                                details_newstate = "lock";
                                break;
                        }
                    }
                }
                break;
            case "running":
                // Detect idle->running specifically — paused->running and other
                // transitions back into running shouldn't re-fire ON policies.
                // status.state is still the previous state at this point;
                // it gets updated to newstate after the switch (line ~1553).
                if (this.status.state === "idle") {
                    outputPolicy.onFileStart(this);
                }
                this.status.resumeFlag = false;
                break;
            case "limit":
            case "lock":
            case "interlock":
            case "driverFault":
                this.status.resumeFlag = false;
                break;
            case "dead":
                this.status.out4 = 0;
                log.error("G2 is dead!");
                break;
            default:
                break;
        }

        this.status.lastState = this.status.state;
        newstate = details_newstate;
        this.status.state = newstate;
    } else {
        log.warn("Got a state change from a runtime that's not the current one. (" + source + ")");
    }
    this.emit("status", this.status); // ##==> Emit STATUS REPORT // primary; also from runtimes

    if (this.status.info && this.status.info["timer"]) {
        this.pauseTimer = setTimeout(
            function () {
                this.resume(function (err, msg) {
                    if (err) {
                        log.error(err);
                    } else {
                        log.info(msg);
                    }
                });
                this.pauseTimer = false;
                this.driver.resumePending = false;
            }.bind(this),
            this.status.info["timer"] * 1000
        );
    }
};


// Watch for pause requests that are not taking effect, and keep them from burying the log.
//
// A client that sees the machine still running after a pause asks again. If the pause never takes
// (the controller is not acting on the feedhold), the requests keep coming: an older dashboard sent
// about 150 a second, and the two log lines per request pushed everything else out of the log
// buffer in under 20 seconds -- including whatever went wrong in the first place.
//
// An "episode" is a run of pause requests that arrive while the machine is still running. In one:
//   - the first PAUSE_LOG_FIRST requests are logged as usual; later ones are only counted;
//   - once the first request is PAUSE_NOT_TAKEN_MS old, log ONCE what the engine sees from the
//     controller, so the reason is on record.
// The episode ends when a request finds the machine no longer running, or after PAUSE_EPISODE_GAP_MS
// with no request.
//
// Returns true if this request should be logged in the normal way.
var PAUSE_LOG_FIRST = 5;
var PAUSE_NOT_TAKEN_MS = 3000;
var PAUSE_EPISODE_GAP_MS = 10000;
Machine.prototype._notePauseRequest = function (stillRunning) {
    var now = Date.now();
    var ep = this._pauseEpisode;
    if (ep && (!stillRunning || now - ep.last > PAUSE_EPISODE_GAP_MS)) {
        if (ep.count > PAUSE_LOG_FIRST) {
            log.info(
                "pause requests: " + ep.count + " in " + ((ep.last - ep.first) / 1000).toFixed(1) +
                    "s while the machine stayed running" + (ep.reported ? " (reported above)" : "")
            );
        }
        ep = this._pauseEpisode = null;
    }
    if (!stillRunning) {
        return true;
    }
    if (!ep) {
        ep = this._pauseEpisode = { first: now, last: now, count: 0, reported: false };
    }
    ep.count += 1;
    ep.last = now;
    if (!ep.reported && now - ep.first >= PAUSE_NOT_TAKEN_MS) {
        ep.reported = true;
        var d = this.driver || {};
        var ds = d.status || {};
        log.warn(
            "PAUSE NOT TAKING EFFECT: " + ep.count + " requests over " + ((now - ep.first) / 1000).toFixed(1) +
                "s and the machine is still '" + this.status.state + "'. Controller as the engine sees it: stat=" +
                ds.stat + " hold=" + ds.hold + " pause_flag=" + !!d.pause_flag + " inFeedHold=" + !!ds.inFeedHold +
                " connected=" + !!d.connected + " in_cycle=" + !!d.context +
                " ms_since_last_data=" + (d._lastDataReceived ? now - d._lastDataReceived : "n/a") +
                " runtime=" + (this.current_runtime ? String(this.current_runtime) : "none")
        );
    }
    return ep.count <= PAUSE_LOG_FIRST;
};

// Pause the machine
Machine.prototype.pause = function (callback) {
    var stillRunning = this.status.state === "running" || this.status.state === "probing";
    var logIt = this._notePauseRequest(stillRunning);
    if (logIt) {
        log.info("pause requested (state=" + this.status.state + ")");
    }
    if (stillRunning) {
        if (this.current_runtime) {
            if (logIt) {
                log.info("====> Handling .pause in Machine, to cur_runtime.pause()");
            }
            this.current_runtime.pause();
            callback(null, "paused");
        } else {
            log.warn("Not pausing: no runtime");
            callback("Not pausing because no runtime provided");
        }
    } else if (this.status.state === "paused") {
        //clear any timed pause
        if (this.pauseTimer) {
            clearTimeout(this.pauseTimer);
            this.pauseTimer = false;
            this.setState(this, "paused", { message: "Paused in a 'Pause' programmed in your file" });
        } else {
            this.current_runtime.pause();
        }
        callback(null, "paused");
    } else {
        log.warn("Not pausing: machine state is '" + this.status.state + "', not running");
        callback("Not pausing because machine is not running");
    }
};

// Quit
Machine.prototype.quit = function (callback) {
    // Release Pause hold if present
    this.driver.pause_hold = false;
    this.status.inFeedHold = false;
    this.status.resumeFlag = false;
    this.status.quitFlag = true;
    if (this.pauseTimer) {
        clearTimeout(this.pauseTimer);
        this.pauseTimer = false;
    }
    this.disarm();

    // Quitting from the idle state dismisses the 'info' data
    switch (this.status.state) {
        case "idle":
            delete this.status.info;
            this.status.quitFlag = false;
            this.emit("status", this.status);
            break;

        case "interlock":
            this.action = null;
            this.setState(this, "idle");
            break;

        case "driverFault":
            this.action = null;
            this.setState(this, "idle");
            break;

        case "lock":
            this.action = null;
            this.setState(this, "idle");

            break;

        case "limit":
            this.overrideLimit = true; ////## Only place that override is set; as user has selected QUIT
            this.action = null;
            this.setState(this, "idle");
            break;

        case "armed":
            this.action = null;
            this.setState(this, "idle");
            break;
    }
    // Cancel the currently running job, if there is one
    if (this.status.job) {
        this.status.job.pending_cancel = true;
    }
    if (this.current_runtime) {
        log.info("Quitting the current runtime...");
        this.status.quitFlag = false;
        this.current_runtime.quit();
        if (callback) {
            callback(null, "quit");
        }
    } else {
        log.warn("No current runtime!");
        if (callback) {
            callback("Not quiting because no current runtime");
        }
    }
};

// Resume from the paused state (during the resume process, a nested feedhold may occur)
Machine.prototype.resume = function (callback, input = false) {
    if (this.driver.pause_hold) {
        //Release driver pause hold
        this.driver.pause_hold = false;
    }

    //clear any timed pause
    if (this.pauseTimer) {
        clearTimeout(this.pauseTimer);
        this.pauseTimer = false;
    }
    this.arm(
        {
            type: "resume",
            input: input,
        },
        config.machine.get("auth_timeout")
    );
    if (callback) {
        callback(null, "resumed");
    } else {
        this.driver.resumePending = false; // * important to clear for multiple stackbreaks
        this.status.hold = 0  // maybe redundant with g2core?
        this.emit("status", this.status);
        log.debug("Undefined callback passed to resume; cleared resumePending");
    }
};

// Run a file from disk. The interlock pre-scan happens in _runFile, the
// chokepoint both this path and runNextJob converge on.
// filename - full path to the file to run
Machine.prototype.runFile = function (filename, bypassInterlock) {
    interlockBypass = bypassInterlock;
    if (!bypassInterlock) {
        interlockBypass = false;
    }
    this.arm(
        {
            type: "runFile",
            payload: {
                filename: filename,
            },
        },
        config.machine.get("auth_timeout")
    );
};

// Run the next job in the queue
// callback is called when the tool is armed for the run, NOT when the job is complete.
Machine.prototype.runNextJob = function (callback) {
    interlockBypass = false;
    db.Job.getPending(
        function (err, pendingJobs) {
            if (err) {
                return callback(err);
            }
            if (pendingJobs.length > 0) {
                // arm() throws synchronously when state is busy (e.g. rapid
                // double-fire from the queue UI). Catch it here so the error
                // surfaces through the callback instead of escaping the db
                // callback boundary as an uncaught exception.
                try {
                    this.arm(
                        {
                            type: "nextJob",
                        },
                        config.machine.get("auth_timeout")
                    );
                } catch (e) {
                    return callback(e);
                }
                callback();
            } else {
                callback(new Error("No pending jobs."));
            }
        }.bind(this)
    );
};

// Executes a "code" on a specific runtime.
// runtimeName - the name of a valid runtime
//        code - can be anything, it is runtime specific.
//               example: if you pass gcode to the gcode runtime, it runs g-code.
//     options - optional. { debug: true } enables input simulation on the SBP runtime.
Machine.prototype.executeRuntimeCode = function (runtimeName, code, options) {
    interlockBypass = false;
    options = options || {};
    runtime = this.getRuntime(runtimeName);
    if (runtime === undefined) {
        log.debug("Rejecting attempt to execute runtime code with no defined runtime.");
        log.debug(JSON.stringify(code));
        return;
    }

    // Interlock pre-scan for direct sbp/gcode submissions (editor "Run code",
    // /code API). The runtime would otherwise hit our spindle-start block at
    // the SO/M3 command site and report it as a parser-style error with a
    // line number, which obscures the real cause. Catching it up front lets
    // us surface a clean "interlock active" message instead. Manual-runtime
    // code (jog buttons, output toggles) is gated at its own chokepoints.
    if (runtimeName !== "manual" && typeof code === "string" && this.isInterlockInputActive()) {
        if (fileContainsSpindleStart(code)) {
            var msg = "Spindle start blocked: the interlock is disengaged. Engage the interlock before running code that turns on the spindle.";
            log.warn("executeRuntimeCode: refused (" + runtimeName + ") -- interlock active and code contains spindle-start");
            this.info_id += 1;
            this.status.info = { id: this.info_id, message: msg };
            this.emit("status", this.status);
            return;
        }
    }
    var needsAuth = runtime.needsAuth(code);
    // Authorize scope: the manual runtime handles jog buttons, on-screen
    // keypad, and keyboard arrow keys. "Open the drawer" and bare safety
    // commands never need auth; per-jog commands respect auth_scope —
    // "all" keeps them gated, "file_only" exempts them. When still gated
    // and not yet authorized, the dashboard shows a soft overlay over the
    // manual drawer instead of the popup modal.
    if (needsAuth && runtimeName === "manual") {
        var manualCmd = code && code.cmd;
        var alwaysAllowed =
            manualCmd === "enter" || manualCmd === "exit" ||
            manualCmd === "stop" || manualCmd === "quit" ||
            manualCmd === "maint";
        // Output toggles (spindle, dust collection, etc.) stay gated in
        // every scope — they trigger physical accessories that warrant
        // the strong popup prompt.
        var alwaysGated = manualCmd === "output";
        var scope = config.machine.get("auth_scope") || "all";
        if (alwaysAllowed) {
            needsAuth = false;
        } else if (!alwaysGated && scope === "file_only") {
            needsAuth = false;
        }
    }
    if (needsAuth) {
        if (this.status.auth) {
            return this._executeRuntimeCode(runtimeName, code, options);
        } else {
            this.arm(
                {
                    type: "runtimeCode",
                    payload: {
                        name: runtimeName,
                        code: code,
                        options: options,
                    },
                },
                config.machine.get("auth_timeout")
            );
        }
    } else {
        this._executeRuntimeCode(runtimeName, code, options);
    }
};

// Just run this SBP code immediately
// string  - the code to run
// options - optional. { debug: true } runs in input-simulation mode.
Machine.prototype.sbp = function (string, options) {
    this.executeRuntimeCode("sbp", string, options);
};

// Just run this gcode immediately
// string - the gcode to run
Machine.prototype.gcode = function (string) {
    this.executeRuntimeCode("gcode", string);
};

// Handle loading and updating any machine accessories such as spindleVFD, etc (this called in the start sequence)
//
// options.autoConfigureSpindle - true on a first/clean start and on the first
//   start after an engine update. In that mode, if there is no spindle
//   settings file in /fabmo-def, or the file is there but the VFD fails to
//   start from it, we run the same "Detect & Configure Spindle" pipeline the
//   operator can run from ConfigManager > Machine. If that finds nothing it
//   removes any stale settings file. On a normal start (flag false) a missing
//   settings file simply means "no spindle configured" and we don't touch the
//   serial bus at all.
//
// Order of events (nothing here blocks engine startup; the caller doesn't
// wait on this promise): status listener is attached first so every state
// change below reaches clients, then bind -> load -> connect, then (auto mode
// only) the probe. The probe can take several seconds per template; the
// dashboard just sees the spindle as disabled until it finishes.
Machine.prototype.startAccessories = async function (options) {
    options = options || {};
    var autoConfigure = !!options.autoConfigureSpindle;

    // Attach the status listener once, before anything can emit.
    spindle.on("statusChanged", (spindlestatus) => {
        this.status.spindle = spindlestatus;
        this.emit("status", this.status);
    });

    log.info("Initializing spindle system..." + (autoConfigure ? " (auto-configure enabled for this start)" : ""));

    var started = false;
    if (spindle.hasSettings()) {
        try {
            // Ensure USB-RS485 adapter is bound to its kernel driver so a tty
            // exists; updates the settings file COM_PORT if the live path
            // differs from what's stored.
            await spindle.ensureAdapterBound();
            await spindle.loadVFDSettings();
            await spindle.connectVFD();
            started = true;
            log.info("Spindle system ready");
        } catch (error) {
            // Spindle has already logged its own clean error message
            log.debug("Spindle did not start from settings file: " + error.message);
        }
    } else if (!autoConfigure) {
        spindle.setUnconfigured("no settings file at " + vfdProbe.SETTINGS_PATH);
    }

    if (!started && autoConfigure) {
        log.info("Spindle not started - running Detect & Configure Spindle...");
        try {
            var result = await spindle.configureSpindle();
            if (result.ok) {
                log.info("Spindle auto-configured: " + result.template + " on " + result.ttyPath);
            } else {
                var failed = (result.steps || []).filter((s) => !s.ok).pop();
                var detail = failed ? " (" + failed.name + ": " + failed.detail + ")" : "";
                log.info("Spindle auto-configure found no working VFD" + detail);
            }
        } catch (error) {
            log.warn("Spindle auto-configure failed: " + error.message);
        }
    }

    if (!started && !autoConfigure) {
        log.debug("Continuing without spindle functionality");
    }
};

// Set up the USB-drive checker
Machine.prototype.startUSBDriveManager = function () {
    this.usbDriveChecker = setInterval(() => {
        try {
            //log.debug("Checking for USB drive...");
            this.checkUSBDrive((err, drive) => {
                if (err) {
                    log.error("Error checking for USB drive: " + err);
                } else {
                    if (drive) {
                        //log.info("USB drive detected: " + drive);
                        this.status.usbDrive = drive;
                        this.emit("status", this.status);
                    } else {
                        //log.info("No USB drive detected.");
                        if (this.status.usbDrive) {
                            delete this.status.usbDrive;
                            this.emit("status", this.status); // Emit status to clear the USB drive
                        }
                    }
                }
            });
        } catch (error) {
            log.error("Exception while checking for USB drive: " + error);
        }
    }, 5000);
};

let drivePresenceReported = false;
let driveAbsenceReported = false;
// Function to determine if a USB drive is currently mounted on this Raspberry Pi server
Machine.prototype.checkUSBDrive = function (callback) {
    const usbMountPath = "/media"; // Base mount point for USB drives on Linux

    fs.readdir(usbMountPath, (err, entries) => {
        if (err) {
            log.error(`Error reading USB mount directory (${usbMountPath}): ${err.message}`);
            return callback(null, false); // No USB drive detected
        }

        // Filter out hidden files and directories (those starting with ".")
        const visibleEntries = entries.filter((entry) => !entry.startsWith("."));

        // Check each subdirectory under /media for USB drives with content
        const checkSubdirectories = (index) => {
            if (index >= visibleEntries.length) {
                if (!driveAbsenceReported) {
                    log.info("No USB drive with content detected.");
                    drivePresenceReported = false;
                    driveAbsenceReported = true;
                }
                return callback(null, false); // No USB drive with content found
            }

            const subdirectoryPath = path.join(usbMountPath, visibleEntries[index]);

            fs.readdir(subdirectoryPath, (err, subEntries) => {
                if (err || !subEntries || subEntries.length === 0) {
                    checkSubdirectories(index + 1);
                } else {
                    // Check each entry in the subdirectory for USB drives with content
                    const checkContent = (subIndex) => {
                        if (subIndex >= subEntries.length) {
                            // No valid USB drive found in this subdirectory, move to the next one
                            return checkSubdirectories(index + 1);
                        }

                        const usbDrivePath = path.join(subdirectoryPath, subEntries[subIndex]);

                        fs.readdir(usbDrivePath, (err, driveContents) => {
                            if (err || !driveContents || driveContents.length === 0) {
                                // If the drive is empty or inaccessible, check the next entry
                                checkContent(subIndex + 1);
                            } else {
                                // Found a USB drive with content
                                if (!drivePresenceReported) {
                                    log.info(`USB drive with content detected at: ${usbDrivePath}`);
                                    driveAbsenceReported = false;
                                    drivePresenceReported = true;
                                }
                                return callback(null, usbDrivePath);
                            }
                        });
                    };

                    checkContent(0); // Start checking entries in the subdirectory
                }
            });
        };

        checkSubdirectories(0); // Start checking subdirectories under /media
    });
};

// Directly set the spindle speed as an accessory (for use with any runtime)
// spindle speed / spindle RPM are currently limited HERE for command sent from DRO
//  and in tools.js for OpenSBP; typically the VFD itself will have its own smaller spread
Machine.prototype.spindleSpeed = function (new_RPM) {
    if (new_RPM >= 100 && new_RPM <= 30000) {
        try {
            log.info("----> new speed: " + new_RPM);
            spindle.setSpindleVFDFreq(new_RPM);
        } catch (error) {
            log.error("Failed to pass new RPM: " + error);
        }
    }
};


// Set a Feed Rate Override Request for injection into G2 "driver"
// ... handle this with a debounce type procedure so that the driver is not overwhelmed with commands and G2 has time to update
Machine.prototype.frOverride = function (new_override) {
    //log.info("====> frOverride called with: " + new_override);
    //log.info("====> Value check: " + (new_override >= 5 && new_override <= 300));
    //log.info("====> Driver state: pause_flag=" + this.driver.pause_flag + ", stat=" + this.driver.status.stat);
    
    // G2 firmware caps feed rate override at 2.00 (200%)
    if (new_override >= 5 && new_override <= 200) {
        try {
            log.info("----> new override CMD sent: " + new_override);
            var cmd_to_G2 = "{fro:" + (new_override / 100).toFixed(2) + "}";
            this.driver.command(cmd_to_G2);
        } catch (error) {
            log.error("Failed to pass new Override: " + error);
        }
    } else {
        log.warn("====> Override value out of range (5-200): " + new_override);
    }
};

// UNUSED: Handle updating status on changes from opensbpConfig or elsewhere
// ... at some point we may need to watch other things, start something like this from engine.js start sequence
Machine.prototype.watchConfig = function () {
    // sbpConfig.on("configChanged", function (newConfig) {
    //     console.log("Configuration has changed:", newConfig);
    //     // Trigger a machine status update to clean up displays
    //     this.emit("status", this.status);
    // });
};

/*
 * ----------------------------------------------
 * Functions below require authorization to run
 * Don't call them unless the tool is authorized!
 * ----------------------------------------------
 *
 * For documentation of these functions, see their corresponding "public" methods above.
 */

Machine.prototype._executeRuntimeCode = function (runtimeName, code, options) {
    options = options || {};

    // Interlock pre-scan at the actual choke point. The outer executeRuntimeCode
    // also checks, but when auth is required it arms the action and fire() calls
    // _executeRuntimeCode later, bypassing the outer check.
    if (runtimeName !== "manual" && typeof code === "string" && this.isInterlockInputActive()) {
        if (fileContainsSpindleStart(code)) {
            var msg = "Spindle start blocked: the interlock is disengaged. Engage the interlock before running code that turns on the spindle.";
            log.warn("_executeRuntimeCode: refused (" + runtimeName + ") -- interlock active and code contains spindle-start");
            this.info_id += 1;
            this.status.info = { id: this.info_id, message: msg };
            this.emit("status", this.status);
            return;
        }
    }

    runtime = this.getRuntime(runtimeName);
    if (runtime) {
        var applyOptions = function (rt) {
            if (rt && typeof rt === "object" && "simulation_mode" in rt) {
                rt.simulation_mode = !!options.debug;
                if (this.status) {
                    this.status.simulation_mode = rt.simulation_mode;
                    this.status.simulated_inputs = rt.simulated_inputs || {};
                }
            }
        }.bind(this);

        if (this.current_runtime == this.idle_runtime) {
            this.setRuntime(
                runtime,
                function (err, runtime) {
                    if (err) {
                        log.error(err);
                    } else {
                        applyOptions(runtime);
                        runtime.executeCode(code);
                    }
                }.bind(this)
            );
        } else {
            applyOptions(this.current_runtime);
            this.current_runtime.executeCode(code);
        }
    }
};

Machine.prototype._resume = function (input) {
    switch (this.status.state) {
        case "interlock":
            if (this.interlock_action && this.interlock_action.type != "resume") {
                this.arm(this.interlock_action);
                this.interlock_action = null;
                return;
            }
            break;
        case "lock":
            if (this.interlock_action && this.interlock_action.type != "resume") {
                this.arm(this.interlock_action);
                this.interlock_action = null;
                return;
            }
            break;
    }
    if (this.current_runtime) {
        this.current_runtime.resume(input);
    }
};

Machine.prototype._runNextJob = function (force, callback) {
    if (this.isConnected()) {
        if (this.status.state === "armed" || force) {
            log.info("Running next job");
            db.Job.dequeue(
                function (err, result) {
                    if (err) {
                        log.error(err);
                        callback(err, null);
                    } else {
                        log.info("Running job " + JSON.stringify(result));
                        this.runJob(result);
                        callback(null, result);
                    }
                }.bind(this)
            );
        } else {
            callback(new Error("Cannot run next job: Machine not idle"));
        }
    } else {
        callback(new Error("Cannot run next job: Driver is disconnected."));
    }
};

// Setup a transform-on warning that is available in status
Machine.prototype._updateStatusFromDriver = function (status) {
    // Update the base status fields.
    // NOTE: this copies ONLY keys that already exist in this.status (see its
    // init in the constructor). A G2 status-report field that isn't declared
    // there is SILENTLY DROPPED here — it reaches the server from the driver
    // but never propagates to clients, with no error. To expose a new SR field
    // end-to-end: (1) request it in config/g2_config.js sr:{...} (and ensure
    // G2core's max-SR size fits it), (2) add it to this.status here. The
    // websocket layer forwards the whole object, so no change is needed there.
    for (var key in status) {
        if (key in this.status) {
            this.status[key] = status[key];
        }
    }

    // Propagate limitsEnabled to status so dashboard can style limit inputs correctly
    // (effective value: reflects a VN override while a file has one in place)
    this.status.limitsEnabled = this.getLimitsEnabled();

    // Add transform warning to status
    // Check if any transforms are enabled
    try {
        // Check if config.opensbp is initialized before accessing it
        if (config.opensbp && config.opensbp.get) {
            var transforms = config.opensbp.get('transforms');
            if (transforms) {
                this.status.transformsEnabled =
                    transforms.rotate.apply ||
                    transforms.scale.apply ||
                    transforms.move.apply ||
                    transforms.shearx.apply ||
                    transforms.sheary.apply ||
                    transforms.interpolate.apply ||
                    transforms.level.apply ||
                    false;
            } else {
                this.status.transformsEnabled = false;
            }
        } else {
            // Config not yet initialized, default to false
            this.status.transformsEnabled = false;
        }
    } catch (e) {
        log.warn('Could not read transform state: ' + e);
        this.status.transformsEnabled = false;
    }
    
    // Working coordinates in force (SC), for the indicator in the top bar.
    this.status.coordinates = this._coordinatesInForce();

    // Emit the status with the new transform state
    this.emit("status", this.status);
};

// What SC has in force, as {base, added, names} (see work_offsets.describe).
// Zeroing since the last SC is counted in (zeroing at table base means the
// user zero is in force). Worked out again only when the stored coordinates
// or the G55 offset change; this runs on every status report.
Machine.prototype._coordinatesInForce = function () {
    try {
        if (!config.machine || !config.machine.get || !config.driver || !config.driver.get) return null;
        var stored = config.machine.get("coordinates");
        if (!stored) return null;
        var g55 = {};
        var key = "";
        workOffsets.AXES.forEach(function (ax) {
            g55[ax] = Number(config.driver.get("g55" + ax)) || 0;
            key += g55[ax] + ",";
        });
        var memo = this._coordinatesMemo;
        if (!memo || memo.stored !== stored || memo.key !== key) {
            memo = this._coordinatesMemo = {
                stored: stored,
                key: key,
                value: workOffsets.describe(workOffsets.settle(stored, g55)),
            };
        }
        return memo.value;
    } catch (e) {
        return null;
    }
};

exports.connect = connect;

//Any export below this line is for unit testing purposes only
exports.private_decideNextAction = decideNextAction;
exports.private_checkForInterlocks = checkForInterlocks;
exports.private_feedholdInEffect = feedholdInEffect;
exports.private_Machine = Machine;
