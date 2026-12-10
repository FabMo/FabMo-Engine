/*jshint esversion: 6 */
//
// Resume when a feedhold landed while the program was waiting at its own
// PAUSE or DIALOG.
//
// An input set to Stop or Limit that changes while G2 sits at stat:3 puts G2
// in a hold with nothing moving. The runtime's STAT_HOLDING handler then sets
// its feedhold flag on top of the pause. Resume released the G2 hold but left
// the flag, so _executeNext() returned at once ("Program is in feedhold") and
// the run stayed paused; a second Resume cleared the flag but nothing
// restarted the program. Seen on a tool (Dec 2026): Z-zero stuck at its last
// dialog, keypad commands going to the stuck program.

const config = require("../config");
const { SBPRuntime } = require("../runtime/opensbp/opensbp");

function makeRuntime() {
    config.opensbp = config.opensbp || {};
    config.opensbp._cache = config.opensbp._cache || { tempVariables: {}, variables: {} };
    const rt = new SBPRuntime();
    rt.driver = {
        resumed: 0,
        resumePending: false,
        status: { stat: 6 },
        resume: function () {
            this.resumed += 1;
            this.resumePending = true;
        },
    };
    rt.machine = { status: { inFeedHold: true }, setState: function () {} };
    rt.resumeAllowed = true;
    rt.continued = [];
    rt._executeNext = function () {
        // Record what _executeNext would see: with feedhold set it returns without running anything
        rt.continued.push({ feedhold: rt.feedhold, paused: rt.paused });
    };
    return rt;
}

test("one Resume continues the program when a hold landed during a dialog", () => {
    const rt = makeRuntime();
    rt.paused = true; // waiting at a DIALOG
    rt.feedhold = true; // a limit input pulsed while it waited

    rt.resume();

    expect(rt.driver.resumed).toBe(1); // the G2 hold is released
    expect(rt.continued).toEqual([{ feedhold: false, paused: false }]); // and the program can run
    expect(rt.machine.status.inFeedHold).toBe(false);
});

test("a plain dialog resume is unchanged", () => {
    const rt = makeRuntime();
    rt.paused = true;
    rt.feedhold = false;
    rt.machine.status.inFeedHold = false;

    rt.resume();

    expect(rt.driver.resumed).toBe(1);
    expect(rt.continued).toEqual([{ feedhold: false, paused: false }]);
});
