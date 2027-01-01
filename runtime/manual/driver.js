/*
 * runtime/manual/driver.js
 *
 * This module defines ManualDriver, which is a helper object that manages
 * manual control of the machine.  It is the real implementation for the ManualRuntime
 * but exists as a helper so that it can be used inside of other runtimes that need to use the
 * manual state, and want to do it in the same way that the manual runtime does.
 *
 * OVER TIME, Manual has gotten a little crazy because it serves many purposes:
 *  - the Normal Keypad (which is in incremental mode and has relied at different times on
 *      different types of pumping; many acc commands to support keypad extras)
 *      = in the Keypad, the spindle is controlled simply as output 1 (not spph) to avoid interraction with "feedhold"
 *        behaviors; but we still have to turn spph off to prevent feedhold from turnig off the spindle;
 *           this is bad and erratic behavior by g2; a kludge for now
 *  - truly Manual uses for sending individual commands for other purposes, as well as providing
 *      the direct calls for developing other manual motion handlers beyond the normal keypad
 */
var log = require("../../log").logger("manual");
var config = require("../../config");
var fabmoUtil = require("../../util");
var util = require("util");
var events = require("events");
var gestureLog = require("./gesture_log");
var bounds = require("../bounds");
var multiaxisFeed = require("../multiaxis_feed");

// Parameters related to filling the queue, motion, etc.
// These are fussy.
var T_RENEW = 300;
// Per-batch travel = speed × (T_RENEW/60000) × safetyFactor. For button jogs,
// safetyFactor=4 keeps the G2 planner deeply primed so brief timing hiccups
// don't starve motion — but it also stacks ~4 batches of stale path ahead of
// whatever's happening right now, which is invisible for cardinal jogs but
// shows up as multi-second lag when an analog stick sweeps to a new heading.
// For analog motion we run feed ≈ consumption: queue stays ~1 batch deep, so
// ratio updates reach the planner within roughly one T_RENEW window.
var ANALOG_SAFETY_FACTOR = 1.0;
var DEFAULT_SAFETY_FACTOR = 4.0;
// TODO should be in the ManualDriver instance?!
var count = 0;
var RENEW_SEGMENTS = 5;
var RENEW_SEGMENTS_ROTARY = 2; // Fewer, larger segments for ABC rotary axes to provide adequate steps/segment
var DEFAULT_MAX_NUDGES = 3;
// Exit watchdog: g2core parked at stat:3 with an empty planner can swallow an
// M30 that arrives through the streaming path (see the note above G2.sendM30)
// — no stat:4 ever comes, the machining-cycle promise never resolves, and the
// machine is stuck in the manual state. If stat:4 hasn't arrived this long
// after exit() writes its M30, re-send the M30 directly, a bounded number of
// times.
var EXIT_WATCHDOG_INTERVAL = 1000;
var EXIT_WATCHDOG_MAX_CHECKS = 5;
// Queued nudges older than this are discarded instead of executed. A tap that
// queues behind a normally-executing move drains well inside this window; one
// that has sat longer means the queue was wedged (missed status edge, stale
// hold) — bursting the backlog out at that point is how bits get crashed.
var NUDGE_QUEUE_TTL = 3000;

// Firmware velocity-jog watchdog ($jgvto), pinned at every manual enter when
// the cycle exists. Clients heartbeat at ~50ms, so 500ms of host silence is
// decisively "nobody is driving". Mirrors the firmware default on purpose.
var JGV_WATCHDOG_MS = 500;
// How long after our own stop (feedhold + flush) a G2 hold is still presumed
// to be OURS. stop_pending alone can't answer that: the status handler clears
// it on the FIRST stat:6 report, but G2 sends several while it decelerates,
// and the flush that ends the hold lands after them. See holdIsOurs().
var OWN_HOLD_WINDOW_MS = 3000;

// Per-gesture travel cap — the backstop for a client that is confidently
// wrong. The motion lease and the firmware watchdog both feed on the client's
// heartbeat, so a browser that missed a release but stays focused and healthy
// keeps both satisfied forever. What it cannot fake is geometry: no deliberate
// hold needs more commanded travel, on one heading, than the axis is long.
// Each continuous gesture accrues commanded travel (speed x time, per axis);
// past GESTURE_CAP_SPAN_FACTOR x the longest involved axis span it is stopped
// and its heading latched off until the client actually sends a stop (i.e.
// the operator lets go) or commands a different heading.
//   - never trips before GESTURE_CAP_MIN_MS, however small the envelope
//   - axes with no usable envelope span (rotary A/B/C, unset envelope) fall
//     back to a plain time cap, GESTURE_CAP_FALLBACK_MS
//   - machine.manual.gesture_cap = false disables it (field escape hatch)
var GESTURE_CAP_SPAN_FACTOR = 1.5;
var GESTURE_CAP_MIN_MS = 15000;
var GESTURE_CAP_FALLBACK_MS = 120000;
// Largest keep-alive gap that still accrues travel. Clients heartbeat at
// ~50ms; a longer gap is a stall, not commanded motion.
var GESTURE_ACCRUE_MAX_DT_MS = 1000;

// ManualDriver constructor
// The manual driver provides functions for managing the state of the G2 driver while "manually"
// streaming commands to it, as is done when in "pendant" mode or similar
//   drv - The driver instance to manage
//    st - An open stream feeding into an active machining cycle on that driver
function ManualDriver(drv, st, mode) {
    this.stream = st;
    this.driver = drv;
    this.renew_timer = null;
    this.movement_timer = null;
    this.fixedQueue = [];
    this.entered = false;
    this.exited = false;
    this.exiting = false; // Add flag to prevent re-entry
    this.fromFile = false;
    this.gotoModeHold = false;

    // Configurable parameters (read from config in enter(), fall back to defaults)
    this.safetyFactor = DEFAULT_SAFETY_FACTOR;
    this.maxNudges = DEFAULT_MAX_NUDGES;

    // True while the tool is known to be in motion
    this.moving = false;

    // True while the user intends (as far as we know) for the tool to continue moving.
    // Under the motion lease (see _renewMoves) this is a consumable: each renewal
    // tick spends it, and the client's keep-alive stream (startMotion ~every 50ms,
    // or cmd:"maint") must re-assert it. Absence of intent means stop.
    this.keep_moving = false;

    // Planned-position chain for snap-to-grid: axis -> position after all
    // COMMANDED nudges. Dead-reckoned, not sampled - see _snapBase. Cleared
    // whenever any other motion source touches the machine.
    this._snapPlanned = {};

    // Renewal ticks that found no keep-alive since the previous tick. One grace
    // window (total tolerance 2 x T_RENEW against a 50ms client cadence) absorbs
    // GC pauses and a loaded Pi before the lease concludes the client is gone
    // and stops motion.
    this.lease_misses = 0;

    // The live continuous gesture (see the GESTURE_CAP notes above and
    // _trackGesture): heading key, start time, accrued commanded travel.
    // null between gestures. _gestureLatch holds the heading key of a
    // gesture the travel cap stopped, until the client releases it.
    this._gesture = null;
    this._gestureLatch = null;

    // Set to true to exit the manual state once the current operation is completed
    this.exit_pending = false;
    this.stop_pending = false;

    // Planned position: the endpoint of all queued incremental moves.
    // Used to prevent queuing past the boundary (overshoot prevention).
    // Resynced from status when status overtakes planned (moves consumed).
    this.plannedPos = {};

    // The default mode is "normal" (feed the queue with constant movement along a vector)
    if (mode === "raw") {
        this.mode = "raw";
    } else {
        this.mode = "normal";
    }

    this._atBoundary = false;
    // True once LIM has been signaled (or suppressed) for the current press.
    // Reset on stopMotion so the next press into a known boundary can fire LIM.
    this._limShownThisAttempt = false;

    // Per-axis soft-limit overrides granted via setSoftLimitOverride (bypasses
    // both the boundary clip and the startMotion short-circuit). Cleared
    // automatically on keypad exit since the helper is destroyed.
    this.axisOverrides = {};

    // Per-direction count of consecutive boundary pushes. Drives the LIM →
    // override-prompt escalation. Reset when the user moves to a different
    // vector or override is granted.
    this._limPushCount = {};

    // Current trajectory
    this.current_axis = null;
    this.current_speed = null;
    this.completeCallback = null;
    this.status_handler = this._onG2Status.bind(this);

    // Setup to process status reports from G2
    this.driver.on("status", this.status_handler);

    // Listen for the firmware velocity-jog cycle's exit notification. When
    // the cycle has finished ramping down and exited, clear the in-flight
    // flags so subsequent motions can start cleanly. Without this, a stop()
    // → wait → start() sequence in analog mode would short-circuit on
    // stop_pending because we'd never know the firmware had finished.
    this._jogv_exit_handler = function () {
        // A gesture still open here was ended by the FIRMWARE, not by a stop
        // from us: its host-silence watchdog fired (client went quiet) or the
        // cycle was ended underneath us. After an ordinary stop this is a
        // no-op — stopMotion already closed the record.
        this._endGesture("firmware_cycle_exit");
        if (this.analogMode || this.stop_pending) {
            this.moving        = false;
            this.keep_moving   = false;
            this.stop_pending  = false;
            this.analogMode    = false;
            // A keypad-close during a jgv jog pends the exit on the ramp-down
            // (exit() defers while isMoving). The cycle just finished — run
            // the exit now rather than waiting on a stat report to notice.
            if (this.exit_pending) {
                this.exit();
            }
        }
    }.bind(this);
    this.driver.on("jogv_exit", this._jogv_exit_handler);
}
util.inherits(ManualDriver, events.EventEmitter);

// Enter the machining cycle
// This does a little setup too (sets manual state jerk values, etc)
// TODO: Pass the setup stuff in?  (In case runtimes want to do things differently?)
// Returns a promise that resolves on exit
ManualDriver.prototype.enter = function () {
    if (this.entered) {
        return;
    }
    this.driver.manual_hold = true;
    switch (this.mode) {
        case "normal":
            // Unit-aware fallback for the manual XY/Z jerk. The stored
            // manual.xy_jerk / z_jerk are kept in the current unit system
            // (machine_config converts them on a unit change), so the default
            // must match too: 100 in/min^3 is 2540 mm/min^3 (×25.4).
            var jerkDefault = config.machine._cache.units === "in" ? 100 : 2540;
            // Retrieve the manual-mode-specific jerk settings and apply them (temporarily) for this manual session
            var jerkXY = config.machine._cache.manual.xy_jerk || jerkDefault;
            var jerkZ = config.machine._cache.manual.z_jerk || jerkDefault;
            // A/B/C have no keypad-specific jerk, so pull from the general
            // machine (opensbp) jerk config — the same source exit() restores
            // XY/Z from. This makes sure the extra/rotary axes jog at their
            // configured rate instead of whatever (often low) value the firmware
            // was last left with. C is NOT restored on exit: it is set to the
            // general config value, not temporarily overridden.
            // A and B can have a keypad-specific jerk (manual.a_jerk /
            // b_jerk; 0 = use the general value). Restored on exit.
            var jerkA = config.machine._cache.manual.a_jerk || config.opensbp._cache.a_maxjerk || 50;
            var jerkB = config.machine._cache.manual.b_jerk || config.opensbp._cache.b_maxjerk || 50;
            var jerkC = config.opensbp._cache.c_maxjerk || 50;
            // Read configurable manual control parameters
            this.safetyFactor = config.machine._cache.manual.safety_factor || DEFAULT_SAFETY_FACTOR;
            this.maxNudges = config.machine._cache.manual.max_nudges || DEFAULT_MAX_NUDGES;
            this.stream.write("{xjm:" + jerkXY + "}\n");
            this.stream.write("{yjm:" + jerkXY + "}\n");
            this.stream.write("{zjm:" + jerkZ + "}\n");
            this.stream.write("{ajm:" + jerkA + "}\n");
            this.stream.write("{bjm:" + jerkB + "}\n");
            this.stream.write("{cjm:" + jerkC + "}\n");
            this.stream.write("{spph:false}\n"); // turn off spph so G2 feedhold doesn't turn off spindle
            // Pin the velocity-jog watchdog explicitly rather than trusting
            // whatever the board was last left with — it is the deadman for
            // every jgv jog this session. Only when the capability probe
            // confirmed the cycle exists (an unknown key would error).
            if (this.driver.jgv_supported === true) {
                this.stream.write("{jgvto:" + JGV_WATCHDOG_MS + "}\n");
            }
            // Send "dummy" move to prod the machine into issuing a status report
            this.stream.write("M0\nG91\n G0 X0 Y0 Z0\n");
            this.driver.prime();
            break;
        case "raw":
            this.stream.write("M0\n");
            this.driver.prime();
            break;
        default:
            log.warn("Unknown manual drive mode on enter: " + this.mode);
            break;
    }
    this.entered = true;
    var that = this;
    return new Promise(function(resolve, reject) {
        that._promiseResolve = resolve;
        that._promiseReject = reject;
    });
};

