/*jshint esversion: 6 */
//
// Macro 674 (PRS5 ATC toolbar calibration): checkpoints, retry and resume.
//
// The calibration probes every clip on the toolbar in turn. It used to end
// the file on any failed probe, and a motor fault or a quit lost everything,
// so a failure on clip 9 of 9 meant doing 1-8 again. The macro now offers
// the failed clip again on the spot, and a new run offers to continue from
// the last checkpoint.
//
// This runs the shipped macro against a simulated toolbar. The statements
// are parsed by the real parser, and every expression, assignment and
// variable lookup goes through the real SBPRuntime; only the statement loop
// and the machine (moves, probes, keypad, dialogs) are stand-ins here. The
// simulated machine also reports a crash if the stylus is ever driven
// through a tool holder or above the top of Z travel (limits are off during
// calibration).
//
// What it cannot show: real probing, real dialogs, real homing.

const fs = require("fs");
const path = require("path");
const config = require("../config");
const parser = require("../runtime/opensbp/parser");
const { SBPRuntime } = require("../runtime/opensbp/opensbp");

const MACRO = fs.readFileSync(
    path.join(__dirname, "../profiles/default/macros/atc/macro_674.sbp"),
    "utf8"
);

// ---- the toolbar, in machine coordinates (inches) ----
const R = 0.75; // holder outer radius ($holder_radiusUU)
const R_IN = 0.55; // bore radius
const SR = 0.125; // stylus radius
const CX = 10;
const CY1 = 20;
const PITCH = 5.5;
const Z_TOP = -3.0; // spindle Z with the stylus tip on a holder's top face
const Z_HOLDER = -5.0; // spindle Z with the bare holder on the upside-down one (no rod: lower)
const HOLDER_HEIGHT = 2.037;
const HOME_OFF = 0.5;
const PLATE = { x: 4, y: 12 };

const SETTINGS = [
    "$ToolBar = 5",
    "$sb_zZeroNum = 1",
    "$sb_zZeroCk = 51",
    "$xyJogUU[] = 4",
    "$zJogUU[] = 2",
    "$xySlowUU[] = 0.4",
    "$sb_SlowSearchSpeedUU[].xy = 0.4",
    "$sb_SlowSearchSpeedUU[].z = 0.3",
    "$sb_homeOffUU[].x = " + HOME_OFF,
    "$sb_homeOffUU[].y = " + HOME_OFF,
    "$ATC_holderHeightUU[] = " + HOLDER_HEIGHT,
    "$ATC_holderAlignmentHeightUU[] = 1",
    "$smallBackOffUU[] = 0.15",
    "$safe_liftUU[] = 2",
    "$holder_radiusUU[] = " + R,
    "$stylus_diaUU[] = " + 2 * SR,
    "$ToolBar_Probe_OffsetUU[] = 2",
    "$nextYUU[] = 6",
    "$thClearanceUU[] = 0.5",
    "$ATC.numClips = 0",
];

class Fault extends Error {}
class Quit extends Error {}

