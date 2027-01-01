/*
 * The Assistant's head-camera tools (ai_chat/fabmo_mcp.js): pictures that
 * know where they are, moving the camera over a spot, and finding where the
 * camera looks from one mark.
 *
 * A pretend engine (status, POST /code) and a pretend scan daemon stand in
 * for the machine: the daemon's camera looks where a made-up sight says, so
 * what the tools ask for and where they send the machine can be checked
 * against the truth. The arithmetic itself is scanner/sight.py's, checked by
 * scanner/test_sight.py.
 */
process.env.FABMO_AI_USER = "no-such-user-for-tests";

var http = require("http");
var aiChat = require("../ai_chat");
var mcp = require("../ai_chat/fabmo_mcp");

function tool(name) {
    return mcp.TOOLS.filter(function (t) {
        return t.name === name;
    })[0];
}

function listen(handler) {
    var server = http.createServer(function (req, res) {
        var body = "";
        req.on("data", function (c) {
            body += c;
        });
        req.on("end", function () {
            var out = handler(req.method, req.url, body ? JSON.parse(body) : null) || [404, { error: "not here" }];
            res.writeHead(out[0], { "Content-Type": "application/json" });
            res.end(JSON.stringify(out[1]));
        });
    });
    return new Promise(function (resolve) {
        server.listen(0, "127.0.0.1", function () {
            resolve(server);
        });
    });
}

function mul(m, v) {
    return [m[0][0] * v[0] + m[0][1] * v[1], m[1][0] * v[0] + m[1][1] * v[1]];
}

function inv(m) {
    var d = m[0][0] * m[1][1] - m[0][1] * m[1][0];
    return [
        [m[1][1] / d, -m[0][1] / d],
        [-m[1][0] / d, m[0][0] / d],
    ];
}

