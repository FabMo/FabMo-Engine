/*jshint esversion: 6 */
//
// Macro 671 (PRS5 ATC tool change): semi-automatic mode ($ATC.Manual = 2).
//
// In semi-automatic mode tools go in and out of the spindle by hand, Z is
// still set from each tool's stored length, and the tool bar is never raised.
//
// The shipped macro is run here with the real parser and the real SBPRuntime
// for every expression, assignment and variable lookup; the statement loop
// and the machine (moves, outputs, the tool sensor, prompts) are stand-ins.
// It cannot show real hardware behaviour.
//
// The Z rule checked: with tool length H, plate offset P and whatever extra
// offset U the user had dialled in, the Z working offset is H + P + U. A tool
// change keeps U and swaps H.

const fs = require("fs");
const path = require("path");
const config = require("../config");
const parser = require("../runtime/opensbp/parser");
const { SBPRuntime } = require("../runtime/opensbp/opensbp");

const MACRO = fs.readFileSync(path.join(__dirname, "../profiles/default/macros/atc/macro_671.sbp"), "utf8");

const PLATE = 0.5;
const LENGTHS = { 1: -4.1, 2: -3.3, 3: -5.6, 4: -2.9, 5: -6.2 }; // $toolsUU[n].h (4 and 5 are beyond the last clip)
const TOOLBAR = 3;

function makeBench(options) {
    const cache = { units: "in", variables: {}, tempVariables: {} };
    config.opensbp = { _cache: cache, get: (k) => cache[k] };
    const world = {
        m: { x: 30, y: 20, z: -2 },
        g55: { x: 0.1, y: 0.2, z: 0 },
        toolInSpindle: options.toolIn > 0,
        outputs: [],
        prompts: [],
        moves: [],
    };
    const status = {};
    Object.defineProperties(status, {
        posx: { get: () => world.m.x - world.g55.x },
        posy: { get: () => world.m.y - world.g55.y },
        posz: { get: () => world.m.z - world.g55.z },
        in7: { get: () => (world.toolInSpindle ? 1 : 0) },
        in8: { get: () => 0 },
    });
    config.machine = { get: (k) => (k === "units" ? "in" : undefined) };
    config.driver = { get: (k) => world.g55[k.slice(-1)] };

    const rt = new SBPRuntime();
    rt.machine = { status: status };
    rt.driver = { status: status };
    rt.started = true;
    rt._enterIsolatedVars();

    const assign = (variable, value) => {
        const result = rt._assign(variable, value);
        if (result && typeof result.then === "function") throw new Error("assignment went asynchronous");
    };
    const exec = (line) => {
        const stmt = parser.parse(line)[0];
        assign(stmt.var, rt._eval(stmt.expr));
    };
    const evalExpr = (text) => rt._eval(parser.parse("&harness_tmp = " + text)[0].expr);

    [
        "$ToolBar = " + TOOLBAR,
        "$DrawBar_Out = 8",
        "$Tool_Sensor_Status = 57",
        "$Drawbar_Sensor_Status = 58",
        "$ToolBar_Status = 59",
        "$ATC.NumClips = 3",
        "$ATC.ToolIn = " + options.toolIn,
        "$ATC.Manual = " + options.mode,
        "$atcUU[].PlateOffset = " + PLATE,
        "$atcUU[].MaxDepth = -0.02",
        "$atcUU[].clipSafe = 1.375",
        "$smallBackOffUU[] = 0.15",
        "$thClearanceUU[] = 0.5",
        "$TOOL_OFFSETUU[] = 5",
        "$manual_changeUU[].x = 12",
        "$manual_changeUU[].y = 8",
        "$sb_homeOffUU[].x = 0.5",
        "$sb_homeOffUU[].y = 0.5",
        "&tool = " + options.tool,
    ].forEach(exec);
    Object.keys(LENGTHS).forEach((n) => {
        exec("$toolsUU[" + n + "][].h = " + LENGTHS[n]);
        exec("$toolsUU[" + n + "][].x = 100");
        exec("$toolsUU[" + n + "][].y = " + (10 + 5 * n));
        exec("$toolsUU[" + n + "][].z = -7");
    });
    // the working offset the machine starts with: tool length + plate + the user's extra
    world.g55.z = (options.toolIn > 0 ? LENGTHS[options.toolIn] : -5) + PLATE + options.userOffset;

    function command(stmt) {
        const a = (stmt.args || []).map((arg) => (arg === undefined || arg === "" ? undefined : rt._eval(arg)));
        const moveWork = (axes) => {
            Object.keys(axes).forEach((k) => {
                world.m[k] = axes[k] + world.g55[k];
            });
            world.moves.push(stmt.cmd);
        };
        switch (stmt.cmd) {
            case "SO":
                world.outputs.push(a[0] + "=" + a[1]);
                return;
            case "JZ":
            case "MZ":
                return moveWork({ z: a[0] });
            case "JX":
                return moveWork({ x: a[0] });
            case "JY":
                return moveWork({ y: a[0] });
            case "J2":
                return moveWork({ x: a[0], y: a[1] });
            case "VA": // set the current Z location: the working offset absorbs the change
                if (a[2] !== undefined) world.g55.z = world.m.z - a[2];
                return;
            case "VL":
            case "VN":
            case "JS":
                return;
            default:
                throw new Error("the harness has no model for command " + stmt.cmd);
        }
    }

    function pause(stmt) {
        const value = stmt.expr === null ? "" : rt._eval(stmt.expr);
        if (typeof value === "number") return; // a timed wait
        const message = String(value);
        world.prompts.push(message);
        // the person at the machine does what the prompt says
        if (/to remove tool/.test(message)) world.toolInSpindle = false;
        if (/and insert tool/.test(message)) world.toolInSpindle = true;
    }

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
                    pc = stack.pop();
                    return;
                case "pause":
                case "dialog":
                    return pause(stmt);
                case "custom": // C75 loads the ATC settings; they are preset here
                    return;
                case "cmd":
                    return command(stmt);
                case "end":
                    return "end";
                default:
                    return;
            }
        };
        while (pc < program.length) {
            if (++steps > 5000) throw new Error("the macro did not finish");
            const stmt = program[pc];
            pc++;
            if (stmt && step(stmt) === "end") return "end";
        }
        return "ran off the end";
    }

    return { world, run, evalExpr };
}

