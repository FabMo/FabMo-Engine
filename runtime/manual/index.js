/*
 * runtime/manual/index.js
 *
 * This module defines the ManualRuntime, which is the runtime used for interactive
 * control over the tool, such as would be used by a pendant, or interactive control app.
 */
var log = require("../../log").logger("manual");
var stream = require("stream");
var ManualDriver = require("./driver");
var gestureLog = require("./gesture_log");

// TODO - member of the instance rather than global to this file?!
var currentCmd;

// ManualRuntime constructor
function ManualRuntime() {
    this.machine = null;
    this.driver = null;
    this.fixedQueue = [];
}

ManualRuntime.prototype.toString = function () {
    return "[ManualRuntime]";
};

// pass through function for compatibility with opensbp runtime
// eslint-disable-next-line no-unused-vars
ManualRuntime.prototype.needsAuth = function (s) {
    return true;
};

ManualRuntime.prototype.connect = function (machine) {
    this.machine = machine;
    this.driver = machine.driver;
    this.ok_to_disconnect = true;

    // True while the tool is known to be in motion
    this.moving = false;

    // True while the user intends (as far as we know) for the tool to continue moving
    this.keep_moving = false;

    // Set to true to exit the manual state once the current operation is completed
    this.exit_pending = false;

    // Make sure we haven't got a left-over disconnect flag (clean up when getting rid of global here)
    global.CLIENT_DISCONNECTED = false;

    // Current trajectory
    this.current_axis = null;
    this.current_speed = null;
    this.completeCallback = null;
    this.status_handler = this._onG2Status.bind(this);
    this.driver.on("status", this.status_handler);
};

// Disconnect from the machine model
ManualRuntime.prototype.disconnect = function () {
    if (this.ok_to_disconnect && !this.stream) {
        this.driver.removeListener("status", this.status_handler);
        log.info("Disconnected MANUAL runtime.");
    } else {
        throw new Error("Cannot disconnect while manually driving the tool.");
    }
};

// Hand the machine back to idle after a keypad command arrived with the keypad not open.
//
// THE PROBLEM: the machine sends every command to its current runtime, whatever runtime the command
// was addressed to. A stray keypad command at idle (a second "exit" from the dashboard, a late
// "stop") makes this runtime current just to refuse it. Nothing then makes it not current: only the
// end of a keypad session does that, and there is no session. Every command after it -- a C2 typed
// in the Console, say -- is delivered here and refused ("not entered") until the keypad is opened
// and closed again. (Seen on a tool, Dec 2026: C2 ignored four times after a keyboard jog.)
//
// Only when nothing is in progress: no cycle stream, no enter waiting its turn, machine idle.
ManualRuntime.prototype._releaseIfNotEntered = function () {
    var machine = this.machine;
    if (!machine || this.stream || this._pendingEnter) {
        return;
    }
    if (machine.current_runtime !== this || !machine.status || machine.status.state !== "idle") {
        return;
    }
    log.warn("Keypad runtime is current but the keypad is not open - handing the machine back to idle");
    machine.setRuntime(null, function () {});
};

// Enter the manual drive state (and thus, the machining cycle)
ManualRuntime.prototype.enter = function (mode, hideKeypad) {
    // Guard against re-entry before previous cycle context is cleaned up
    if (this.stream) {
        log.warn("Cannot enter manual mode - stream still active from previous session");
        this._retryEnter(mode, hideKeypad);
        return;
    }

    this.stream = new stream.PassThrough();

    // At a high level, this opens a stream to the driver, that subsequent commands
    // will pump commands into.  When we exit the machining cycle with an M2 or M30,
    // we clean up and exit the manual state.
    this.driver.runStream(this.stream).then(
        function () {
            delete this.stream;
            delete this.helper;
            this.machine.setState(this, "idle");
        }.bind(this)
    );

    // Create a helper that is used to do the pumping of commands.
    this.helper = new ManualDriver(this.driver, this.stream, mode);

    // Soft-limit indicator state (persistent on machine.status, survives arm/disarm)
    this.helper.on(
        "softLimit",
        function (er) {
            log.info("Soft limit reached: " + er.axis + " " + er.dir);
            this.machine.status.softLimit = { axis: er.axis, dir: er.dir };
            this.machine.emit("status", this.machine.status);
        }.bind(this)
    );

    this.helper.on(
        "softLimitClear",
        function () {
            log.info("Soft limit cleared");
            this.machine.status.softLimit = null;
            this.machine.emit("status", this.machine.status);
        }.bind(this)
    );

    // Bumping promptId on each emit lets the dashboard distinguish a fresh
    // prompt request from a sticky status field after dismissal.
    this.helper.on(
        "softLimitOverridePrompt",
        function (er) {
            log.info("Soft limit override prompt: " + er.axis + " " + er.dir);
            var prev = this.machine.status.softLimit || {};
            this.machine.status.softLimit = {
                axis: er.axis,
                dir: er.dir,
                prompt: true,
                promptId: (prev.promptId || 0) + 1,
            };
            this.machine.emit("status", this.machine.status);
        }.bind(this)
    );

    // TODO: Determine if this is needed it currently does nothing
    this.helper.enter().then(
        function () {
            log.debug("** Resolving enter promise **");
        }.bind(this)
    );
    this.machine.status.hideKeypad = hideKeypad;
    this.machine.setState(this, "manual");
};

