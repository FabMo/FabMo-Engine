/*
 * The feed sent for a move of linear and rotary axes together.
 *
 * G2 takes F as the speed along X/Y/Z whenever one of them is in the move, and turns
 * the rotary axes at whatever rate keeps up, to their maximum. Found on the bench
 * 12/29/2026: a Keypad Go To of X 1 -> 2 with B 0 -> 1000 went out with the B speed
 * (25/sec) as F, so X was asked for 25 in/sec and B turned at its 100 deg/sec maximum.
 */

jest.mock("../config", () => ({
    machine: { _cache: { manual: { xy_speed: 6, z_fast_speed: 3 } } },
    opensbp: { _cache: { movea_speed: 3, moveb_speed: 25, movec_speed: 10 } },
    driver: { _cache: { plmo: 3 }, get: () => 3 },
}));

var feedFor = require("../runtime/multiaxis_feed").feedFor;
var ManualDriver = require("../runtime/manual/driver");
var EventEmitter = require("events").EventEmitter;

var ROTARY = { A: 180, B: 1500, C: 600 };

describe("multiaxis_feed.feedFor", () => {
    test("a linear move keeps its feed", () => {
        expect(feedFor({ X: 1, Y: 1 }, 360, ROTARY, 3)).toBe(360);
        expect(feedFor({ Z: -0.5 }, 180, ROTARY, 3)).toBe(180);
    });

    test("a rotary axis that keeps up within its speed leaves the feed alone", () => {
        // 6 in at 360/min is 1 sec; B turns 10 deg in that, well under 25/sec
        expect(feedFor({ X: 6, B: 10 }, 360, ROTARY, 3)).toBe(360);
    });

    test("the feed comes down until the rotary axis is at its speed", () => {
        // B needs 1000/1500 min; X covers its 1 in in the same time
        expect(feedFor({ X: 1, B: 1000 }, 360, ROTARY, 3)).toBeCloseTo(1.5, 6);
        // direction does not matter
        expect(feedFor({ X: -6, B: -100 }, 360, ROTARY, 3)).toBeCloseTo(90, 6);
    });

    test("with two rotary axes the one needing longest sets the time", () => {
        // A: 90/180 = 0.5 min, B: 90/1500 = 0.06 min
        expect(feedFor({ X: 2, A: 90, B: 90 }, 360, ROTARY, 3)).toBeCloseTo(4, 6);
    });

    test("a single rotary axis alone gets exactly its speed", () => {
        expect(feedFor({ B: 50 }, 360, ROTARY, 3)).toBe(1500);
    });

    test("rotary axes alone: F is along the rotary path, each within its speed", () => {
        var f = feedFor({ A: 90, B: 90 }, 360, ROTARY, 3);
        // the move takes A's 0.5 min over a path of 90 * sqrt(2) deg
        expect(f).toBeCloseTo((90 * Math.SQRT2) / 0.5, 6);
    });

    test("2D planning measures the feed over X/Y, or Z when X/Y are still", () => {
        // X 3, Z 4: 3D path is 5, 2D path is 3. B needs 1500/1500 = 1 min
        expect(feedFor({ X: 3, Z: 4, B: 1500 }, 360, ROTARY, 3)).toBeCloseTo(5, 6);
        expect(feedFor({ X: 3, Z: 4, B: 1500 }, 360, ROTARY, 2)).toBeCloseTo(3, 6);
        expect(feedFor({ Z: 4, B: 1500 }, 180, ROTARY, 4)).toBeCloseTo(4, 6);
    });

    test("no speed set for the rotary axis: the linear feed stands", () => {
        expect(feedFor({ X: 1, B: 1000 }, 360, {}, 3)).toBe(360);
    });
});

describe("Keypad Go To", () => {
    function goto(status, target) {
        var g2 = Object.assign(new EventEmitter(), { status: status, prime: jest.fn() });
        var stream = { write: jest.fn() };
        var d = new ManualDriver(g2, stream);
        d.goto(target);
        return stream.write.mock.calls[0][0];
    }
    var HERE = { stat: 3, posx: 7.06214, posy: 7.02589, posz: -0.5481, posb: 0 };
    // The Keypad sends every box, rounded to 3 places
    var BOXES = { X: 7.062, Y: 7.026, Z: -0.548 };

    test("X/Y alone: every box is sent, at the slider speed", () => {
        expect(goto(HERE, Object.assign({}, BOXES, { X: 1, B: 0 }))).toBe(
            "G90\nG1 X1 Y7.026 Z-0.548 B0 F360\nM0\nG91\n"
        );
    });

    test("with Z in the move: the Z speed", () => {
        expect(goto(HERE, Object.assign({}, BOXES, { X: 1, Z: 0, B: 0 }))).toMatch(/ F180\n/);
    });

    test("a rotary axis alone: its own speed, and no linear axis in the move", () => {
        expect(goto(HERE, Object.assign({}, BOXES, { B: 100 }))).toBe("G90\nG1 B100 F1500\nM0\nG91\n");
    });

    test("X with B: the feed that has B turn at its own speed", () => {
        // X 1 -> 2 with B 0 -> 1000 (the bench case): B needs 40 sec, so X goes at 1.5 in/min
        var here = Object.assign({}, HERE, { posx: 1 });
        expect(goto(here, Object.assign({}, BOXES, { X: 2, B: 1000 }))).toBe("G90\nG1 X2 B1000 F1.5\nM0\nG91\n");
    });

    test("X with a little B: the slider speed stands", () => {
        var out = goto(HERE, Object.assign({}, BOXES, { X: 1, B: 10 }));
        expect(out).toBe("G90\nG1 X1 B10 F360\nM0\nG91\n");
    });
});

describe("OpenSBP M5", () => {
    var move = require("../runtime/opensbp/commands/move");
    function m5(args, absolute) {
        var sent = [];
        var runtime = {
            absoluteMode: absolute !== false,
            cmd_posx: 1,
            cmd_posy: 2,
            cmd_posz: 0,
            cmd_posa: 0,
            cmd_posb: 0,
            cmd_posc: 0,
            movespeed_xy: 6,
            movespeed_z: 3,
            movespeed_a: 3,
            movespeed_b: 25,
            movespeed_c: 10,
            emit_move: function (code, params) {
                sent.push(params);
            },
        };
        move.M5.call(runtime, args);
        return sent[0];
    }

    test("a linear move keeps the XY speed", () => {
        expect(m5([4, 6, undefined, undefined, undefined]).F).toBe(360);
    });

    test("B alone, X and Y repeated: the B speed", () => {
        expect(m5([1, 2, undefined, undefined, 90]).F).toBe(1500);
    });

    test("X with a long B move: B is held to its speed", () => {
        expect(m5([2, 2, undefined, undefined, 1000]).F).toBeCloseTo(1.5, 6);
    });

    test("the same in relative mode", () => {
        expect(m5([1, 0, undefined, undefined, 1000], false).F).toBeCloseTo(1.5, 6);
    });

    test("X with a short B move: the XY speed stands", () => {
        expect(m5([7, 2, undefined, undefined, 10]).F).toBe(360);
    });
});