// A machine (inches) with a camera on its head. A is inches per pixel, off
// the camera's centre from the head, both the truth the tools have to find.
function world(options) {
    var w = {
        unit: "in",
        pos: { x: 10, y: 8, z: 1.5 },
        state: "idle",
        info: null,
        A: [
            [0.002, 0],
            [0, -0.002],
        ],
        off: [1.25, -2.4],
        marks: [[11.3, 5.7]],
        codes: [],
        posted: null,
        sight: true,
        limitX: Infinity,
        passing: 0, // polls of "stopped" after a move, as /code gives
        width: 1920,
        height: 1080,
    };
    Object.assign(w, options || {});
    w.dots = function () {
        var Ai = inv(w.A);
        return w.marks
            .map(function (m) {
                var uv = mul(Ai, [m[0] - w.pos.x - w.off[0], m[1] - w.pos.y - w.off[1]]);
                return { u: uv[0], v: uv[1], x: uv[0] + w.width / 2, y: uv[1] + w.height / 2, diaPx: 40 };
            })
            .filter(function (d) {
                return Math.abs(d.u) < w.width / 2 - 25 && Math.abs(d.v) < w.height / 2 - 25;
            });
    };
    w.frame = function () {
        return {
            width: w.width,
            height: w.height,
            still: w.state === "idle",
            machine: { state: w.state, x: w.pos.x, y: w.pos.y, z: w.pos.z, unit: w.unit },
        };
    };
    w.engine = function (method, url, body) {
        if (method === "GET" && url === "/status") {
            var state = w.state;
            if (w.passing > 0) {
                w.passing--;
                state = "stopped";
            }
            return [
                200,
                {
                    status: "success",
                    data: {
                        status: {
                            state: state,
                            unit: w.unit,
                            posx: w.pos.x,
                            posy: w.pos.y,
                            posz: w.pos.z,
                            info: w.info,
                        },
                    },
                },
            ];
        }
        if (method === "GET" && url === "/config") {
            return [200, { status: "success", data: { config: { machine: {} } } }];
        }
        if (method === "POST" && url === "/code") {
            w.codes.push(body);
            var m = /^G90 G0 X(-?[\d.]+) Y(-?[\d.]+)$/.exec(body.cmd);
            if (m) {
                w.pos.x = Math.min(parseFloat(m[1]), w.limitX);
                w.pos.y = parseFloat(m[2]);
                w.passing = 1;
            }
            return [200, { status: "success", data: {} }];
        }
        if (method === "GET" && /^\/log/.test(url)) {
            return [200, {}];
        }
    };
    w.scand = function (method, url, body) {
        var q = {};
        (url.split("?")[1] || "").split("&").forEach(function (kv) {
            if (kv) {
                q[kv.split("=")[0]] = decodeURIComponent(kv.split("=")[1]);
            }
        });
        var path = url.split("?")[0];
        if (path === "/camera/dot") {
            var dots = w.dots().sort(function (a, b) {
                return Math.hypot(a.u, a.v) - Math.hypot(b.u, b.v);
            });
            return [200, Object.assign({ found: dots.length > 0, dots: dots, frame: w.frame() }, dots[0] || {})];
        }
        if (path === "/camera/aim" || path === "/camera/placed") {
            if (!w.sight) {
                return [
                    412,
                    {
                        error:
                            "where the camera looks relative to the " + (q.head || "bit") + " has not been found yet",
                        no_sight: true,
                    },
                ];
            }
            w.asked = q;
            if (path === "/camera/aim") {
                return [200, { x: Number(q.x) - w.off[0], y: Number(q.y) - w.off[1], unit: w.unit, head: q.head }];
            }
            return [
                200,
                {
                    head: q.head,
                    frame: w.frame(),
                    sight: { when: "2027-01-01 10:00:00", rms_mm: 0.04 },
                    grid_step: 0.5,
                    placement: {
                        unit: w.unit,
                        centre: [w.pos.x + w.off[0], w.pos.y + w.off[1]],
                        covers: [5.76, 3.24],
                        per_pixel: 0.003,
                        turned_deg: 0,
                        mirrored: false,
                        surface_z: Number(q.surface_z || 0),
                        note: w.heightNote || null,
                    },
                    dots: q.dots === "1" ? [{ x: 11.3, y: 5.7, diameter: 0.08, px: 100, py: 90 }] : undefined,
                    jpeg_base64: Buffer.from("a picture").toString("base64"),
                },
            ];
        }
        if (method === "POST" && path === "/camera/sight") {
            w.posted = body;
            return [
                200,
                {
                    head: body.head,
                    kept: true,
                    views: body.views.length,
                    rms_mm: 0.01,
                    offset_mm: [w.off[0] * 25.4, w.off[1] * 25.4],
                    A_mm_per_px: w.A.map(function (r) {
                        return r.map(function (v) {
                            return v * 25.4;
                        });
                    }),
                },
            ];
        }
    };
    return w;
}