// Exit the machining cycle
// This stops motion if it is in progress, and restores the settings changed in enter()
ManualDriver.prototype.exit = function () {
    // Prevent multiple simultaneous exits
    if (this.exiting) {
        log.debug("Exit already in progress - ignoring duplicate exit command");
        return;
    }
    
    if (this.isMoving()) {
        // Don't exit yet - just pend.
        log.debug("Pending the exit");
        this.exit_pending = true;
        this.stopMotion("manual_exit");
    } else {
        log.debug("Executing immediate exit");
        
        // Set flag immediately to prevent re-entry
        this.exiting = true;
        
        this.driver.manual_hold = false;

        // Check if stream exists before trying to write to it
        if (!this.stream) {
            log.warn("Stream already closed during manual exit - skipping stream writes");
            // If the machining cycle is still parked at stat:3, the M30 from a
            // previous exit was swallowed and the cycle never ended — re-send
            // it directly so the cycle promise can resolve and the machine can
            // leave the manual state.
            if (this.driver.status.stat === this.driver.STAT_STOP) {
                log.warn("Machining cycle still at stat:3 - re-sending M30 directly");
                this.driver._write("M30\n");
            } else if (this.driver.status.stat === this.driver.STAT_HOLDING) {
                // An input-forced hold is pinning the cycle (any M30 from a
                // previous exit is parked behind it). End the hold: the flush
                // parks the cycle at stat:3, and the watchdog restarted here
                // re-sends the M30 there.
                log.warn("Machining cycle holding during manual exit - flushing the hold");
                if (typeof this.driver.discardStreamBacklog === "function") {
                    this.driver.discardStreamBacklog();
                }
                this.driver._write("%\n");
                this._startExitWatchdog();
            }
            this._done();
            return;
        }

        // An input-forced feedhold (a stop/limit input tripped while the
        // keypad was up) pauses the cycle stream: every line written below —
        // the M30 included — would just buffer there and the cycle would never
        // end, leaving the machine stuck in the manual state. End the hold
        // first: discard any motion parked in the stream, then flush. The
        // flush parks the cycle at stat:3, the stream resumes, and the exit
        // lines flow. Holds from our own stop dance (stop_pending) resolve
        // themselves — their flush is already in flight — and a pending quit
        // (\x04) supersedes all of this.
        if (
            !this.holdIsOurs() &&
            !this.driver.quit_pending &&
            (this.driver.pause_flag || this.driver.status.stat === this.driver.STAT_HOLDING)
        ) {
            log.warn("Manual exit requested while G2 is holding - flushing the hold so the exit can land");
            if (typeof this.driver.discardStreamBacklog === "function") {
                this.driver.discardStreamBacklog();
            }
            this.driver.queueFlush(
                function () {
                    this.driver._write("%\n"); // Will send flush as callback
                }.bind(this)
            );
        }

        switch (this.mode) {
            case "normal":
                // Restore the sbp_runtime config settings for jerk
                var jerkXY = config.opensbp._cache.xy_maxjerk || 75;
                var jerkZ = config.opensbp._cache.z_maxjerk || 75;
                this.stream.write("{xjm:" + jerkXY + "}\n");
                this.stream.write("{yjm:" + jerkXY + "}\n");
                this.stream.write("{zjm:" + jerkZ + "}\n");
                this.stream.write("{ajm:" + (config.opensbp._cache.a_maxjerk || 50) + "}\n");
                this.stream.write("{bjm:" + (config.opensbp._cache.b_maxjerk || 50) + "}\n");
                this.stream.write("{spph:true}\n");
                
                // G2 keeps the feed rate in the current units, so no inch->mm
                // conversion here (there used to be one). In current firmware
                // "feed" is read-only and this line has no effect; it stays so
                // the exit sequence G2 sees is unchanged.
                var feedXY = (config.opensbp._cache.movexy_speed || 3) * 60;
                this.stream.write("M100 ({feed:" + feedXY + "})\n");
                break;
            case "raw":
                break;
            default:
                log.warn("Unknown manual drive mode on exit: " + this.mode);
                break;
        }
        
        this.stream.write("G61\n");
        if (this.fromFile) {
            this.stream.write("M0\n");
        } else {
            this.stream.write("M30\n");
            this.stream.write("{out4:0}\n");
            this.stream.write("{out1:0}\n");
        }
        
        this.driver.removeListener("status", this.status_handler);
        this.driver.removeListener("jogv_exit", this._jogv_exit_handler);
        this.exited = true;

        // The M30 above is what ends the machining cycle (stat:4) and lets the
        // machine leave the manual state — watch that it actually lands.
        if (!this.fromFile) {
            this._startExitWatchdog();
        }

        // Give a brief moment for commands to flush
        setTimeout(() => {
            this._done();
        }, 100);
    }
};

// Start motion on the specified axis (and optional second axis) at the specified speed
// TODO - This function should really just take an arbitrary vector
//           axis - The first axis to move (eg "X")
//          speed - The speed in current units
//    second_axis - The second axis to move
//   second_speed - The second axis speed
ManualDriver.prototype.startMotion = function (axis, speed, second_axis, second_speed, primary_ratio, secondary_ratio) {
    // Two callers:
    //   Dashboard (legacy):  ratios omitted. speed is the F value (toolpath);
    //                        per-axis segments use ±1 from the sign of speed
    //                        and second_speed. Encodes cardinals + 45°.
    //   Pendant analog:      ratios provided. speed is still the F value;
    //                        per-axis segments use the signed ratios (each in
    //                        [-1, +1], with sum-of-squares = 1) so any-angle
    //                        diagonals are possible.
    // Internally we collapse these into the same state: currentDirection and
    // second_currentDirection always hold the signed *ratio* (±1 in the legacy
    // case). _renewMoves multiplies by these ratios when emitting segments.
    // Ignore motion requests once an exit is underway or the cycle stream is
    // gone. A wedged client (lost keyup in a backgrounded tab) keeps streaming
    // start keep-alives into this window — honoring one re-primes motion
    // against a pending exit or writes to a dead stream (engine crash).
    if (!this.stream || this.exiting || this.exited || this.exit_pending) {
        log.warn("startMotion(): ignored - manual mode is exiting");
        return;
    }

    // G2 is holding (a stop, limit or driver-fault input tripped, or a
    // pause). The driver does not send anything while it is paused, so a
    // velocity command issued now would wait in its command queue and go
    // out when the hold ends - including when it ends by a quit, after
    // the user has closed the keypad. Drop it. A key that is still held
    // re-sends its start once the hold is over.
    //
    // This comes before the gesture bookkeeping on purpose: a dropped start
    // commands no motion, so it must not open a gesture or count travel
    // toward the cap (a key held through a long hold would trip the cap and
    // then be ignored when the hold ended). It also forgets the last vector
    // sent, so a maint keep-alive after the hold cannot replay a heading the
    // user has since let go of.
    var willUseJGV =
        this.driver.jgv_supported === true && (primary_ratio !== undefined || this._useJGVForKeypad());
    if (willUseJGV && this.driver.pause_flag) {
        log.debug("Ignoring jog start while G2 is holding");
        this._lastJGVVec = null;
        return;
    }

    // Gesture bookkeeping + travel cap. Returns false when this keep-alive
    // belongs to a gesture the cap has stopped (or just stopped): ignore it,
    // or the wedged client's 50ms stream would re-prime motion immediately.
    if (!this._trackGesture(axis, speed, second_axis, second_speed, primary_ratio, secondary_ratio)) {
        return;
    }

    // Continuous motion moves the machine off the nudge pipeline's plan.
    this._invalidateSnapPlanned();

    // Keypad/keyboard route to the firmware velocity-jog cycle. The dashboard
    // sends the legacy signed-speed form (no ratios); when the firmware has
    // CYCLE_JGV, translate it into the analog vector form right here so the
    // keypad gets everything the pendant stick already has: jerk-limited
    // ramps, mid-flight direction changes with no feedhold/flush dance, and
    // the firmware's own host-silence watchdog as the final deadman. `speed`
    // is the toolpath feedrate in both forms, so only the unit-vector
    // components need synthesizing (legacy two-axis means equal per-axis
    // speeds, i.e. a 45-degree diagonal).
    if (primary_ratio === undefined && this._useJGVForKeypad()) {
        if (second_axis) {
            primary_ratio = (speed < 0 ? -1 : 1) * Math.SQRT1_2;
            secondary_ratio = (second_speed < 0 ? -1 : 1) * Math.SQRT1_2;
        } else {
            primary_ratio = speed < 0 ? -1 : 1;
            secondary_ratio = 0;
        }
    }

    var hasRatios = primary_ratio !== undefined;
    var dir = hasRatios ? primary_ratio : (speed < 0 ? -1.0 : 1.0);
    var second_dir = hasRatios ? (secondary_ratio || 0) : (second_speed < 0 ? -1.0 : 1.0);
    speed = Math.abs(speed);
    this.gotoModeHold = false;

    if (this.mode != "normal") {
        throw new Error("Cannot start movement in " + this.mode + " mode.");
    }

    // Analog fast-path. When the caller supplies ratios, drive the firmware's
    // velocity-mode jog cycle directly via {"jgv*":...} commands. The cycle
    // handles its own jerk-limited ramp + watchdog + planner queue depth, so
    // we don't queue G1 segments at all. The pendant's processMotion loop
    // (50 ms cadence) naturally heartbeats inside the firmware watchdog
    // (500 ms default).
    //
    // This runs BEFORE the stop_pending gate because the firmware cycle
    // accepts mid-flight velocity updates — there is no need to wait for a
    // previous stop to finish ramping down. The cycle will simply pick up
    // the new v_target and keep running, which is exactly the behavior we
    // want when the user flicks the stick rapidly between directions.
    //
    // Per-axis velocity = speed × ratio in the host's current display units
    // (in/min if G20, mm/min if G21). The firmware's jgv setter converts to
    // canonical mm/min internally, so units round-trip cleanly.
    // Gate on the capability probe: on firmware without CYCLE_JGV, ratio
    // callers (pendant stick, dashboard virtual joystick) must fall through
    // to the legacy G1 ratio-streaming path below — jgv tokens would just
    // error and the joystick would be dead.
    if (hasRatios && this.driver.jgv_supported === true) {
        var vec = {};
        vec[axis.toLowerCase()] = speed * dir;
        if (second_axis) {
            vec[second_axis.toLowerCase()] = speed * second_dir;
        }

        // Soft-limit speed cap: see _capJGVVec. The uncapped request is what
        // gets remembered, so maintainMotion (cmd:"maint") re-applies the cap
        // against the current position instead of replaying a stale one.
        this._sendJGV(vec);
        this._lastJGVVec = vec;

        // Track minimal state. analogMode is set here AND stays set through
        // any subsequent stopMotion; only the jogv_exit handler clears it,
        // when the firmware actually finishes the cycle. That way a
        // stop→re-engage during ramp-down keeps taking this path.
        this.moving         = true;
        this.keep_moving    = true;
        this.analogMode     = true;
        this.currentAxis    = axis;
        this.currentSpeed   = speed;
        this.currentDirection = dir;
        if (second_axis) {
            this.second_axis = second_axis;
            this.second_currentDirection = second_dir;
        } else {
            this.second_axis = null;
            this.second_currentDirection = null;
        }
        return;
    }

    if (this.stop_pending) {
        return;
    }

    // G2 is in a feedhold we didn't ask for (a limit/stop input fired mid-move).
    // The cycle stream is paused for the duration (CycleContext.pause), so a
    // fresh-start header or segment batch written now would just sit in the
    // stream and replay when the hold ends. Record the intent and write nothing.
    if (this.driver.pause_flag) {
        this.keep_moving = true;
        return;
    }

    // If already at boundary in the same direction, short-circuit: keep the
    // alive flag set and return without writing to G2.
    // Emit LIM only on the first short-circuit since the last stopMotion —
    // i.e. user is deliberately pushing into a known limit, not just arriving.
    // On the second deliberate push we escalate to an override prompt.
    // (Use sign comparison so analog ratios in [-1, +1] match ±1 legacy state.)
    if (this._atBoundary &&
        axis === this.currentAxis &&
        Math.sign(dir) === Math.sign(this.currentDirection || 0) &&
        !this.axisOverrides[axis.toLowerCase()]) {
        if (!this._limShownThisAttempt) {
            this._limShownThisAttempt = true;
            var dirLabel = this.currentDirection < 0 ? "minimum" : "maximum";
            var key = this.currentAxis.toUpperCase() + (this.currentDirection < 0 ? "-" : "+");
            this._limPushCount[key] = (this._limPushCount[key] || 0) + 1;
            if (this._limPushCount[key] === 1) {
                this.emit("softLimit", {
                    axis: this.currentAxis.toUpperCase(),
                    dir: dirLabel,
                });
            } else if (this._limPushCount[key] === 2) {
                // Once per boundary session — count > 2 stays silent so the
                // user isn't pestered after dismissing the modal.
                this.emit("softLimitOverridePrompt", {
                    axis: this.currentAxis.toUpperCase(),
                    dir: dirLabel,
                });
            }
        }
        this.keep_moving = true;
        return;
    }

    // Improved axis switching without debug logging
    if (this.moving) {
        // In-place ratio update: same axes, same F (toolpath), no sign flip on
        // either component. Just refresh currentDirection / second_currentDirection
        // and let the already-scheduled renew_timer pick up the new ratios on
        // its next natural fire. Queuing fresh segments here (on every stick
        // tick at PROCESS_HZ) stacked the G2 planner faster than it could
        // drain, leaving multiple batches of stale direction queued ahead of
        // the user's new direction. Sign flips and axis swaps still fall
        // through to the stop-restart path below.
        var sameAxes = (axis === this.currentAxis) &&
                       ((second_axis || null) === (this.second_axis || null));
        var oldDir = this.currentDirection || 0;
        var oldSecondDir = this.second_currentDirection || 0;
        var primaryFlip = oldDir !== 0 && dir !== 0 && Math.sign(dir) !== Math.sign(oldDir);
        var secondaryFlip = oldSecondDir !== 0 && second_dir !== 0 && Math.sign(second_dir) !== Math.sign(oldSecondDir);
        if (sameAxes && Math.abs(speed - this.currentSpeed) < 0.5 && !primaryFlip && !secondaryFlip) {
            this.currentDirection = dir;
            if (second_axis) this.second_currentDirection = second_dir;
            this.keep_moving = true;
            return;
        }
        // Smooth axis transitions
        if (this._atBoundary) {
            this._atBoundary = false;
            this._limShownThisAttempt = false;
            this._limPushCount = {};
            this.emit("softLimitClear");
        }
        this.plannedPos = {};

        if (this.renew_timer) {
            clearTimeout(this.renew_timer);
            this.renew_timer = null;
        }

        this.currentAxis = axis;
        this.currentSpeed = speed;
        this.currentDirection = dir;

        if (second_axis) {
            this.second_axis = second_axis;
            this.second_currentDirection = second_dir;
        } else {
            this.second_axis = null;
            this.second_currentDirection = null;
        }

        this.renewDistance = speed * (T_RENEW / 60000) * (this.analogMode ? ANALOG_SAFETY_FACTOR : this.safetyFactor);
        // This restart is itself a client command, i.e. a keep-alive: re-assert
        // the lease so the _renewMoves below doesn't see a consumed keep_moving
        // and misread the axis change as a lease miss.
        this.keep_moving = true;
        this.stream.write("G91 F" + this.currentSpeed.toFixed(3) + "\n");
        this._renewMoves("axis_change");
        return;
    } else {
        // Fresh motion start
        if (this._atBoundary) {
            this._atBoundary = false;
            this._limPushCount = {};
            this.emit("softLimitClear");
        }
        this.plannedPos = {};
        if (second_axis) {
            this.second_axis = second_axis;
            this.second_currentDirection = second_dir;
        } else {
            this.second_axis = null;
            this.second_currentDirection = null;
        }

        this.currentAxis = axis;
        this.currentSpeed = speed;
        this.currentDirection = dir;
        this.moving = this.keep_moving = true;
        this.renewDistance = speed * (T_RENEW / 60000) * (this.analogMode ? ANALOG_SAFETY_FACTOR : this.safetyFactor);
        
        this.stream.write("G91 F" + this.currentSpeed.toFixed(3) + "\n" + "G61" + "\n");
        this._renewMoves("start");
    }
};

