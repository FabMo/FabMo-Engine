/*
 * Pause requests that are not taking effect.
 *
 * A client that sees the machine still running after a pause asks again. On
 * a tool (Dec 2026) a pause never took and the dashboard sent about 150
 * requests a second for minutes; the two log lines per request pushed
 * everything else out of the 5,000-line log buffer in under 20 seconds.
 *
 * Under test (Machine._notePauseRequest): in a run of pause requests that
 * arrive while the machine is still running, only the first few are logged,
 * and the engine reports once what it sees from the controller.
 */
"use strict";

const machine = require("../machine");
const Machine = machine.private_Machine;

function fakeMachine() {
    return {
        status: { state: "running" },
        driver: { status: { stat: 5, hold: 0 }, pause_flag: true, connected: true, context: {}, _lastDataReceived: 0 },
        current_runtime: { toString: function () { return "[SBPRuntime]"; } },
    };
}
function ask(m, stillRunning) {
    return Machine.prototype._notePauseRequest.call(m, stillRunning);
}

describe("a pause that does not take", function () {
    var out;
    var spy;
    beforeEach(function () {
        jest.useFakeTimers();
        jest.setSystemTime(new Date("2026-12-10T12:00:00Z"));
        out = [];
        spy = jest.spyOn(console, "log").mockImplementation(function (line) {
            out.push(String(line));
        });
    });
    afterEach(function () {
        spy.mockRestore();
        jest.useRealTimers();
    });
    function reports() {
        return out.filter(function (l) { return l.indexOf("PAUSE NOT TAKING EFFECT") !== -1; });
    }

    test("a flood is logged for its first five requests only", function () {
        var m = fakeMachine();
        var logged = 0;
        for (var i = 0; i < 3000; i++) {
            if (ask(m, true)) logged += 1;
            jest.advanceTimersByTime(7); // about 150 a second
        }
        expect(logged).toBe(5);
    });

    test("the controller's state is reported once, after three seconds", function () {
        var m = fakeMachine();
        for (var i = 0; i < 400; i++) { // 2.8 s
            ask(m, true);
            jest.advanceTimersByTime(7);
        }
        expect(reports().length).toBe(0);
        for (i = 0; i < 2000; i++) {
            ask(m, true);
            jest.advanceTimersByTime(7);
        }
        expect(reports().length).toBe(1);
        expect(reports()[0]).toMatch(/stat=5 hold=0 pause_flag=true/);
        expect(reports()[0]).toMatch(/runtime=\[SBPRuntime\]/);
    });

    test("a pause that takes on the second request reports nothing", function () {
        var m = fakeMachine();
        expect(ask(m, true)).toBe(true);
        jest.advanceTimersByTime(500);
        expect(ask(m, false)).toBe(true); // now paused: logged as usual
        expect(reports().length).toBe(0);
    });

    test("a new click later starts a fresh count", function () {
        var m = fakeMachine();
        for (var i = 0; i < 20; i++) ask(m, true);
        jest.advanceTimersByTime(60000);
        expect(ask(m, true)).toBe(true);
    });
});
