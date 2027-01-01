/*jshint esversion: 6 */
// A Resume pressed while the fault input is still active is refused. The
// machine used to re-enter the same fault state without a word, so the press
// looked ignored (field log, 12/11/2026: first Resume after a drive fault did
// nothing, the second one, after the input cleared, worked). The refusal is
// now put on the status for the dashboard to show, and cleared when an action
// goes ahead.
const config = require("../config");
const Machine = require("../machine").private_Machine;

function setup(inputs) {
    config.machine = { get: () => undefined };
    const m = {
        status: { state: "driverFault", inFeedHold: true, resumeRefused: null },
        driver: { status: inputs },
        getLimitsEnabled: () => true,
        states: [],
        setState: function (source, state) {
            this.states.push(state);
        },
        emit: () => {},
        fire: () => {},
        disarm: Machine.prototype.disarm,
    };
    const resume = () => Machine.prototype.arm.call(m, { type: "resume", input: false }, 10);
    return { m, resume };
}

describe("resume refused while the fault input is active", () => {
    const saved = config.machine;
    beforeEach(() => jest.useFakeTimers()); // arm() starts an arm-timeout timer
    afterEach(() => jest.useRealTimers());
    afterAll(() => {
        config.machine = saved;
    });

    test("the refusal is recorded with its reason and the fault state is kept", () => {
        const { m, resume } = setup({ in15: 1 });
        resume();
        expect(m.status.resumeRefused).toMatchObject({ reason: "driverFault" });
        expect(m.states).toEqual(["driverFault"]);
    });

    test("each refusal gets a new id", () => {
        const { m, resume } = setup({ in15: 1 });
        resume();
        const first = m.status.resumeRefused.id;
        resume();
        expect(m.status.resumeRefused.id).not.toBe(first);
    });

    test("a resume that goes ahead clears it", () => {
        const { m, resume } = setup({ in15: 1 });
        resume();
        m.driver.status.in15 = 0;
        resume();
        expect(m.status.resumeRefused).toBeNull();
    });
});