// ---- Soft-limit speed cap for the firmware velocity-jog cycle ----
//
// JGV is a velocity setpoint, not queued segments, so the planned-position
// clip in _renewMoves doesn't apply. The host instead caps each axis's
// commanded velocity from its remaining margin, using a model of how the
// firmware cycle (FabMo-G2-Core cycle_jgv.cpp) responds to a lower setpoint:
//
//   1. Dead time. The cycle keeps 8 x 25ms segments queued in the planner,
//      and a new setpoint only shapes segments appended behind them, so it
//      reaches the motors ~0.2s later (longer when the feed-rate limit, xfr,
//      holds the tool below the commanded velocity and stretches the queue).
//      Bench logs on firmware 101.57.68 (Nov 2026) show 0.21-0.28s from a
//      setpoint being sent to the tool running at it.
//   2. Pre-fill. When the cycle starts it fills that queue at once with the
//      first setpoint, so the first setpoint is committed for a full queue's
//      worth of travel before any revision can take effect.
//      Setpoints above the feed-rate limit are scaled down before sending
//      (_limitJGVToFeed) precisely so the queue is not stretched: at a 720
//      setpoint against a 300 limit the queue held 0.48s, and a released
//      key coasted ~4".
//   3. Linear ramp. The cycle changes velocity at a fixed rate of axis
//      velocity_max / JGV_RAMP_TIME_S (0.25s). velocity_max is the OpenSBP
//      jog speed (xvm = jogxy_speed * 60).
//
// Two things make the reported margin untrustworthy on its own:
//   - the dead time: the tool is always executing setpoints sent up to LAG
//     ago, and
//   - status reports are not punctual. They normally come every ~100ms, but
//     gaps of 200-450ms were logged (worst right after a cycle starts), during
//     which the tool covered 1.75" on a "current" position that never moved.
// So the cap dead-reckons. It keeps a short history of the setpoints it sent
// per axis and charges against the margin everything sent since LAG before
// that axis's position was last reported - travel that has either happened
// since the report or is still queued:
//
//      travel = integral of |v_sent| from (t_report - LAG) to now
//      m'     = margin - cushion - travel
//      v_safe : v * HOLD + v^2 / (2a) = m',   a = vmax / RAMP
//
// i.e. the fastest speed that can be held for HOLD (a setpoint stays in
// force until the next keep-alive re-evaluates it) and then ramp to zero
// inside m'. On the setpoint that starts the cycle HOLD also covers the
// pre-filled queue. If reports stop arriving the estimate keeps shrinking and the
// axis stops, rather than running on the last position it heard.
//
// The previous cap assumed 0.15s of lag, a punctual position and a
// jerk-limited stop, which let the tool run 0.2-0.7" past the limit.
var JGV_RESPONSE_LAG_S = 0.33;
var JGV_RAMP_TIME_S = 0.25;
// How long a setpoint is assumed to stay in force before the cap gets to
// revise it: two ~50ms keep-alive ticks.
var JGV_HOLD_S = 0.1;
// Status reports are stamped when the engine processes them, which can be
// well after the firmware sampled the position (reports were seen arriving
// in batches). Treat every reported position as at least this old.
var JGV_REPORT_AGE_S = 0.1;
// Slowest speed (inches/s) the cap will command. The taper toward the limit
// is exponential, and left alone it commands ever-smaller speeds (0.002
// in/min was logged). The firmware turns those into segments that take
// seconds each, and its queue of eight then blocks every later setpoint -
// including the one to back away from the limit: the keypad looks locked.
// So the taper ends in a steady creep, and the axis stops once the creep
// itself no longer fits in the remaining margin.
var JGV_CREEP_IN_PER_S = 0.05;

// Fastest speed (units/s) on one axis that can be held for `hold` seconds
// (default JGV_HOLD_S) and then ramp to a stop within `margin` (units),
// given that axis's firmware velocity_max (units/s).
function jgvSafeSpeed(margin, vmax, hold) {
    if (!(margin > 0) || !(vmax > 0)) return 0;
    if (hold === undefined) hold = JGV_HOLD_S;
    var a = vmax / JGV_RAMP_TIME_S;
    return a * (Math.sqrt(hold * hold + (2 * margin) / a) - hold);
}

// Firmware velocity_max for an axis in units/s, as the engine last set it
// (config/opensbp_config.js pushes xvm/yvm/zvm from the jog speeds).
function jgvAxisVmax(axisLower) {
    var sbp = (config.opensbp && config.opensbp._cache) || {};
    var v = sbp[axisLower === "x" || axisLower === "y" ? "jogxy_speed" : "jog" + axisLower + "_speed"];
    return typeof v === "number" && v > 0 ? v : null;
}

// Speed (units/s) the firmware will actually run an axis at for a setpoint:
// the axis feed-rate limit (xfr) clamps it. Unknown limit: no clamp.
function jgvEffectiveSpeed(axisLower, vPerSec) {
    var fr = config.driver && config.driver.get ? config.driver.get(axisLower + "fr") : null;
    if (typeof fr === "number" && fr > 0) {
        var lim = fr / 60;
        return Math.max(-lim, Math.min(lim, vPerSec));
    }
    return vPerSec;
}

// True when no nonzero setpoint is in force on any axis, so the next nonzero
// one starts (or may start) a firmware cycle and gets pre-filled into its
// queue. A re-press moments after a release is treated as a start even
// though the old cycle may still be draining: that only over-reserves.
ManualDriver.prototype._jgvIdle = function () {
    for (var k in this._jgvSent || {}) {
        var h = this._jgvSent[k];
        if (h.length && h[h.length - 1][1] !== 0) return false;
    }
    return true;
};

// Record the setpoints (units/min) just sent to the firmware, per axis.
ManualDriver.prototype._noteJGVSent = function (vec) {
    var now = Date.now();
    var hist = this._jgvSent || (this._jgvSent = {});
    var starting = this._jgvIdle();
    var prefill = this._jgvPrefill || (this._jgvPrefill = {});
    for (var a in vec) {
        var h = hist[a] || (hist[a] = []);
        var v = jgvEffectiveSpeed(a, vec[a] / 60);
        if (starting && v !== 0) {
            (prefill[a] || (prefill[a] = [])).push([now, v]);
        }
        // An entry is "this setpoint from this time on", so a repeat of the
        // one in force adds nothing (and keep-alives repeat constantly).
        if (!h.length || h[h.length - 1][1] !== v) h.push([now, v]);
        // Drop what the reported position already accounts for, keeping the
        // one entry that was in force when the window opened. Pruning against
        // the report time (not the clock) means a long report gap never
        // discards travel that is still unaccounted for.
        var seen = this._jgvPosSeen && this._jgvPosSeen[a];
        var start = (seen ? seen.t : now) - (JGV_RESPONSE_LAG_S + JGV_REPORT_AGE_S) * 1000;
        while (h.length > 1 && h[1][0] <= start) h.shift();
        var pf = prefill[a];
        while (pf && pf.length && pf[0][0] <= start) pf.shift();
    }
};