describe("the head camera", function () {
    var servers = [];
    var w;

    async function start(options) {
        w = world(options);
        var engine = await listen(function (m, u, b) {
            return w.engine(m, u, b);
        });
        var daemon = await listen(function (m, u, b) {
            return w.scand(m, u, b);
        });
        servers.push(engine, daemon);
        mcp._setVision({
            engine: "http://127.0.0.1:" + engine.address().port,
            scand: "http://127.0.0.1:" + daemon.address().port,
            settleMs: 8,
        });
        return w;
    }

    afterEach(function () {
        servers.splice(0).forEach(function (s) {
            s.closeAllConnections();
            s.close();
        });
    });

    test("a picture comes with where it is, and nothing moves", async function () {
        await start();
        var out = await tool("picture_with_coordinates").run({ find_dots: true, dot_diameter: 0.1 });
        expect(out.content[0]).toEqual({
            type: "image",
            mimeType: "image/jpeg",
            data: Buffer.from("a picture").toString("base64"),
        });
        var words = out.content[1].text;
        expect(words).toMatch(/middle is X 11\.25, Y 5\.6 \(in/);
        expect(words).toMatch(/every 0\.5 in/);
        expect(words).toMatch(/X 11\.3 Y 5\.7 \(0\.08 across\)/);
        expect(w.asked.dots).toBe("1");
        expect(w.asked.dia).toBe("0.1");
        expect(w.asked.grid).toBeUndefined();
        expect(w.codes).toEqual([]);
        await tool("picture_with_coordinates").run({ grid: false });
        expect(w.asked.grid).toBe("0");
    });

    test("a picture at another height carries the caution", async function () {
        await start({ heightNote: "the head is 12.0 mm higher than when the camera's sight was found" });
        var out = await tool("picture_with_coordinates").run({});
        expect(out.content[1].text).toMatch(/CAUTION: the head is 12\.0 mm higher/);
    });

    test("look_at puts the camera, not the bit, over the spot; X and Y only", async function () {
        await start();
        var out = await tool("look_at").run({ x: 20, y: 10, head: "laser", surface_z: 0.75 });
        expect(w.codes).toEqual([{ cmd: "G90 G0 X18.7500 Y12.4000", runtime: "gcode" }]);
        expect(w.asked.head).toBe("laser");
        expect(w.asked.surface_z).toBe("0.75");
        expect(out.content[1].text).toMatch(/middle is X 20, Y 10 /);
        expect(w.pos.z).toBe(1.5);
    });

    test("look_at does not move a machine that is busy or showing a message", async function () {
        await start({ state: "running" });
        await expect(tool("look_at").run({ x: 20, y: 10 })).rejects.toThrow(/not idle \(running\)/);
        w.state = "idle";
        w.info = { message: "Put the plate on" };
        await expect(tool("look_at").run({ x: 20, y: 10 })).rejects.toThrow(/showing a message/);
        expect(w.codes).toEqual([]);
    });

    test("a move that ends short is said, and no picture is passed off as of the spot", async function () {
        await start({ limitX: 15 });
        await expect(tool("look_at").run({ x: 20, y: 10 })).rejects.toThrow(/did not get to X 18\.75.*it is at X 15/);
        expect(w.asked.x).toBe("20"); // only the aim was asked for; no picture
    });

    test("no numbers, no move", async function () {
        await start();
        await expect(tool("look_at").run({ x: "here", y: 1 })).rejects.toThrow(/x has to be a number/);
        expect(w.codes).toEqual([]);
    });

    test("a machine with no scanner head is told so plainly", async function () {
        await start();
        var gone = await listen(function () {});
        var port = gone.address().port;
        await new Promise(function (resolve) {
            gone.close(resolve);
        });
        mcp._setVision({ scand: "http://127.0.0.1:" + port });
        await expect(tool("picture_with_coordinates").run({})).rejects.toThrow(
            /not running on this machine.*look_through_camera/,
        );
    });

    test("a sight not found yet says how it is found", async function () {
        await start({ sight: false });
        await expect(tool("look_at").run({ x: 1, y: 1, head: "laser" })).rejects.toThrow(
            /Where the camera looks relative to the laser has not been found yet.*find_camera_sight/,
        );
        expect(w.codes).toEqual([]);
    });

    describe("finding where the camera looks", function () {
        function consistent(views, mark) {
            // every view of the mark agrees with the truth: mark = position + off + A . (u, v)
            return views.every(function (v) {
                var p = mul(w.A, [v.u, v.v]);
                return (
                    Math.abs(v.x + w.off[0] + p[0] - mark[0]) < 1e-6 && Math.abs(v.y + w.off[1] + p[1] - mark[1]) < 1e-6
                );
            });
        }

        test("one mark seen from places spread both ways, then the camera aimed at it", async function () {
            await start();
            var out = await tool("find_camera_sight").run({ head: "laser", mark_x: 11.3, mark_y: 5.7 });
            expect(w.posted.head).toBe("laser");
            expect(w.posted.mark).toEqual({ x: 11.3, y: 5.7 });
            expect(w.posted.unit).toBe("in");
            expect(w.posted.z_above).toBe(1.5);
            expect(w.posted.size).toEqual([1920, 1080]);
            expect(w.posted.views.length).toBe(8);
            expect(consistent(w.posted.views, [11.3, 5.7])).toBe(true);
            var us = w.posted.views.map(function (v) {
                return v.u;
            });
            var vs = w.posted.views.map(function (v) {
                return v.v;
            });
            expect(Math.max.apply(null, us) - Math.min.apply(null, us)).toBeGreaterThan(250);
            expect(Math.max.apply(null, vs) - Math.min.apply(null, vs)).toBeGreaterThan(250);
            // every move was X and Y only
            w.codes.forEach(function (c) {
                expect(c.cmd).toMatch(/^G90 G0 X-?[\d.]+ Y-?[\d.]+$/);
                expect(c.runtime).toBe("gcode");
            });
            expect(w.pos.z).toBe(1.5);
            // and it ends with the camera over the mark
            expect(w.pos.x).toBeCloseTo(11.3 - 1.25, 3);
            expect(w.pos.y).toBeCloseTo(5.7 + 2.4, 3);
            expect(out.camera_centre_from_the_head).toEqual({ x: 1.25, y: -2.4, unit: "in" });
            expect(out.check).toMatch(/shows 0(\.0\d?)? mm from the middle/);
        });

        test("a camera turned a quarter and mirrored is followed all the same", async function () {
            await start({
                A: [
                    [0, 0.05],
                    [0.05, 0],
                ],
                unit: "mm",
                pos: { x: 300, y: 200, z: 40 },
                off: [-30, 55],
                marks: [[275, 262]],
            });
            await tool("find_camera_sight").run({ mark_x: 275, mark_y: 262, surface_z: 18 });
            expect(w.posted.views.length).toBe(8);
            expect(consistent(w.posted.views, [275, 262])).toBe(true);
            expect(w.posted.z_above).toBe(22);
            expect(w.pos.x).toBeCloseTo(305, 2);
            expect(w.pos.y).toBeCloseTo(207, 2);
        });

        test("another dot in view is not taken for the mark", async function () {
            await start({
                marks: [
                    [11.3, 5.7],
                    [11.9, 5.5],
                ],
            });
            // the mark is the one nearest the middle to begin with
            w.pos.x = 11.3 - 1.25 + 0.1;
            w.pos.y = 5.7 + 2.4;
            await tool("find_camera_sight").run({ mark_x: 11.3, mark_y: 5.7 });
            expect(consistent(w.posted.views, [11.3, 5.7])).toBe(true);
        });

        test("no mark in view: nothing moves, and the person is told what to do", async function () {
            await start({ marks: [[40, 40]] });
            await expect(tool("find_camera_sight").run({ mark_x: 40, mark_y: 40 })).rejects.toThrow(
                /No round dark mark.*keypad.*Nothing was kept/,
            );
            expect(w.codes).toEqual([]);
            expect(w.posted).toBeNull();
        });

        test("a camera that is not on the head is found out after two short moves", async function () {
            await start();
            w.dots = function () {
                return [{ u: 50, v: -20, diaPx: 40 }]; // the mark never moves in the picture
            };
            await expect(tool("find_camera_sight").run({ mark_x: 1, mark_y: 1 })).rejects.toThrow(
                /did not move in the picture.*Nothing was kept; the tool is at X/,
            );
            expect(w.codes.length).toBe(2);
            expect(w.posted).toBeNull();
        });

        test("where the mark was made has to be given", async function () {
            await start();
            await expect(tool("find_camera_sight").run({ mark_x: 3 })).rejects.toThrow(/^mark_y has to be a number\.$/);
            expect(w.codes).toEqual([]);
        });
    });
});

describe("the head camera's approval cards", function () {
    test("all three are asked about; the two that move say so", function () {
        ["picture_with_coordinates", "look_at", "find_camera_sight"].forEach(function (name) {
            var full = "mcp__fabmo__" + name;
            expect(aiChat._allowedWithoutAsking(full, { x: 1, y: 2 })).toBe(false);
            expect(aiChat._buildArgs("guided", null, "/x").join(" ")).not.toMatch(name);
        });
        var look = aiChat._describe("mcp__fabmo__look_at", { x: 3, y: 2, head: "laser" });
        expect(look.title).toBe("Move the camera over X 3, Y 2 (of the laser) and take a picture");
        expect(look.moves).toBe(true);
        expect(look.detail).toMatch(/X and Y only/);
        var find = aiChat._describe("mcp__fabmo__find_camera_sight", { mark_x: 1, mark_y: 2 });
        expect(find.title).toMatch(/relative to the bit/);
        expect(find.moves).toBe(true);
        expect(find.detail).toMatch(/none in Z/);
        var here = aiChat._describe("mcp__fabmo__picture_with_coordinates", {});
        expect(here.moves).toBeUndefined();
        expect(here.detail).toMatch(/Nothing moves.*sent to your AI service/);
    });
});
