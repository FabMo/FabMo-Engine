/*
 * coach.js is the Training Mode lesson runner. It owns the simulated
 * machine (fabmosim behind FabMoAPI's transports), the TRAINING banner, and
 * the step-by-step instruction dialog. Lessons live in lessons.json as
 * declarative steps; they advance by observing what the user's clicks send
 * through the API bridge -- the coached apps are the real, unmodified
 * dashboard apps. Steps can highlight elements in the dashboard chrome or
 * inside the current app's iframe (same-origin injection, like a11y).
 *
 * The instructions are delivered game-style: a pixel ShopBot character
 * (coach-sprite.js) whose router carriage types each line out, and an
 * optional isometric view of the simulated machine (coach-machine.js) that
 * lessons can bring on stage so the trainee sees their moves play out.
 *
 * The same panel has a second mode, ASSIST (startAssist), for helping with
 * the REAL machine: no simulator, no stage. Steps arrive from outside one
 * at a time (showStep) instead of from lessons.json, a check list shows the
 * diagnostic steps as they run (check), a text box takes the customer's
 * side of the conversation (onAsk), and showSetting opens the app and tab a
 * setting lives on and spotlights its field, using setting_map.json. Assist
 * mode only reads and points: it never changes a setting or moves the
 * machine -- the customer does that by hand.
 */