// Note which axis positions the status report just refreshed. G2 only
// reports values that changed, so a position counts as fresh when it changed
// or when the machine reports itself stopped (the position is then final).
ManualDriver.prototype._noteJGVPositions = function (status) {
    var now = Date.now();
    var seen = this._jgvPosSeen || (this._jgvPosSeen = {});
    var stopped = status.stat === this.driver.STAT_STOP || status.stat === this.driver.STAT_END;
    ["x", "y", "z", "a", "b", "c"].forEach(function (a) {
        var p = status["pos" + a];
        var rec = seen[a];
        if (!rec) {
            seen[a] = { pos: p, t: now };
        } else if (stopped || p !== rec.pos) {
            rec.pos = p;
            rec.t = now;
        }
    });
};

// Travel (units, >= 0) toward `direction` on this axis that is not yet
// reflected in its reported position: everything sent since LAG before the
// position was last refreshed.
ManualDriver.prototype._unreportedJGVTravel = function (axisLower, direction) {
    var h = this._jgvSent && this._jgvSent[axisLower];
    if (!h || !h.length) return 0;
    var now = Date.now();
    var seen = this._jgvPosSeen && this._jgvPosSeen[axisLower];
    var start = (seen ? seen.t : now) - (JGV_RESPONSE_LAG_S + JGV_REPORT_AGE_S) * 1000;
    var travel = 0;
    for (var i = 0; i < h.length; i++) {
        var from = Math.max(h[i][0], start);
        var to = i + 1 < h.length ? h[i + 1][0] : now;
        if (to <= from) continue;
        var toward = h[i][1] * direction;
        if (toward > 0) travel += (toward * (to - from)) / 1000;
    }
    // Queue pre-fill at each cycle start: the first setpoint runs for a
    // queue's worth of time on top of how long it was commanded. That is the
    // same as the setpoint having been in force for LAG before it was sent,
    // so charge the part of that span the window covers.
    var pf = this._jgvPrefill && this._jgvPrefill[axisLower];
    for (var j = 0; pf && j < pf.length; j++) {
        var span = Math.min(pf[j][0] - start, JGV_RESPONSE_LAG_S * 1000);
        var pv = pf[j][1] * direction;
        if (span > 0 && pv > 0) travel += (pv * span) / 1000;
    }
    return travel;
};

// Is software limit checking on right now? The OpenSBP SF override while a file has one in
// effect (machine.softLimitsOverride, e.g. SF,0 ahead of an SK in a file), otherwise the stored
// softlimits_on setting.
function softLimitsEnabled() {
    var machine = config.machine.machine;
    var override = machine ? machine.softLimitsOverride : null;
    if (override !== null && override !== undefined) {
        return override ? true : false;
    }
    return config.machine._cache.softlimits_on ? true : false;
}

// Returns a copy of a jgv vector ({x: units/min, ...}) with each axis capped
// so it can stop at its soft limit. Per-axis (not toolpath) capping lets the
// user slide along a wall: push hard into +X and Y keeps moving. A no-op when
// softlimits_on is false; axes the user has overridden are left alone.
ManualDriver.prototype._capJGVVec = function (vec) {
    var out = {};
    for (var k0 in vec) out[k0] = vec[k0];
    if (!softLimitsEnabled()) return out;

    var manualCfg = config.machine._cache.manual || {};
    // softlimit_cushion (config) parks the tool that much short of the limit.
    var buffer = manualCfg.softlimit_cushion || 0;
    var creep = JGV_CREEP_IN_PER_S * (config.machine._cache.units === "mm" ? 25.4 : 1);

    // The setpoint that starts the firmware cycle is pre-filled into its
    // queue, committing it for that much longer.
    var hold = JGV_HOLD_S + (this._jgvIdle() ? JGV_RESPONSE_LAG_S : 0);

    for (var axisKey in out) {
        var v = out[axisKey];
        if (!v) continue;
        if (this.axisOverrides[axisKey]) continue;
        var dir = v > 0 ? 1 : -1;
        var margin = this._getMargin(axisKey.toUpperCase(), dir);
        if (margin === Infinity) continue;
        var vPerSec = Math.abs(v) / 60;
        // Unknown velocity_max: assume it is no higher than the request,
        // which gives the gentlest (longest) ramp consistent with it.
        var vmax = jgvAxisVmax(axisKey) || vPerSec;
        var usable = margin - buffer - this._unreportedJGVTravel(axisKey, dir);
        var vSafe = jgvSafeSpeed(usable, vmax, hold);
        if (vPerSec <= vSafe) continue;
        if (vSafe < creep) {
            // Creep while a creep-speed setpoint still fits (it is committed
            // for `hold` and then has the queue behind it), otherwise stop.
            vSafe = usable > creep * (hold + JGV_RESPONSE_LAG_S) ? Math.min(creep, vPerSec) : 0;
        }
        out[axisKey] = vSafe ? dir * vSafe * 60 : 0;
    }
    return out;
};

// Scale a jgv vector ({x: units/min, ...}) so no axis exceeds its feed-rate
// limit (xfr...), keeping its direction. The planner would hold the tool to
// that limit anyway; asking for more only stretches the cycle's queue, which
// delays every later setpoint, the stop on key release included.
function limitJGVToFeed(vec) {
    var scale = 1;
    for (var a in vec) {
        var fr = config.driver && config.driver.get ? config.driver.get(a + "fr") : null;
        if (typeof fr === "number" && fr > 0 && Math.abs(vec[a]) > fr) {
            scale = Math.min(scale, fr / Math.abs(vec[a]));
        }
    }
    if (scale === 1) return vec;
    var out = {};
    for (var k in vec) out[k] = vec[k] * scale;
    return out;
}

// Send a jgv vector through the feed-rate and soft-limit caps and remember
// what went out.
ManualDriver.prototype._sendJGV = function (vec) {
    // Never queue a velocity setpoint behind a hold (see startMotion): it
    // would replay when the hold ends.
    if (this.driver.pause_flag) {
        return;
    }
    var capped = this._capJGVVec(limitJGVToFeed(vec));
    this.driver.jogVelocity(capped);
    this._noteJGVSent(capped);
};

// Set the flag that indicates to this driver that motion is still requested along the current heading
// This function only has any effect if the machine is already moving
ManualDriver.prototype.maintainMotion = function () {
    if (this.moving) {
        // A maint keep-alive extends the live gesture, so it accrues travel
        // against the cap exactly like a re-sent start.
        if (this._gesture && !this._accrueGesture(this._gesture.speed)) {
            return;
        }
        this.keep_moving = true;
        // In analog (jgv) mode the deadman is the firmware's host-silence
        // watchdog, which only actual jgv messages feed — re-send the last
        // vector so a client heartbeating with cmd:"maint" (instead of
        // re-sending start) doesn't get auto-stopped mid-jog. The firmware
        // setter is a no-op when the velocity hasn't changed.
        if (this.analogMode && this._lastJGVVec) {
            this._sendJGV(this._lastJGVVec);
        }
    }
};

// True while a G2 feedhold should be attributed to our own stop dance rather
// than to an input (stop/limit/driver fault) tripping. The stop dance is
// feedhold -> one or more stat:6 reports while G2 decelerates -> flush ->
// stat:3. stop_pending covers only the stretch up to the first stat:6 report
// (the status handler clears it there), so the reports that follow looked
// like a hold nobody asked for — and a plain keypad stop, most often when
// reversing direction at speed, popped the input-hold Resume/Quit dialog.
// The stamp set in stopMotion() covers the whole dance; it is cleared when
// the cycle parks (stat:3/4) and expires on its own so a hold that outlives
// the dance is still handed to the input-hold path.
ManualDriver.prototype.holdIsOurs = function () {
    if (this.stop_pending) return true;
    return !!this._ownHoldAt && Date.now() - this._ownHoldAt < OWN_HOLD_WINDOW_MS;
};

// ---- continuous-gesture tracking / travel cap ------------------------------

// Heading identity for a start command: axes and signs. A different key is a
// different gesture as far as the cap is concerned (the operator steered).
function gestureKey(axis, speed, second_axis, second_speed, primary_ratio, secondary_ratio) {
    var hasRatios = primary_ratio !== undefined;
    var s1 = Math.sign(hasRatios ? primary_ratio : speed) || 0;
    var key = String(axis).toLowerCase() + (s1 < 0 ? "-" : "+");
    if (second_axis) {
        var s2 = Math.sign(hasRatios ? secondary_ratio || 0 : second_speed) || 0;
        key += String(second_axis).toLowerCase() + (s2 < 0 ? "-" : "+");
    }
    return key;
}

ManualDriver.prototype._gestureCapEnabled = function () {
    var manual = config.machine._cache.manual;
    return !(manual && manual.gesture_cap === false);
};

// Longest envelope span among the gesture's axes, in the envelope's (display)
// units; null when any involved axis has no usable span (rotary, unset).
ManualDriver.prototype._gestureSpan = function (axis, second_axis) {
    var envelope = config.machine._cache.envelope;
    if (!envelope) return null;
    var span = 0;
    var axes = second_axis ? [axis, second_axis] : [axis];
    for (var i = 0; i < axes.length; i++) {
        var a = String(axes[i]).toLowerCase();
        var s = envelope[a + "max"] - envelope[a + "min"];
        if (!(typeof s === "number" && isFinite(s) && s > 0)) return null;
        if (s > span) span = s;
    }
    return span;
};

// Called for every start command (i.e. every client keep-alive). Opens a
// gesture record on a fresh heading, accrues commanded travel on a
// continuing one, and enforces the cap. Returns false if the command must be
// ignored.
ManualDriver.prototype._trackGesture = function (axis, speed, second_axis, second_speed, primary_ratio, secondary_ratio) {
    var key = gestureKey(axis, speed, second_axis, second_speed, primary_ratio, secondary_ratio);
    if (this._gestureLatch) {
        if (this._gestureLatch === key) {
            return false; // capped; waiting for the client to let go
        }
        this._gestureLatch = null; // a new heading is a deliberate act
    }
    // Per-axis commanded speed (units/min). A two-axis move shares the
    // toolpath speed; the 45-degree split is the conservative (slowest
    // accruing) reading for any-angle analog vectors too.
    var perAxisSpeed = Math.abs(speed) / (second_axis ? Math.SQRT2 : 1);
    var now = Date.now();
    var g = this._gesture;
    if (g && now - g.last > 2 * GESTURE_ACCRUE_MAX_DT_MS) {
        // The record went stale without any stop path closing it (motion
        // ended some way we don't track). Close it rather than let a new
        // gesture inherit its clock.
        this._endGesture("stalled");
        g = null;
    }
    if (!g || g.key !== key) {
        // Fresh gesture, or the operator steered onto a new heading (analog
        // stick sweep): same gesture for logging, new clock for the cap.
        this._gesture = {
            key: key,
            axis: axis,
            second_axis: second_axis || null,
            path: primary_ratio !== undefined ? "analog" : "legacy",
            started: g ? g.started : now,
            capStarted: now,
            last: now,
            travel: 0,
            speed: perAxisSpeed,
            span: this._gestureSpan(axis, second_axis),
        };
        return true;
    }
    return this._accrueGesture(perAxisSpeed);
};

