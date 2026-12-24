/*
 * Planning report: predicts the speed G2 will really run a file at.
 * The numbers these tests pin were checked against the firmware on a bench
 * controller (see runtime/planner_model.js).
 */
"use strict";

var planner = require("../runtime/planner_model");
var sim = require("../runtime/sim_service");

var SETTINGS = { units: "in", jerk_xy: 100, jerk_z: 150, jt: 1.5, rapid_xy: 15, rapid_z: 10 };

afterAll(function () {
    sim.shutdown();
});

// Stretches of short zig-zag moves joined by straight runs: the tool can get
// up to speed on the runs and has to slow for the zig-zags.
function zigzag(moves, step, feedPerMin) {
    var lines = ["G90", "G0 Z0.2", "G0 X0 Y0", "G1 Z-0.1 F" + feedPerMin];
    var x = 0;
    for (var i = 1; i <= moves; i++) {
        x += i % 100 === 0 ? 2 : step;
        lines.push("G1 X" + x.toFixed(5) + " Y" + (i % 2 ? step : 0).toFixed(5) + " F" + feedPerMin);
    }
    lines.push("G0 Z0.2");
    return lines.join("\n") + "\n";
}

describe("planner model", function () {
    test("a long straight move runs at the feed in the file", function () {
        var r = planner.analyze("G90\nG1 X100 F360\n", SETTINGS);
        expect(r.supported).toBe(true);
        expect(r.as_written.feed).toBe(6);
        // 100 in at 6 in/s is 16.7 s, plus a little to speed up and slow down
        expect(r.as_written.time_s).toBeGreaterThanOrEqual(17);
        expect(r.as_written.time_s).toBeLessThan(19);
        expect(r.suggestion).toBeNull();
    });

    test("a short move obeys the speed-change rule", function () {
        // From rest to rest over length L the peak speed v satisfies
        // 2 * k * v^1.5 = L, k = q / (2 sqrt(jerk)); the time is 2L / v.
        var jerk = 100 * 25.4 * 1e6;
        var L = 0.5 * 25.4;
        var k = 2.40281141413 / (2 * Math.sqrt(jerk));
        var v = Math.pow(L / (2 * k), 2 / 3);
        var expected = ((2 * L) / v) * 60;
        var moves = planner.parseMoves("G90\nG1 X0.5 F360\n", 25.4);
        var r = planner.plan(moves, {
            jerk: [jerk, jerk, jerk],
            jt: 1.5,
            feedCap: Infinity,
            rapidXY: 1e9,
            rapidZ: 1e9,
        });
        expect(r.time * 60).toBeCloseTo(expected, 3);
    });

    test("a square corner is taken slowly, a shallow one is not", function () {
        // twenty corners each; times are whole seconds, so make it add up
        var square = ["G90"],
            shallow = ["G90"];
        for (var i = 1; i <= 20; i++) {
            square.push("G1 X" + i * 2 + " Y" + (i - 1) * 2 + " F360", "G1 X" + i * 2 + " Y" + i * 2 + " F360");
            shallow.push("G1 X" + (i * 4 - 2) + " Y" + (i % 2) * 0.05 + " F360", "G1 X" + i * 4 + " Y0 F360");
        }
        var a = planner.analyze(square.join("\n"), SETTINGS);
        var b = planner.analyze(shallow.join("\n"), SETTINGS);
        expect(a.cut.length).toBeCloseTo(b.cut.length, 0);
        expect(a.as_written.time_s).toBeGreaterThan(b.as_written.time_s + 2);
    });

    test("short moves hold the tool well below the feed, and a lower feed is suggested", function () {
        var r = planner.analyze(zigzag(4000, 0.02, 360), SETTINGS);
        expect(r.supported).toBe(true);
        expect(r.as_written.mean_speed).toBeLessThan(3);
        expect(r.as_written.cut_time_s).toBeGreaterThan(r.as_written.ideal_cut_time_s);
        expect(r.suggestion).not.toBeNull();
        expect(r.suggestion.feed).toBeLessThan(6);
        // the suggestion costs little time
        expect(r.suggestion.cut_time_s).toBeLessThanOrEqual(Math.ceil(r.as_written.cut_time_s * 1.06));
        expect(r.suggestion.swing).toBeLessThan(r.as_written.swing);
        // more jerk is faster
        expect(r.what_if[0].time_s).toBeLessThan(r.suggestion.time_s);
    });

    test("no move runs in less than the firmware's shortest move time", function () {
        // 1000 collinear moves of 0.001 in: 2 ms each is the floor
        var lines = ["G90"];
        for (var i = 1; i <= 1000; i++) lines.push("G1 X" + (i * 0.001).toFixed(4) + " F360");
        var r = planner.analyze(lines.join("\n"), SETTINGS);
        expect(r.as_written.time_s).toBeGreaterThanOrEqual(2);
    });

    test("millimetre files give the same times as inch files", function () {
        var inch = planner.analyze("G90\nG1 X10 F360\nG1 X10 Y10 F360\n", SETTINGS);
        var mm = planner.analyze("G90\nG1 X254 F9144\nG1 X254 Y254 F9144\n", {
            units: "mm",
            jerk_xy: 2540,
            jerk_z: 3810,
            jt: 1.5,
            rapid_xy: 381,
            rapid_z: 254,
        });
        expect(mm.as_written.time_s).toBe(inch.as_written.time_s);
    });

    test("says so when it cannot model a file", function () {
        expect(planner.analyze("G90\nG1 X1 F60\nG2 X2 Y0 I0.5 J0 F60\n", SETTINGS).reason).toBe("arcs");
        expect(planner.analyze("G91\nG1 X1 F60\n", SETTINGS).reason).toBe("relative");
        expect(planner.analyze("G90\nG1 X1 A0 F60\nG1 X2 A90 F60\n", SETTINGS).reason).toBe("rotary");
        expect(planner.analyze("G90\nG0 X1\n", SETTINGS).reason).toBe("no_cutting");
        expect(planner.analyze("G90\nG1 X1 F60\n", { units: "in" }).reason).toBe("settings");
    });

    test("an output change between moves is a stop", function () {
        var through = ["G90"],
            stopped = ["G90"];
        for (var i = 1; i <= 20; i++) {
            through.push("G1 X" + i * 2 + " F360");
            stopped.push("G1 X" + i * 2 + " F360", "M8");
        }
        var a = planner.analyze(through.join("\n"), SETTINGS);
        var b = planner.analyze(stopped.join("\n"), SETTINGS);
        expect(b.as_written.time_s).toBeGreaterThan(a.as_written.time_s + 2);
    });

    test("comes back from the simulation service with the bounds", function () {
        jest.setTimeout(60000);
        return new Promise(function (resolve) {
            sim.simulate(
                {
                    kind: "gcode",
                    code: zigzag(200, 0.02, 360),
                    want: { bounds: true, planning: true },
                    planning: SETTINGS,
                },
                function (err, result) {
                    resolve({ err: err, result: result });
                },
            );
        }).then(function (got) {
            expect(got.err).toBeFalsy();
            expect(got.result.bounds.max.x).toBeGreaterThan(4);
            expect(got.result.planning.supported).toBe(true);
            expect(got.result.planning.as_written.feed).toBe(6);
        });
    });
});
