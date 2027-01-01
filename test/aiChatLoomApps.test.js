/*
 * A Loom design as an app (ai_chat/loom_apps.js, routes/loom_app.js): its
 * controls, the values a person may set, the installed package, and what an
 * installed app is allowed to ask for. Loom itself is not called.
 */
process.env.FABMO_AI_USER = "no-such-user-for-tests";

var path = require("path");
var loomApps = require("../ai_chat/loom_apps");

var DESIGN = "ld_LrxcLampxSvwuC5HnYi5Ag";
var RECIPE = JSON.stringify({
    name: "Hole array",
    controls: [
        { id: "cols", type: "number", label: "Holes across", default: 4, min: 1, max: 12, step: 1 },
        { id: "dia", type: "number", label: "Hole diameter (in)", default: 0.25, min: 0.125, max: 1, step: 0.0625 },
        {
            id: "style",
            type: "choice",
            label: "Pattern",
            default: "grid",
            options: [{ value: "grid" }, { value: "stagger", label: "Staggered" }],
        },
        { id: "label", type: "text", label: "Label", default: "A" },
        { id: "bad id!", type: "number", label: "Not usable", default: 1 },
    ],
});

describe("a design's controls", function () {
    var controls = loomApps.readControls(RECIPE);

    test("are read from its recipe, with their limits", function () {
        expect(
            controls.map(function (c) {
                return c.id;
            }),
        ).toEqual(["cols", "dia", "style", "label"]);
        expect(controls[0]).toEqual({
            id: "cols",
            type: "number",
            label: "Holes across",
            value: 4,
            min: 1,
            max: 12,
            step: 1,
        });
        expect(controls[2].options).toEqual([
            { value: "grid", label: "grid" },
            { value: "stagger", label: "Staggered" },
        ]);
    });

    test("a recipe that cannot be read has none", function () {
        expect(loomApps.readControls("not json")).toEqual([]);
    });

    test("only what really changed is sent", function () {
        expect(loomApps.changedValues(controls, { cols: 4, dia: "0.5", label: "A" })).toEqual([
            { id: "dia", value: 0.5 },
        ]);
        expect(loomApps.changedValues(controls, {})).toEqual([]);
    });

    test("a number is held to its range", function () {
        expect(loomApps.changedValues(controls, { cols: 99, dia: 0 })).toEqual([
            { id: "cols", value: 12 },
            { id: "dia", value: 0.125 },
        ]);
    });

    test("a choice must be one of the choices, a number a number", function () {
        expect(function () {
            loomApps.changedValues(controls, { style: "spiral" });
        }).toThrow(/no choice/);
        expect(function () {
            loomApps.changedValues(controls, { cols: "lots" });
        }).toThrow(/needs a number/);
    });

    test("a control the design does not have is ignored", function () {
        expect(loomApps.changedValues(controls, { depth: 5, __proto__: 1 })).toEqual([]);
    });

    test("the change is sent to Loom as control values and nothing else", function () {
        var args = loomApps.buildArguments(DESIGN, [{ id: "cols", value: 6 }]);
        expect(args.design).toBe(DESIGN);
        expect(args.actions).toEqual([{ kind: "set_control", control: { id: "cols", default: 6 } }]);
        expect(loomApps.buildArguments(DESIGN, []).actions).toEqual([]);
    });
});