// Accrue commanded travel since the last keep-alive and enforce the cap.
// Returns false if the cap tripped (motion has been stopped).
ManualDriver.prototype._accrueGesture = function (perAxisSpeed) {
    var g = this._gesture;
    if (!g) return true;
    var now = Date.now();
    var dt = Math.min(Math.max(now - g.last, 0), GESTURE_ACCRUE_MAX_DT_MS);
    g.travel += (g.speed / 60000) * dt;
    g.last = now;
    g.speed = perAxisSpeed;
    if (!this._gestureCapEnabled()) return true;
    var held = now - g.capStarted;
    if (held < GESTURE_CAP_MIN_MS) return true;
    var over = g.span != null ? g.travel > g.span * GESTURE_CAP_SPAN_FACTOR : held > GESTURE_CAP_FALLBACK_MS;
    if (!over) return true;
    log.warn(
        "Manual gesture travel cap: " + g.key + " held " + (held / 1000).toFixed(1) + "s, commanded travel " +
            g.travel.toFixed(2) + (g.span != null ? " vs axis span " + g.span : " (no envelope span; time cap)") +
            " - stopping and ignoring this heading until the client releases it"
    );
    var key = g.key;
    this.cancelNudges();
    this.stopMotion("travel_cap");
    this._gestureLatch = key;
    return false;
};

// Close out the live gesture record, logging how it ended. No-op when no
// gesture is live, so every stop path can call it.
ManualDriver.prototype._endGesture = function (reason, source) {
    var g = this._gesture;
    if (!g) return;
    this._gesture = null;
    gestureLog.record({
        reason: reason || "stop",
        source: source || null,
        path: g.path,
        axis: g.axis,
        second_axis: g.second_axis,
        duration_ms: Date.now() - g.started,
        travel: Math.round(g.travel * 1000) / 1000,
    });
};

// Stop all movement
//   reason - (optional) how the gesture ended, for the manual-gesture log:
//            "client:<tag>" from a client stop command, or a server-side tag
//            (lease_expired, client_disconnected, travel_cap, manual_exit).
//            Omitted = an ordinary stop.
//   source - (optional) input surface the client reported (keypad/keyboard/...)
ManualDriver.prototype.stopMotion = function (reason, source) {
    this._endGesture(reason, source);
    // Any stop releases a travel-cap latch: either the client let go, or the
    // motion is being torn down anyway. (The cap sets its latch AFTER its
    // own stopMotion call.)
    this._gestureLatch = null;
    this._invalidateSnapPlanned();
    // Analog (firmware velocity-jog cycle) path: emit jogStop and let the
    // firmware cycle ramp down on its own decel. Don't set stop_pending —
    // the cycle accepts mid-flight velocity updates, so if the user
    // re-engages the stick during the ramp-down we want subsequent
    // startMotion calls to flow straight through to a fresh jogVelocity.
    // The jogv_exit handler will clear analogMode/moving/keep_moving when
    // the cycle actually exits.
    if (this.analogMode) {
        this.driver.jogStop();
        this._noteJGVSent({ x: 0, y: 0, z: 0, a: 0, b: 0, c: 0 });
        this.keep_moving = false;
        this._limShownThisAttempt = false;
        return;
    }

    // Legacy (cardinal/keypad) path: feedhold + queue flush.
    this._ownHoldAt = Date.now();
    this.stop_pending = true;
    this.keep_moving = false;
    this.plannedPos = {};
    // Don't reset _atBoundary here — releasing the button at a limit doesn't
    // change the fact that we're at the limit. It's cleared by startMotion
    // when motion in a different direction begins.
    // Reset _limShownThisAttempt so the next press into a known boundary
    // re-fires the LIM indicator.
    this._limShownThisAttempt = false;
    if (this.renew_timer) {
        clearTimeout(this.renew_timer);
    }
    this.driver.feedHold();
    if (!this.gotoModeHold) {
        this.driver.queueFlush(
            function () {
                this.driver._write("%\n"); // Will send flush as callback
            }.bind(this)
        );
        // queueFlush clears gcode_queue, but segments written while G2 was
        // already holding are parked in the paused cycle stream; drop those
        // too or they replay as soon as the hold ends.
        if (typeof this.driver.discardStreamBacklog === "function") {
            this.driver.discardStreamBacklog();
        }
    }
};

// Stop all movement (also? TODO: What's this all about?)
ManualDriver.prototype.quitMove = function () {
    this._invalidateSnapPlanned();
    this.keep_moving = false;
    this.driver.queueFlush(
        function () {
            this.driver._write("%\n"); // Will send flush as callback
        }.bind(this)
    );
    if (typeof this.driver.discardStreamBacklog === "function") {
        this.driver.discardStreamBacklog();
    }
    if (this.moving) {
        this.stop_pending = true;
        this.driver.quit();
        this.driver.queueFlush();
    } else {
        this.stop_pending = false;
    }
};

ManualDriver.prototype.resumeMove = function () {
    this._invalidateSnapPlanned();
    this.driver.manual_hold = false;
    this.keep_moving = true;
    this.stop_pending = false;
    this.emit("manual");
    this.driver.manualResume();
    this.keep_moving = true;
    if (this.moving) {
        this.driver.resume();
    } else {
        this.stop_pending = false;
    }
};

ManualDriver.prototype.runGCode = function (code) {
    if (this.mode == "raw") {
        ////## section for betaInsert
        log.debug("... possibly converting special codes in betaInsert");
        code = code.replace(/&/g, "\n"); // for use in creating multiple lines
        code = code.replace("^", "\x04\n"); // to insert a kill
        code = code.replace("!", "\x21\n"); // to insert a hold
        code = code.replace("~", "\x7E\n"); // to insert a resume
        code = code.replace("#", "\x18\n"); // to insert RESET-G2
        ////## Not really working right yet if you do a hold
        if (this.moving) {
            log.debug("writing gcode while moving"); ////##
            this.stream.write(code.trim() + "\n");
            this.maintainMotion();
        } else {
            log.debug("writing gcode while static");
            this.moving = true;
            this.stream.write(code.trim() + "\n");
            this.maintainMotion();
            this._renewMoves("start");
        }
    } else {
        throw new Error("Cannot run gcode when in " + this.mode + " mode.");
    }
};

// Go to a specified absolute position
//   pos - Position vector as an object, eg: {"X":10, "Y":5, "F":60} Speed is optionally added
// The speed will be vectored based on the current speed setting on the slider; but limited to axis maximums
ManualDriver.prototype.goto = function (pos) {
    this._invalidateSnapPlanned();
    // We may want to consider whether GOTOs are moves or jogs; for now, they're moves w/speed set by slider (safer)
    //
    // A Go To sends every box of the Keypad, moved or not. Which axes really move is
    // worked out here (more than 0.001 from where the axis is), because it decides the speed:
    //   - X/Y at the slider speed; with Z in the move, the Z speed (lower, safer);
    //   - a rotary axis (A, B, C) no faster than its own move speed. G2 takes F as the
    //     speed along X/Y/Z whenever one of them is in the move, so F is brought down
    //     until the rotary axis keeps to its speed (multiaxis_feed.js).
    // The boxes show fewer places than the position has, so an X, Y or Z that was not
    // touched still differs a hair from where the axis is. G2 would read that as a linear
    // move and turn the rotary axis at its maximum, so in a move with a rotary axis the
    // linear axes that are not moving are left out.
    var AXES = ["X", "Y", "Z", "A", "B", "C"];
    var dist = {};
    AXES.forEach(
        function (key) {
            if (!Object.prototype.hasOwnProperty.call(pos, key)) {
                return;
            }
            var here = this.driver.status["pos" + key.toLowerCase()];
            if (Math.abs(here - pos[key]) > 0.001) {
                dist[key] = pos[key] - here;
            }
        }.bind(this)
    );
    var turning = dist.A !== undefined || dist.B !== undefined || dist.C !== undefined;
    var move = "G90\nG1 ";
    for (var key in pos) {
        if (Object.prototype.hasOwnProperty.call(pos, key)) {
            if (turning && (key === "X" || key === "Y" || key === "Z") && dist[key] === undefined) {
                continue;
            }
            move += key + pos[key] + " ";
        }
    }
    var linearFeed =
        60 * (dist.Z !== undefined ? config.machine._cache.manual.z_fast_speed : config.machine._cache.manual.xy_speed);
    var feed = multiaxisFeed.feedFor(
        dist,
        linearFeed,
        {
            A: 60 * config.opensbp._cache.movea_speed,
            B: 60 * config.opensbp._cache.moveb_speed,
            C: 60 * config.opensbp._cache.movec_speed,
        },
        config.driver && config.driver._cache ? config.driver._cache.plmo : undefined
    );
    move += "F" + Number(feed.toFixed(5));
    this.gotoModeHold = true;
    move += "\nM0\nG91\n";
    this.driver.prime();
    this.stream.write(move);
};

// This function was created to turn outputs on and off from inside the manual runtime
// ... however, output 1 in the Keypad is the only one we are currently handling
// ... for a spindle. We do not use M3 and spc because we don't want the spph spindle handling
// ... because feedholds are used to manage the key action in the Keypad. So we just toggle output 1.
// [NOTE: That in anycase, spph: false may not be working correctly in G2 at this time.]
// Toggle an output in manual [currenting only doing output1 for spindle]so
//   out - Output as a state, eg: {"1":1} or {"1":0} (i.e. using g-code json format)
//   ... such that the short hand version looks like {out1:1}
ManualDriver.prototype.output = function (out, val) {
    var newOut = "";

    newOut = "{out" + out + ":" + val + "}\n";

    log.info("ManualDriver.output called with: " + newOut);
    this.mode = "raw"; // or this.driver.mode = "raw"
    this.stream.write(newOut);
    this.mode = "normal"; // or this.driver.mode = "normal";
};

// Set the machine position to the specified "location"
// TODO: Is it possible that timing could produce an inaccurate position update here???
//   pos - New position vector as an object,  eg: {"X":10, "Y":5}
ManualDriver.prototype.set = function (pos) {
    this._invalidateSnapPlanned();
    var toSet = {};
    var unitConv;
    if (this.driver.status.unit === "in") {
        // inches
        unitConv = 0.039370079;
    } else {
        unitConv = 1;
    }
    // Unit conversion for ABC, which can be disabled(0);rotary(1);linear(2);radius(3).
    // Only a linear axis is a length; G2 takes every other mode in degrees, unconverted.
    var unitConvA = fabmoUtil.isLinearAxisMode(config.driver._cache.aam) ? unitConv : 1;
    var unitConvB = fabmoUtil.isLinearAxisMode(config.driver._cache.bam) ? unitConv : 1;
    var unitConvC = fabmoUtil.isLinearAxisMode(config.driver._cache.cam) ? unitConv : 1;

    if (this.mode === "normal") {
        // var gc = 'G10 L20 P2 ';
        this.driver.get(
            "mpo",
            function (err, MPO) {
                // A rotary axis being set: take the whole turns out of its machine position
                // first (see rotaryRebase in util.js). G2 applies G28.3 in planner order, so
                // this is only done with the Keypad at rest; if anything is still moving the
                // position is left alone and only the offset changes, as before.
                var rebased = "";
                if (!this.moving && this.fixedQueue.length === 0) {
                    [
                        ["A", "a", config.driver._cache.aam],
                        ["B", "b", config.driver._cache.bam],
                        ["C", "c", config.driver._cache.cam],
                    ].forEach(function (ax) {
                        if (pos[ax[0]] === undefined || !fabmoUtil.isRotaryAxisMode(ax[2])) {
                            return;
                        }
                        var rebase = fabmoUtil.rotaryRebase(MPO[ax[1]]);
                        if (rebase) {
                            log.info(
                                "Rotary " + ax[0] + " machine position " + MPO[ax[1]] + " reduced to " + rebase.position
                            );
                            MPO[ax[1]] = rebase.position;
                            rebased += " " + ax[0] + rebase.position;
                        }
                    });
                }
                if (rebased) {
                    this.stream.write("G28.3" + rebased + "\nM0\nG91\n");
                }
                Object.keys(pos).forEach(
                    function (key) {
                        log.debug(key);
                        switch (key) {
                            case "X":
                                toSet.g55x = Number((MPO.x * unitConv - pos[key]).toFixed(5));
                                break;
                            case "Y":
                                toSet.g55y = Number((MPO.y * unitConv - pos[key]).toFixed(5));
                                break;
                            case "Z":
                                toSet.g55z = Number((MPO.z * unitConv - pos[key]).toFixed(5));
                                break;
                            case "A":
                                toSet.g55a = Number((MPO.a * unitConvA - pos[key]).toFixed(5));
                                break;
                            case "B":
                                toSet.g55b = Number((MPO.b * unitConvB - pos[key]).toFixed(5));
                                break;
                            case "C":
                                toSet.g55c = Number((MPO.c * unitConvC - pos[key]).toFixed(5));
                                break;
                            default:
                                log.error("don't understand axis");
                        }
                    }.bind(this)
                );
                config.driver.setMany(
                    toSet,
                    // eslint-disable-next-line no-unused-vars
                    function (err, value) {
                        //total hack to update the positions
                        this.stream.write("G91\nG0\nX0\nG91");
                        this.driver.prime();
                        config.driver.reverseUpdate(
                            ["g55x", "g55y", "g55z", "g55a", "g55b", "g55c"],
                            // eslint-disable-next-line no-unused-vars
                            function (err, data) {}
                        );
                    }.bind(this)
                );
            }.bind(this)
        );
    } else {
        throw new Error("Can't set from " + this.mode + " mode.");
    }
};