function makeBench() {
    const cache = { units: "in", variables: {}, tempVariables: {} };
    config.opensbp = { _cache: cache, get: (k) => cache[k] };
    const world = {
        m: { x: 0, y: 0, z: 0 }, // machine position
        g55: { x: 0.1, y: 0.2, z: -8 }, // Z zero is the table, well below the toolbar, as on a PRS
        g55AfterHome: null, // set to change the working offset at the next homing
        rod: false, // drill rod (stylus) fitted
        in1: 0,
        homings: 0,
        probes: 0,
        probesByClip: {},
        crashes: [],
        impacts: 0,
        log: [],
        // hooks a test sets
        probeHook: null, // (n, axis) => "miss" | "fault" | "quit" | "closed" | undefined
        answers: null, // (message) => "YES" | "NO"
        clipCount: 4,
        countAsked: 0,
    };
    const status = {};
    Object.defineProperties(status, {
        posx: { get: () => world.m.x - world.g55.x },
        posy: { get: () => world.m.y - world.g55.y },
        posz: { get: () => world.m.z - world.g55.z },
        in1: { get: () => world.in1 },
    });
    config.machine = {
        get: (k) => (k === "units" ? "in" : k === "envelope" ? { zmax: 6 } : undefined),
    };
    config.driver = { get: (k) => world.g55[k.slice(-1)] };

    const rt = new SBPRuntime();
    rt.machine = { status: status };
    rt.driver = { status: status };
    rt.started = true;
    rt._enterIsolatedVars(); // every variable write stays in memory

    const ringY = (k) => CY1 + PITCH * (k - 1);
    const rings = () => {
        const list = [];
        for (let k = 1; k <= world.clipCount; k++) list.push({ k: k, y: ringY(k) });
        return list;
    };
    const inWall = (x, y) =>
        rings().some((r) => {
            const d = Math.hypot(x - CX, y - r.y);
            return d > R_IN - SR + 1e-9 && d < R + SR - 1e-9;
        });

    function checkPath(to, what) {
        if (to.z > 1e-9) world.crashes.push(what + ": above the top of Z travel (z=" + to.z.toFixed(3) + ")");
        if (!world.rod) return;
        for (let i = 0; i <= 40; i++) {
            const t = i / 40;
            const x = world.m.x + (to.x - world.m.x) * t;
            const y = world.m.y + (to.y - world.m.y) * t;
            const z = world.m.z + (to.z - world.m.z) * t;
            if (z < Z_TOP - 1e-6 && inWall(x, y)) {
                world.crashes.push(what + ": stylus driven into a holder at " + [x, y, z].map((v) => v.toFixed(3)).join(","));
                return;
            }
        }
    }

    function moveWork(axes, what) {
        const to = Object.assign({}, world.m);
        Object.keys(axes).forEach((a) => {
            to[a] = axes[a] + world.g55[a];
        });
        checkPath(to, what);
        world.m = to;
    }

    // Where a probe along one axis stops, or null if it reaches the target.
    function contact(axis, target) {
        const m = world.m;
        const dir = Math.sign(target - m[axis]);
        if (axis === "z") {
            if (!world.rod) {
                const over = Math.hypot(m.x - CX, m.y - CY1) < 0.3;
                return over && target <= Z_HOLDER ? Z_HOLDER : null;
            }
            return inWall(m.x, m.y) && target <= Z_TOP ? Z_TOP : null;
        }
        if (!world.rod || m.z >= Z_TOP) return null;
        const other = axis === "x" ? "y" : "x";
        let best = null;
        rings().forEach((r) => {
            const c = { x: CX, y: r.y };
            const off = m[other] - c[other];
            const inside = Math.hypot(m.x - CX, m.y - r.y) < R_IN - SR + 1e-9;
            const reach = inside ? R_IN - SR : R + SR;
            if (Math.abs(off) >= reach) return;
            const half = Math.sqrt(reach * reach - off * off);
            // inside the bore the far wall stops it; outside, the near face does
            const hit = inside ? c[axis] + dir * half : c[axis] - dir * half;
            const ahead = dir > 0 ? hit > m[axis] - 1e-9 && hit <= target : hit < m[axis] + 1e-9 && hit >= target;
            if (ahead && (best === null || Math.abs(hit - m[axis]) < Math.abs(best - m[axis]))) best = hit;
        });
        return best;
    }

    function probe(axis, workTarget) {
        world.probes++;
        const clip = evalExpr("&toolIdx", 0);
        world.probesByClip[clip] = (world.probesByClip[clip] || 0) + 1;
        const event = world.probeHook ? world.probeHook(world.probes, axis, clip) : undefined;
        if (event === "fault") throw new Fault("motor fault");
        if (event === "quit") throw new Quit("quit");
        const target = workTarget + world.g55[axis];
        const hit = event === "miss" ? null : contact(axis, target);
        const to = Object.assign({}, world.m);
        to[axis] = hit === null ? target : hit;
        // A probe that touches stops there, so only a miss can run into something.
        // An injected miss is the grounding clip having fallen off: the stylus does
        // reach the holder but nothing stops it. That is the failure being tested,
        // not something the macro did, so it is counted apart from crashes.
        if (event === "miss") world.impacts++;
        else if (hit === null) checkPath(to, "P" + axis.toUpperCase() + " (no contact)");
        world.log.push(
            "probe " + axis + " clip " + clip + " from " + [world.m.x, world.m.y, world.m.z].map((v) => v.toFixed(3)).join(",") +
                " to " + target.toFixed(3) + (hit === null ? " -> no contact" : " -> contact at " + hit.toFixed(3))
        );
        world.m = to;
    }

    function keypad(prompt) {
        prompt = String(prompt || "");
        world.log.push("SK " + prompt.slice(0, 40));
        if (/Upside Down/.test(prompt)) {
            world.m = { x: CX, y: CY1, z: Z_HOLDER + 1.5 };
        } else if (/Z Zero Plate/.test(prompt)) {
            world.m = { x: PLATE.x, y: PLATE.y, z: -6 }; // lowered to the plate
        } else if (/Place the stylus tip/.test(prompt)) {
            if (world.keypadAdjust) world.keypadAdjust(world);
        } else {
            // the user fits the drill rod and lowers it beside clip #1
            world.rod = true;
            world.m = { x: CX, y: CY1 - R - 1.0, z: Z_TOP - 0.25 };
        }
    }

    function home() {
        world.homings++;
        if (world.g55AfterHome) {
            world.g55 = world.g55AfterHome;
            world.g55AfterHome = null;
        }
        world.m = { x: 0, y: 0, z: 0 };
        exec("&xyHOMED = true"); // as macros 3 and 2 do
        exec("&zHOMED = true");
    }

    function evalExpr(text, fallback) {
        try {
            return rt._eval(parser.parse("&harness_tmp = " + text)[0].expr);
        } catch (e) {
            if (fallback !== undefined) return fallback;
            throw e;
        }
    }

    function assign(variable, value) {
        const result = rt._assign(variable, value);
        if (result && typeof result.then === "function") {
            throw new Error("assignment went asynchronous; the harness expects in-memory variables");
        }
    }

    function exec(line) {
        const stmt = parser.parse(line)[0];
        assign(stmt.var, rt._eval(stmt.expr));
    }

    function command(stmt) {
        const a = (stmt.args || []).map((arg) => (arg === undefined || arg === "" ? undefined : rt._eval(arg)));
        switch (stmt.cmd) {
            case "CN": // macro 75 loads the ATC settings; they are preset here
            case "VN":
            case "SF":
            case "JS":
                return;
            case "SO":
                world.log.push("SO " + a[0] + "," + a[1]);
                return;
            case "SK":
                return keypad(a[0]);
            case "JX":
            case "MX":
                return moveWork({ x: a[0] }, stmt.cmd);
            case "JY":
            case "MY":
                return moveWork({ y: a[0] }, stmt.cmd);
            case "JZ":
            case "MZ":
                return moveWork({ z: a[0] }, stmt.cmd);
            case "J2":
                return moveWork({ x: a[0], y: a[1] }, stmt.cmd);
            case "PX":
                return probe("x", a[0]);
            case "PY":
                return probe("y", a[0]);
            case "PZ":
                return probe("z", a[0]);
            default:
                throw new Error("the harness has no model for command " + stmt.cmd);
        }
    }

    function ask(stmt) {
        const message = stmt.expr === null ? "" : String(rt._eval(stmt.expr));
        world.log.push((stmt.type === "dialog" ? "DIALOG " : "PAUSE ") + message);
        let input = stmt.var;
        if (!input && stmt.params && stmt.params.INPUT) {
            input = { type: "user_variable", name: String(stmt.params.INPUT).replace(/^&/, "").toUpperCase(), access: [] };
        }
        if (!input) return;
        if (input.name === "COUNT") {
            world.countAsked++;
            return assign(input, String(world.clipCount)); // typed input arrives as text
        }
        if (input.name === "LAST_YN") {
            const answer = world.answers ? world.answers(message) : undefined;
            if (answer !== undefined) assign(input, answer);
            return;
        }
        throw new Error("the harness does not know how to answer " + input.name);
    }

    // Run the macro once. Returns how it ended: "end", "fault" or "quit".
    function run() {
        const program = parser.parse(MACRO);
        const labels = {};
        program.forEach((line, i) => {
            if (line && line.type === "label") labels[line.value] = i;
        });
        const stack = [];
        let pc = 0;
        let steps = 0;
        const jump = (label) => {
            if (!(label in labels)) throw new Error("no such label: " + label);
            pc = labels[label];
        };
        const step = (stmt) => {
            switch (stmt.type) {
                case "assign":
                    return assign(stmt.var, rt._eval(stmt.expr));
                case "weak_assign":
                    if (!rt._varExists(stmt.var)) assign(stmt.var, rt._eval(stmt.expr));
                    return;
                case "cond":
                    if (rt._eval(stmt.cmp)) return step(stmt.stmt);
                    return;
                case "goto":
                    return jump(stmt.label);
                case "gosub":
                    stack.push(pc);
                    return jump(stmt.label);
                case "return":
                    if (!stack.length) throw new Error("RETURN with nothing to return to (line " + pc + ")");
                    pc = stack.pop();
                    return;
                case "pause":
                case "dialog":
                    return ask(stmt);
                case "custom":
                    if (stmt.index !== 3) throw new Error("unexpected macro call C" + stmt.index);
                    return home();
                case "cmd":
                    return command(stmt);
                case "end":
                    return "end";
                default:
                    return; // label, comment, metadata, blank
            }
        };
        try {
            while (pc < program.length) {
                if (++steps > 20000) {
                    throw new Error("the macro did not finish (looping?). Last events:\n" + world.log.slice(-14).join("\n"));
                }
                const stmt = program[pc];
                pc++;
                if (stmt && step(stmt) === "end") return "end";
            }
            return "end";
        } catch (e) {
            if (e instanceof Fault) {
                // what machine.js does on a driver fault
                exec('&xyHOMED = "false"');
                exec('&zHOMED = "false"');
                return "fault";
            }
            if (e instanceof Quit) return "quit";
            throw e;
        }
    }

    SETTINGS.forEach(exec);

    function clip(k) {
        return {
            x: evalExpr("$toolsUU[" + k + "][0].X"),
            y: evalExpr("$toolsUU[" + k + "][0].Y"),
            z: evalExpr("$toolsUU[" + k + "][0].Z"),
        };
    }

    function expectCalibrated() {
        for (let k = 1; k <= world.clipCount; k++) {
            const c = clip(k);
            expect(c.x).toBeCloseTo(CX + HOME_OFF, 3);
            expect(c.y).toBeCloseTo(ringY(k) + HOME_OFF, 3);
            expect(c.z).toBeCloseTo(Z_HOLDER - HOLDER_HEIGHT, 3);
        }
        expect(evalExpr("$atcUU[0].zZero_X")).toBeCloseTo(PLATE.x + HOME_OFF, 3);
        expect(evalExpr("$atcUU[0].zZero_Y")).toBeCloseTo(PLATE.y + HOME_OFF, 3);
        expect(evalExpr("&c674_stage")).toBe(0);
        expect(world.crashes).toEqual([]);
    }

    return { world, run, exec, evalExpr, clip, expectCalibrated, dialogs: () => world.log.filter((l) => /^DIALOG/.test(l)) };
}