describe("the installed app", function () {
    var root = path.join(__dirname, "..");
    function files(app) {
        return loomApps.packageFiles(
            app,
            path.join(root, "ai_chat", "loom_app"),
            {
                "design_card.js": path.join(root, "dashboard", "apps", "ai_chat.fma", "js", "design_card.js"),
                "card.css": path.join(root, "dashboard", "apps", "ai_chat.fma", "css", "style.css"),
            },
            path.join(root, "dashboard", "apps", "ai_chat.fma", "icon.png"),
        );
    }

    test("is a whole dashboard app that names its design", function () {
        var f = files({ design: DESIGN, name: "  Hole   array ", picture: "data:image/png;base64,iVBORw0KGgo=" });
        expect(Object.keys(f).sort()).toEqual([
            "app.css",
            "app.js",
            "card.css",
            "design.json",
            "design_card.js",
            "icon.png",
            "index.html",
            "package.json",
        ]);
        var manifest = JSON.parse(f["package.json"].toString());
        expect(manifest).toMatchObject({
            name: "Hole array",
            main: "./index.html",
            icon: "icon.png",
            id: "loom-LrxcLampxSvwuC5HnYi5Ag",
        });
        expect(JSON.parse(f["design.json"].toString())).toEqual({ design: DESIGN, name: "Hole array" });
        // every file the page asks for is in the package
        var html = f["index.html"].toString();
        (html.match(/(?:src|href)="([^"/][^"]*)"/g) || []).forEach(function (ref) {
            expect(Object.keys(f)).toContain(/"([^"]+)"/.exec(ref)[1]);
        });
    });

    test("uses the piece's picture as its icon, or the Assistant's when there is none", function () {
        expect(
            files({ design: DESIGN, name: "x", picture: "data:image/png;base64,iVBORw0KGgo=" })["icon.png"],
        ).toHaveLength(8);
        var fallback = files({ design: DESIGN, name: "x", picture: "data:image/svg+xml;base64,PHN2Zz4=" })["icon.png"];
        expect(fallback.length).toBeGreaterThan(100);
    });

    test("only a Loom design can be one", function () {
        expect(function () {
            files({ design: "../../etc/passwd", name: "x" });
        }).toThrow(/Only a Loom design/);
    });

    test("an app's id and its design go both ways", function () {
        expect(loomApps.designOfApp(loomApps.appId(DESIGN))).toBe(DESIGN);
        expect(loomApps.designOfApp("ai-chat")).toBeNull();
    });

    test("a program belongs to a design only on the service's own site and in that design's folder", function () {
        var hosts = ["labs.shopbottools.com"];
        var base = "https://labs.shopbottools.com/loom-mcp/d/";
        expect(loomApps.programOfDesign(base + DESIGN + "/r3/Hole-array.sbp", DESIGN, hosts)).toBe(true);
        expect(loomApps.programOfDesign(base + "ld_someoneElse99/r3/x.sbp", DESIGN, hosts)).toBe(false);
        expect(loomApps.programOfDesign("https://evil.example/" + DESIGN + "/x.sbp", DESIGN, hosts)).toBe(false);
        expect(loomApps.programOfDesign(base + DESIGN + "/r3/notes.txt", DESIGN, hosts)).toBe(false);
    });
});

describe("what an installed app may ask the engine", function () {
    var routes = {};
    require("../routes/loom_app")({
        post: function (route, fn) {
            routes[route] = fn;
        },
    });

    function ask(route, body, headers) {
        var sent = null;
        routes[route](
            { url: route, body: body, headers: Object.assign({ host: "192.168.1.50" }, headers || {}), connection: {} },
            {
                json: function (b) {
                    sent = b;
                },
            },
            function () {},
        );
        return sent;
    }

    test("nothing for a design that is not installed here", function () {
        ["/loomapp/build", "/loomapp/program"].forEach(function (route) {
            expect(ask(route, { design: DESIGN, values: {}, program: "x" })).toMatchObject({
                status: "error",
                message: expect.stringMatching(/not installed/),
            });
        });
    });

    test("nothing from a page on another site", function () {
        expect(ask("/loomapp/build", { design: DESIGN }, { origin: "http://evil.example" })).toMatchObject({
            status: "error",
            message: expect.stringMatching(/own pages/),
        });
    });

    test("operators may use installed apps", function () {
        var auth = require("fs").readFileSync(path.join(__dirname, "..", "authentication.js"), "utf8");
        expect(auth).toMatch(/\/\^\\\/loomapp\\\/\//);
    });
});
