/*jshint esversion: 6 */
//
// A full status report before any line that acts on an input.
//
// G2's automatic status reports carry only the values that changed, and each
// change is sent once. If the report that says "input 5 went off" never
// reaches driver.status, the engine reads input 5 as ON until it changes
// again. A probe then starts, or an IF branches, on a state the controller is
// not in.
//
// Two parts under test:
//  - g2.js: refreshStatus() calls back only when the reply to a {sr:null}
//    request (every field) has been applied, not on a partial report.
//  - opensbp.js: a probe, an ON INPUT, or a line that reads an input waits
//    for that refresh before it runs; other lines do not.

const g2 = require("../g2");
const config = require("../config");
const { SBPRuntime } = require("../runtime/opensbp/opensbp");
const parser = require("../runtime/opensbp/parser");

afterEach(() => {
    jest.useRealTimers();
});

describe("G2.refreshStatus", () => {
    function makeDriver() {
        const d = new g2.G2();
        d.sent = [];
        d.command = function (obj) {
            d.sent.push(obj);
        };
        d.sendMore = function () {};
        return d;
    }

    test("asks G2 for a full report", () => {
        const d = makeDriver();
        d.refreshStatus(() => {});
        expect(d.sent).toEqual([{ sr: null }]);
    });

    test("a partial report that was already on its way does not satisfy it", () => {
        const d = makeDriver();
        d.status.in5 = 1; // stale: the report that turned it off was lost
        const cb = jest.fn();
        d.refreshStatus(cb);
        d.onMessage({ sr: { posz: -0.15 } }); // automatic, changed-values-only report
        expect(cb).not.toHaveBeenCalled();
        expect(d.status.in5).toBe(1);
    });

    test("the full reply corrects a stale input and then calls back once", () => {
        const d = makeDriver();
        d.status.in5 = 1;
        const cb = jest.fn(() => {
            // The status must already be whole when the callback runs
            expect(d.status.in5).toBe(0);
        });
        d.refreshStatus(cb);
        d.onMessage({ r: { sr: { posz: -0.15, stat: 3, in1: 0, in5: 0 } }, f: [1, 0, 10] });
        d.onMessage({ r: { sr: { posz: -0.15, stat: 3, in1: 0, in5: 0 } }, f: [1, 0, 10] });
        expect(cb).toHaveBeenCalledTimes(1);
        expect(cb).toHaveBeenCalledWith(null);
    });

    test("reports a timeout instead of waiting forever", () => {
        jest.useFakeTimers();
        const d = makeDriver();
        const cb = jest.fn();
        d.refreshStatus(cb, 200);
        jest.advanceTimersByTime(199);
        expect(cb).not.toHaveBeenCalled();
        jest.advanceTimersByTime(2);
        expect(cb).toHaveBeenCalledTimes(1);
        expect(cb.mock.calls[0][0]).toBeInstanceOf(Error);
        // A late reply does not call back a second time
        d.onMessage({ r: { sr: { stat: 3, in5: 0 } }, f: [1, 0, 10] });
        expect(cb).toHaveBeenCalledTimes(1);
    });
});

describe("which program lines wait for a full status report", () => {
    const rt = new SBPRuntime();
    function line(text) {
        return parser.parse(text + "\n")[0];
    }

    test.each([
        ["PZ, -8.5, 0.5, 1", "a probe"],
        ["P2, 1, 1, 3, 2", "a two-axis probe"],
        ["IF %(55) == 1 THEN GOTO fail_on_prox", "an IF on an input"],
        ["IF %($sb_proxCk.z) == 1 THEN GOTO fail_on_prox", "an IF on an input whose number is a variable"],
        ["IF &a == 1 THEN MZ, %(51)", "an input read in the statement after THEN"],
        ["&x = %(51)", "an assignment from an input"],
        ["ON INPUT(1,1) GOTO hit", "an ON INPUT"],
    ])("%s waits (%s)", (text) => {
        expect(rt._lineReadsInputs(line(text))).toBe(true);
    });

    test.each([
        ["MZ, 1", "a plain move"],
        ["&target_ck = %(3)", "reading a position"],
        ["IF %(25) == 0 THEN GOTO inches", "an IF on the units"],
        ["JZ, (%(3) + %machine.envelope.zmax)", "a config value"],
        ["IF &a == 1 THEN GOTO done", "an IF on a variable"],
    ])("%s does not wait (%s)", (text) => {
        expect(rt._lineReadsInputs(line(text))).toBe(false);
    });
});