// Internal function for handling nudges. (This function called "Fixed" moves in Sb3; there, nudges were
// moves inserted at a Stop in the middle of a file; G2 could allow implementation of this behavior.)
// Nudges are little fixed incremental moves that are usually initiated by a short tap on one of the
// direction keys on a pendant display, or by pressing the direction keys in a specified "fixed" mode
// and executed at the end of the current move.  This is the function that dequeues and executes them.
// Nudges are made fixed and individual by G61.1.
// TODO: Like start above, nudges should be arbritrary vectors rather than axis, second_axis
// Snap base: the position the next nudge measures from. Dead-reckoned from
// commanded moves while the nudge pipeline is the only motion source; live
// status (SR-throttled, ~100ms stale, stalest right after a move ends) is
// used only to seed the chain, after _invalidateSnapPlanned, or as a belt
// when the plan disagrees with reality by more than everything that could
// legitimately still be in flight.
ManualDriver.prototype._snapBase = function (axisLower, increment) {
    var live = this.driver.status["pos" + axisLower];
    var planned = this._snapPlanned[axisLower];
    if (planned === undefined) {
        return live;
    }
    if (live !== undefined && live !== null && Math.abs(planned - live) > (this.maxNudges + 2) * increment) {
        return live;
    }
    return planned;
};

// Any motion source other than the nudge pipeline (continuous jog, goto,
// coordinate set, hold resume/quit) makes the planned chain stale.
ManualDriver.prototype._invalidateSnapPlanned = function () {
    for (var k in this._snapPlanned) {
        if (Object.prototype.hasOwnProperty.call(this._snapPlanned, k)) {
            this._snapPlanned = {};
            return;
        }
    }
};

// --- Snap-to-grid ---------------------------------------------------------
// Fixed-mode nudges walk the coordinate grid: multiples of the nudge
// increment relative to work zero, so taps land on round positions (a 0.100"
// nudge from 26.241" lands on 26.300", then 26.400", ...). Hard-learned
// rules, each paid for with a field bug:
//
//  * All grid math runs on INTEGER line indices. Positions are floats, and
//    offsets built from non-decimal constants (metric plate thicknesses,
//    gear-ratio steps/unit) leave work coordinates microscopically off the
//    decimal grid - comparing float distances produced hair-thin catch-up
//    moves that formatted as "G1 Y0.00000" and a permanently dead button.
//    Floats appear only at the very ends of the computation.
//  * A position within SNAP_ON_LINE_EPS of a line IS on that line, and a
//    tap advances one full line past it. The epsilon is two wire quanta
//    (gcode distances are formatted toFixed(5)), so a snapped move can
//    never round to zero on the wire.
//  * The snapped move never exceeds increment + epsilon and always moves in
//    the commanded direction.
//  * The BASE the snap measures from is PLANNED, not sampled - see
//    _snapBase. Measuring from live status (SR-throttled, stalest right
//    after a move ends - exactly when the next tap arrives) re-snapped
//    back-to-back taps to the same line: partial, zero, and double-partial
//    steps.
var SNAP_ON_LINE_EPS = 2e-5;
// Below this, a distance formats to "0.00000" on the wire - a null move G2
// never executes (and some firmware mishandles). Never write one.
var WIRE_MIN_MOVE = 1e-5;

function snapNudgeDistance(basePos, distance, increment) {
    if (!increment || !distance) return distance;
    var dir = distance > 0 ? 1 : -1;
    var posInGrid = basePos / increment;
    var line = dir > 0 ? Math.ceil(posInGrid) : Math.floor(posInGrid);
    if (Math.abs(line - posInGrid) * increment < SNAP_ON_LINE_EPS) {
        line += dir; // on the line (within dust): step one full line
    }
    return line * increment - basePos;
}

// Returns the number of nudges
ManualDriver.prototype._handleNudges = function () {
    // Pure fixed-mode never runs the continuous renewal loop, so its
    // disconnect check can't help here — without this, a vanished client's
    // typematic backlog keeps stepping the machine for up to NUDGE_QUEUE_TTL.
    if (global.CLIENT_DISCONNECTED && this.fixedQueue.length > 0) {
        log.warn("_handleNudges(): client disconnected - discarding " + this.fixedQueue.length + " queued nudge(s)");
        this.fixedQueue = [];
        return 0;
    }
    // Discard nudges that have waited past NUDGE_QUEUE_TTL. A fresh backlog
    // (taps queued behind an executing move) drains normally; an old one
    // means the queue was wedged and the user has long since concluded the
    // key is dead — executing it now produces motion nobody is asking for.
    if (this.fixedQueue.length > 0) {
        var now = Date.now();
        var fresh = this.fixedQueue.filter(function (m) {
            return !m.queued_at || now - m.queued_at <= NUDGE_QUEUE_TTL;
        });
        if (fresh.length < this.fixedQueue.length) {
            log.warn(
                "_handleNudges(): discarding " + (this.fixedQueue.length - fresh.length) + " stale queued nudge(s)"
            );
            this.fixedQueue = fresh;
        }
    }
    count = this.fixedQueue.length;

    if (this.fixedQueue.length > 0) {
        while (this.fixedQueue.length > 0) {
            var move = this.fixedQueue.shift();
            var axis = move.axis.toUpperCase();

            // Snap-to-grid (see the rules above snapNudgeDistance). The base
            // comes from the planned-position chain, not live status, so
            // back-to-back taps walk consecutive grid lines regardless of
            // report latency. A client that pre-snaps (the XHC wheel sends
            // snap:false with its own computed distance) skips the re-snap
            // but still advances the planned chain.
            //
            // Restricted to X/Y/Z: rotary/ABC axes have a step resolution
            // that doesn't divide the unit grid (e.g. 33.333 steps/deg), so
            // snapping there fights firmware quantization. A/B/C step by the
            // raw increment as specified. Runs before the soft-limit clip so
            // the boundary check applies to the snapped move; the planned
            // chain advances AFTER the clip, by what was actually commanded.
            var axisLower = move.axis.toLowerCase();
            var snapBase = null;
            if ("XYZ".indexOf(axis) >= 0) {
                var increment = Math.abs(move.distance);
                snapBase = this._snapBase(axisLower, increment);
                if (move.snap !== false && snapBase !== undefined && snapBase !== null && increment > 0) {
                    move.distance = snapNudgeDistance(snapBase, move.distance, increment);
                }
            }
            var secondLower = null;
            var secondSnapBase = null;
            if (move.second_axis && move.second_distance) {
                var secondAxis = move.second_axis.toUpperCase();
                if ("XYZ".indexOf(secondAxis) >= 0) {
                    secondLower = secondAxis.toLowerCase();
                    var secondInc = Math.abs(move.second_distance);
                    secondSnapBase = this._snapBase(secondLower, secondInc);
                    if (move.snap !== false && secondSnapBase !== undefined && secondSnapBase !== null && secondInc > 0) {
                        move.second_distance = snapNudgeDistance(secondSnapBase, move.second_distance, secondInc);
                    }
                }
            }

            // Soft-limit gate for nudges. Without this a quick tap could
            // bypass the boundary check that startMotion/_renewMoves enforce.
            // Same escalation as continuous jog: silent clip → LIM → prompt.
            // (Second-axis nudges only check the primary axis, matching
            // _renewMoves; a mixed-override two-axis nudge is a rare case.)
            if ("XYZ".indexOf(axis) >= 0
                && config.machine._cache.envelope
                && softLimitsEnabled()
                && !this.axisOverrides[axis.toLowerCase()]) {
                var dir = move.distance < 0 ? -1 : 1;
                var distAbs = Math.abs(move.distance);
                var margin = this._getMargin(axis, dir);
                var key = axis + (dir < 0 ? "-" : "+");
                var dirLabel = dir < 0 ? "minimum" : "maximum";

                if (margin <= 0) {
                    // Already at boundary — block the nudge and escalate.
                    this._limPushCount[key] = (this._limPushCount[key] || 0) + 1;
                    this._atBoundary = true;
                    this.currentAxis = axis;
                    this.currentDirection = dir;
                    if (this._limPushCount[key] === 1) {
                        this.emit("softLimit", { axis: axis, dir: dirLabel });
                    } else if (this._limPushCount[key] === 2) {
                        this.emit("softLimitOverridePrompt", { axis: axis, dir: dirLabel });
                    }
                    continue;
                }
                if (distAbs > margin) {
                    // Silent first arrival — clip the nudge to the boundary.
                    move.distance = dir * margin;
                    this._atBoundary = true;
                    this.currentAxis = axis;
                    this.currentDirection = dir;
                } else if (this._atBoundary) {
                    // Nudge fits with headroom — left the boundary.
                    this._atBoundary = false;
                    this._limPushCount = {};
                    this.emit("softLimitClear");
                }
            }

            // Dead-move floor: anything under the wire quantum formats as a
            // zero-length move G2 never executes (and some firmware
            // mishandles null moves). Clip can legitimately shrink a move
            // this far at a boundary - skip it entirely, write nothing.
            var largest = Math.abs(move.distance);
            if (move.second_axis && move.second_distance) {
                largest = Math.max(largest, Math.abs(move.second_distance));
            }
            if (largest < WIRE_MIN_MOVE) {
                log.debug("_handleNudges(): dropping sub-wire-quantum move (" + largest + ")");
                continue;
            }

            // Advance the planned-position chain by what is actually being
            // commanded (post-snap, post-clip) - the base for the next tap.
            if (snapBase !== undefined && snapBase !== null) {
                this._snapPlanned[axisLower] = snapBase + move.distance;
            }
            if (secondLower && secondSnapBase !== undefined && secondSnapBase !== null) {
                this._snapPlanned[secondLower] = secondSnapBase + move.second_distance;
            }

            this.moving = true;
            this.keep_moving = false;

            if ("XYZABC".indexOf(axis) >= 0) {
                var moves = ["G91 G61.1"]; // set to exact fixed distance
                if (move.second_axis) {
                    var second_axis = move.second_axis.toUpperCase();
                    if (move.speed) {
                        moves.push(
                            "G1 " +
                                axis +
                                move.distance.toFixed(5) +
                                " " +
                                second_axis +
                                move.second_distance.toFixed(5) +
                                " F" +
                                move.speed.toFixed(3)
                        );
                    } else {
                        moves.push(
                            "G0 " +
                                axis +
                                move.distance.toFixed(5) +
                                " " +
                                second_axis +
                                move.second_distance.toFixed(5)
                        );
                    }
                } else {
                    if (move.speed) {
                        moves.push("G1 " + axis + move.distance.toFixed(5) + " F" + move.speed.toFixed(3));
                    } else {
                        moves.push("G0 " + axis + move.distance.toFixed(5));
                    }
                }
                moves.forEach(
                    function (move) {
                        this.stream.write(move + "\n");
                    }.bind(this)
                );
            }
        }
        this.driver.prime();
    } else {
        this.moving = this.keep_moving = false;
    }
    return count;
};

