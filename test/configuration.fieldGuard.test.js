"use strict";
var FieldGuard = require("../dashboard/apps/configuration.fma/js/field_guard.js");

describe("configuration app: fields protected from a page refresh", function () {
    var handlers, doc, guard, field, other;
    function fire(type, el) {
        handlers[type]({ target: el });
    }
    beforeEach(function () {
        handlers = {};
        doc = {
            activeElement: null,
            addEventListener: function (type, fn) {
                handlers[type] = fn;
            },
        };
        guard = FieldGuard.create(doc);
        field = {};
        other = {};
    });

    test("typing holds that field only, until it is entered or left", function () {
        doc.activeElement = field;
        fire("input", field);
        var mark = guard.mark();
        expect(guard.held(field, mark)).toBe(true);
        expect(guard.held(other, mark)).toBe(false);
        doc.activeElement = other; // typed back to the old value and left: no 'change'
        expect(guard.held(field, mark)).toBe(false);
    });

    test("a checkbox toggled while the configuration is on its way is kept", function () {
        var mark = guard.mark();
        doc.activeElement = field;
        fire("input", field);
        fire("change", field);
        expect(guard.held(field, mark)).toBe(true);
    });

    test("a checkbox that merely still has focus is refreshed", function () {
        doc.activeElement = field;
        fire("input", field);
        fire("change", field);
        expect(guard.held(field, guard.mark())).toBe(false);
    });

    test("held until its save is answered, then refreshed by the next request only", function () {
        fire("change", field);
        guard.saveStarted(field);
        var during = guard.mark();
        expect(guard.held(field, during)).toBe(true);
        guard.saveDone(field);
        expect(guard.held(field, during)).toBe(true);
        expect(guard.held(field, guard.mark())).toBe(false);
    });

    test("two saves of one field: held until both are answered", function () {
        guard.saveStarted(field);
        guard.saveStarted(field);
        guard.saveDone(field);
        expect(guard.held(field, guard.mark())).toBe(true);
        guard.saveDone(field);
        expect(guard.held(field, guard.mark())).toBe(false);
    });
});