describe("the runtime holds an input-dependent line until the status is whole", () => {
    function makeRuntime() {
        config.opensbp = config.opensbp || {};
        config.opensbp._cache = config.opensbp._cache || { tempVariables: {}, variables: {} };
        const rt = new SBPRuntime();
        rt.driver = {
            STAT_STOP: 3,
            status: { stat: 3, in5: 1 },
            pending: [],
            refreshStatus: function (cb) {
                this.pending.push(cb);
            },
        };
        rt.reentered = 0;
        rt._executeNext = function () {
            rt.reentered += 1;
        };
        return rt;
    }
    const probeLine = { type: "cmd", cmd: "PZ", args: [-8.5, 0.5, 1] };
    const moveLine = { type: "cmd", cmd: "MZ", args: [1] };

    test("a probe waits, asks once, and runs when the reply is in", () => {
        const rt = makeRuntime();
        expect(rt._refreshStatusBeforeInputLine(probeLine)).toBe(true); // wait
        expect(rt._refreshStatusBeforeInputLine(probeLine)).toBe(true); // called again meanwhile
        expect(rt.driver.pending.length).toBe(1); // asked only once

        // The reply arrives: the program is continued, and this time the line may run
        var allowedOnReentry = null;
        rt._executeNext = function () {
            allowedOnReentry = rt._refreshStatusBeforeInputLine(probeLine) === false;
        };
        rt.driver.pending.shift()(null);
        expect(allowedOnReentry).toBe(true);

        // The permission is for that one pass only: the next input line asks again
        expect(rt._refreshStatusBeforeInputLine(probeLine)).toBe(true);
        expect(rt.driver.pending.length).toBe(1);
    });

    test("a line that reads no input runs at once", () => {
        const rt = makeRuntime();
        expect(rt._refreshStatusBeforeInputLine(moveLine)).toBe(false);
        expect(rt.driver.pending.length).toBe(0);
    });

    test("no reply: the line still runs rather than hanging the file", () => {
        const rt = makeRuntime();
        rt._refreshStatusBeforeInputLine(probeLine);
        rt.driver.pending.shift()(new Error("timeout"));
        expect(rt.reentered).toBe(1);
    });

    test("a reply that arrives after the run has ended does nothing", () => {
        const rt = makeRuntime();
        rt._refreshStatusBeforeInputLine(probeLine);
        rt._cancelStopConfirm(); // what the end of a run calls
        rt.driver.pending.shift()(null);
        expect(rt.reentered).toBe(0);
    });

    // Regression (Dec 2026): a probe typed as the first line of a run. G2 was still at stat:4 from
    // the run before, the full report said so, and the driver took that stat:4 as the end of the
    // cycle: the run was torn down at once while the probe still went out and ran unwatched.
    test("a line that is the first thing in a run (G2 still at stat:4) is not refreshed", () => {
        const rt = makeRuntime();
        rt.driver.status.stat = 4;
        expect(rt._refreshStatusBeforeInputLine(probeLine)).toBe(false);
        expect(rt.driver.pending.length).toBe(0);
    });

    test("no refresh while G2 is moving or holding either", () => {
        const rt = makeRuntime();
        rt.driver.status.stat = 5;
        expect(rt._refreshStatusBeforeInputLine(probeLine)).toBe(false);
        rt.driver.status.stat = 6;
        expect(rt._refreshStatusBeforeInputLine(probeLine)).toBe(false);
        expect(rt.driver.pending.length).toBe(0);
    });

    test("with no driver (simulation, preview) nothing waits", () => {
        const rt = makeRuntime();
        rt.driver = null;
        expect(rt._refreshStatusBeforeInputLine(probeLine)).toBe(false);
    });
});