// An enter that arrived while the previous session was still closing: wait
// for that session's stream to finish, then enter again THROUGH THE MACHINE.
//
// When the old stream finishes, the machine goes idle and switches away from
// this runtime (disconnecting it). Calling this.enter() directly at that point
// opened a new stream on a runtime the machine no longer listened to: the
// "manual" state change was ignored, the stream never ended, and every later
// enter was refused until the engine was restarted. Going back through
// machine.executeRuntimeCode makes this runtime current again first.
var ENTER_RETRY_INTERVAL = 100;
var ENTER_RETRY_LIMIT = 20;
ManualRuntime.prototype._retryEnter = function (mode, hideKeypad) {
    // One wait at a time; the most recent request wins.
    this._pendingEnter = { mode: mode, hideKeypad: hideKeypad, tries: 0 };
    if (this._enterRetryTimer) {
        return;
    }
    var tick = function () {
        this._enterRetryTimer = null;
        var pending = this._pendingEnter;
        if (!pending) {
            return;
        }
        if (this.stream) {
            pending.tries += 1;
            if (pending.tries >= ENTER_RETRY_LIMIT) {
                this._pendingEnter = null;
                log.error("Stream still active after retry, giving up");
                return;
            }
            this._enterRetryTimer = setTimeout(tick, ENTER_RETRY_INTERVAL);
            return;
        }
        this._pendingEnter = null;
        if (this.machine.status.state !== "idle") {
            // Something else took the machine in the meantime (a file, a
            // fault). Don't open the keypad underneath it.
            log.warn("Not retrying manual enter - machine is " + this.machine.status.state);
            return;
        }
        log.info("Stream cleaned up, retrying manual enter");
        this.machine.executeRuntimeCode("manual", { cmd: "enter", mode: pending.mode, hideKeypad: pending.hideKeypad });
    }.bind(this);
    this._enterRetryTimer = setTimeout(tick, ENTER_RETRY_INTERVAL);
};

// Execute a command.  Command structure follows:
// {cmd:"start",axis:"X",speed:2} - Start moving in +X direction at 2ips
// TODO: The 2-axis form of 'start' is bonkers, we should just get to specify an N-dimensional speed vector
// {cmd:"start",axis:"X",speed:2, second_axis:"Y", second_speed:2}
// {cmd:"exit"} - Exit the manual mode (return to idle)
// {cmd:"stop"} - Stop movement, but do not exit the manual mode
// {cmd:"quit"} - Quit motion (from hold w/resume)
// {cmd:"maint"} - Maintain motion along the current vector // 9/2023 now in server, see elsewhere
// {cmd:"nudge_cancel"} - Discard queued fixed moves (the executing one finishes)
// {cmd:"goto",move:{X:1,Y:2,Z:3}} - Go to x,y,z = 1,2,3
// {cmd:"set", move:{X:1,Y:2,Z:3}} - Set current x,y,z to 1,2,3 (No movement)
// {cmd:"output", output:out, value:val} - Set output to value, also uses raw, see driver
// {cmd:"raw", code:code - Runs raw GCode (code.code) on the machine
ManualRuntime.prototype.executeCode = function (code) {
    currentCmd = code.cmd;
    // Don't honor commands if we're not in a position to do so
    switch (this.machine.status.state) {
        case "stopped":
            return;
    }
    log.info("MANUAL CODE!!");
    log.info(JSON.stringify(code));
    // A motion command is proof of a live client — this is the ONLY place
    // the disconnect deadman flag clears (connects don't clear it; see
    // routes/websocket.js). The driving client streams these every ~50ms,
    // so an unrelated socket's disconnect can starve motion for at most one
    // renew tick; a vanished client leaves the flag set and motion stops.
    switch (code.cmd) {
        case "start":
        case "fixed":
        case "goto":
        case "resume":
        case "maint":
            global.CLIENT_DISCONNECTED = false;
            break;
    }
    // Closing the keypad cancels an enter that is still waiting its turn.
    if (code.cmd === "exit") {
        this._pendingEnter = null;
    }
    switch (code.cmd) {
        case "enter":
            this.enter(code.mode, code.hideKeypad || false);
            log.debug("fail on case enter, mode= " + code.mode);
            break;
        default:
            if (!this.helper) {
                log.warn("Can't accept command '" + code.cmd + "' - not entered.");
                this._releaseIfNotEntered();
                return;
            }
            // Once an exit is underway (or the cycle stream is already gone),
            // only "exit" may pass — it carries its own stuck-cycle recovery.
            // A wedged client (lost keyup in a backgrounded tab) keeps
            // streaming start/fixed commands into this window; honoring them
            // re-primes motion or writes to a dead stream.
            if (code.cmd !== "exit" && (this.helper.exiting || this.helper.exited || !this.helper.stream)) {
                log.warn("Can't accept command '" + code.cmd + "' - manual mode is exiting.");
                return;
            }
            switch (code.cmd) {
                case "exit":
                    log.debug("---- MANUAL DRIVE EXIT ----");
                    this.machine.status.softLimit = null;
                    this.helper.exit();
                    break;

                case "start":
                    this.helper.startMotion(code.axis, code.speed, code.second_axis, code.second_speed, code.primary_ratio, code.secondary_ratio);
                    break;

                case "stop":
                    // reason/source: optional diagnostic tags from the
                    // dashboard (how the gesture ended, which input surface).
                    this.helper.stopMotion(gestureLog.clientReason(code.reason), gestureLog.cleanSource(code.source));
                    break;

                case "softLimitOverride":
                    this.helper.setSoftLimitOverride(code.axis);
                    break;

                case "quit":
                    this.helper.quitMove();
                    break;

                case "resume":
                    this.helper.resumeMove();
                    this.machine.setState(this, "manual");
                    break;

                case "maint":
                    this.helper.maintainMotion();
                    break;

                case "goto":
                    this.helper.goto(code.move);
                    break;

                case "set":
                    this.helper.set(code.move);
                    break;

                case "fixed":
                    if (code.dist == null) {
                        break;
                    }
                    this.helper.nudge(code.axis, code.speed, code.dist, code.second_axis, code.second_dist, {
                        typematic: !!code.typematic,
                        snap: code.snap === false ? false : undefined,
                    });
                    break;

                case "nudge_cancel":
                    this.helper.cancelNudges();
                    break;

                case "output":
                    if (!code.out || typeof code.out !== "object") {
                        log.error("Invalid 'out' field in the command:", code);
                        return;
                    }
                    {
                        var blockReason = this.machine.isSpindleStartBlocked(code.out.output, code.out.value);
                        if (blockReason) {
                            log.warn("manual output blocked: " + blockReason + " (out=" + code.out.output + " val=" + code.out.value + ")");
                            // Must carry a fresh id: the dashboard only displays
                            // status.info when info.id differs from the last one
                            // seen, so an id-less info object is never shown.
                            this.machine.info_id += 1;
                            this.machine.status.info = {
                                id: this.machine.info_id,
                                type: "warning",
                                message: blockReason,
                            };
                            this.machine.emit("status", this.machine.status);
                            return;
                        }
                    }
                    // this is a little awkward using the raw system here too, but it's the best way to get the output
                    this.helper.output(code.out.output, code.out.value);
                    break;

                case "raw":
                    this.helper.runGCode(code.code);
                    break;

                default:
                    log.error("Don't know what to do with '" + code.cmd + "' in manual command.");
                    break;
            }
    }
};

