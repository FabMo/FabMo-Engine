/*
 * Diagnostics from the 12/11/2026 field log:
 *
 *  - Lines in the saved engine log had no time on them, so an engine event
 *    could not be matched to the G2 flight log, the kernel log, or what the
 *    operator saw.
 *  - The heartbeat probe was kept out of the flight log entirely, so a
 *    heartbeat timeout could not be told from a controller that was idle.
 *    Notes from the engine now go into the flight log; a repeating note
 *    replaces itself so it cannot push the real traffic out of the ring.
 */
"use strict";

var log = require("../log");

describe("engine log buffer", function () {
    test("each buffered line starts with the UTC time it was written", function () {
        log.clearLogBuffer();
        log.logger("test").info("hello");
        var line = log.getLogBuffer().split("\n").pop();
        expect(line).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z info: hello \[test\]$/);
    });
});

describe("flight recorder notes", function () {
    test("a note is recorded in line with the traffic", function () {
        var fr = new log.FlightRecorder();
        fr.record("S", "out", "G0 X1\n");
        fr.note("heartbeat", "probe sent");
        var recs = fr.getFlightLog().records;
        expect(recs.length).toBe(2);
        expect(recs[1]).toMatchObject({ dir: "note", ch: "E", tag: "heartbeat", data: "probe sent" });
    });

    test("a repeated note replaces itself instead of filling the ring", function () {
        var fr = new log.FlightRecorder();
        fr.record("S", "out", "G0 X1\n");
        for (var i = 0; i < 5000; i++) {
            fr.note("heartbeat", "probe " + i);
        }
        var recs = fr.getFlightLog().records;
        expect(recs.length).toBe(2);
        expect(recs[0].data).toBe("G0 X1\n");
        expect(recs[1].data).toBe("probe 4999");
    });

    test("a note with a different tag is added, not merged", function () {
        var fr = new log.FlightRecorder();
        fr.note("heartbeat", "probe sent");
        fr.note("heartbeat-timeout", "no reply");
        expect(fr.getFlightLog().records.length).toBe(2);
    });

    test("the flight log says what time its first record was written", function () {
        var fr = new log.FlightRecorder();
        fr.record("S", "in", "{}");
        expect(fr.getFlightLog().info.firstRecordTime).toMatch(/^\d{4}-\d\d-\d\dT/);
    });
});