// Issue a nudge (small fixed move).
// Don't queue more than maxNudges (configurable), to keep the machines behavior from running away.
// ie: You shoudln't be allowed to queue 50 nudges during a long slow move, and see them execute at the end.
//              axis - The first axis to move (eg "X")
//             speed - The speed in current units
//          distance - The length of the nudge
//       second_axis - The second axis to move
//   second_distance - The second axis speed
ManualDriver.prototype.nudge = function (axis, speed, distance, second_axis, second_distance, opts) {
    // Same exit gate as startMotion: a typematic loop in a backgrounded tab
    // keeps firing nudges after the user is gone — never queue against an
    // exiting cycle.
    if (!this.stream || this.exiting || this.exited || this.exit_pending) {
        log.warn("nudge(): ignored - manual mode is exiting");
        return;
    }
    if (this.fixedQueue.length >= this.maxNudges) {
        log.warn("fixedMove(): Move queue is already full!");
        return;
    }
    var move = { axis: axis, speed: speed, distance: distance, queued_at: Date.now() };
    if (second_axis) {
        move.second_axis = second_axis;
        move.second_distance = second_distance;
    }
    if (opts && opts.snap === false) {
        // The client pre-snapped (the XHC wheel computes its own grid
        // targets) - execute its distance verbatim.
        move.snap = false;
    }
    if (opts && opts.typematic) {
        // A typematic repeat means "keep stepping at a comfortable pace",
        // not a counted user action. When moves run slower than the repeat
        // timer the repeats pile up, and the end-of-move drain executes the
        // whole backlog in one pass — seen on the DRO as irregular double
        // steps. Coalesce: a new repeat replaces any repeat still waiting,
        // so a held key steps once per completed move, never in bursts.
        // Deliberate (unflagged) taps are never dropped.
        move.typematic = true;
        this.fixedQueue = this.fixedQueue.filter(function (m) {
            return !m.typematic;
        });
    }
    this.fixedQueue.push(move);
    // Queue (rather than execute now) while a stop/flush is in flight too:
    // gcode written into that window is either discarded by the flush or
    // buffered behind a feedhold. The queue drains on the stat:3 that ends
    // the stop (or the movement watchdog).
    if (this.moving || this.stop_pending) {
        log.warn("fixedMove(): Queueing move, due to already moving.");
    } else {
        this._handleNudges();
    }
};

// Cancel any queued (not yet executed) nudges. Sent by the client when a
// typematic fixed-mode gesture ends: the in-flight increment finishes, but
// repeats that stacked up behind it must not play out after release.
ManualDriver.prototype.cancelNudges = function () {
    if (this.fixedQueue.length > 0) {
        log.debug("cancelNudges(): discarding " + this.fixedQueue.length + " queued nudge(s)");
        this.fixedQueue = [];
    }
};

// Grant a temporary soft-limit override for the given axis. Bypasses both
// directions of the axis so the user can also reverse out of any over-travel
// they create. Cleared on keypad exit (the helper itself goes away).
//   axis - Axis letter (e.g. "X")
ManualDriver.prototype.setSoftLimitOverride = function (axis) {
    if (!axis) return;
    var axisLower = String(axis).toLowerCase();
    this.axisOverrides[axisLower] = true;
    log.info("Soft limit override granted for axis " + axisLower.toUpperCase() +
             " (clears on keypad exit)");
    // Drop boundary state so the next press flows through normal motion.
    this._atBoundary = false;
    this._limShownThisAttempt = false;
    this._limPushCount = {};
    this.emit("softLimitClear");
};

// Return true if the machine is moving
ManualDriver.prototype.isMoving = function () {
    return this.moving;
};

// Return the available margin (distance to boundary) for a given axis and direction.
// Reads envelope (table coords) and G55 offset live so it always reflects the
// current zero — no stale cached bounds if the user re-zeroes mid-session.
//   axis - Axis letter (e.g. "x", "X")
//   direction - Sign of motion: -1 or +1
//   pos - (optional) work position to check from; defaults to status position
ManualDriver.prototype._getMargin = function (axis, direction, pos) {
    var envelope = config.machine._cache.envelope;
    if (!envelope) return Infinity;
    var axisLower = axis.toLowerCase();
    // Z has only a ceiling: table-base Z 0, where homing leaves the axis just
    // below its limit switch (bounds.zCeilingActive says when that holds: a Z
    // limit input is defined and table-base Z was set from it). Downward is never
    // limited; how low is safe depends on the bit and the material.
    if (axisLower === "z") {
        var sbp = config.opensbp && config.opensbp._cache;
        if (direction < 0 || !bounds.zCeilingActive(config.machine._cache, sbp && sbp.tempVariables)) {
            return Infinity;
        }
        var zPos = pos !== undefined ? pos : this.driver.status.posz;
        if (zPos === undefined || zPos === null) return Infinity;
        return Math.max(0 - (config.driver.get("g55z") || 0) - zPos, 0);
    }
    var currentPos = (pos !== undefined) ? pos : this.driver.status["pos" + axisLower];
    if (currentPos === undefined) return Infinity;

    var offset = config.driver.get("g55" + axisLower) || 0;
    if (envelope[axisLower + "min"] === undefined || envelope[axisLower + "max"] === undefined) return Infinity;
    // Envelope is in table (G53) coords; convert to work coords by subtracting g55 offset.
    var workMin = envelope[axisLower + "min"] - offset;
    var workMax = envelope[axisLower + "max"] - offset;

    var margin;
    if (direction < 0) {
        margin = currentPos - workMin;
    } else {
        margin = workMax - currentPos;
    }
    return Math.max(margin, 0);
};

// Internal function called to "pump" moves into the queue
// This function is called periodically until a == stop is requested ==,
// or the users intent to continue moving evaporates ////##??.
// The idea behind this function is that it is called at an interval that outpaces the
// True when continuous keypad jogging should ride the firmware velocity-jog
// cycle instead of legacy G1 segment streaming. Requires the capability probe
// (machine._probeJGVSupport, cached on the driver) to have confirmed CYCLE_JGV;
// machine.manual.jgv_keypad = false is the field escape hatch back to legacy.
ManualDriver.prototype._useJGVForKeypad = function () {
    if (this.driver.jgv_supported !== true) return false;
    var manual = config.machine._cache.manual;
    return !(manual && manual.jgv_keypad === false);
};

// Motion lease switch. Default ON; machine.manual.motion_lease = false is the
// field escape hatch if a client with a legitimate slower command cadence
// turns up. The analog (jgv) path has its own lease — the firmware watchdog.
ManualDriver.prototype._leaseEnabled = function () {
    var manual = config.machine._cache.manual;
    return !(manual && manual.motion_lease === false);
};

ManualDriver.prototype._scheduleRenew = function () {
    this.renew_timer = setTimeout(
        function () {
            this._renewMoves("timeout");
        }.bind(this),
        T_RENEW
    );
};

// reason - The reason this functon is being called (used for -debug- purposes)
// eslint-disable-next-line no-unused-vars
ManualDriver.prototype._renewMoves = function (reason) {
    // The renew timer can outlive the cycle: exit()/_done() close the stream
    // but the pending timeout still fires. Writing here from the timer
    // context was an UNCAUGHT TypeError that killed the engine — bail before
    // touching the stream.
    if (!this.stream) {
        if (this.renew_timer) {
            clearTimeout(this.renew_timer);
            this.renew_timer = null;
        }
        this.moving = false;
        this.keep_moving = false;
        return;
    }
    if (this.mode === "normal") {
        if (this.keep_moving && (this.moving || reason === "start")) {
            if (global.CLIENT_DISCONNECTED) {
                // The driving client is gone (window closed, crashed, link
                // dropped). Don't just starve the renewal — stop decisively:
                // feedhold+flush kills the queued segments, and the nudge
                // backlog must not play out with nobody at the keyboard.
                log.warn("_renewMoves(): client disconnected during motion - stopping");
                this.keep_moving = false;
                this.cancelNudges();
                this.stopMotion("client_disconnected");
                return;
            }

            if (reason === "start") {
                this.moving = true;
            }

            // Motion lease: consume the keep-alive. Every renewal tick spends
            // keep_moving; the client's ~50ms command stream (startMotion /
            // maintainMotion) must re-assert it before the next tick or the
            // miss path below stops motion. This inverts the failure mode:
            // a client that silently dies (without even a socket disconnect)
            // can no longer leave the renewal self-sustaining.
            this.lease_misses = 0;
            if (this._leaseEnabled()) {
                this.keep_moving = false;
            }

            // Holding (feedhold from an input, or our own stop in flight): the
            // cycle stream is paused, so anything written now is parked in it
            // and replays after the hold -- the "held the keypad button past a
            // limit hit, motion resumed on release" runaway. Queue nothing; keep
            // the renew timer alive so a legitimate resume picks up normally.
            if (this.driver.pause_flag) {
                this.renew_timer = setTimeout(
                    function () {
                        this._renewMoves("timeout");
                    }.bind(this),
                    T_RENEW
                );
                return;
            }

            // Use fewer, larger segments for rotary axes (A/B/C in rotary mode) to
            // provide adequate steps-per-segment for efficient G2 motion planning.
            // Linear axes: 10 segments → ~0.4" each → ~1600 steps/segment at 4000 steps/inch
            // Rotary axes: 2 segments → ~10° each → ~333 steps/segment at 33.3 steps/degree
            var isRotary = false;
            var axisUpper = this.currentAxis.toUpperCase();
            if (axisUpper === 'A' && config.driver._cache.aam === 1) isRotary = true;
            if (axisUpper === 'B' && config.driver._cache.bam === 1) isRotary = true;
            if (axisUpper === 'C' && config.driver._cache.cam === 1) isRotary = true;
            
            var segmentCount = isRotary ? RENEW_SEGMENTS_ROTARY : RENEW_SEGMENTS;
            var segment = this.currentDirection * (this.renewDistance / segmentCount);
            var second_segment = this.second_currentDirection * (this.renewDistance / segmentCount);

            // --- Planned-position tracking for overshoot prevention ---
            // plannedPos tracks the endpoint of all queued incremental moves.
            // We clip against plannedPos (not status) so moves already in the
            // G2 planner buffer are accounted for.
            // Initialize once from status, then only accumulate — never resync
            // from status during motion (G2 can report transient position spikes
            // during acceleration that would corrupt the margin calculation).
            // Explicit resets in startMotion/stopMotion handle re-initialization.
            var axisLower = this.currentAxis.toLowerCase();
            if (this.plannedPos[axisLower] === undefined) {
                var statusPos = this.driver.status["pos" + axisLower];
                this.plannedPos[axisLower] = (statusPos !== undefined && statusPos !== null) ? statusPos : 0;
            }

            if (this.second_axis) {
                var secondLower = this.second_axis.toLowerCase();
                if (this.plannedPos[secondLower] === undefined) {
                    var secondStatus = this.driver.status["pos" + secondLower];
                    this.plannedPos[secondLower] = (secondStatus !== undefined && secondStatus !== null) ? secondStatus : 0;
                }
            }

            // Clip batch to work-coordinate bounds using plannedPos.
            // Skip the whole block if the primary axis has an override granted —
            // multi-axis jogs with mixed override are rare enough that letting
            // the secondary axis through unclipped is acceptable.
            if (config.machine._cache.envelope && softLimitsEnabled()
                && !this.axisOverrides[axisLower]) {
                var batchDistance = Math.abs(segment) * segmentCount;
                var margin = this._getMargin(this.currentAxis, this.currentDirection, this.plannedPos[axisLower]);

                if (this.second_axis) {
                    var secondMargin = this._getMargin(this.second_axis, this.second_currentDirection, this.plannedPos[secondLower]);
                    var secondBatch = Math.abs(second_segment) * segmentCount;
                    var scale = 1;
                    if (batchDistance > 0 && margin < batchDistance) {
                        scale = Math.min(scale, margin / batchDistance);
                    }
                    if (secondBatch > 0 && secondMargin < secondBatch) {
                        scale = Math.min(scale, secondMargin / secondBatch);
                    }
                    if (scale <= 0) {
                        margin = 0;
                    } else if (scale < 1) {
                        segment = segment * scale;
                        second_segment = second_segment * scale;
                    }
                } else {
                    if (batchDistance > 0 && margin < batchDistance && margin > 0) {
                        segment = this.currentDirection * (margin / segmentCount);
                    }
                }

                if (margin <= 0) {
                    // Planned endpoint has reached the boundary — stop queuing
                    // new moves, but keep the renew timer alive.
                    // Only emit the softLimit indicator when the actual machine
                    // position (status) is within 0.5 units of the boundary,
                    // not when the queued endpoint reaches it (which can be
                    // many inches ahead due to planner buffering).
                    var statusMargin = this._getMargin(this.currentAxis, this.currentDirection);
                    if (!this._atBoundary && statusMargin <= 0.5) {
                        // First arrival at the boundary in this press session —
                        // silent stop. LIM only shows if the user releases and
                        // pushes again (handled in startMotion's short-circuit).
                        this._atBoundary = true;
                        this._limShownThisAttempt = true;
                        var axisName = this.currentAxis.toUpperCase();
                        var dir = this.currentDirection < 0 ? "minimum" : "maximum";
                        log.info("Soft limit reached (silent): axis=" + axisName + " dir=" + dir);
                    }
                    this.renew_timer = setTimeout(
                        function () {
                            this._renewMoves("timeout");
                        }.bind(this),
                        T_RENEW
                    );
                    return;
                }
            }

            var moves = [];

            if (this.second_axis) {
                for (var i = 0; i < segmentCount; i++) {
                    var move =
                        "G1" +
                        this.currentAxis +
                        segment.toFixed(4) +
                        this.second_axis +
                        second_segment.toFixed(4) +
                        "\n";
                    moves.push(move);
                }
            } else {
                for (var i = 0; i < segmentCount; i++) {
                    var move = "G1" + this.currentAxis + segment.toFixed(4) + "\n";
                    moves.push(move);
                }
            }

            this.stream.write(moves.join(""));
            this.driver.prime();

            // Advance planned position by queued batch
            this.plannedPos[axisLower] += segment * segmentCount;
            if (this.second_axis) {
                this.plannedPos[secondLower] += second_segment * segmentCount;
            }

            this.renew_timer = setTimeout(
                function () {
                    this._renewMoves("timeout");
                }.bind(this),
                T_RENEW
            );
        } else {
            // Lease miss: motion is live but no keep-alive re-asserted
            // keep_moving since the last tick consumed it.
            if (this.moving && reason === "timeout" && this._leaseEnabled()) {
                if (this.driver.pause_flag) {
                    // Input feedhold: nothing is executing, so there is no
                    // runaway to stop — and feedhold+flush here would fight
                    // the hold/resume logic. Keep waiting; the lease re-arms
                    // when the client re-asserts.
                    this._scheduleRenew();
                    return;
                }
                if (this.lease_misses < 1) {
                    // Grace window: don't queue new motion, but let the
                    // already-queued batch (safetyFactor x T_RENEW of travel)
                    // carry through one more tick before concluding the
                    // client is gone. Absorbs GC pauses on a loaded Pi.
                    this.lease_misses++;
                    this._scheduleRenew();
                    return;
                }
                log.warn("_renewMoves(): motion lease expired (no client keep-alive) - stopping");
                this.keep_moving = false;
                this.cancelNudges();
                this.stopMotion("lease_expired");
                return;
            }
            if (this.moving && !this.keep_moving) {
                this.stopMotion();
            }
            if (this.renew_timer) {
                clearTimeout(this.renew_timer);
                this.renew_timer = null;
            }
        }
    } else {
        // Raw mode unchanged
        if (!(this.moving && this.keep_moving)) {
            // TODO:  Why is this disabled?
            //this.stopMotion();
        } else {
            this.renew_timer = setTimeout(
                function () {
                    this._renewMoves("timeout");
                }.bind(this),
                T_RENEW
            );
        }
    }
};