// Commands that need to be implemented for runtime interface, but don't do anything
ManualRuntime.prototype.pause = function () {};
ManualRuntime.prototype.quit = function () {
    this.driver.quit();
    this.executeCode({ cmd: "exit" });
};
ManualRuntime.prototype.resume = function () {
    this.driver.resume();
    this.executeCode({ cmd: "resume" });
};

// Internal management of machine status in MANUAL mode
ManualRuntime.prototype._onG2Status = function (status) {
    // Update machine copy of the system status
    for (var key in this.machine.status) {
        if (key in status) {
            this.machine.status[key] = status[key];
        }
    }
    // Detect feedhold during goto moves (including after resume within a goto).
    // Use gotoModeHold flag to reliably identify goto context rather than currentCmd,
    // which gets overwritten by stop/resume commands during feedhold/resume cycles.
    // Guard against re-entering paused state from stale inFeedHold during resume transition.
    if (status.inFeedHold === true && this.helper && this.helper.gotoModeHold) {
        if (this.machine.status.state !== "paused") {
            log.debug("Feedhold detected in goto mode");
            this.machine.setState(this, "paused");
        }
    } else if (
        status.inFeedHold === true &&
        this.helper &&
        // Not a hold from our own stop dance. holdIsOurs() rather than bare
        // stop_pending: stop_pending is cleared on the first stat:6 report,
        // and G2 sends more of them while it decelerates.
        !(typeof this.helper.holdIsOurs === "function" ? this.helper.holdIsOurs() : this.helper.stop_pending) &&
        this.machine.status.state === "manual"
    ) {
        // A feedhold we didn't initiate: a stop/limit/driver-fault input
        // tripped while the keypad was up. G2 stays held until a resume or
        // flush, and the hold pauses the cycle stream, so anything written to
        // it (including exit's M30) just buffers — left in the manual state
        // the keypad could never be dismissed. Hand the hold to setState,
        // which re-classifies "paused" through the interlock table
        // (lock/limit/driverFault) and puts up the standard dialog with a
        // working Resume/Quit. Holds we initiated (stop_pending) and goto
        // holds (above) keep their existing handling.
        log.warn("Input-forced feedhold detected in manual mode - leaving the manual state");
        this.machine.setState(this, "paused");
    }
    // Update machine status further because of inconsistent list match
    this.machine.status.currentCmd = currentCmd;
    this.machine.status.stat = status.stat;
    this.machine.emit("status", this.machine.status);
};

exports.ManualRuntime = ManualRuntime;
exports.ManualDriver = ManualDriver;
