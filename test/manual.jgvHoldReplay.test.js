/*
 * Jog commands issued while G2 is holding must not be queued.
 *
 * Field machine, 12/3/2026: a driver-fault input tripped during a keypad jog.
 * The keypad's next "start" arrived after the hold. The driver sends nothing
 * while it is paused, so the {"jgvx":360} waited in its command queue. The
 * user closed the keypad and quit; the kill released the queue and the stale
 * jog command went to the controller after the keypad was gone. The firmware
 * happened to refuse it (status 106). It must never be sent.
 */
"use strict";

jest.mock("../config", () => ({
    machine: {
        _cache: {
            manual: { xy_speed: 2, z_fast_speed: 1 },
            softlimits_on: false,
            units: "in",
        },
    },
    opensbp: { _cache: { movea_speed: 1, moveb_speed: 1, movec_speed: 1 } },
    driver: { _cache: {} },
}));

var EventEmitter = require("events").EventEmitter;
var ManualDriver = require("../runtime/manual/driver");

function makeG2() {
    var drv = new EventEmitter();
    return Object.assign(drv, {
        STAT_INTERLOCK: 11,
        STAT_SHUTDOWN: 10,
        STAT_PANIC: 13,
        STAT_ALARM: 12,
        STAT_RUNNING: 5,
        STAT_STOP: 3,
        STAT_END: 4,
        STAT_HOLDING: 6,
        status: { stat: 5, hold: 0, posx: 0, posy: 0, posz: 0 },
        pause_hold: false,
        pause_flag: false,
        jgv_supported: true,
        feedHold: jest.fn(),
        queueFlush: jest.fn(),
        discardStreamBacklog: jest.fn(),
        jogVelocity: jest.fn(),
        jogStop: jest.fn(),
        prime: jest.fn(),
        _write: jest.fn(),
    });
}

describe("jog commands during a hold", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        global.CLIENT_DISCONNECTED = false;
    });
    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    test("a start that arrives during a hold sends nothing and starts nothing", () => {
        var drv = makeG2();
        var st = { write: jest.fn() };
        var md = new ManualDriver(drv, st);

        drv.pause_flag = true;
        drv.status.stat = drv.STAT_HOLDING;
        md.startMotion("X", 360);

        expect(drv.jogVelocity).not.toHaveBeenCalled();
        expect(st.write).not.toHaveBeenCalled();
        expect(md.moving).toBeFalsy();
        expect(md.analogMode).toBeFalsy();
    });

    test("a keep-alive during a hold does not re-send the last jog command", () => {
        var drv = makeG2();
        var md = new ManualDriver(drv, { write: jest.fn() });

        md.startMotion("X", 360);
        expect(drv.jogVelocity).toHaveBeenCalledTimes(1);

        drv.pause_flag = true;
        drv.status.stat = drv.STAT_HOLDING;
        md.maintainMotion();
        md.startMotion("X", 360);
        expect(drv.jogVelocity).toHaveBeenCalledTimes(1);
    });

    test("jogging works again once the hold is over", () => {
        var drv = makeG2();
        var md = new ManualDriver(drv, { write: jest.fn() });

        drv.pause_flag = true;
        md.startMotion("X", 360);
        expect(drv.jogVelocity).not.toHaveBeenCalled();

        drv.pause_flag = false;
        md.startMotion("X", 360);
        expect(drv.jogVelocity).toHaveBeenCalledWith({ x: 360 });
    });
});