// Status handler
ManualDriver.prototype._onG2Status = function (status) {
    this._noteJGVPositions(status);
    // Captured before the STAT_STOP case clears it — the flush decision
    // below needs to know whether this report concludes a stop we initiated.
    var hadStopPending = this.stop_pending;
    if (this.movement_timer) {
        clearTimeout(this.movement_timer);
    }

    // Watchdog: clear the moving flag if status reports stall. On a slow Pi or a
    // weak link a STAT_STOP can be lagged or dropped, which would otherwise leave
    // moving stuck true — wedging the nudge queue (taps queue, then drop at
    // maxNudges) until the keypad is reopened. Also drain any nudges stranded
    // behind the missed report so taps self-recover instead of needing a retry.
    // NOTE: bound to the driver — a bare function here makes `this` the Timeout
    // object (this file is not strict mode), so the flag was never actually cleared.
    this.movement_timer = setTimeout(function () {
        this.moving = false;
        // Same HOLDING guard as the status handler: never drain nudges into
        // a held planner — they'd buffer in G2 and burst out on a resume.
        if (this.fixedQueue.length > 0 && this.driver.status.stat !== this.driver.STAT_HOLDING) {
            this._handleNudges();
        }
    }.bind(this), 2000);

    switch (status.stat) {
        case this.driver.STAT_INTERLOCK:
        case this.driver.STAT_SHUTDOWN:
        case this.driver.STAT_PANIC:
            this.emit("crash");
            break;
        case this.driver.STAT_ALARM:
            // no handler in manual
            break;
        case this.driver.STAT_RUNNING:
            this.moving = true;
            break;
        case this.driver.STAT_STOP:
            this.stop_pending = false;
        // Fall through is intended here, do not add a break
        case this.driver.STAT_END:
            // The cycle has parked: any stop dance of ours is over, so a
            // hold from here on is not ours (see holdIsOurs).
            this._ownHoldAt = 0;
            // A goto is over once the cycle stops or ends (its trailing M0
            // parks at stat:3), so the goto-context flag must die with it.
            // It must NOT be cleared on STAT_HOLDING — a feedhold mid-goto
            // is exactly when the flag is load-bearing (it suppresses the
            // queue flush and drives the paused/resume-quit state). Left
            // stale past the goto, the next bare stop (a fixed-mode tap,
            // a slide-off, a scroll) was misread as a goto pause and popped
            // resume/quit out of nowhere.
            this.gotoModeHold = false;
        // Fall through is intended here, do not add a break
        case this.driver.STAT_HOLDING:
            // Handle nudges once we've come to a stop — but never while G2 is
            // still HOLDING: gcode written during a feedhold doesn't execute,
            // it buffers inside G2 and fires all at once on a later resume
            // (seen in the field as queued fixed moves bursting out together).
            // Queued nudges just wait for the stat:3 that follows the hold.
            if (status.stat !== this.driver.STAT_HOLDING && this._handleNudges()) {
                // Nudges got handled
            } else {
                this.stop_pending = false;
                // Flush ONLY when this stat concludes a stop we initiated (a
                // feedhold was in flight and may have parked gcode). This
                // used to run unconditionally — a raw "%" after EVERY
                // completed move — and raced the next fixed-mode tap's G1 on
                // its way into G2: a tap landing right at the end of a move
                // could be flushed with the hold debris and silently lost
                // ("missed key press"). A plain move completion has nothing
                // to flush; write nothing.
                if (hadStopPending && !this.driver.pause_hold && this.driver.status.hold === 0) {
                    this.driver._write("%\n"); // flush feed-hold and get stat
                }
                if (this.exit_pending) {
                    this.exit();
                }
            }
            break;
    }
};

// Watch for the stat:4 that the M30 written by exit() should produce.
// If it doesn't arrive, re-send the M30 directly (bypassing the streaming
// path, the same way G2.sendM30 does) so the machining cycle actually ends
// and the machine can return to idle. Bounded so a dead driver doesn't leave
// a timer pinging forever.
ManualDriver.prototype._startExitWatchdog = function () {
    var driver = this.driver;
    var checks = 0;
    var timer = null;
    var onStat = function (stat) {
        if (stat === driver.STAT_END) {
            cleanup();
        }
    };
    var cleanup = function () {
        driver.removeListener("stat", onStat);
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    };
    var check = function () {
        timer = null;
        var stat = driver.status.stat;
        if (stat === driver.STAT_END) {
            cleanup();
            return;
        }
        checks += 1;
        if (checks > EXIT_WATCHDOG_MAX_CHECKS) {
            cleanup();
            // Nothing has ended the cycle. Left like this the keypad's stream
            // stays open and every later keypad open is refused ("stream still
            // active from previous session") until the engine is restarted.
            // Unless G2 says it is moving, end the cycle on the engine's side
            // so the machine returns to idle and the keypad can be opened
            // again.
            var inMotion =
                stat === driver.STAT_RUNNING || stat === driver.STAT_PROBE || stat === driver.STAT_HOMING;
            if (!inMotion && typeof driver.abandonCycle === "function") {
                log.error(
                    "Manual exit watchdog: cycle never reached stat:4 (stat=" + stat + ") - closing it on the engine side"
                );
                driver.abandonCycle("keypad exit never completed");
            } else {
                log.error("Manual exit watchdog: cycle never reached stat:4 (stat=" + stat + ") - giving up");
            }
            return;
        }
        // Only nudge when the cycle is parked at stat:3 (the swallowed-M30
        // case). In any other state (still running/holding), just keep
        // watching.
        if (stat === driver.STAT_STOP) {
            log.warn(
                "Manual exit watchdog: cycle did not end (stat=" + stat + ") - re-sending M30 (attempt " + checks + ")"
            );
            driver._write("M30\n");
        } else if (stat === driver.STAT_HOLDING) {
            // An input-forced hold is pinning the cycle — and the parked M30
            // with it; a directly-written M30 wouldn't execute either. Flush
            // the hold (discarding any motion parked in the stream so it
            // can't replay) — the cycle parks at stat:3 and the next check
            // re-sends the M30 there.
            log.warn("Manual exit watchdog: cycle is holding (input feedhold?) - flushing the hold (attempt " + checks + ")");
            if (typeof driver.discardStreamBacklog === "function") {
                driver.discardStreamBacklog();
            }
            driver._write("%\n");
        } else if (stat === driver.STAT_JOG) {
            // G2 still reports a velocity-jog cycle although the keypad has
            // stopped and left (seen after a driver-fault hold during a jog
            // was flushed and killed: stat:10 with nothing moving). Tell the
            // jog to stop once more and re-send the M30.
            log.warn(
                "Manual exit watchdog: G2 still reports a jog cycle (stat=" +
                    stat +
                    ") - stopping the jog and re-sending M30 (attempt " +
                    checks +
                    ")"
            );
            driver._write('{"jgvx":0,"jgvy":0,"jgvz":0,"jgva":0,"jgvb":0,"jgvc":0}\n');
            driver._write("M30\n");
        }
        timer = setTimeout(check, EXIT_WATCHDOG_INTERVAL);
    };
    driver.on("stat", onStat);
    timer = setTimeout(check, EXIT_WATCHDOG_INTERVAL);
};

// Internal call that is issued when manual mode is done
// Resolves the promise created by the enter() function and resets internal state
ManualDriver.prototype._done = function () {
    // Kill the renew timer and any queued nudges with the stream — anything
    // left would fire into the next cycle (or a null stream).
    if (this.renew_timer) {
        clearTimeout(this.renew_timer);
        this.renew_timer = null;
    }
    this.fixedQueue = [];
    this.moving = false;
    this.keep_moving = false;
    this._endGesture("manual_exit");
    this._gestureLatch = null;
    this.stream = null;
    this.entered = false;
    this.exiting = false; // Reset the flag
    if (this._promiseResolve) {
        this._promiseResolve();
        this._promiseResolve = null;
        this._promiseReject = null;
    }
};

module.exports = ManualDriver;
// Exported for the snap property tests only - not part of the driver API.
module.exports._snapNudgeDistance = snapNudgeDistance;
module.exports._SNAP_ON_LINE_EPS = SNAP_ON_LINE_EPS;
module.exports._WIRE_MIN_MOVE = WIRE_MIN_MOVE;
module.exports._jgvSafeSpeed = jgvSafeSpeed;
