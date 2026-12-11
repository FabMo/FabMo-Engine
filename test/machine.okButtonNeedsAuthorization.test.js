/*
 * The Auth input is a physical OK / fire button only while authorization is
 * turned on (machine.auth_required).
 *
 * The default profile leaves auth_input at 5 with authorization off. On the
 * PRS profiles input 5 is the Z limit switch, so the switch going ON while a
 * program waited at a PAUSE or DIALOG was taken as the operator pressing OK
 * and resumed the program (seen on a bench board, Dec 2026).
 */
"use strict";

const config = require("../config");
const machine = require("../machine");
const Machine = machine.private_Machine;

function fakeMachine() {
    return {
        handleOkayButton: jest.fn(),
        handleOkayCancelDual: jest.fn(),
        handleCancelButton: jest.fn(),
        handleFireButton: jest.fn(),
    };
}

describe("physical button inputs", function () {
    var previous;
    var settings;
    beforeEach(function () {
        previous = config.machine;
        settings = { auth_required: false };
        config.machine = { get: function (k) { return settings[k]; } };
    });
    afterEach(function () {
        config.machine = previous;
    });
    var stat = { in5: 1 };

    test("authorization off: the Auth input is not an OK or fire button", function () {
        var m = fakeMachine();
        Machine.prototype._handleButtonInputs.call(m, stat, "in5", "in0");
        expect(m.handleOkayButton).not.toHaveBeenCalled();
        expect(m.handleOkayCancelDual).not.toHaveBeenCalled();
        expect(m.handleFireButton).not.toHaveBeenCalled();
    });

    test("authorization off: a separate Cancel input still works", function () {
        var m = fakeMachine();
        Machine.prototype._handleButtonInputs.call(m, stat, "in5", "in6");
        expect(m.handleCancelButton).toHaveBeenCalledWith(stat, "in6");
    });

    test("authorization on: OK, Cancel and fire all work as before", function () {
        settings.auth_required = true;
        var m = fakeMachine();
        Machine.prototype._handleButtonInputs.call(m, stat, "in5", "in6");
        expect(m.handleOkayButton).toHaveBeenCalledWith(stat, "in5");
        expect(m.handleCancelButton).toHaveBeenCalledWith(stat, "in6");
        expect(m.handleFireButton).toHaveBeenCalledWith(stat, "in5");
    });

    test("authorization on, one input for both: the combined OK/Cancel handling is used", function () {
        settings.auth_required = true;
        var m = fakeMachine();
        Machine.prototype._handleButtonInputs.call(m, stat, "in5", "in5");
        expect(m.handleOkayCancelDual).toHaveBeenCalledWith(stat, "in5");
        expect(m.handleOkayButton).not.toHaveBeenCalled();
        expect(m.handleFireButton).toHaveBeenCalledWith(stat, "in5");
    });
});