const PROBES_PER_CLIP = 8; // edge, top, then six centring probes

describe("macro 674: ATC calibration checkpoints", () => {
    test("a clean run measures every clip and leaves nothing to resume", () => {
        const b = makeBench();
        expect(b.run()).toBe("end");
        b.expectCalibrated();
        expect(b.world.homings).toBe(1);
        expect(b.world.probes).toBe(1 + 4 * PROBES_PER_CLIP);
        expect(b.dialogs()).toEqual([]);
    });

    test("a missed probe offers the same clip again; earlier clips are not measured twice", () => {
        const b = makeBench();
        let missed = false;
        b.world.probeHook = (n, axis, clip) => {
            if (clip === 3 && !missed) {
                missed = true;
                return "miss"; // the grounding clip fell off: no contact on the edge search
            }
        };
        const asked = [];
        b.world.answers = (message) => {
            asked.push(message);
            return /Adjust its position/.test(message) ? "NO" : "YES";
        };
        expect(b.run()).toBe("end");
        expect(asked.length).toBe(2);
        expect(asked[0]).toMatch(/Clip #3: the stylus did not make contact/);
        expect(asked[0]).toMatch(/2 clip\(s\) are already saved/);
        expect(asked[1]).toMatch(/Adjust its position with the keypad\?/);
        b.expectCalibrated();
        expect(b.world.probesByClip[1]).toBe(PROBES_PER_CLIP);
        expect(b.world.probesByClip[2]).toBe(PROBES_PER_CLIP);
        expect(b.world.probesByClip[3]).toBe(PROBES_PER_CLIP + 1);
        expect(b.world.homings).toBe(1);
    });

    test("a miss while centring inside a holder retries without dragging the stylus through it", () => {
        const b = makeBench();
        let missed = false;
        b.world.probeHook = (n, axis, clip) => {
            if (clip === 2 && b.world.probesByClip[2] === 5 && !missed) {
                missed = true;
                return "miss";
            }
        };
        b.world.answers = (message) => (/Adjust its position/.test(message) ? "NO" : "YES");
        expect(b.run()).toBe("end");
        b.expectCalibrated();
    });

    test("an input that is already on before a probe is reported as such", () => {
        const b = makeBench();
        const seen = [];
        b.world.probeHook = (n, axis, clip) => {
            // on while the stylus moves into the third holder, cleared by the retry
            b.world.in1 = clip === 3 && b.world.probesByClip[3] === 1 && !seen.length ? 1 : 0;
        };
        b.world.answers = (message) => {
            seen.push(message);
            b.world.in1 = 0;
            return /Adjust its position/.test(message) ? "NO" : "YES";
        };
        expect(b.run()).toBe("end");
        expect(seen[0]).toMatch(/Clip #3: the Z Zero input was already on/);
        b.expectCalibrated();
    });

    test("a motor fault on the last clip: the next run homes again and measures only that clip", () => {
        const b = makeBench();
        b.world.probeHook = (n, axis, clip) => (clip === 4 && b.world.probesByClip[4] === 4 ? "fault" : undefined);
        expect(b.run()).toBe("fault");
        expect(b.evalExpr("&c674_stage")).toBe(2);
        expect(b.evalExpr("&c674_done")).toBe(3);

        // homing again lands on a different working offset: the checkpoint must not care
        b.world.g55AfterHome = { x: 0.4, y: -0.3, z: -7.8 };
        b.world.probeHook = null;
        b.world.probesByClip = {};
        const before = b.world.probes;
        const asked = [];
        b.world.answers = (message) => {
            asked.push(message);
            return /Adjust its position/.test(message) ? "NO" : "YES";
        };
        expect(b.run()).toBe("end");
        expect(asked[0]).toMatch(/interrupted with 3 of 4 clips measured\. Continue it from clip #4\?/);
        expect(b.world.homings).toBe(2);
        expect(b.world.countAsked).toBe(1); // not asked again
        expect(b.world.probes - before).toBe(PROBES_PER_CLIP);
        expect(Object.keys(b.world.probesByClip)).toEqual(["4"]);
        // probing of clip 4 restarts from the very same point on the machine
        const starts = b.world.log.filter((l) => /^probe y clip 4 from/.test(l)).map((l) => l.split(" to ")[0]);
        // [0] is the edge search before the fault, [1] the edge search after resuming
        expect(starts.length).toBeGreaterThanOrEqual(2);
        expect(starts[1]).toBe(starts[0]);
        b.expectCalibrated();
    });

    test("a quit with the stylus down inside a holder: resume lifts first and does not home", () => {
        const b = makeBench();
        b.world.probeHook = (n, axis, clip) => (clip === 2 && b.world.probesByClip[2] === 6 ? "quit" : undefined);
        expect(b.run()).toBe("quit");
        expect(b.world.m.z).toBeLessThan(Z_TOP); // left down in the bore
        b.world.probeHook = null;
        b.world.answers = (message) => (/Adjust its position/.test(message) ? "NO" : "YES");
        expect(b.run()).toBe("end");
        expect(b.world.homings).toBe(1);
        b.expectCalibrated();
    });

    test("answering No to the retry ends the file but keeps the checkpoint", () => {
        const b = makeBench();
        b.world.probeHook = (n, axis, clip) => (clip === 2 ? "miss" : undefined);
        b.world.answers = () => "NO";
        expect(b.run()).toBe("end");
        expect(b.evalExpr("&c674_stage")).toBe(2);
        expect(b.evalExpr("&c674_done")).toBe(1);
        expect(b.world.log[b.world.log.length - 1]).toMatch(/Run it again to continue from this clip/);

        b.world.probeHook = null;
        b.world.answers = (message) => (/Adjust its position/.test(message) ? "NO" : "YES");
        expect(b.run()).toBe("end");
        b.expectCalibrated();
        expect(b.world.homings).toBe(1);
    });

    test("declining to continue starts over from the beginning", () => {
        const b = makeBench();
        b.world.probeHook = (n, axis, clip) => (clip === 3 ? "quit" : undefined);
        expect(b.run()).toBe("quit");
        b.world.probeHook = null;
        b.world.rod = false; // starting over: bare holder back in the spindle
        b.world.answers = (message) => (/Continue it/.test(message) ? "NO" : "YES");
        expect(b.run()).toBe("end");
        expect(b.world.homings).toBe(2);
        expect(b.world.countAsked).toBe(2);
        b.expectCalibrated();
    });

    test("a fault after the last clip resumes at the Z zero plate step, with no blind moves", () => {
        const b = makeBench();
        const realRun = b.run;
        // fault while the keypad is open for the plate location
        let faulted = false;
        b.world.keypadAdjust = null;
        const log = b.world.log;
        const originalPush = log.push.bind(log);
        log.push = (entry) => {
            if (!faulted && /^SK Please center the drill rod/.test(entry)) {
                faulted = true;
                throw new Fault("motor fault at the plate");
            }
            return originalPush(entry);
        };
        expect(realRun()).toBe("fault");
        expect(b.evalExpr("&c674_stage")).toBe(3);
        const before = b.world.probes;
        const asked = [];
        b.world.answers = (message) => {
            asked.push(message);
            return "YES";
        };
        expect(realRun()).toBe("end");
        expect(asked[0]).toMatch(/all 4 clips measured; only the Z Zero Plate location was left/);
        expect(b.world.probes).toBe(before);
        expect(b.world.homings).toBe(2);
        b.expectCalibrated();
    });

    test("a quit before the stylus is set up resumes at the stylus step and keeps the clip height", () => {
        const b = makeBench();
        let quit = false;
        const log = b.world.log;
        const originalPush = log.push.bind(log);
        log.push = (entry) => {
            if (!quit && /^PAUSE Insert a Drill rod/.test(entry)) {
                quit = true;
                throw new Quit("quit");
            }
            return originalPush(entry);
        };
        expect(b.run()).toBe("quit");
        expect(b.evalExpr("&c674_stage")).toBe(1);
        const before = b.world.probes;
        b.world.answers = (message) => {
            expect(message).toMatch(/after the clip height was measured/);
            return "YES";
        };
        expect(b.run()).toBe("end");
        expect(b.world.probes - before).toBe(4 * PROBES_PER_CLIP); // the clip-height probe is not repeated
        expect(b.world.homings).toBe(1);
        b.expectCalibrated();
    });

    test("a checkpoint made in other units is not offered", () => {
        const b = makeBench();
        b.world.probeHook = (n, axis, clip) => (clip === 2 ? "quit" : undefined);
        expect(b.run()).toBe("quit");
        b.world.probeHook = null;
        b.world.rod = false;
        b.exec("&c674_u = 1"); // as if the checkpoint had been made in mm
        b.world.answers = (message) => {
            expect(message).not.toMatch(/Continue it/);
            return "YES";
        };
        expect(b.run()).toBe("end");
        expect(b.world.homings).toBe(2);
        b.expectCalibrated();
    });
});