describe("macro 671: semi-automatic tool change", () => {
    test("swaps tools by hand, keeps the user's Z offset, never touches the tool bar", () => {
        const b = makeBench({ mode: 2, toolIn: 1, tool: 3, userOffset: 0.37 });
        expect(b.run()).toBe("end");
        expect(b.world.prompts).toEqual([
            "Press green button on gantry to remove tool 1",
            "Press green button on gantry and insert tool 3",
        ]);
        expect(b.evalExpr("$ATC.ToolIn")).toBe(3);
        expect(b.world.g55.z).toBeCloseTo(LENGTHS[3] + PLATE + 0.37, 4);
        // the tool bar output is never switched on (the routine lowers it at the end, as always)
        expect(b.world.outputs.filter((o) => o === TOOLBAR + "=1")).toEqual([]);
        // and it never goes to a clip: the only XY move is to the manual change spot
        expect(b.world.m.x).toBeCloseTo(12, 4);
        expect(b.world.m.y).toBeCloseTo(8, 4);
    });

    test("with nothing in the spindle it only asks for the new tool", () => {
        const b = makeBench({ mode: 2, toolIn: 0, tool: 2, userOffset: 0 });
        expect(b.run()).toBe("end");
        expect(b.world.prompts).toEqual(["Press green button on gantry and insert tool 2"]);
        expect(b.evalExpr("$ATC.ToolIn")).toBe(2);
        expect(b.world.outputs.filter((o) => o === TOOLBAR + "=1")).toEqual([]);
    });

    test("asking for an empty spindle takes the tool out and stops", () => {
        const b = makeBench({ mode: 2, toolIn: 2, tool: 0, userOffset: 0.1 });
        expect(b.run()).toBe("end");
        expect(b.world.prompts).toEqual(["Press green button on gantry to remove tool 2"]);
        expect(b.evalExpr("$ATC.ToolIn")).toBe(0);
        expect(b.world.outputs.filter((o) => o === TOOLBAR + "=1")).toEqual([]);
    });

    test("the tool already in the spindle: nothing is asked", () => {
        const b = makeBench({ mode: 2, toolIn: 2, tool: 2, userOffset: 0.2 });
        expect(b.run()).toBe("end");
        expect(b.world.prompts).toEqual([]);
        expect(b.world.g55.z).toBeCloseTo(LENGTHS[2] + PLATE + 0.2, 4);
    });

    test("automatic mode still raises the tool bar", () => {
        const b = makeBench({ mode: 0, toolIn: 2, tool: 2, userOffset: 0 });
        expect(b.run()).toBe("end");
        expect(b.world.outputs[0]).toBe(TOOLBAR + "=1");
    });

    test("tools beyond the last clip, in automatic mode, change by hand with the right Z afterwards", () => {
        // The hand-removal step outside semi-automatic mode: it used to work the Z
        // offset out from another tool's length.
        const b = makeBench({ mode: 0, toolIn: 4, tool: 5, userOffset: 0.25 });
        expect(b.run()).toBe("end");
        expect(b.world.prompts).toEqual([
            "Press green button on gantry to remove tool 4",
            "Press green button on gantry and insert tool 5",
        ]);
        expect(b.world.g55.z).toBeCloseTo(LENGTHS[5] + PLATE + 0.25, 4);
    });
});
