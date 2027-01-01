/* eslint-disable no-redeclare */
/* eslint-disable no-unused-vars */

const { last } = require("underscore");

/* eslint-disable no-undef */
(function (root, factory) {
    /* CommonJS */
    if (typeof module == "object" && module.exports) module.exports = factory();
    /* AMD module */ else if (typeof define == "function" && define.amd) define(factory);
    /* Browser global */ else root.FabMoUI = factory();
})(this, function () {
    "use strict";

    var MAX_INPUTS = 15;
    var MAX_OUTPUTS = 12;
    var currentUnits = null;
    var inProbeOn = false;
    var mouseX;
    var mouseY;
    $(document).on("mousemove touchmove", function (e) {
        mouseX = e.pageX;
        mouseY = e.pageY;
    });

    function FabMoUI(tool, options) {
        this.progress = 0;

        this.event_handlers = {
            error: [],
            message: [],
            status: [],
            disconnect: [],
            reconnect: [],
        };
        this.tool = tool;
        // the tool we need to check for

        this.prefix = "";
        // useful if several tools in the same app.

        this.refresh = 125;
        // define the status refresh time.

        this.keypad = true;
        // able or disable the keypad.

        //1 step of keypad, in inches

        this.file_control = true;

        //display move speed from slider
        $("#manual-move-speed").on("mouseenter", function (e) {
            $(".speed_read_out").show();
            $(".speed_read_out").html($("#manual-move-speed").val());
        });
        $("#manual-move-speed").on("input", function (e) {
            $(".speed_read_out").html($("#manual-move-speed").val());
        });
        $("#manual-move-speed").on("mouseleave", function (e) {
            $(".speed_read_out").hide();
            $(this).blur();
        });
        // Drop focus as soon as an adjustment is committed (the mouseleave
        // blur above misses releasing the mouse while still over the slider,
        // and touch input entirely) so arrow/page keys can never step the
        // slider — those keys belong to keyboard jogging.
        $("#manual-move-speed").on("change", function (e) {
            $(this).blur();
        });

        $("#right-position-container").on("click", function () {
            if (!$("#right-position-container").hasClass("dropped")) {
                $(".dro-dropdown").removeClass("dropped");
                setTimeout(function () {
                    $("#right-position-container").removeClass("dropped");
                }, 200);
                $("#dro-tab").removeClass("dro-open");
                $("#dro-tab").attr("title", "Click to open larger Info Display");
            } else {
                $(".dro-dropdown").addClass("dropped");
                $("#right-position-container").addClass("dropped");
                $("#dro-tab").addClass("dro-open");
                $("#dro-tab").attr("title", "Click to close large Display");
            }
        });

        if (options) {
            this.prefix = options.prefix ? options.prefix + "-" : "";
            this.refresh = options.refresh || 100;
            this.keypad = options.keypad === false ? false : true;
            this.file_control = options.file_control === false ? false : true;
        }

        this.status_div_selector = ".fabmo-" + this.prefix + "status";
        this.keypad_div_selector = ".fabmo-" + this.prefix + "keypad";
        this.file_control_selector = ".fabmo-" + this.prefix + "file-control";

        this.posX_selector = this.status_div_selector + " .posx";
        this.posY_selector = this.status_div_selector + " .posy";
        this.posZ_selector = this.status_div_selector + " .posz";
        this.posA_selector = this.status_div_selector + " .posa";
        this.posB_selector = this.status_div_selector + " .posb";
        this.posC_selector = this.status_div_selector + " .posc";

        this.state_selector = this.status_div_selector + " .state";
        this.file_info_div_selector = this.status_div_selector + " .file-info";
        this.filename_selector = this.file_info_div_selector + " .filename";
        this.progress_selector = this.file_info_div_selector + " .progress";

        this.manual_controls_selector = ".fabmo-manual-control";

        this.stop_button_selector = this.file_control_selector + " .stopJob";
        this.resume_button_selector = this.file_control_selector + " .resumeJob";
        this.pause_button_selector = this.file_control_selector + " .pauseJob-wrapper";

        this.units_selector = ".units";

        if (this.keypad) {
            this.my_keypad = this.Keypad;
            //		this.Keypad();
        }

        if (this.file_control) {
            this.my_file_control = this.FileControl;
            this.FileControl();
        }

        this.tool.on(
            "status",
            function (status_report) {
                this.updateStatusContent(status_report);
            }.bind(this)
        );

        // Update status every sec to cover potential missed updates and config changes
        setInterval(
            function () {
                // if not already running and updating status
                if (this.tool.status.state !== "running") {
                    this.updateStatus();
                }
            }.bind(this),
            1000
            //this.refresh
        );
    }

    FabMoUI.prototype.on = function (evt, handler) {
        if (evt in this.event_handlers) {
            this.event_handlers[evt].push(handler);
        }
        if (evt === "error") {
            if (this.tool.status.state === "stopped") {
                if (this.tool.status.info.error) {
                    handler(this.tool.status.info.error);
                }
            }
        }
    };

    FabMoUI.prototype.emit = function (type, evt) {
        if (type in this.event_handlers) {
            for (var i in this.event_handlers[type]) {
                var handler = this.event_handlers[type][i];
                handler(evt);
            }
        }
    };

    FabMoUI.prototype.lock = function () {
        this.right = false;
        this.left = false;
        this.up = false;
        this.down = false;
        this.page_up = false;
        this.page_down = false;
    };

    FabMoUI.prototype.setMenuOpen = function () {
        this.menu_open = true;
    };

    FabMoUI.prototype.setMenuClosed = function () {
        this.menu_open = false;
    };

    FabMoUI.prototype.allowKeypad = function () {
        this.keypad_allow = true;
        $(this.keypad_div_selector).show();
        $("#keypad").addClass("hidden");
    };

    FabMoUI.prototype.forbidKeypad = function () {
        this.keypad_allow = false;
        $(this.keypad_div_selector).hide();
        $("#keypad").removeClass("hidden");
    };

    FabMoUI.prototype.statusKeypad = function () {
        return this.keypad_allow;
    };

    // Large DRO header bar ("INCH  [Manual]  idle") and the
    // "[Current Tool: n]" on the Spindle-1 bar. Units and state come from
    // the status report; tool-change type ($ATC.Type, 0 = manual; or
    // $ATC.Manual = 1 on an ATC machine) and the
    // current tool ($SB_TOOLCURRENT) from the last config read.
    FabMoUI.prototype.updateDROHeader = function (status) {
        var cfg = this.tool.config || {};
        var vars = (cfg.opensbp && cfg.opensbp.variables) || {};
        // t() with an English fallback: a dictionary that predates these
        // keys (or a language missing them) must still read as text.
        var tr = function (key, fallback, vars) {
            var out = typeof window.t === "function" ? window.t(key, vars) : key;
            if (out !== key) return out;
            return fallback.replace(/\{(\w+)\}/g, function (m, name) {
                return vars && vars[name] !== undefined ? String(vars[name]) : m;
            });
        };
        $(".dro-head-units").text(status.unit === "mm" ? tr("status.dro_units_mm", "MM") : tr("status.dro_units_inch", "INCH"));
        var atcType = Number(vars.ATC && vars.ATC.TYPE) || 0;
        // An ATC machine switched to manual tool change ($ATC.Manual = 1)
        // reads as Manual; the hardware type itself is left alone.
        if (Number(vars.ATC && vars.ATC.MANUAL) === 1) atcType = 0;
        var typeLabel = atcType ? tr("status.dro_tctype_atc", "ATC") : tr("status.dro_tctype_manual", "Manual");
        $(".dro-head-tctype").text(tr("status.dro_tool_change_type", "[{type}]", { type: typeLabel }));
        var st = status.state || "";
        $(".dro-head-state")
            .text(st ? tr("tool_status.states." + st, st) : "\u2014")
            .attr("class", "dro-head-state " + st);
        var tool = vars.SB_TOOLCURRENT;
        var hasTool = tool !== undefined && tool !== null && tool !== "";
        $(".dro-head-tool").text(hasTool ? tr("status.dro_current_tool", "[Current Tool: {n}]", { n: tool }) : "");
    };

    FabMoUI.prototype.refreshDROConfig = function () {
        var that = this;
        that._droConfigTs = Date.now();
        this.tool.getConfig(function (err) {
            if (!err) that.updateDROHeader(that.tool.status || {});
        });
    };

    FabMoUI.prototype.updateText = function (control, txt) {
        var t = control.text();
        var v = control.val();
        if (t != txt) {
            control.text(txt);
        }
        if (v != txt) {
            control.val(txt);
        }
    };

    // Split a rotary position into whole turns and the angle within the turn (0 up to 360,
    // so -90 is turn -1, 270). Rounded to the 2 places shown first, so 359.999 reads as
    // 0.00 in the next turn, not 360.00. Same rule as rotaryAngleTurns in the engine's util.js.
    FabMoUI.prototype.rotaryAngleTurns = function (position) {
        var value = Number(position);
        if (position === null || position === undefined || !isFinite(value)) {
            return null;
        }
        value = Number(value.toFixed(2));
        var turns = Math.floor(value / 360);
        var angle = Number((value - turns * 360).toFixed(2));
        if (angle >= 360) {
            angle = 0;
            turns += 1;
        }
        return { turns: turns, angle: angle };
    };

    // Show (or clear) the turn count of a rotary axis. The read-outs (top bar and large DRO)
    // have a place for it in the page: <span class="a-turns">, which gets "T2". Nothing is
    // shown while the axis is within its first turn. Beside a Keypad entry box the number
    // is the full value, so there the tag spells out what it comes to ("= T2 36.00") and
    // is appended to the unit marker that follows the box.
    //    axis - "a", "b" or "c" (anything else, or a null split, clears)
    //   split - { turns, angle } from rotaryAngleTurns, or null for a non-rotary axis
    FabMoUI.prototype.updateTurns = function (axis, split) {
        if (axis !== "a" && axis !== "b" && axis !== "c") {
            return;
        }
        var text = split && split.turns ? "T" + split.turns : "";
        var $tags = $("." + axis + "-turns");
        if ($tags.first().text() !== text) {
            $tags.text(text);
        }
        this._turnsShown = this._turnsShown || {};
        // The unit markers are rewritten on every status report (see the unit markers in
        // updateStatusContent), so the Keypad tag has to be put back each time; skip the
        // work when there is none.
        if (!text && !this._turnsShown[axis]) {
            return;
        }
        this._turnsShown[axis] = !!text;
        var $marks = $("." + axis + "-rotunits").filter(function () {
            return $(this).siblings("input").length > 0;
        });
        $marks.find(".dro-turns").remove();
        if (text) {
            $marks.append(
                $("<span>")
                    .addClass("dro-turns")
                    .text("= " + text + " " + split.angle.toFixed(2))
            );
        }
    };

    // What kind of move is under way, for the two feedrate rows of the large DRO. The
    // status report does not say which axes a move involves, so this goes by which
    // positions changed since the last report. Returns { kind, ratio, shares }:
    //     kind - "linear" (no rotary axis is turning), "rotary" (only rotary axes are
    //            turning) or "both"
    //    ratio - for "both": degrees turned per unit of distance travelled
    //   shares - for each turning rotary axis, its part of the turning (1 when it is
    //            the only one), eg: { b: 1 }
    // A report with no change (a pause, the once-a-second refresh) keeps the last answer;
    // idle clears it.
    //   rotaryAxes - the axes set up as rotary, eg: ["b"]
    FabMoUI.prototype.moveKind = function (status, rotaryAxes) {
        var last = (this._feedPos = this._feedPos || {});
        var linear = 0;
        var rotary = 0;
        var turned = {};
        var wrapped = false;
        ["x", "y", "z", "a", "b", "c"].forEach(function (ax) {
            var pos = status["pos" + ax];
            if (typeof pos !== "number") {
                return;
            }
            var change = typeof last[ax] === "number" ? Math.abs(pos - last[ax]) : 0;
            last[ax] = pos;
            if (change <= 0.0001) {
                return;
            }
            if (rotaryAxes.indexOf(ax) >= 0) {
                rotary += change * change;
                turned[ax] = change;
                // A rotary position that starts a new turn jumps by most of a turn
                wrapped = wrapped || change > 180;
            } else {
                linear += change * change;
            }
        });
        var shares = {};
        Object.keys(turned).forEach(function (ax) {
            shares[ax] = turned[ax] / Math.sqrt(rotary);
        });
        var was = this._moveKind || { kind: "linear" };
        if (status.state === "idle") {
            this._moveKind = { kind: "linear" };
        } else if (linear && rotary) {
            // Too short a step, or a jump to a new turn, gives a wild ratio: keep the last one
            if (!wrapped && linear > 0.000001) {
                this._moveKind = { kind: "both", ratio: Math.sqrt(rotary / linear), shares: shares };
            } else if (was.kind !== "both") {
                this._moveKind = { kind: "linear" };
            }
        } else if (linear) {
            this._moveKind = { kind: "linear" };
        } else if (rotary) {
            this._moveKind = { kind: "rotary", shares: wrapped && was.shares ? was.shares : shares };
        }
        return this._moveKind || was;
    };

    // The fastest a move may turn, in deg/min: G2 slows a move down so that no rotary
    // axis goes over its own maximum feedrate (the "fr" setting of the axis).
    //   shares - from moveKind
    FabMoUI.prototype.rotaryFeedLimit = function (shares) {
        var driver = this.tool.config.driver || {};
        var limit = Infinity;
        Object.keys(shares || {}).forEach(function (ax) {
            var max = Number(driver[ax + "fr"]);
            if (max > 0 && shares[ax] > 0) {
                limit = Math.min(limit, max / shares[ax]);
            }
        });
        return limit;
    };

    FabMoUI.prototype.updateStatusContent = function (status) {
        // Kept so a spinner clear that came too soon can redraw from the latest status (clearSpinners)
        this._lastStatusDrawn = status;
        var that = this;
        var prev_state = that.tool.state;
        that.tool.state = status.state;
        if (prev_state !== status.state) {
            // The large DRO header/spindle bar show config-derived values
            // (ATC type, current tool): re-read config on every state
            // transition (a tool change or settings edit ends in one)...
            that.refreshDROConfig();
            if (status.state === "stopped") {
                if (status.info) {
                    if (status.info.error) {
                        this.emit("error", status.info.error);
                    }
                }
            } else if (status.state === "paused") {
                if (status.info) {
                    if (status.info.message) {
                        this.emit("message", status.info.message);
                    }
                }
            }
        }

        var unit = status.unit || "??";
        var digits = 3;
        $("#manual-move-speed").attr("step", 0.1);
        if (unit === "mm") {
            digits = 2;
            $("#manual-move-speed").attr("step", 1);
        }

        if (unit !== currentUnits) {
            currentUnits = unit;
            that.updateText($(that.units_selector), unit);
        }

        // ...and every 10 s while a file runs, since an ATC tool change
        // mid-file does not change the state.
        if (status.state === "running" && Date.now() - (that._droConfigTs || 0) > 10000) {
            that.refreshDROConfig();
        }
        that.updateDROHeader(status);

        // ABC unit markers: degree symbol for rotary axes, the current
        // linear unit (in/mm) otherwise
        if (this.tool.config.driver.aam === 1) {
            $(".a-rotunits").html("o&nbsp");
        } else {
            $(".a-rotunits").text(unit);
        }
        if (this.tool.config.driver.bam === 1) {
            $(".b-rotunits").html("o&nbsp");
        } else {
            $(".b-rotunits").text(unit);
        }
        if (this.tool.config.driver.cam === 1) {
            $(".c-rotunits").html("o&nbsp");
        } else {
            $(".c-rotunits").text(unit);
        }
        // Large DRO: degree mark on rotary rows only (linear A/B/C get none;
        // their unit is in the header bar)
        ["a", "b", "c"].forEach(function (ax) {
            var rotary = that.tool.config.driver[ax + "am"] === 1;
            $("." + ax + "axis.machine-pos-large .dro-deg").text(rotary ? "\u00B0" : "");
            // dro-rotary makes room right of the number for the degree mark and turn count
            $("." + ax + "axis.machine-pos-large").toggleClass("dro-rotary", rotary);
        });

        // What follows is a bit of a kludge to make sure key display items keep updated
        // Keypad DRO display stuff
        ["x", "y", "z", "a", "b", "c"].forEach(function (axis) {
            var pos = "pos" + axis;
            if (pos in status) {
                // A/B get their own Z-style jog columns right of the Z pad;
                // the XY diagonals stay put regardless of extra axes
                if (axis === "a") {
                    $(".a-pad").show();
                } else if (axis === "b") {
                    $(".b-pad").show();
                }
                $("." + axis + "axis").show();
                try {
                    var posText = ""; // fix the z display jumping from "-"'s
                    if (axis === "z" && status[pos] >= 0) {
                        posText = " ";
                    }
                    // Rotary degrees don't need linear precision — 2 decimals
                    // keeps big angles (-156.12) from blowing out the DRO
                    // width. Same condition the °-marker uses (<axis>am === 1).
                    var axDigits = digits;
                    if (
                        (axis === "a" || axis === "b" || axis === "c") &&
                        that.tool.config.driver &&
                        that.tool.config.driver[axis + "am"] === 1
                    ) {
                        axDigits = 2;
                    }
                    posText = posText + status[pos].toFixed(axDigits); // <================ LOCATION DISPLAY
                } catch (e) {
                    var posText = (pos + "." + pos + pos + pos).toUpperCase();
                }
                // A rotary axis reads as the angle within the turn (0 to 360) plus a
                // count of whole turns, eg: 756 shows as 36.00 T2. Only the read-outs
                // change: the Keypad entry boxes keep the full value, because Go To and
                // Set send whatever is in every box and commands count total degrees.
                var split = axDigits === 2 ? that.rotaryAngleTurns(status[pos]) : null;
                if (split) {
                    var $pos = $("." + pos);
                    // The entry box is written only when the position has changed, never on
                    // the once-a-second refresh, or it would wipe out what is being typed
                    // for Go To or Set. (The linear boxes get the same from updateText,
                    // which sees no change while the read-outs are unchanged.)
                    that._entryShown = that._entryShown || {};
                    var $entry = $pos.filter("input");
                    if (that._entryShown[pos] !== posText && !$entry.is(":focus")) {
                        that._entryShown[pos] = posText;
                        $entry.val(posText);
                    }
                    that.updateText($pos.not("input"), split.angle.toFixed(2));
                    $pos.not("input").attr("title", split.turns ? posText.trim() + "\u00B0 in all" : null);
                } else {
                    that.updateText($("." + pos), posText);
                }
                that.updateTurns(axis, split);
            } else {
                if (axis === "a") {
                    $(".a-pad").hide();
                } else if (axis === "b") {
                    $(".b-pad").hide();
                }
                $("." + axis + "axis").hide();
            }
        });

        // A/B jog pads widen the keypad cluster — let the manual modal
        // grow horizontally to fit them (CSS keys off this class)
        $("#keypad-modal").toggleClass("has-ab-pads", "posa" in status || "posb" in status);

        // Update big DRO Speed Display (Feedrate and Override)
        // momo is the G2 motion mode: 0 = G0 rapid/jog, 1 = G1 feed,
        // 2/3 = G2/G3 arc feed. During a rapid the tool moves at the axis jog
        // velocity, not a programmed feedrate, and G2 keeps reporting the last
        // real feed — which would mislead the user (often much slower than the
        // actual jog). So show "---" for rapids and the real feedrate otherwise.
        //
        // With a rotary axis fitted there is a second row, in deg/sec. G2 reads the feed
        // of a move that only turns rotary axes as degrees, and of every other move as
        // distance, with any rotary axis keeping pace; either way it slows the move so
        // that no rotary axis passes its maximum. So a rotary-only move puts its speed in
        // the deg/sec row and "---" in the other, and a move of both kinds shows the
        // distance speed and the turning speed that goes with it.
        const isRapid = status.state != "idle" && Number(status.momo) === 0;
        var rotaryAxes = ["a", "b", "c"].filter(function (ax) {
            return "pos" + ax in status && that.tool.config.driver && that.tool.config.driver[ax + "am"] === 1;
        });
        $(".feedrate-rotary").toggle(rotaryAxes.length > 0);
        var move = that.moveKind(status, rotaryAxes);
        // The rows showing a live speed; the override colours below apply to these
        var $liveFeed = $(move.kind === "rotary" ? "#fr-rot" : move.kind === "linear" ? "#fr-inp" : "#fr-inp, #fr-rot");
        if (status.state != "idle") {
            $("#fr-inp, #fr-rot").not($liveFeed).css("color", "").text("---");
            $liveFeed.css("color", "#42e6f5");
            if (isRapid) {
                $liveFeed.text("---");
            } else {
                // status.feed from G2 is per minute (in, mm or deg) — divide by 60 for per second
                const feedrate = Number(status.feed) * Number(status.fro);
                if (move.kind === "linear") {
                    $("#fr-inp").text((feedrate / 60).toFixed(2));
                } else {
                    var turning = move.kind === "both" ? feedrate * move.ratio : feedrate;
                    turning = Math.min(turning, that.rotaryFeedLimit(move.shares));
                    $("#fr-rot").text((turning / 60).toFixed(2));
                    if (move.kind === "both") {
                        $("#fr-inp").text((turning / move.ratio / 60).toFixed(2));
                    }
                }
            }
        } else {
            $("#fr-inp").css("color", "").text(this.tool.config.opensbp["movexy_speed"].toFixed(2));
            if (rotaryAxes.length) {
                // Idle: the move speed of the first rotary axis, as the row above shows X/Y's
                var rotarySpeed = Number(this.tool.config.opensbp["move" + rotaryAxes[0] + "_speed"]);
                $("#fr-rot")
                    .css("color", "")
                    .text(isFinite(rotarySpeed) ? rotarySpeed.toFixed(2) : "---");
            }
        }

        var cur_req_fro = 100;
        // Feed rate override color displays
        if (status.state === "idle") {
            $("#override").removeClass("blinking-text");
            $("#override").val(100);
            cur_req_fro = 100;
            $("#override").css("color", "");
        } else {
            var cur_fro = (status.fro * 100).toFixed(0);
            // If the user isn't actively editing the field, snap its value to
            // the live fro. Without this, an external source (pendant, API)
            // changing the FRO leaves the input box's old "request" stuck in
            // mismatch with the live value, blinking forever.
            if (!$("#override").is(":focus")) {
                $("#override").val(cur_fro);
            }
            cur_req_fro = $("#override").val();
            /* do the blink */
            if (cur_req_fro == cur_fro) {
                $("#override").removeClass("blinking-text");
            } else {
                $("#override").addClass("blinking-text");
            }
            /* do the color */
            // Don't tint fr-inp by the override during a rapid — G0 ignores
            // feed override, so the "---" stays its neutral rapid color.
            if (cur_req_fro > 100) {
                $("#override").css("color", "yellow");
                if (!isRapid) $liveFeed.css("color", "yellow");
            } else if (cur_req_fro < 100) {
                $("#override").css("color", "#6db3ff");
                if (!isRapid) $liveFeed.css("color", "#6db3ff");
            } else {
                $("#override").css("color", "");
            }
        }

        // Update Spindle Speed Display from status
        // ... first making sure this field will handle string or number
        function updateSpindleSpeed(value) {
            const inputField = $(".spindle-speed input");
            if (typeof value === "string") {
                inputField.attr("type", "text");
                inputField.val(value);
            } else if (typeof value === "number") {
                inputField.attr("type", "number");
                inputField.val(value);
            }
        }
        if (status.spindle && status.spindle.vfdEnabled) {
            const spindleSpeedInput = $(".spindle-speed input");
            if (!spindleSpeedInput.is(":focus")) {
                if (status.spindle.vfdAchvFreq !== 0) {
                    $(".spindle-speed input").css("color", "#42e6f5");
                    $(".spindle-power .sp-power").css("color", "");
                    $(".spindle-load .sp-load-pct").css("color", "");
                    updateSpindleSpeed(status.spindle.vfdAchvFreq);
                } else {
                    $(".spindle-speed input").css("color", "");
                    $(".spindle-power .sp-power").css("color", "");
                    $(".spindle-load .sp-load-pct").css("color", "");
                    if (status.spindle.vfdDesgFreq < 0) {
                        updateSpindleSpeed("- disabled -  ");
                    } else {
                        updateSpindleSpeed(status.spindle.vfdDesgFreq);
                    }
                }
                var pwrDraw = status.spindle.vfdAmps;
                var formattedDraw = (pwrDraw * 0.01).toFixed(2);
                if (status.spindle.vfdAmps !== 0) {
                    $(".spindle-power .sp-power").css("color", "");
                    $(".spindle-load .sp-load-pct").css("color", "");
                }
                $(".spindle-power .sp-power").text(formattedDraw);
                $(".spindle-load .sp-load-pct").text(Math.round(status.spindle.vfdLoadPct) + "%");

                // LOAD bar: only shown when the drive reported a usable motor
                // rated current. Color steps at 70%/90% give an at-a-glance
                // headroom indicator without users having to read the number.
                var loadPct = status.spindle.vfdLoadPct;
                var $loadRow = $(".spindle-load");
                if (typeof loadPct === "number" && status.spindle.vfdRatedAmps) {
                    var capped = Math.min(loadPct, 100);
                    $loadRow.find(".sp-load-fill").css("width", capped + "%");
                    $loadRow.find(".sp-load-pct").text(Math.round(loadPct) + "%");
                    $loadRow.removeClass("warn over");
                    if (loadPct >= 90) $loadRow.addClass("over");
                    else if (loadPct >= 70) $loadRow.addClass("warn");
                    $loadRow.show();
                } else {
                    $loadRow.hide();
                }

                $("#dro-addon-3").css("visibility", "visible");
            }
        } else {
            updateSpindleSpeed("- No VFD/USB -  ");
            $(".spindle-speed input").css("color", "");
            $(".spindle-power .sp-power").css("color", "");
            $(".spindle-load .sp-load-pct").css("color", "");
            $(".spindle-load").hide();
            // hide display when no VFD
            $("#dro-addon-3").css("visibility", "hidden");
        }

        //Current File or job
        if (status.job) {
            var time_in_ms = status.server_ts - status.job.started_at;
            var time_elapsed_ms = time_in_ms % 1000;
            var time_in_s = Math.floor(time_in_ms / 1000);
            var time_elapsed_s = time_in_s % 60;
            var time_in_m = Math.floor(time_in_s / 60);
            var time_elapsed_m = time_in_m % 60;
            var time_in_h = Math.floor(time_in_m / 60);
            var time_elapsed_h = time_in_h;
            var time_elapsed_text =
                (time_elapsed_h ? time_elapsed_h + "h " : "") +
                (time_elapsed_m ? time_elapsed_m + "m " : "") +
                (time_elapsed_s ? time_elapsed_s + "s" : "");

            $(".startNextContainer").hide();
            $(that.file_info_div_selector).removeClass("hide");
            $(".currentJobTitle").text(status.job.name);
            $(that.filename_selector).html(status.job.name);
            var transform_styles = ["-webkit-transform", "-ms-transform", "transform"];
            var prog = ((status.line / status.nb_lines) * 100).toFixed(2);
            if (prog > 100) {
                prog = 100;
            }
            if (isNaN(prog)) {
                prog = 0;
            }
            var percent = Math.round(prog);

            // Enforce monotonicity of progress
            if (percent <= this.progress) {
                percent = this.progress;
            }
            this.progress = percent;

            //Status.line does not show the line being ran, it is off by 19 lines for some reason
            var comped_line = status.line - 19;

            //If the comp makes line go below zero, say its 0
            if (comped_line <= 0) {
                comped_line = 0;
            }

            $(".radial_progress").hide();
            $(".load_container").show();
            $(".percent_comp").text(percent + "%");
            $(".horizontal_fill").css("width", percent + "%");
            $(".elapsed_time_text").text(time_elapsed_text);
            $(".line_number_text").text(comped_line);
            $(that.progress_selector).css("width", prog.toString() + "%");
        } else {
            // A bounds pre-check runs with no active job, so this reset fires
            // on every status tick and would wipe the "Checking..." footer
            // content set by showCheckingFooter (dashboard.js). Skip it while
            // the check owns the footer.
            if (!$(".footBar").hasClass("bounds-checking")) {
                $(that.file_info_div_selector).addClass("hide");
                $(".load_container").hide();
                $("#loadbar").hide();
                $(".radial_progress").hide();
                $(that.filename_selector).empty();
                $(that.progress_selector).empty();
                $(".currentJobTitle").text("");
                $(".horizontal_fill").css("width", "0%");
                this.progress = 0;
            }
        }

        // Update inputs and set the small DRO display depending on input definitions
        let stopIsOn = false; // ... at least one is already on
        let intIsOn = false;
        let limitIsOn = false;
        let drvFaultIsOn = false;
        var limitsEnabled = status.limitsEnabled !== undefined ? status.limitsEnabled : true; // default true if not yet in status
        for (var i = 1; i < MAX_INPUTS + 1; i++) {
            let iname = "in" + i;
            if (iname in status) {
                let idisp = "off";
                let selector = that.status_div_selector + " .in" + i;
                let ival = status[iname];
                // get the assigned action for this input from the machine config
                // ... sometimes we are hitting this at startup before the machine config is loaded
                // ... not sure why ... could be a problem area
                let assignedAction = "none";
                if (
                    this.tool.config.machine !== undefined &&
                    this.tool.config.machine["di" + i + "ac"] !== undefined &&
                    typeof that.tool.config.machine["di" + i + "ac"] === "string"
                ) {
                    assignedAction = that.tool.config.machine["di" + i + "ac"];
                }

                // If this is a limit input and limits are disabled, show as muted regardless of input state
                if (assignedAction === "limit" && !limitsEnabled) {
                    $(selector).removeClass("on off stopOn interlockOn limitOn driverFaultOn").addClass("limitDisabled");
                    // keep #inp-limit hidden — a disabled limit indicator should not show
                    if (!limitIsOn) {
                        $("#inp-limit").css("visibility", "hidden");
                    }
                    continue;
                }

                if (ival) {
                    // input is ON
                    idisp = "on";
                    if (assignedAction === "stop" || assignedAction === "faststop") {
                        idisp = "stopOn";
                        stopIsOn = true;
                        $("#inp-stop").css("visibility", "visible");
                    }
                    if (assignedAction === "interlock") {
                        idisp = "interlockOn";
                        intIsOn = true;
                        $("#inp-interlock").css("visibility", "visible");
                    }
                    if (assignedAction === "driverFault") {
                        idisp = "driverFaultOn";
                        drvFaultIsOn = true;
                        $("#inp-driverFault").css("visibility", "visible");
                    }
                    if (assignedAction === "limit") {
                        if (status.state === "probing") {
                            inProbeOn = true;
                        } else if (inProbeOn) {
                            console.log("limit used for probing");
                        } else {
                            idisp = "limitOn";
                            limitIsOn = true;
                            $("#inp-limit").css("visibility", "visible");
                        }
                    }
                    $(selector).removeClass("off limitDisabled").addClass(idisp);
                } else if (ival === 0) {
                    // input is OFF ... cleanup
                    if (assignedAction === "stop" || assignedAction === "faststop") {
                        if (!stopIsOn) {
                            $("#inp-stop").css("visibility", "hidden");
                        }
                    }
                    if (assignedAction === "interlock") {
                        if (!intIsOn) {
                            $("#inp-interlock").css("visibility", "hidden");
                        }
                    }
                    if (assignedAction === "driverFault") {
                        if (!drvFaultIsOn) {
                            $("#inp-driverFault").css("visibility", "hidden");
                        }
                    }
                    if (assignedAction === "limit") {
                        if (!limitIsOn) {
                            $("#inp-limit").css("visibility", "hidden");
                            inProbeOn = false;
                        }
                    }
                    $(selector).removeClass("on stopOn interlockOn limitOn driverFaultOn limitDisabled").addClass("off");
                } else {
                    // input is disabled  ... not picking up at moment because all reported
                    $(selector).removeClass("on off stopOn interlockOn limitOn driverFaultOn limitDisabled").addClass("disabled");
                }
            } else {
                // skip missing inputs (in13, in14 don't exist) but keep looping to reach in15
                continue;
            }
        }

        // Update outputs display
        for (var o = 1; o < MAX_OUTPUTS + 1; o++) {
            let oname = "out" + o;
            if (oname in status) {
                let selector = that.status_div_selector + " .out" + o;
                if (status[oname] == 1) {
                    $(selector).removeClass("off").addClass("on");
                } else if (status[oname] == 0) {
                    $(selector).removeClass("on").addClass("off");
                } else {
                    $(selector).removeClass("on off").addClass("disabled");
                }
            }
        }

        //// TODO: How to Handle 2 Spindles via g2
        //// TODO: Consider whether to modify g2 to report spc status during feedhold
        ////## -- Currently removing check for spc to just use out1 status for spindle notification
        ////##      because g2 not reporting spindle off during feedhold
        // ///update spc on output1
        // if ('spc' in status) {
        // 	var selector = that.status_div_selector + ' .out1';
        // 	if(status['spc'] == 1) {
        // 		$(selector).removeClass('off').addClass('on');
        // 	} else if(status['spc'] == 0) {
        // 		$(selector).removeClass('on').addClass('off');
        // 	} else {
        // 		$(selector).removeClass('on off').addClass('disabled');
        // 	}
        // }

        $(that.status_div_selector).trigger("statechange", status.state);

        var statename = status.state.charAt(0).toUpperCase() + status.state.slice(1);

        if (status.state != "manual") {
            $(".tab-bar").removeClass("manual");
        }

        if (status.state === "idle") {
            that.allowKeypad();
            $(that.status_div_selector).removeClass(
                "fabmo-status-running fabmo-status-paused fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
            );
            $(that.status_div_selector).removeClass("fabmo-status-idle");
            $(".tools-current > li a").removeClass("paus err disc");
            $(that.state_selector).html(statename);
            $(".exit-button").hide();
            $(that.pause_button_selector + " div div:first-child").removeClass("spinner red");

            if (that.file_control) {
                // Show all buttons, but mark as inactive
                $(that.stop_button_selector).show().addClass("inactive").removeClass("active");
                $(that.resume_button_selector).show().addClass("inactive").removeClass("active");
                $(that.pause_button_selector).show().addClass("inactive").removeClass("active");
            }
        } else if (
            status.state === "running" ||
            status.state === "homing" ||
            status.state === "probing" ||
            status.state === "manual"
        ) {
            that.forbidKeypad();
            $(that.status_div_selector).removeClass(
                "fabmo-status-running fabmo-status-paused fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
            );
            $(that.status_div_selector).removeClass("fabmo-status-running");
            $(".tools-current > li a").removeClass("paus disc").addClass("err");
            $(that.state_selector).html(statename);
            
            if (that.file_control) {
                //console.log("Transitioning to running state - clearing spinners"); // Debug
                
                // Running: Pause is active, Resume/Quit inactive
                $(that.stop_button_selector).show().addClass("inactive").removeClass("active");
                $(that.pause_button_selector).show().addClass("active").removeClass("inactive");
                $(that.resume_button_selector).show().addClass("inactive").removeClass("active");
                
                // Call clearSpinners to clean up everything
                that.clearSpinners();
            }
        } else if (status.state === "paused") {
            $(that.status_div_selector).removeClass(
                "fabmo-status-running fabmo-status-paused fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
            );
            $(that.status_div_selector).removeClass("fabmo-status-paused");
            $(".tools-current > li a").removeClass("paus disc err").addClass("paus");
            $(that.state_selector).html(statename);
            $(".exit-button").hide();
            
            if (that.file_control) {
                // Paused: Resume/Quit active, Pause inactive
                if (status.inFeedHold && (status.hold === 10)) {
                    console.log("Fully stopped - clearing spinners"); // Debug
                    
                    $(that.stop_button_selector).show().addClass("active").removeClass("inactive");
                    $(that.pause_button_selector).show().addClass("inactive").removeClass("active");
                    $(that.resume_button_selector).show().addClass("active").removeClass("inactive");
                    
                    // Clear spinners when fully stopped
                    that.clearSpinners();
                }
                else if (status.resumeFlag) {
                    // Resuming: Show spinner on Resume (inactive), Pause active
                    //console.log("Resume in progress - adding spinner to inactive Resume button"); // Debug
                    $(that.stop_button_selector).show().addClass("inactive").removeClass("active");
                    $(that.pause_button_selector).show().addClass("active").removeClass("inactive");
                    $(that.resume_button_selector).show().addClass("inactive").removeClass("active");
                    
                    // ADD spinner to the INACTIVE Resume button during resume process
                    $(that.resume_button_selector + " div:first-child").addClass("spinner green");
                }
                else if (status.inFeedHold && status.hold > 0 && status.hold < 10) {
                    // Stopping in progress: Pause active with spinner, Resume/Quit inactive
                    $(that.stop_button_selector).show().addClass("inactive").removeClass("active");
                    $(that.pause_button_selector).show().addClass("active").removeClass("inactive");
                    $(that.resume_button_selector).show().addClass("inactive").removeClass("active");
                }
                else {
                    // Paused with no controller hold: the pause landed while the controller was
                    // stopped between two lines of the program (nothing was moving, so there was
                    // nothing to hold), or the program is at its own PAUSE. The machine is fully
                    // stopped, so this is the same picture as "fully stopped" above.
                    // Without this case the buttons were left as they were: the Pause spinner
                    // kept turning, and after a page reload Resume and Quit showed with no colour.
                    $(that.stop_button_selector).show().addClass("active").removeClass("inactive");
                    $(that.pause_button_selector).show().addClass("inactive").removeClass("active");
                    $(that.resume_button_selector).show().addClass("active").removeClass("inactive");
                    that.clearSpinners();
                }
            }

        } else if (status.state === "passthrough") {
            that.forbidKeypad();
            $(".tools-current > li a").removeClass("paus disc err").addClass("paus");
            $(that.status_div_selector).removeClass(
                "fabmo-status-running fabmo-status-paused fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
            );
            $(that.status_div_selector).addClass("fabmo-status-passthrough");
            $(that.state_selector).html("passthrough");
            $(that.stop_button_selector).hide();
            $(that.pause_button_selector).hide();
            $(that.resume_button_selector).hide();
            $(".exit-button").hide();
        } else if (status.state == "limit") {
            that.forbidKeypad();
            $(that.status_div_selector).removeClass(
                "fabmo-status-running fabmo-status-paused fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
            );
            $(that.status_div_selector).removeClass("fabmo-status-error");
            $(".tools-current > li a").removeClass("paus err").addClass("disc");
            $(that.state_selector).html(status.state);
            $(".exit-button").hide();

            if (that.file_control  && (status.hold === 10)) { // only when fully stopped
                $(that.pause_button_selector).hide();
                $(that.resume_button_selector).show();
                $(that.stop_button_selector).hide();
            }
        } else if (status.state == "not_ready" || status.state == "dead") {
            statename = "Unavailable";
            that.forbidKeypad();
            $(that.status_div_selector).removeClass(
                "fabmo-status-running fabmo-status-paused fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
            );
            $(that.status_div_selector).addClass("fabmo-status-error");
            $(that.state_selector).html(statename);
            $(".exit-button").hide();

            if (that.file_control) {
                $(that.pause_button_selector).hide();
                $(that.resume_button_selector).hide();
                $(that.stop_button_selector).hide();
            }
        } else if (status.state == "stopped") {
            that.forbidKeypad();
            $(".exit-button").hide();

            $(that.status_div_selector).removeClass(
                "fabmo-status-running fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
            );
            $(that.status_div_selector).addClass("fabmo-status-paused");
            $(that.state_selector).html(statename);
            if (that.file_control) {
                $(that.pause_button_selector).hide();
                $(that.resume_button_selector).hide();
                $(that.stop_button_selector).hide();
            }
        } /*else if (status.state === "armed") {}*/ else {
            $(".tools-current > li a").removeClass("paus err").addClass("disc");
            console.warn("Unknown status" + JSON.stringify(status));
        }

        if (status.state === "idle" || status.state === "manual") {
            $(that.manual_controls_selector).removeClass("hide");
        } else {
            $(that.manual_controls_selector).addClass("hide");
        }

        // Update transform warning indicator
        if (status.transformsEnabled) {
            $('#transform_warning').show();
        } else {
            $('#transform_warning').hide();
        }
        
        this.emit("status", status);
    };

    FabMoUI.prototype.updateStatus = function () {
        var that = this;
        that.tool.getStatus(function (err, status) {
            if (!err) {
                that.updateStatusContent(status);
                that.emit("reconnect");
            } else {
                $(".tools-current > li a").removeClass("paus err").addClass("disc");
                delete this;
                $(that.posX_selector).html("X.XXX");
                $(that.posY_selector).html("X.XXX");
                $(that.posZ_selector).html("X.XXX");
                $(that.status_div_selector).removeClass(
                    "fabmo-status-running fabmo-status-paused fabmo-status-error fabmo-status-disconnected fabmo-status-idle fabmo-status-passthrough"
                );
                $(that.status_div_selector).removeClass("fabmo-status-disconnected");
                $(that.state_selector).html("Unknown Error");
                $(that.status_div_selector).trigger("statechange", "Error");
                if (that.file_control) {
                    $(that.stop_button_selector).hide();
                    $(that.pause_button_selector).hide();
                    $(that.resume_button_selector).hide();
                }
            }
        });
    };

    // Ask the machine to pause, and ask again if it is still running.
    //
    // A pause can be missed (it lands in the gap between two moves), so one retry is useful. But this
    // used to retry at once and without limit: when a pause did not take at all, one click sent about
    // 150 requests a second for as long as the page stayed open. On a tool (Dec 2026) that ran for
    // minutes, loaded the engine, and pushed everything else out of its log in under 20 seconds.
    //
    // Now: retry quickly at first, so a pause that was missed is repeated within PAUSE_RETRY_FAST_MS
    // (the first PAUSE_RETRY_FAST_COUNT tries, about half a second in all), then every
    // PAUSE_RETRY_SLOW_MS, and give up after PAUSE_RETRY_MAX tries (about 5.5 seconds). Giving up
    // puts the button back so it can be pressed again; Quit and the stop input are unaffected.
    var PAUSE_RETRY_FAST_MS = 50;
    var PAUSE_RETRY_FAST_COUNT = 10;
    var PAUSE_RETRY_SLOW_MS = 500;
    var PAUSE_RETRY_MAX = 20;
    FabMoUI.prototype.pause = function (attempt) {
        var that = this;
        attempt = attempt || 1;
        if (attempt === 1) {
            if (that._pauseRetrying) {
                return; // A retry sequence is already under way for an earlier click
            }
            that._pauseRetrying = true;
        }
        var finish = function () {
            that._pauseRetrying = false;
        };
        that.tool.pause(function (err, data) {
            if (err) {
                console.error(err);
                finish();
                return;
            }
            that.tool.getStatus(function (err, data) {
                if (err) {
                    console.log(err);
                    finish();
                    return;
                }
                if (data.state !== "running" && data.state !== "probing") {
                    finish();
                    return;
                }
                if (attempt >= PAUSE_RETRY_MAX) {
                    console.warn("Pause did not take effect after " + attempt + " requests; giving up.");
                    finish();
                    that._spinnerAddedTime = 0;
                    that.clearSpinners();
                    return;
                }
                setTimeout(function () {
                    that.pause(attempt + 1);
                }, attempt < PAUSE_RETRY_FAST_COUNT ? PAUSE_RETRY_FAST_MS : PAUSE_RETRY_SLOW_MS);
            });
        });
    };

    FabMoUI.prototype.FileControl = function () {
        var that = this;
        
        $(that.pause_button_selector).click(function (e) {
            //console.log("Pause button clicked at", Date.now());
            
            var $pauseBtn = $(that.pause_button_selector);
            
            // Mark when spinner was added
            that._spinnerAddedTime = Date.now();
            
            // Force reflow
            $pauseBtn[0].offsetHeight;
            
            // Add spinner to the icon
            $pauseBtn.find("i").addClass("spinner red");
            
            // Hide the subtext
            $pauseBtn.find('.pause-subtext').hide();
            
            // Add pausing label
            if (!$pauseBtn.find('.pausing-label').length) {
                $pauseBtn.append('<div class="pausing-label">...pausing</div>');
                // Force reflow for label
                $pauseBtn[0].offsetHeight;
            }
            
            that.pause();
        });

        $(that.resume_button_selector).click(function (e) {
            $(that.resume_button_selector + " div:first-child").addClass("spinner green");
            that.tool.resume(function (err, data) {
                if (err) {
                    console.error(err);
                }
            });
        });

        $(that.stop_button_selector).click(function (e) {
            $(that.stop_button_selector + " div:first-child").addClass("spinner red");
            that.tool.quit(function (err, data) {
                if (err) {
                    console.error(err);
                }
            });
        });
    };

    // Add centralized spinner clear method
    FabMoUI.prototype.clearSpinners = function () {
        // Debounce - don't clear within 500ms of adding
        // The Pause spinner stays up for at least 500 ms so it does not just flicker. A clear that
        // arrives sooner used to be dropped, and nothing asked again: a machine with the spindle
        // off is fully stopped about 60 ms after the click, no further status follows, and the
        // spinner and "...pausing" stayed up until some unrelated status update came along.
        // Now the clear is put off, not dropped: redraw from the latest status once the 500 ms is
        // up, so whatever state the machine is in by then is what gets shown.
        var sinceAdded = Date.now() - this._spinnerAddedTime;
        if (this._spinnerAddedTime && sinceAdded < 500) {
            if (!this._spinnerClearTimer) {
                var that = this;
                this._spinnerClearTimer = setTimeout(function () {
                    that._spinnerClearTimer = null;
                    if (that._lastStatusDrawn) {
                        that.updateStatusContent(that._lastStatusDrawn);
                    }
                }, 500 - sinceAdded + 10);
            }
            return;
        }
        
        //console.log("clearSpinners executing at", Date.now());
        
        try {
            $(this.resume_button_selector + " div:first-child").removeClass("spinner green");
            $(this.stop_button_selector + " div:first-child").removeClass("spinner red");
            $(this.pause_button_selector).find("i").removeClass("spinner red");
            $(this.pause_button_selector).find('.pausing-label').remove();
            $(this.pause_button_selector).find('.pause-subtext').show();
            $(this.file_control_selector).find(".spinner").removeClass("spinner green red");
        } catch (e) {
            console.error("clearSpinners error", e);
        }
    };

    return FabMoUI;
});
