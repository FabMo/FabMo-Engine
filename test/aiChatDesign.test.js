/*
 * What the chat shows for a verified design (ai_chat/design_preview.js): read
 * from the service's report and from the program that would run.
 */
var preview = require("../ai_chat/design_preview");

var HOSTS = ["labs.shopbottools.com"];
var REPORT = [
    "DESIGN ld_abc123 · revision 2 (on top of revision 1)",
    'WEAVE: VERIFIED — the job posts; board 5" × 5" × 0.5" (auto-sized); about 3 min of machine time',
    "VERIFIED FILES for revision 2 — give the user these links:",
    "  Design page (picture, verdict): https://labs.shopbottools.com/loom-mcp/d/ld_abc123/",
    "  ShopBot program (.sbp): https://labs.shopbottools.com/loom-mcp/d/ld_abc123/r2/Letter-B-Coaster.sbp",
    "  G-code (.nc): https://labs.shopbottools.com/loom-mcp/d/ld_abc123/r2/Letter-B-Coaster.nc",
].join("\n");

var PROGRAM = [
    "'Loom — Letter B Coaster",
    "'Stock: 5 x 5 x 0.5 in",
    "'Tool 1: 60° V-bit",
    "'Tool 2: 1/4\" endmill",
    "SA",
    "JZ,0.5000",
    "'--- Operation: engrave (vcarve_text) ---",
    "'Tool change: T1 (60° V-bit)",
    "&Tool = 1",
    "C9",
    "J2,1.0,1.0",
    "M3,1.0,1.0,-0.1",
    "M3,2.0,1.0,-0.2",
    "M3,2.0,2.0,-0.2",
    "JZ,0.5",
    "J2,3.0,3.0",
    "MZ,-0.2",
    "M2,4.0,3.0",
    "JZ,0.5",
    "'--- Operation: cutout (disc_cutout) ---",
    "'Tool change: T2 (1/4\" endmill)",
    "&Tool = 2",
    "C9",
    "J2,0.5,0.5",
    "MZ,-0.5",
    "M2,4.5,0.5",
    "M2,4.5,4.5",
    "JZ,0.5",
    "CG,,1,1,0.5,0,T,1",
].join("\n");

describe("a build report", function () {
    test("a verified one gives its program, its page and its facts", function () {
        expect(preview.readReport(REPORT, HOSTS)).toEqual({
            programs: ["https://labs.shopbottools.com/loom-mcp/d/ld_abc123/r2/Letter-B-Coaster.sbp"],
            design: "ld_abc123",
            revision: 2,
            minutes: 3,
            page: "https://labs.shopbottools.com/loom-mcp/d/ld_abc123/",
        });
    });

    test("one that did not verify shows nothing to approve", function () {
        expect(preview.readReport(REPORT.replace(/VERIFIED/g, "FAILED"), HOSTS)).toBeNull();
        expect(preview.readReport(REPORT.replace("WEAVE: VERIFIED", "WEAVE: NOT VERIFIED"), HOSTS)).toBeNull();
        expect(preview.readReport("VERIFIED, but no program yet", HOSTS)).toBeNull();
    });

    test("a program anywhere but the service's own site is not fetched", function () {
        expect(preview.readReport(REPORT.replace(/labs\.shopbottools\.com/g, "evil.example"), HOSTS)).toBeNull();
        expect(preview.readReport(REPORT.replace(/https:/g, "http:"), HOSTS)).toBeNull();
    });
});

describe("the program that would run", function () {
    var program = preview.readProgram(PROGRAM);

    test("names the piece, the stock and the bits", function () {
        expect(program.name).toBe("Letter B Coaster");
        expect(program.stock).toEqual({ w: 5, h: 5, t: 0.5 });
        expect(program.units).toBe("in");
        expect(program.tools).toEqual([
            { number: 1, name: "60° V-bit" },
            { number: 2, name: '1/4" endmill' },
        ]);
    });

    test("gives each operation its bit, its depth and its cuts as seen from above", function () {
        expect(
            program.operations.map(function (o) {
                return [o.name, o.tool, o.depth, o.paths.length];
            }),
        ).toEqual([
            ["engrave", 1, 0.2, 2],
            ["cutout", 2, 0.5, 1],
        ]);
        // the first stroke: the plunge point, then along and up; x,y pairs only
        expect(program.operations[0].paths[0]).toEqual([1, 1, 1, 1, 2, 1, 2, 2]);
        // a plunge in place starts a stroke where the bit goes in
        expect(program.operations[0].paths[1]).toEqual([3, 3, 3, 3, 4, 3]);
    });

    test("moves through the air are not cuts", function () {
        var all = [].concat.apply(
            [],
            program.operations.map(function (o) {
                return [].concat.apply([], o.paths);
            }),
        );
        // the jog to 0.5,0.5 is only there as the point where the bit goes in
        expect(program.bounds).toEqual({ xmin: 0.5, xmax: 4.5, ymin: 0.5, ymax: 4.5 });
        expect(all.length / 2).toBe(program.points);
    });

    test("what it cannot draw is counted, not guessed", function () {
        expect(program.skipped).toBe(1);
    });

    test("a long program is thinned for the page, ends kept", function () {
        var lines = ["MZ,-0.1"];
        for (var i = 1; i <= 40000; i++) {
            lines.push("M2," + i / 1000 + ",0");
        }
        var long = preview.readProgram(lines.join("\n"));
        expect(long.thinned).toBe(true);
        expect(long.points).toBeLessThan(17000);
        var path = long.operations[0].paths[0];
        expect(path[path.length - 2]).toBe(40);
    });
});
