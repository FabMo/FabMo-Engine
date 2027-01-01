/*
 * A stray keypad command at idle captured the machine (12/2026).
 *
 * From a tool's log: a keyboard jog session ended (exit, runtime
 * disconnected), then the dashboard sent a second "exit". The machine was
 * idle, so it made the keypad runtime current to deliver that exit, and the
 * runtime refused it ("not entered"). Nothing made the runtime not current
 * again, and the machine sends every command to its current runtime: four
 * C2 commands typed in the Console were delivered to the keypad runtime and
 * refused, until the keypad was opened and closed.
 *
 * Fix under test: a keypad command refused because the keypad is not open
 * hands the machine back to idle when nothing is in progress.
 */
"use strict";

var EventEmitter = require("events").EventEmitter;
var ManualRuntime = require("../runtime/manual/index").ManualRuntime;

function makeRig() {
    var rt = new ManualRuntime();
    var idle = { name: "idle" };
    var machine = {
        driver: new EventEmitter(),
        status: { state: "idle" },
        idle_runtime: idle,
        current_runtime: idle,
        setRuntime: jest.fn(function (runtime, callback) {
            runtime = runtime || idle;
            if (this.current_runtime !== runtime) {
                if (this.current_runtime.disconnect) {
                    this.current_runtime.disconnect();
                }
                this.current_runtime = runtime;
                if (runtime.connect) {
                    runtime.connect(this);
                }
            }
            callback(null, runtime);
        }),
        // What Machine._executeRuntimeCode does: at idle switch to the named
        // runtime; otherwise deliver to whichever runtime is current.
        send: function (code) {
            if (this.current_runtime === idle) {
                this.setRuntime(rt, function () {});
            }
            if (this.current_runtime === rt) {
                rt.executeCode(code);
                return "keypad";
            }
            return "other";
        },
    };
    return { rt: rt, machine: machine, idle: idle };
}

test("a stray exit at idle does not leave the keypad runtime holding the machine", () => {
    var rig = makeRig();
    rig.machine.send({ cmd: "exit" }); // refused: keypad not open
    expect(rig.machine.current_runtime).toBe(rig.idle);
    // The driver listener added on connect is removed again
    expect(rig.machine.driver.listenerCount("status")).toBe(0);
});

test("a stray stop at idle is released the same way", () => {
    var rig = makeRig();
    rig.machine.send({ cmd: "stop", reason: "release", source: "keyboard" });
    expect(rig.machine.current_runtime).toBe(rig.idle);
});

test("not released while an enter is waiting its turn", () => {
    var rig = makeRig();
    rig.machine.setRuntime(rig.rt, function () {});
    rig.rt._pendingEnter = { mode: "data", hideKeypad: false, tries: 0 };
    rig.rt.executeCode({ cmd: "stop" });
    expect(rig.machine.current_runtime).toBe(rig.rt);
});

test("not released when the machine is not idle", () => {
    var rig = makeRig();
    rig.machine.setRuntime(rig.rt, function () {});
    rig.machine.status.state = "paused";
    rig.rt.executeCode({ cmd: "stop" });
    expect(rig.machine.current_runtime).toBe(rig.rt);
});