define(function (require) {
    "use strict";

    var $ = require("jquery");
    var SimMachine = require("./libs/fabmosim.js");
    var CoachSprite = require("./coach-sprite.js");
    var CoachMachine = require("./coach-machine.js");
    var CoachKeypad = require("./coach-keypad.js");
    var LESSONS = require("./lessons.json");
    var SETTING_MAP = require("./setting_map.json");

    var TYPE_MS = 22; // ms per typed character
    var TYPE_LINE = 30; // virtual carriage line length, chars (~the DRO-width rail)

    // The load/preview/cut lesson's practice file. It is submitted as a REAL
    // pending job -- Job Manager lists it and the Previewer compiles and
    // renders it like any user file -- but its run is consumed by the sim
    // (fabmosim plays this same text), so nothing ever moves. Geometry stays
    // near the origin, where the stage's axis warp is ~identity, and inside
    // every machine's envelope.
    // No MS/JS lines: speed-setting commands crash the engine's HEADLESS
    // gcode simulation (machine is null during a preview compile), which
    // would blank the Previewer. The sim supplies its own speeds instead.
    var PRACTICE_JOB_NAME = "Training practice cut";
    var PRACTICE_SBP = [
        "'FabMo Training Mode: practice cut",
        "'Profiles a 10 x 6 inch rectangle in two passes.",
        "JZ, 0.75",
        "J2, 2, 2",
        "MZ, -0.125",
        "M2, 12, 2",
        "M2, 12, 8",
        "M2, 2, 8",
        "M2, 2, 2",
        "'Second pass: full depth",
        "MZ, -0.25",
        "M2, 12, 2",
        "M2, 12, 8",
        "M2, 2, 8",
        "M2, 2, 2",
        "'Retract and park",
        "JZ, 0.75",
        "J2, 0, 0",
    ].join("\n");

    // Injected into app iframes for app-side highlights; dashboard-side
    // highlights use the same rules from style.css.
    var HIGHLIGHT_CSS =
        ".coach-highlight{outline:3px solid #d9a420 !important;outline-offset:2px;" +
        "border-radius:4px;animation:coach-pulse 1.2s ease-in-out infinite;}" +
        "@keyframes coach-pulse{0%,100%{outline-color:#d9a420;}50%{outline-color:rgba(217,164,32,0.25);}}";

    var noop = function () {};

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
        });
    }

    // Text arriving from outside the dashboard (assist mode) is shown as
    // text, never as markup; **bold** is the one piece of formatting kept.
    function plainToHtml(s) {
        return escapeHtml(s).replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
    }

    // "machine.envelope.xmin" -> config.machine.envelope.xmin
    function configValue(config, name) {
        var v = config;
        var parts = name.split(".");
        for (var i = 0; i < parts.length; i++) {
            if (v === null || typeof v !== "object") return undefined;
            v = v[parts[i]];
        }
        return v !== null && typeof v === "object" ? undefined : v;
    }

    // watch specs from lessons.json -> predicate over sim actions
    function compileWatch(spec) {
        if (!spec) return null;
        if (spec.type === "any") {
            var preds = (spec.of || []).map(compileWatch);
            return function (a) {
                return preds.some(function (p) {
                    return p && p(a);
                });
            };
        }
        if (spec.type === "code") {
            var re = new RegExp(spec.pattern, "i");
            return function (a) {
                return a.type === "code" && re.test(a.code);
            };
        }
        if (spec.type === "sequence") {
            return function (a) {
                return a.type === "sequence" && a.name === spec.name;
            };
        }
        if (spec.type === "job") {
            // the trainee pressed run and the sim took the job
            return function (a) {
                return a.type === "job";
            };
        }
        if (spec.type === "command") {
            // footer controls routed through the sim: pause / resume / quit
            return function (a) {
                return a.type === "command" && a.cmd === spec.cmd;
            };
        }
        if (spec.type === "manual") {
            // Optional axis/dir narrow a keypad watch to e.g. "jog Z down":
            // start carries speed, fixed carries dist, on axis or second_axis.
            return function (a) {
                if (a.type !== "manual" || a.cmd !== spec.cmd) return false;
                if (!spec.axis) return true;
                var c = a.code || {};
                var v;
                if ((c.axis || "").toLowerCase() === spec.axis) v = c.speed !== undefined ? c.speed : c.dist;
                else if ((c.second_axis || "").toLowerCase() === spec.axis)
                    v = c.second_speed !== undefined ? c.second_speed : c.second_dist;
                else return false;
                if (spec.dir === "neg") return v < 0;
                if (spec.dir === "pos") return v > 0;
                return true;
            };
        }
        return function () {
            return false;
        };
    }

    // "position" watches advance on the status stream instead of on actions:
    // {type:"position", axis:"z", below:0} / {above:0}.
    function checkPositionWatch(spec, status) {
        if (!spec || spec.type !== "position") return false;
        var v = status["pos" + spec.axis];
        if (v === undefined || v === null) return false;
        if (spec.below !== undefined) return v < spec.below;
        if (spec.above !== undefined) return v > spec.above;
        return false;
    }

    function Coach(engine, context) {
        this.engine = engine;
        this.context = context;
        this.sim = new SimMachine(engine);
        this.sim.onAction(this._onAction.bind(this));
        this.machine = new CoachMachine(engine);
        this.sprite = null; // built with the UI, destroyed with it
        this.lesson = null;
        this.stepIndex = 0;
        this._ui = null;
        this._hlTimer = null;
        this._typeTimer = null;
        this._practiceJobId = null; // the lesson's real queued job, if any
        this._practiceLoading = false;
        // Registered once; inert outside a lesson (FabMoAPI has no off()).
        var self = this;
        this.engine.on("status", function (status) {
            if (!self.lesson) return;
            self._reposition();
            var step = self.lesson.steps[self.stepIndex];
            if (!step || !status) return;
            if (step.watch && step.watch.type === "trace") {
                if (self._checkTrace()) {
                    // the whole path is cleared: a moment of glory --
                    // confetti on the stage AND from the coach
                    self.machine.celebrate();
                    if (self.sprite) self.sprite.celebrate();
                    self._next();
                }
            } else if (self._checkAppWatch(step)) {
                self._next();
            } else if (checkPositionWatch(step.watch, status) || self._checkMovedWatch(step, status)) {
                self._next();
            }
        });
    }

    // Leave the current step: show whatever comes next, then tell the step's
    // owner it is over (onDone may queue further steps).
    Coach.prototype._next = function () {
        var step = this.lesson && this.lesson.steps[this.stepIndex];
        this.stepIndex++;
        this._showStep();
        if (step && typeof step.onDone === "function") step.onDone();
    };

    // "app" watches advance when the user navigates to an app (e.g. opening
    // the Previewer from the Job Manager).
    Coach.prototype._checkAppWatch = function (step) {
        if (!step.watch || step.watch.type !== "app") return false;
        var want = step.watch.id;
        var cur = this.context.current_app_id;
        return Array.isArray(want) ? want.indexOf(cur) !== -1 : cur === want;
    };

    // "moved" watches advance when the tool has actually moved since the
    // step came up: {type:"moved"} for any axis, {type:"moved", axis:"x"}
    // for one. Assist mode uses it to confirm a fix ("jog, and I'll watch").
    Coach.prototype._checkMovedWatch = function (step, status) {
        if (!step.watch || step.watch.type !== "moved") return false;
        var axes = step.watch.axis ? [step.watch.axis] : ["x", "y", "z", "a", "b", "c"];
        if (!step._base) {
            step._base = {};
            axes.forEach(function (a) {
                step._base[a] = status["pos" + a];
            });
            return false;
        }
        return axes.some(function (a) {
            var v = status["pos" + a];
            var b = step._base[a];
            return typeof v === "number" && typeof b === "number" && Math.abs(v - b) > 0.001;
        });
    };

    Coach.prototype.start = function (lessonId, callback) {
        callback = callback || function () {};
        if (this.lesson) return callback("A lesson is already running.");
        var lesson = LESSONS[lessonId];
        if (!lesson) return callback("Unknown lesson: " + lessonId);
        var err = this.sim.enter();
        if (err) return callback(err.message);
        this.mode = "lesson";
        this.lesson = lesson;
        this.stepIndex = 0;
        this._buildUI();
        this._showStep();
        $(window).on("resize.coach", this._reposition.bind(this));
        // The lesson happens in a real app. Launching it destroys the
        // Training iframe (which had focus from the Start click) and the app
        // grabs focus as it loads -- so the first click on Begin would only
        // pull focus back to the parent. Pull focus to the coach bar once
        // the app has settled so that first click actually registers.
        var self = this;
        this.context.launchApp(lesson.app || "fabmo-sb4", {}, function () {
            self._focusBar();
            setTimeout(function () {
                self._focusBar();
            }, 350);
        });
        callback(null);
    };

    Coach.prototype.exit = function () {
        if (!this.lesson) return;
        var assist = this.mode === "assist";
        if (assist) this._helpClosed();
        this.lesson = null;
        this.mode = null;
        clearInterval(this._typeTimer);
        this._typeTimer = null;
        this._typeState = null;
        clearInterval(this._assistTimer);
        clearTimeout(this._dwellTimer);
        this._clearHighlights();
        if (!assist) this._exitSim();
        if (this._ui) {
            if (this.sprite) this.sprite.destroy();
            this.sprite = null;
            this._ui.banner.remove();
            this._ui.rail.remove();
            this._ui.arena.remove();
            this._ui = null;
        }
        $(window).off("resize.coach");
        $("body").removeClass("fabmo-training fabmo-assist coach-resizing");
        document.body.style.removeProperty("--coach-rail-w"); // lessons keep the fixed width
        document.body.style.removeProperty("--coach-app-inset");
        // Land back on the lesson list, not in the no-longer-simulated app.
        // (Assist mode worked on the real machine: stay where the user is.)
        if (!assist) this.context.launchApp("fabmo-training", {}, function () {});
    };

    // Lesson teardown: everything that belongs to the simulated machine.
    Coach.prototype._exitSim = function () {
        this.machine.hide();
        this.machine.setPattern(null);
        this._traceLeft = null;
        // Destroy the keypad while the sim shim is still installed: its
        // parting manualStop/manualExit must go to the sim, not the engine.
        if (this._keypad) this._keypad.destroy();
        this._keypad = null;
        this.sim.exit();
        this.sim.setPracticeJob(null);
        // The practice job was real (so the Previewer could render it):
        // remove it now that the shim is down and deletes flow normally.
        if (this._practiceJobId) {
            this.engine.deleteJob(this._practiceJobId, function () {});
            this._practiceJobId = null;
        }
        this._practiceLoading = false;
    };

    Coach.prototype._onAction = function (action) {
        if (!this.lesson) return;
        // A switch tripped in the sim (motion holds on these): pop the
        // matching input light in the top bar so the trainee's eye finds it.
        if (action.type === "input" && action.value) {
            var light = $("." + action.name + ".input");
            light.removeClass("coach-input-pop");
            if (light[0]) void light[0].offsetWidth; // restart the animation
            light.addClass("coach-input-pop");
        }
        var step = this.lesson.steps[this.stepIndex];
        if (step && step._watch === undefined) step._watch = compileWatch(step.watch);
        if (step && step._watch && step._watch(action)) this._next();
    };

    Coach.prototype._advance = function () {
        // While text is printing, the button fast-forwards; once printed, it
        // advances the lesson (classic dialog-box behavior).
        if (this._typeTimer) {
            this._finishTyping();
            return;
        }
        // Continue: release the theater parked behind the narration gate.
        // Only a step with its OWN button also advances the lesson — for a
        // watch step the click just starts the motion and the watch carries
        // the lesson forward.
        if (this._gateHold) {
            this._gateHold = false;
            this.sim.gateSequences(false);
            var cur = this.lesson && this.lesson.steps[this.stepIndex];
            if (!(cur && cur.button)) {
                this._ui.next.hide();
                this._ui.bar.removeClass("coach-waiting");
                return;
            }
        }
        this._next();
    };

    Coach.prototype._showStep = function () {
        if (!this._ui || !this.lesson) return;
        var steps = this.lesson.steps;
        var assist = this.mode === "assist";
        clearTimeout(this._dwellTimer);
        this._dwellTimer = null;
        this._settledAt = 0;
        if (this.stepIndex >= steps.length) {
            // A lesson is over when its steps run out; in assist mode the
            // list is a queue, and an empty queue just means "waiting".
            if (assist) this._assistIdle();
            else this.exit();
            return;
        }
        var step = steps[this.stepIndex];
        this._gateHold = false; // fresh step: no Continue pending
        this._clearHighlights();
        if (assist) return this._showAssistStep(step);
        var last = this.stepIndex === steps.length - 1;
        if (step.do === "loadPracticeJob") this._loadPracticeJob();
        var dots = "";
        for (var i = 0; i < steps.length; i++) {
            dots +=
                '<span class="coach-dot' +
                (i === this.stepIndex ? " active" : i < this.stepIndex ? " done" : "") +
                '"></span>';
        }
        this._ui.dots.html(dots);
        // A pattern step paints the practice path onto the sheet, anchored
        // where the bit is when the step comes up; other steps erase it.
        if (step.pattern) {
            var cells = this._buildPattern(step.pattern);
            this.machine.setPattern(cells);
            this._traceLeft = cells.slice();
        } else {
            this.machine.setPattern(null);
            this._traceLeft = null;
        }
        // Lessons bring the sim-machine stage on and off per step; leaving
        // the flag out keeps whatever state the previous step set. The stage
        // is hidden until a step calls for it, then takes over the app area
        // (the arena): stage: true while the trainee watches the machine
        // move, {"keypad": true} to add the practice keypad beside it for
        // driving lessons. Steps that need the app clickable leave it off.
        if (step.stage !== undefined) {
            if (step.stage) {
                var spec = typeof step.stage === "object" ? step.stage : {};
                this._ui.arena.addClass("visible");
                if (spec.keypad) this._keypad.show();
                else this._keypad.hide();
                this.machine.show({
                    sizeX: spec.sizeX,
                    sizeY: spec.sizeY,
                    arena: true,
                    parent: this._ui.arenaSlot[0],
                });
                this._fitArena();
            } else {
                this.machine.hide();
                this._keypad.hide();
                this._ui.arena.removeClass("visible");
            }
        }
        // Buttons and highlights wait until the line has finished printing.
        this._ui.next.hide();
        this._ui.show.hide();
        this._ui.bar.removeClass("coach-waiting");
        var self = this;
        this._typeText(step.text, function () {
            self._ui.next.toggle(!!step.button).text(step.button || "");
            self._ui.show.toggle(!!step.highlight);
            if (step.button) {
                self._ui.bar.addClass("coach-waiting");
                self._focusBar();
            } else if (self._gateHold) {
                // Theater steps are waiting behind the gate: surface the
                // button as Continue so reading finishes before motion.
                self._ui.next.show().text("Continue");
                self._ui.bar.addClass("coach-waiting");
                self._focusBar();
            }
            if (step.highlight) self._applyHighlight(step.highlight);
            if (last && self.sprite) self.sprite.celebrate();
        });
        this._reposition();
        if (step.button) this._focusBar();
    };

    // Load the lesson's cut file into the REAL job queue (the Previewer
    // reads job gcode straight from the engine, so a simulated queue can't
    // feed it). The sim's default-deny opens for exactly these requests via
    // allowOnce; the run itself stays simulated (setPracticeJob), and the
    // job is removed again when the lesson ends. Stale copies from an
    // abandoned lesson are cleared first so the queue never accumulates.
    Coach.prototype._loadPracticeJob = function () {
        if (this._practiceJobId || this._practiceLoading) return;
        this._practiceLoading = true;
        var self = this;
        var engine = this.engine;
        this.sim.setPracticeJob(PRACTICE_JOB_NAME, PRACTICE_SBP);
        engine.getJobsInQueue(function (err, jobs) {
            var stale = ((jobs && jobs.pending) || []).filter(function (j) {
                return j.name === PRACTICE_JOB_NAME;
            });
            var submit = function () {
                var file = new File([PRACTICE_SBP], "training-practice-cut.sbp", { type: "text/plain" });
                self.sim.allowWrite("/job", true);
                engine.submitJob(
                    [
                        {
                            file: file,
                            filename: "training-practice-cut.sbp",
                            name: PRACTICE_JOB_NAME,
                            description: "Added by Training Mode; removed when the lesson ends.",
                        },
                    ],
                    {},
                    function () {
                        self.sim.allowWrite("/job", false);
                        // The submit response doesn't reliably carry the job
                        // document: re-read the queue and find ours by name.
                        engine.getJobsInQueue(function (err, jobs) {
                            var mine = ((jobs && jobs.pending) || []).filter(function (j) {
                                return j.name === PRACTICE_JOB_NAME;
                            });
                            if (mine.length) self._practiceJobId = mine[mine.length - 1]._id;
                            self._practiceLoading = false;
                            // The sim gates the server's socket 'change'
                            // events; nudge the Job Manager locally so the
                            // new row appears in its queue list.
                            engine.emit("change", "jobs");
                        });
                    },
                );
            };
            var next = function () {
                if (!stale.length) return submit();
                var j = stale.shift();
                var url = "/job/" + j._id;
                self.sim.allowWrite(url, true);
                engine.deleteJob(j._id, function () {
                    self.sim.allowWrite(url, false);
                    next();
                });
            };
            next();
        });
    };

    // Build the practice path for a "pattern" step: the perimeter cells of
    // a w x h (inches) rectangle on the stock's cell grid, anchored at the
    // bit's current cell and flipped/clamped so the whole ring sits on
    // full-size cells. The machine paints these cells; carving one clears
    // it, so the path erases square by square as the trainee drives it.
    Coach.prototype._buildPattern = function (spec) {
        var m = this.machine;
        var s = this.engine.status || {};
        var u = s.unit === "mm" ? 1 / 25.4 : 1;
        var t = m.tileIn;
        var wC = Math.max(2, Math.round((spec.w || 6) / t));
        var hC = Math.max(2, Math.round((spec.h || 4) / t));
        // Through the stage's axis warp: the ring must anchor to the same
        // sheet-space cell the renderer puts the bit in.
        var i0 = Math.round(m.mapX((s.posx || 0) * u) / t);
        var j0 = Math.round(m.mapY((s.posy || 0) * u) / t);
        // Prefer extending +X/+Y from the bit; flip, then clamp to the cell
        // grid (0..TW/TH -- edge half-cells allowed, so the ring can truly
        // start AT the bit instead of shifting off it near an edge).
        if (i0 + wC > m.TW) i0 -= wC;
        i0 = Math.max(0, Math.min(m.TW - wC, i0));
        if (j0 + hC > m.TH) j0 -= hC;
        j0 = Math.max(0, Math.min(m.TH - hC, j0));
        var cells = [];
        for (var i = i0; i <= i0 + wC; i++) {
            cells.push(i + "," + j0);
            cells.push(i + "," + (j0 + hC));
        }
        for (var j = j0 + 1; j < j0 + hC; j++) {
            cells.push(i0 + "," + j);
            cells.push(i0 + wC + "," + j);
        }
        return cells;
    };

    // A "trace" watch completes when every painted path cell has been
    // carved away -- the squares disappearing ARE the progress meter.
    Coach.prototype._checkTrace = function () {
        if (!this._traceLeft) return false;
        var carved = this.machine.carved;
        this._traceLeft = this._traceLeft.filter(function (c) {
            return !carved[c];
        });
        return this._traceLeft.length === 0;
    };

    // --------------------------------------------------------- typewriter

    // Print the step's HTML character by character, preserving markup: the
    // full HTML is set, then every text node is emptied and refilled one
    // character at a time. The sprite's carriage tracks the virtual column.
    Coach.prototype._typeText = function (html, done) {
        clearInterval(this._typeTimer);
        this._typeTimer = null;
        // sim sequences (homing, zeroz theater) wait for the narration
        this.sim.gateSequences(true);
        var el = this._ui.text[0];
        this._ui.text.html(html);
        el.scrollTop = 0; // fresh step starts at the top of the pane
        var nodes = [];
        var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null, false);
        var n;
        while ((n = walker.nextNode())) nodes.push({ node: n, full: n.nodeValue });
        nodes.forEach(function (t) {
            t.node.nodeValue = "";
        });
        this._typeState = { nodes: nodes, i: 0, pos: 0, col: 0, done: done };
        if (!nodes.length) {
            this.sim.gateSequences(false);
            return done();
        }
        if (this.sprite) this.sprite.startTyping();
        var self = this;
        this._typeTimer = setInterval(function () {
            self._typeTick();
        }, TYPE_MS);
    };

    Coach.prototype._typeTick = function () {
        var st = this._typeState;
        var cur = st.nodes[st.i];
        if (!cur) return this._finishTyping();
        var ch = cur.full.charAt(st.pos);
        cur.node.nodeValue += ch;
        st.pos++;
        // the pane is fixed-height: follow the print head as it fills
        var pane = this._ui.text[0];
        if (pane.scrollHeight > pane.clientHeight) pane.scrollTop = pane.scrollHeight;
        if (st.pos >= cur.full.length) {
            st.i++;
            st.pos = 0;
        }
        if (/\s/.test(ch) && st.col > TYPE_LINE - 8) {
            st.col = 0; // wrap at a space near the margin: carriage return
            if (this.sprite) this.sprite.typeChar(0, true);
        } else {
            st.col++;
            if (this.sprite) this.sprite.typeChar(Math.min(1, st.col / TYPE_LINE), false);
        }
        if (st.i >= st.nodes.length) this._finishTyping();
    };

    Coach.prototype._finishTyping = function () {
        clearInterval(this._typeTimer);
        this._typeTimer = null;
        var st = this._typeState;
        if (!st) return;
        this._typeState = null;
        st.nodes.forEach(function (t) {
            t.node.nodeValue = t.full;
        });
        var pane = this._ui && this._ui.text[0];
        if (pane && pane.scrollHeight > pane.clientHeight) pane.scrollTop = pane.scrollHeight;
        if (this.sprite) this.sprite.endTyping();
        // Narration done. If theater steps (homing, the Z ritual) are parked
        // behind the gate, DON'T release it yet — the done callback shows a
        // Continue button instead, so the trainee finishes reading before
        // anything on the stage starts moving.
        if (this.sim.hasGatedSequence && this.sim.hasGatedSequence()) {
            this._gateHold = true;
        } else {
            this.sim.gateSequences(false);
        }
        if (st.done) st.done();
    };

    // Move document focus to the coach bar (out of any app iframe) without a
    // visible ring -- #coach-bar is tabindex -1 with outline:none.
    Coach.prototype._focusBar = function () {
        if (this._ui && this._ui.bar[0]) {
            try {
                this._ui.bar[0].focus({ preventScroll: true });
            } catch (e) {
                this._ui.bar[0].focus();
            }
        }
    };

    // ------------------------------------------------------- highlights

    // Lesson selectors may target the practice job's own row: "{jobId}"
    // resolves to the submitted job's id. Resolved at every query (not once)
    // so the highlight retry loop picks the id up as soon as the submission
    // completes.
    Coach.prototype._sel = function (selector) {
        if (!selector) return selector;
        return selector.replace(/\{jobId\}/g, String(this._practiceJobId || "__coach_no_job__"));
    };

    Coach.prototype._applyHighlight = function (spec) {
        this._curSpec = spec;
        var self = this;
        if (spec.dashboard) {
            $(this._sel(spec.dashboard)).addClass("coach-highlight");
        }
        if (spec.app) {
            // The app may still be loading (or get relaunched) while this
            // step is active: retry until the elements exist, then play the
            // zoom-in frame (its union rect includes any dashboard targets).
            var tries = 0;
            var attempt = function () {
                if (!self.lesson) return;
                if (self._highlightInApp(spec.app)) {
                    self._revealAndZoom();
                } else if (tries++ < 20) {
                    self._hlTimer = setTimeout(attempt, 400);
                } else if (spec.dashboard) {
                    self._revealAndZoom(); // app target never appeared; show what we have
                }
            };
            attempt();
        } else {
            this._revealAndZoom();
        }
    };

    // Gracefully bring an off-screen target into view before spotlighting
    // it: smooth-scroll the first highlighted element (app iframes are
    // same-origin, so scrollIntoView inside them works), then play the zoom
    // once the scroll has settled.
    Coach.prototype._revealAndZoom = function () {
        var spec = this._curSpec || {};
        var scrolled = false;
        var reveal = function (el, vh) {
            var r = el.getBoundingClientRect();
            if (r.top >= 0 && r.bottom <= vh) return false;
            try {
                el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
            } catch (e) {
                el.scrollIntoView();
            }
            return true;
        };
        try {
            if (spec.app) {
                var iframe = document.getElementById("app-iframe");
                var doc = iframe && iframe.contentDocument;
                var target = doc && doc.querySelector(this._sel(spec.app));
                if (target) scrolled = reveal(target, iframe.contentWindow.innerHeight);
            }
            if (spec.dashboard && $(this._sel(spec.dashboard))[0]) {
                scrolled = reveal($(this._sel(spec.dashboard))[0], window.innerHeight) || scrolled;
            }
        } catch (e) {
            /* cross-origin app: zoom to whatever is visible */
        }
        var self = this;
        if (scrolled) {
            setTimeout(function () {
                self._playZoom();
            }, 480);
        } else {
            this._playZoom();
        }
    };

    // Fixed-viewport rects for every current highlight target; app-iframe
    // elements are translated through the iframe's own offset.
    Coach.prototype._targetRects = function () {
        var spec = this._curSpec || {};
        var rects = [];
        if (spec.dashboard) {
            $(this._sel(spec.dashboard)).each(function () {
                var r = this.getBoundingClientRect();
                if (r.width || r.height) rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
            });
        }
        if (spec.app) {
            var iframe = document.getElementById("app-iframe");
            try {
                var doc = iframe && iframe.contentDocument;
                if (doc) {
                    var ir = iframe.getBoundingClientRect();
                    var els = doc.querySelectorAll(this._sel(spec.app));
                    for (var i = 0; i < els.length; i++) {
                        var r = els[i].getBoundingClientRect();
                        if (r.width || r.height) {
                            rects.push({
                                left: r.left + ir.left,
                                top: r.top + ir.top,
                                right: r.right + ir.left,
                                bottom: r.bottom + ir.top,
                            });
                        }
                    }
                }
            } catch (e) {
                /* cross-origin app */
            }
        }
        return rects;
    };

    // A frame sweeps in from the screen boundary and settles on the
    // target(s); the shadow outside it dims everything else on the way in.
    // The coach's eyes follow it to the target.
    Coach.prototype._playZoom = function () {
        var rects = this._targetRects();
        if (!rects.length) return;
        var u = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
        rects.forEach(function (r) {
            u.left = Math.min(u.left, r.left);
            u.top = Math.min(u.top, r.top);
            u.right = Math.max(u.right, r.right);
            u.bottom = Math.max(u.bottom, r.bottom);
        });
        var pad = 6;
        $("#coach-zoom").remove();
        var box = $('<div id="coach-zoom"></div>').appendTo("body");
        var onTarget = {
            left: u.left - pad + "px",
            top: u.top - pad + "px",
            width: u.right - u.left + 2 * pad + "px",
            height: u.bottom - u.top + 2 * pad + "px",
        };
        if (this.mode === "assist") {
            // The assistant points; it does not perform. The frame appears
            // on the field and the dimming fades in around it (opacity
            // only, which stays smooth on a slow browser).
            box.addClass("coach-zoom-still").css(onTarget);
            box[0].getBoundingClientRect(); // commit the start frame before transitioning
            box.addClass("coach-zoom-in");
        } else {
            box.css({ left: 0, top: 0, width: window.innerWidth + "px", height: window.innerHeight + "px" });
            box[0].getBoundingClientRect(); // commit the start frame before transitioning
            box.addClass("coach-zoom-run");
            box.css(onTarget);
        }
        if (this.sprite) this.sprite.lookAt((u.left + u.right) / 2, (u.top + u.bottom) / 2);
        setTimeout(function () {
            box.addClass("coach-zoom-done");
        }, 750);
        setTimeout(function () {
            box.remove();
        }, 1300);
    };

    Coach.prototype._highlightInApp = function (selector) {
        var iframe = document.getElementById("app-iframe");
        try {
            var doc = iframe && iframe.contentDocument;
            if (!doc || !doc.body) return false;
            if (!doc.getElementById("coach-style")) {
                var style = doc.createElement("style");
                style.id = "coach-style";
                style.textContent = HIGHLIGHT_CSS;
                (doc.head || doc.documentElement).appendChild(style);
            }
            var els = doc.querySelectorAll(this._sel(selector));
            if (!els.length) return false;
            for (var i = 0; i < els.length; i++) els[i].classList.add("coach-highlight");
            return true;
        } catch (e) {
            return false; // cross-origin app: no highlight, lesson still works
        }
    };

    Coach.prototype._clearHighlights = function () {
        clearTimeout(this._hlTimer);
        this._curSpec = null;
        $("#coach-zoom").remove();
        $(".coach-input-pop").removeClass("coach-input-pop");
        $(".coach-highlight").removeClass("coach-highlight");
        var iframe = document.getElementById("app-iframe");
        try {
            var doc = iframe && iframe.contentDocument;
            if (doc) {
                var els = doc.querySelectorAll(".coach-highlight");
                for (var i = 0; i < els.length; i++) els[i].classList.remove("coach-highlight");
            }
        } catch (e) {
            /* cross-origin app */
        }
    };

    // ----------------------------------------------------------- layout

    // Keep the rail's and arena's bottom clear of the run-control footer
    // (.footBar animates its height between 0 and open over 0.3s --
    // re-measure after the transition settles too), and hug the arena's left
    // edge to the left nav (collapsed or expanded; on phone widths the nav
    // is translated off-canvas, so clamp at 0).
    Coach.prototype._reposition = function () {
        if (!this._ui) return;
        var self = this;
        var set = function () {
            if (!self._ui) return;
            var foot = $(".footBar").height() || 0;
            // The banner wraps to two lines on narrow screens; the CSS top
            // (80px) assumes one. Track its real bottom edge so the rail and
            // arena always clear it.
            var top = 80;
            if (self._ui.banner && self._ui.banner[0]) {
                top = Math.max(top, Math.round(self._ui.banner[0].getBoundingClientRect().bottom));
            }
            self._ui.rail.css({ bottom: foot + "px", top: top + "px" });
            var nav = document.getElementById("left-menu");
            var left = nav ? Math.max(0, nav.getBoundingClientRect().right) : 0;
            self._ui.arena.css({ bottom: foot + "px", left: left + "px", top: top + "px" });
            self._fitArena();
        };
        set();
        clearTimeout(this._footTimer);
        this._footTimer = setTimeout(set, 400);
    };

    // Size the arena stage's canvas to the largest integer pixel multiple
    // that fits beside the keypad (integer scales keep the pixel art crisp).
    Coach.prototype._fitArena = function () {
        if (!this._ui || !this._ui.arena.hasClass("visible")) return;
        var arena = this._ui.arena[0];
        var cs = window.getComputedStyle(arena);
        var availW = arena.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        var availH = arena.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        if (this._keypad && this._keypad.visible) {
            availW -= this._keypad.el.offsetWidth + parseFloat(cs.columnGap || 24);
        }
        this.machine.fitTo(availW, availH);
    };

    // The lesson chrome is a docked right rail holding the dialog, sized to
    // match the pop-out DRO, and the app area shifts left to sit beside it,
    // so the coach never covers the controls it's teaching. The sim-machine
    // stage lives in the arena -- a takeover surface spanning the app area
    // that steps show only while there's something to watch: the machine
    // homing, a file running, or driving the sim with the practice keypad.
    Coach.prototype._buildUI = function () {
        var assist = this.mode === "assist";
        // fabmo-training carries the layout (banner strip, rail, app area
        // narrowed beside it); fabmo-assist restyles the banner -- the
        // hazard stripes mean "simulated", which assist mode is not.
        $("body").addClass(assist ? "fabmo-training fabmo-assist" : "fabmo-training");
        var banner = $(
            assist
                ? '<div id="coach-banner"><span class="coach-banner-text">ASSISTANT &mdash; looks at your machine; never changes settings or moves it</span>' +
                      '<button id="coach-exit">Close</button></div>'
                : '<div id="coach-banner"><span class="coach-banner-text">TRAINING MODE &mdash; the machine will not move</span>' +
                      '<button id="coach-exit">Exit Training</button></div>',
        );
        var rail = $('<div id="coach-rail"></div>');
        var bar = $(
            '<div id="coach-bar" tabindex="-1">' +
                '<div class="coach-sprite-box"></div>' +
                '<div class="coach-content">' +
                '<div class="coach-title"></div>' +
                '<div class="coach-text"></div>' +
                '<div class="coach-footer"><span class="coach-dots"></span>' +
                '<span class="coach-btns">' +
                '<button class="coach-show">&#8982; Highlight</button>' +
                '<button class="coach-next"></button></span></div>' +
                "</div></div>",
        );
        rail.append(bar);
        var arena = $('<div id="coach-arena"></div>');
        var arenaSlot = $('<div class="coach-arena-slot"></div>');
        arena.append(arenaSlot);
        // The practice keypad drives the SIMULATED machine; assist mode has
        // no simulator behind it, so it must never exist there.
        if (!assist) {
            this._keypad = new CoachKeypad(this.engine);
            this._keypad.attach(arena[0]);
        }
        $("body").append(banner).append(rail).append(arena);
        bar.find(".coach-title").text(this.lesson.title);
        banner.find("#coach-exit").on("click", this.exit.bind(this));
        var next = bar.find(".coach-next").on("click", this._advance.bind(this));
        var show = bar.find(".coach-show").on("click", this._revealAndZoom.bind(this));
        // Clicking the dialog text fast-forwards the typewriter.
        var self = this;
        bar.find(".coach-content").on("mousedown", function () {
            if (self._typeTimer) self._finishTyping();
        });
        this.sprite = new CoachSprite();
        this.sprite.attach(bar.find(".coach-sprite-box")[0]);
        this._ui = {
            banner: banner,
            rail: rail,
            arena: arena,
            arenaSlot: arenaSlot,
            bar: bar,
            text: bar.find(".coach-text"),
            dots: bar.find(".coach-dots"),
            next: next,
            show: show,
        };
        if (assist) this._buildAssistUI();
    };

    // ------------------------------------------------------- assist mode

    // Open the panel on the REAL machine: no simulator, no stage. Steps
    // then arrive through showStep / check / showSetting. opts: {title,
    // greeting (false for none)}.
    Coach.prototype.startAssist = function (opts, callback) {
        if (typeof opts === "function") {
            callback = opts;
            opts = null;
        }
        opts = opts || {};
        callback = callback || noop;
        if (this.lesson)
            return callback(this.mode === "assist" ? "The assistant is already open." : "A lesson is running.");
        this.mode = "assist";
        this.lesson = { title: opts.title || "Assistant", steps: [] };
        this.stepIndex = 0;
        this._buildUI();
        $(window).on("resize.coach", this._reposition.bind(this));
        this._reposition();
        var self = this;
        // Local watches only (which app is showing, a field in its iframe);
        // an idle machine sends no status to hang them on.
        this._assistTimer = setInterval(function () {
            self._assistTick();
        }, 400);
        if (opts.greeting !== false) {
            this.showStep({ text: opts.greeting || "What can I help with?" });
        }
        callback(null);
    };

    // The check list, the customer's text box, and the way out to a person.
    Coach.prototype._buildAssistUI = function () {
        var ui = this._ui;
        var self = this;
        ui.you = $('<div class="coach-you"></div>').hide().insertBefore(ui.text);
        ui.checks = $('<ul class="coach-checks"></ul>').hide().insertAfter(ui.text);
        ui.dots.remove();
        var tech = $('<button class="coach-tech">Get a technician</button>').prependTo(ui.bar.find(".coach-footer"));
        tech.on("click", this.showTechnician.bind(this));
        var ask = $(
            '<form class="coach-ask"><textarea rows="2" maxlength="1000" placeholder="Type here&hellip;"></textarea>' +
                '<button type="submit">Send</button></form>',
        ).appendTo(ui.rail);
        var box = ask.find("textarea");
        // Keys typed here are words, not jog or shortcut keys.
        box.on("keydown keyup keypress", function (e) {
            e.stopPropagation();
            if (e.type === "keydown" && e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                ask.trigger("submit");
            }
        });
        ask.on("submit", function (e) {
            e.preventDefault();
            var text = $.trim(box.val());
            if (!text) return;
            box.val("");
            self._ask(text);
        });
        ui.ask = ask;
        this._buildRailResize();
    };

    // The assistant's panel can be dragged wider to read more, or pushed
    // in when it covers something. The width is remembered per browser;
    // double-click the edge to go back to the usual width.
    var RAIL_KEY = "fabmoAssistRailWidth";
    var RAIL_MIN = 170;

    Coach.prototype._setRailWidth = function (px) {
        if (!px) return document.body.style.removeProperty("--coach-rail-w");
        var max = Math.max(RAIL_MIN, Math.min(760, Math.round(window.innerWidth * 0.6)));
        px = Math.max(RAIL_MIN, Math.min(max, Math.round(px)));
        document.body.style.setProperty("--coach-rail-w", px + "px");
        return px;
    };

    Coach.prototype._buildRailResize = function () {
        var self = this;
        var grip = $('<div class="coach-resize" title="Drag to resize. Double-click to reset."></div>').appendTo(
            this._ui.rail,
        );
        var stored = 0;
        try {
            stored = parseInt(window.localStorage.getItem(RAIL_KEY), 10) || 0;
        } catch (e) {
            /* no storage: the width just is not remembered */
        }
        if (stored) this._setRailWidth(stored);
        var width = 0;
        var frame = 0;
        var remember = function (px) {
            try {
                if (px) window.localStorage.setItem(RAIL_KEY, String(px));
                else window.localStorage.removeItem(RAIL_KEY);
            } catch (e) {
                /* not remembered */
            }
        };
        // Native listeners: this jQuery predates pointer events and drops
        // pointerId and clientX from its event object.
        var el = grip[0];
        el.addEventListener("pointerdown", function (e) {
            e.preventDefault();
            try {
                el.setPointerCapture(e.pointerId);
            } catch (err) {
                /* no capture: the iframe rule below still keeps the drag alive */
            }
            // Hold the app at its present width for the length of the drag:
            // only the panel follows the pointer (it slides over the app or
            // away from it), and the app is laid out once, on release.
            document.body.style.setProperty("--coach-app-inset", self._ui.rail[0].getBoundingClientRect().width + "px");
            // the app's iframe would otherwise swallow the pointer
            $("body").addClass("coach-resizing");
        });
        el.addEventListener("pointermove", function (e) {
            if (!$("body").hasClass("coach-resizing")) return;
            width = window.innerWidth - e.clientX;
            if (frame) return;
            frame = window.requestAnimationFrame(function () {
                frame = 0;
                width = self._setRailWidth(width);
            });
        });
        var finish = function () {
            if (!$("body").hasClass("coach-resizing")) return;
            $("body").removeClass("coach-resizing");
            document.body.style.removeProperty("--coach-app-inset");
            if (width) remember(self._setRailWidth(width));
            self._reposition();
        };
        el.addEventListener("pointerup", finish);
        el.addEventListener("pointercancel", finish);
        grip.on("dblclick", function () {
            width = 0;
            self._setRailWidth(0);
            remember(0);
            self._reposition();
        });
    };

    // Who answers the customer. One handler: fn(text, coach). Until one is
    // registered the coach says plainly that nobody is listening.
    Coach.prototype.onAsk = function (fn) {
        this._askHandler = typeof fn === "function" ? fn : null;
    };

    Coach.prototype._ask = function (text) {
        if (this.mode !== "assist" || !this._ui) return;
        this._ui.you.text(text).show();
        if (this._askHandler) return this._askHandler(text, this);
        this.showStep({
            text: "I can't look into that from this machine yet: the assistant service isn't connected. **Get a technician** below reaches a person at ShopBot.",
        });
    };

    // Queue a step: {text, button, watch, highlight, onDone}, the shape
    // lessons.json uses. text is PLAIN TEXT here (plus **bold**) -- it may
    // have been written outside the dashboard. A step with a button or a
    // watch holds the panel until it is satisfied; plain speech gives way
    // to the next step once it has been up long enough to read.
    Coach.prototype.showStep = function (step) {
        if (this.mode !== "assist" || !this.lesson || !step) return false;
        var steps = this.lesson.steps;
        steps.push(step);
        if (steps.length - 1 === this.stepIndex) this._showStep();
        else this._scheduleDwell();
        return true;
    };

    Coach.prototype.say = function (text) {
        return this.showStep({ text: text });
    };

    Coach.prototype._showAssistStep = function (step) {
        var ui = this._ui;
        var self = this;
        ui.next.hide();
        ui.show.hide();
        ui.bar.removeClass("coach-waiting");
        this._typeText(step._html !== undefined ? step._html : plainToHtml(step.text || ""), function () {
            ui.next.toggle(!!step.button).text(step.button || "");
            ui.show.toggle(!!step.highlight);
            if (step.highlight) self._applyHighlight(step.highlight);
            if (!step.button && !step.watch) {
                self._settledAt = Date.now();
                self._scheduleDwell();
            }
        });
        this._reposition();
    };

    // The customer can keep talking while a step is holding the panel (a
    // setting is highlighted, waiting for Done). The answer must not queue
    // up behind that step: it replaces the words and leaves the highlight,
    // the button and the watch as they are. False when nothing is holding.
    Coach.prototype._sayWhileHolding = function (text) {
        if (this.mode !== "assist" || !this.lesson || !this._ui) return false;
        var steps = this.lesson.steps;
        var step = steps[this.stepIndex];
        if (!step || this.stepIndex !== steps.length - 1 || !(step.button || step.watch)) return false;
        var ui = this._ui;
        var self = this;
        step.text = text;
        step._html = undefined;
        this._typeText(plainToHtml(text), function () {
            // in case these words interrupted the step's own
            ui.next.toggle(!!step.button).text(step.button || "");
            ui.show.toggle(!!step.highlight);
            if (step.highlight && !self._curSpec) self._applyHighlight(step.highlight);
        });
        this._reposition();
        return true;
    };

    // Plain speech stays up long enough to read (longer for longer lines)
    // before a queued step replaces it.
    Coach.prototype._scheduleDwell = function () {
        if (this._dwellTimer || !this._settledAt || !this.lesson) return;
        var steps = this.lesson.steps;
        if (this.stepIndex >= steps.length - 1) return; // nothing waiting
        var cur = steps[this.stepIndex];
        var dwell = Math.min(6000, 1200 + 35 * String(cur.text || "").length);
        var self = this;
        this._dwellTimer = setTimeout(
            function () {
                self._dwellTimer = null;
                if (self.mode === "assist" && self._settledAt) self._next();
            },
            Math.max(0, this._settledAt + dwell - Date.now()),
        );
    };

    // The queue ran dry after a button or watch step: drop its spotlight
    // and controls, leave the last words up.
    Coach.prototype._assistIdle = function () {
        if (!this._ui) return;
        this._clearHighlights();
        this._ui.next.hide();
        this._ui.show.hide();
        this._ui.bar.removeClass("coach-waiting");
    };

    Coach.prototype._assistTick = function () {
        if (this.mode !== "assist" || !this.lesson || this._typeTimer) return;
        var step = this.lesson.steps[this.stepIndex];
        if (!step || !step.watch) return;
        if (this._checkAppWatch(step)) return this._next();
        if (step.watch.type === "field") this._bindFieldWatch(step);
    };

    // {type:"field", selector} advances when the user commits a change to
    // that field in the current app. The app's iframe can reload under us,
    // so the listener is (re)attached to whichever element is there now.
    Coach.prototype._bindFieldWatch = function (step) {
        var el = null;
        try {
            var iframe = document.getElementById("app-iframe");
            el = iframe && iframe.contentDocument && iframe.contentDocument.querySelector(step.watch.selector);
        } catch (e) {
            /* cross-origin app: nothing to watch */
        }
        if (!el || step._boundEl === el) return;
        step._boundEl = el;
        var self = this;
        el.addEventListener("change", function () {
            // let the app's own change handler save before anyone re-reads
            setTimeout(function () {
                if (self.lesson && self.lesson.steps[self.stepIndex] === step) self._next();
            }, 700);
        });
    };

    // One line of the visible check list. Call again with the same id to
    // update it. state: "running" (default), "ok", "found" (this is the
    // problem), "unknown" (it ran, but the result settles nothing),
    // "skipped". label and result are shown as plain text.
    Coach.prototype.check = function (id, label, state, result) {
        if (this.mode !== "assist" || !this._ui) return false;
        var list = this._ui.checks;
        var li = list.children().filter(function () {
            return $(this).data("id") === id;
        });
        if (!li.length) {
            li = $(
                '<li><span class="coach-check-mark"></span><span class="coach-check-label"></span><span class="coach-check-result"></span></li>',
            )
                .data("id", id)
                .appendTo(list);
        }
        state = { ok: "ok", found: "found", skipped: "skipped", unknown: "unknown" }[state] || "running";
        li.attr("class", "coach-check-" + state);
        if (label !== undefined && label !== null) li.find(".coach-check-label").text(label);
        li.find(".coach-check-result").text(result || "");
        list.show();
        list[0].scrollTop = list[0].scrollHeight;
        this._reposition();
        return true;
    };

    Coach.prototype.clearChecks = function () {
        if (this._ui && this._ui.checks) this._ui.checks.empty().hide();
    };

    // Open an app, then (optionally) one of its tabs; calls back once the
    // tab link exists and has been clicked. Operators are redirected by
    // launchApp itself, so callers check the role first.
    Coach.prototype._openAppTab = function (appId, tab, callback) {
        var self = this;
        var tries = 0;
        var openTab = function () {
            if (self.mode !== "assist") return;
            var link = null;
            try {
                var doc = document.getElementById("app-iframe").contentDocument;
                if (self.context.current_app_id === appId && doc) {
                    link = tab ? doc.querySelector('a[href="' + tab + '"]') : doc.body;
                }
            } catch (e) {
                /* not loaded yet */
            }
            if (link) {
                if (tab) link.click();
                return callback(null);
            }
            if (tries++ > 40) return callback("That screen did not open.");
            setTimeout(openTab, 300);
        };
        if (this.context.current_app_id === appId) return openTab();
        this.context.launchApp(appId, {}, function (err) {
            if (err) return callback(err);
            openTab();
        });
    };

    // "Show me where": open the app and tab a setting lives on and
    // spotlight its field. The caller names the setting; WHERE it is comes
    // from setting_map.json, and the value shown is read from the engine
    // here, so neither is ever somebody's recollection. When the user
    // commits a change (or presses Done) the setting is read again and the
    // coach says what it is now. callback(err, {name, before, after}).
    Coach.prototype.showSetting = function (name, opts, callback) {
        if (typeof opts === "function") {
            callback = opts;
            opts = null;
        }
        opts = opts || {};
        callback = callback || noop;
        if (this.mode !== "assist") return callback("The assistant is not open.");
        var entry = SETTING_MAP[name];
        var self = this;
        if (!entry) {
            this.showStep({
                text: "That setting has no screen I can point to. **Get a technician** below can help with it.",
            });
            return callback("No screen for " + name);
        }
        var label = escapeHtml(entry.group ? entry.group + " \u2014 " + entry.label : entry.label);
        if (window.fabmoUserRole === "operator") {
            this.showStep({
                _html:
                    "<b>" +
                    label +
                    "</b> is a machine setting, and operator accounts can't open the settings screens. Ask your shop admin to check it.",
                text: label,
            });
            return callback("Settings are locked for operator accounts.");
        }
        var read = function (done) {
            self.engine.getConfig(function (err, config) {
                done(err ? undefined : configValue(config, name));
            });
        };
        // What the field itself shows. Some screens display a stored value
        // in other units (a feed rate kept per minute, shown per second), so
        // what the coach quotes is what the customer is looking at.
        var onScreen = function () {
            try {
                var el = document.getElementById("app-iframe").contentDocument.querySelector(entry.field);
                if (!el) return undefined;
                if (el.tagName === "SELECT")
                    return el.selectedIndex < 0 ? undefined : el.options[el.selectedIndex].text;
                if (el.type === "checkbox") return el.checked ? "on" : "off";
                return el.value;
            } catch (e) {
                return undefined;
            }
        };
        this._openAppTab(entry.app, entry.tab, function (err) {
            if (err) {
                self.showStep({ text: "I couldn't open that screen. **Get a technician** below can help." });
                return callback(err);
            }
            read(function (stored) {
                // The screen's own number when the app has filled the field
                // in; otherwise the engine's (opts.value is already in the
                // screen's terms), otherwise what is stored.
                var seen = onScreen();
                if (seen === "") seen = undefined;
                var before = seen !== undefined ? seen : opts.value !== undefined ? opts.value : stored;
                // A default is only comparable when it is in the screen's
                // terms too.
                var comparable = opts.value !== undefined || seen === undefined || String(seen) === String(stored);
                var usual = comparable ? opts.default : undefined;
                var where = entry.tabName ? " on the <b>" + escapeHtml(entry.tabName) + "</b> tab" : "";
                var html =
                    "<b>" +
                    label +
                    "</b> is here" +
                    where +
                    "." +
                    (before !== undefined ? " It is set to <b>" + escapeHtml(before) + "</b>." : "") +
                    (usual !== undefined && usual !== null && String(usual) !== String(before)
                        ? " The usual value for this machine is <b>" + escapeHtml(usual) + "</b>."
                        : "") +
                    " Type a new value and press Enter to save it.";
                self.showStep({
                    _html: html,
                    text: html, // sized for the dwell timer only
                    button: "Done",
                    highlight: { app: entry.field },
                    watch: { type: "field", selector: entry.field },
                    onDone: function () {
                        read(function (storedAfter) {
                            var after = onScreen();
                            if (after === undefined || after === "") after = storedAfter;
                            if (after !== undefined && String(after) !== String(before)) {
                                self.showStep({
                                    _html: "Saved. <b>" + label + "</b> is now <b>" + escapeHtml(after) + "</b>.",
                                    text: "",
                                });
                            } else if (after !== undefined) {
                                self.showStep({
                                    _html: "<b>" + label + "</b> is unchanged: still <b>" + escapeHtml(after) + "</b>.",
                                    text: "",
                                });
                            }
                            callback(null, { name: name, before: before, after: after });
                        });
                    },
                });
            });
        });
    };

    // Point at something that is not a setting: open an app, optionally one
    // of its tabs, and spotlight a control in it. The words stay whatever
    // the coach last said (the explanation that goes with the highlight);
    // the step then holds until Done. callback(err) says whether the
    // control was found, so whoever asked can be told.
    Coach.prototype.showPlace = function (appId, tab, selector, callback) {
        callback = callback || noop;
        if (this.mode !== "assist") return callback("The assistant is not open.");
        var self = this;
        var find = function () {
            try {
                var doc = document.getElementById("app-iframe").contentDocument;
                if (!selector) return "shown";
                var el = doc.querySelector(selector);
                if (!el) return "";
                // there, but not drawn (the app is hiding it for now)
                return el.getClientRects().length ? "shown" : "hidden";
            } catch (e) {
                return ""; // a bad selector, or an app served from elsewhere
            }
        };
        this._openAppTab(appId, tab || null, function (err) {
            if (err) return callback(typeof err === "string" ? err : "That screen did not open.");
            // an app draws itself after it loads: give the control a moment
            var tries = 0;
            var look = function () {
                if (self.mode !== "assist") return;
                var state = find();
                if (state !== "shown") {
                    if (tries++ < 16) return setTimeout(look, 300);
                    return callback(
                        state === "hidden"
                            ? "That control is on the screen but the app is hiding it right now."
                            : "Nothing on that screen matched the selector.",
                    );
                }
                self._holdOnPlace(selector);
                callback(null);
            };
            look();
        });
    };

    // Turn what the coach is saying into a step that holds, with the
    // spotlight on. If the last words are still waiting their turn in the
    // queue they pick the spotlight up when they come round.
    Coach.prototype._holdOnPlace = function (selector) {
        var steps = this.lesson.steps;
        var last = steps[steps.length - 1];
        if (!last || last.button || last.watch) {
            return this.showStep({
                text: selector ? "It's highlighted on the screen." : "Here it is.",
                button: "Done",
                highlight: selector ? { app: selector } : undefined,
            });
        }
        last.button = "Done";
        if (selector) last.highlight = { app: selector };
        if (steps.length - 1 !== this.stepIndex) return; // not showing yet
        clearTimeout(this._dwellTimer);
        this._dwellTimer = null;
        if (this._typeTimer) return; // still typing: _showAssistStep finishes the job
        this._ui.next.show().text("Done");
        this._ui.show.toggle(!!last.highlight);
        if (last.highlight) this._applyHighlight(last.highlight);
    };

    // Always on offer: a person. Points at the remote-support controls,
    // which the customer -- never the coach -- operates.
    Coach.prototype.showTechnician = function () {
        if (this.mode !== "assist") return;
        var self = this;
        var fallback = "Call or email ShopBot support and they can connect to this machine with you.";
        if (window.fabmoUserRole === "operator") {
            return this.showStep({
                text: "Remote support is started from the settings screens, which operator accounts can't open. Ask your shop admin, or contact ShopBot support.",
            });
        }
        this._openAppTab("config", "#tabpanel1", function (err) {
            if (err) return self.showStep({ text: fallback });
            self.showStep({
                text: "A ShopBot technician can connect to this machine for two hours. Press the highlighted button for a code, then read the code to them.",
                button: "Done",
                highlight: { app: "#support-block" },
            });
        });
    };

    // ------------------------------------------ the assistant service
    //
    // help() is the Help button's action: the same panel, with the engine's
    // assistant session behind the text box (routes/assistant.js). The
    // agent runs on ShopBot's side; what it says and asks the panel to show
    // arrives as events, fetched when the engine announces them with a
    // "change" event (topic "assistant"). Nothing here polls.

    var HELP_KEY = "fabmoAssistSession";
    var HELP_NOTICE =
        "Before we start: what you type here, and readings from this machine (its status, settings and recent log lines), " +
        "are sent to ShopBot's assistant service and to Anthropic, and are saved. " +
        "The assistant only looks. It never changes a setting or moves the machine.";
    var TECH = " **Get a technician** below reaches a person at ShopBot.";
    var HELP_ENDED = {
        time: "We've reached the time limit for one session. Send another message to carry on, or **Get a technician** below.",
        idle: "I've closed this session because it went quiet. Send another message to start again.",
        budget: "This session has done as much checking as one session allows." + TECH,
        service: "That's the end of this session. Send another message if you need more.",
        error: "Something went wrong on the assistant's side." + TECH,
        limit: "This machine has used its assistant sessions for today." + TECH,
        busy: "The assistant is busy right now. Try again in a few minutes." + TECH,
        refused: "The assistant service did not accept this machine." + TECH,
        link_lost:
            "I lost the connection to the assistant service. Check the machine's internet connection and send your message again.",
        unreachable:
            "I couldn't reach the assistant service. The machine needs an internet connection for this." + TECH,
        replaced: "The assistant was opened somewhere else on this machine, so this session has ended.",
    };

    function helpRequest(method, url, data, callback) {
        var opts = { method: method, credentials: "same-origin", headers: {} };
        if (data) {
            opts.headers["Content-Type"] = "application/json";
            opts.body = JSON.stringify(data);
        }
        fetch(url, opts)
            .then(function (r) {
                return r.json();
            })
            .then(function (body) {
                if (body && body.status === "success") callback(null, body.data);
                else callback((body && body.message) || "The engine refused that.", body);
            })
            .catch(function () {
                callback("The engine did not answer.");
            });
    }

    function helpStore(id) {
        try {
            if (id) window.sessionStorage.setItem(HELP_KEY, id);
            else window.sessionStorage.removeItem(HELP_KEY);
        } catch (e) {
            /* private mode: no rejoin after a reload, nothing else */
        }
    }

    Coach.prototype.help = function (callback) {
        callback = callback || noop;
        var self = this;
        helpRequest("GET", "/assistant/status", null, function (err, status) {
            var available = !err && status && status.available;
            self.startAssist({ greeting: false }, function (startErr) {
                if (startErr) return callback(startErr);
                self._helpListen();
                self._help = { session: null, seq: 0, agreed: false };
                if (!available) {
                    self.onAsk(null);
                    self.say(
                        "The assistant isn't set up on this machine. **Get a technician** below reaches a person at ShopBot.",
                    );
                    return callback(null);
                }
                self._ui.ask.hide();
                self.onAsk(self._helpAsk.bind(self));
                self.showStep({
                    text: HELP_NOTICE,
                    button: "I agree",
                    onDone: function () {
                        if (!self._help || !self._ui) return;
                        self._help.agreed = true;
                        self._ui.ask.show().find("textarea").trigger("focus");
                        self._reposition();
                        self.say("What can I help with?");
                    },
                });
                callback(null);
            });
        });
    };

    // After a page reload: pick the session up where it was.
    Coach.prototype.resumeHelp = function () {
        var stored = null;
        try {
            stored = window.sessionStorage.getItem(HELP_KEY);
        } catch (e) {
            /* nothing stored */
        }
        if (!stored || this.lesson) return;
        var self = this;
        helpRequest("GET", "/assistant/status", null, function (err, status) {
            if (err || !status.active || status.session !== stored) return helpStore(null);
            self.startAssist({ greeting: false }, function (startErr) {
                if (startErr) return;
                self._helpListen();
                self._help = { session: stored, seq: 0, agreed: true, replay: true };
                self.onAsk(self._helpAsk.bind(self));
                self._helpPull();
            });
        });
    };

    Coach.prototype._helpListen = function () {
        if (this._helpListening) return;
        this._helpListening = true;
        var self = this;
        this.engine.on("change", function (topic) {
            if (topic === "assistant" && self._help && self._help.session) self._helpPull();
        });
    };

    Coach.prototype._helpWaiting = function (on) {
        if (this._ui && this._ui.you) this._ui.you.toggleClass("coach-you-pending", !!on);
    };

    Coach.prototype._helpAsk = function (text) {
        var help = this._help;
        var self = this;
        if (!help || !help.agreed) return;
        this._helpWaiting(true);
        var starting = !help.session;
        helpRequest("POST", starting ? "/assistant/start" : "/assistant/say", { text: text }, function (err, status) {
            if (self._help !== help) return;
            if (err) {
                self._helpWaiting(false);
                if (!starting) help.session = null; // the session is gone: the next message starts a new one
                return self.say(String(err) + " **Get a technician** below reaches a person at ShopBot.");
            }
            if (starting) {
                help.session = status.session;
                help.seq = 0;
                helpStore(status.session);
            }
            self._helpPull();
        });
    };

    // Fetch what the engine has for the panel since the last event seen.
    // One request at a time; a "change" that lands mid-request runs another.
    Coach.prototype._helpPull = function () {
        var help = this._help;
        var self = this;
        if (!help || !help.session) return;
        if (help.pulling) {
            help.again = true;
            return;
        }
        help.pulling = true;
        var url = "/assistant/events?session=" + encodeURIComponent(help.session) + "&since=" + help.seq;
        helpRequest("GET", url, null, function (err, data) {
            help.pulling = false;
            if (self._help !== help || self.mode !== "assist") return;
            if (!err && data && data.session === help.session) {
                var events = data.events || [];
                if (help.replay) events = self._helpReplay(events);
                help.replay = false;
                events.forEach(function (e) {
                    if (e.seq > help.seq) help.seq = e.seq;
                    self._helpEvent(e);
                });
            }
            if (help.again) {
                help.again = false;
                self._helpPull();
            }
        });
    };

    // Rejoining: rebuild the check list, but do not re-speak the whole
    // conversation or reopen screens the customer has finished with.
    Coach.prototype._helpReplay = function (events) {
        var help = this._help;
        var lastSpoken = -1;
        var lastUser = null;
        events.forEach(function (e, i) {
            if (e.seq > help.seq) help.seq = e.seq;
            if (e.type === "say" || e.type === "show_setting") lastSpoken = i;
            // (a show_screen is not replayed: its tool call has been answered or has timed out)
            if (e.type === "user") lastUser = e;
        });
        if (lastUser && this._ui) this._ui.you.text(lastUser.text).show();
        return events.filter(function (e, i) {
            return e.type === "check" || e.type === "end" || i === lastSpoken;
        });
    };

    Coach.prototype._helpEvent = function (e) {
        var self = this;
        var help = this._help;
        switch (e.type) {
            case "say":
                this._helpWaiting(false);
                if (!this._sayWhileHolding(e.text)) this.say(e.text);
                break;
            case "check":
                this.check(e.id, e.label, e.state, e.result);
                break;
            case "state":
                // the agent is working, or it is the customer's turn
                this._helpWaiting(e.state === "working");
                break;
            case "show_setting":
                this._helpWaiting(false);
                this.showSetting(e.name, { default: e.default, value: e.value }, function (err) {
                    if (err || self._help !== help || !help.session) return;
                    self._helpWaiting(true);
                    helpRequest("POST", "/assistant/event", { name: "setting_done", setting: e.name }, noop);
                });
                break;
            case "show_screen":
                this._helpWaiting(false);
                this.showPlace(e.app, e.tab, e.selector, function (err) {
                    if (self._help !== help || !help.session) return;
                    helpRequest(
                        "POST",
                        "/assistant/event",
                        { name: "screen_shown", id: e.id, found: !err, error: err ? String(err) : undefined },
                        noop,
                    );
                });
                break;
            case "end":
                this._helpWaiting(false);
                help.session = null;
                helpStore(null);
                if (e.reason === "hand_off") this.showTechnician();
                else if (HELP_ENDED[e.reason]) this.say(HELP_ENDED[e.reason]);
                break;
            default:
                break; // "user" (already on screen), "link", and anything newer
        }
    };

    // The panel is closing: the session goes with it.
    Coach.prototype._helpClosed = function () {
        var help = this._help;
        this._help = null;
        this._askHandler = null;
        helpStore(null);
        if (help && help.session) helpRequest("POST", "/assistant/stop", null, noop);
    };

    return Coach;
});
