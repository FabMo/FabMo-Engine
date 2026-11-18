// Top-down toolpath previews: the shared SVG renderer and the engine-side
// store that saves one drawing per job file.
"use strict";

var fs = require("fs");
var os = require("os");
var path = require("path");

var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fabmo-previews-"));

jest.mock("../config", () => ({
    getDataDir: () => require("path").join(process.env.FABMO_TEST_PREVIEW_DIR, "previews"),
}));
process.env.FABMO_TEST_PREVIEW_DIR = tmpDir;

var JobPreview = require("../dashboard/static/js/libs/job_preview.js");
var previews = require("../job_previews");
var bounds = require("../runtime/bounds");

// [x, y, z, cut]
var SQUARE = [
    [0, 0, 0.5, 0],
    [1, 1, 0.5, 0], // rapid to start
    [1, 1, -0.1, 1], // plunge (start of a cut, not a hole)
    [3, 1, -0.1, 1],
    [3, 2, -0.1, 1],
    [1, 2, -0.1, 1],
    [1, 1, -0.1, 1],
    [1, 1, 0.5, 0],
];

afterAll(function () {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("JobPreview.svg", function () {
    test("draws cuts and rapids as separate paths, with the origin marker", function () {
        var svg = JobPreview.svg({ path: SQUARE });
        expect(svg).toMatch(/^<svg /);
        expect(svg).toContain('stroke="#1f5f8b"'); // cut
        expect(svg).toContain('stroke="#c9ced2"'); // rapid
        expect(svg).toContain('stroke="#c0392b"'); // origin cross
        expect(svg).not.toContain("<circle"); // a plunge that starts a cut is not a hole
    });

    test("a plunge that comes straight back up is drawn as a drilled hole", function () {
        var drill = [
            [0, 0, 0.5, 0],
            [1, 1, 0.5, 0],
            [1, 1, -0.3, 1],
            [1, 1, 0.5, 0],
            [2, 1, 0.5, 0],
            [2, 1, -0.3, 1],
            [2, 1, 0.5, 0],
        ];
        var svg = JobPreview.svg({ path: drill });
        expect((svg.match(/<circle/g) || []).length).toBe(2);
    });

    test("nothing to draw without XY travel or without a path", function () {
        expect(JobPreview.svg({ path: [[0, 0, 0, 0], [0, 0, -1, 1]] })).toBeNull();
        expect(JobPreview.svg({})).toBeNull();
        expect(JobPreview.svg(null)).toBeNull();
    });

    test("simplifying merges points that land on the same pixel", function () {
        var dense = [[0, 0, -0.1, 1]];
        for (var i = 1; i <= 5000; i++) dense.push([i / 5000, Math.sin(i / 1000) * 0.2, -0.1, 1]);
        var full = JobPreview.svg({ path: dense }, { width: 440, height: 340 });
        var slim = JobPreview.svg({ path: dense }, { width: 440, height: 340, simplifyPx: 0.5 });
        expect(slim.length).toBeLessThan(full.length / 3);
    });

    test("size caption is the XY extent", function () {
        expect(JobPreview.sizeLabel({ min: { x: 1, y: 1 }, max: { x: 3, y: 2.25 } })).toBe("2 × 1.25");
        expect(JobPreview.sizeLabel(null)).toBe("");
    });
});

// Promise wrappers: the engine code is callback style.
function computeBounds(file, opts) {
    return new Promise(function (resolve, reject) {
        bounds.computeFileBounds(
            file,
            function (err, result) {
                if (err) reject(err);
                else resolve(result);
            },
            opts
        );
    });
}

function getPreview(file, canCompute) {
    return new Promise(function (resolve, reject) {
        previews.get(file, canCompute, function (err, svgPath) {
            if (err) reject(err);
            else resolve(svgPath);
        });
    });
}

describe("job_previews", function () {
    var square = path.join(tmpDir, "square.nc");

    beforeAll(function () {
        fs.writeFileSync(square, "G90\nG0 X1 Y1\nG1 Z-0.1 F30\nG1 X3 Y1\nG1 X3 Y2\nG1 X1 Y2\nG1 X1 Y1\nG0 Z0.5\n");
    });

    test("the bounds scan can hand back the full toolpath alongside the stored one", function () {
        return computeBounds(square, { fullPath: true }).then(function (result) {
            expect(result.bounds.max.x).toBe(3);
            expect(result.fullPath.length).toBeGreaterThanOrEqual(result.bounds.path.length);
            expect(result.bounds.fullPath).toBeUndefined(); // never stored on the job
        });
    });

    test("get() makes a missing preview only when allowed to, then reuses it", function () {
        var file = { _id: 4242, path: square };
        var made;
        return getPreview(file, false)
            .then(function (none) {
                expect(none).toBeNull(); // busy machine: not made
                return getPreview(file, true);
            })
            .then(function (svgPath) {
                made = svgPath;
                expect(made).toBe(previews.fileFor(4242));
                expect(fs.readFileSync(made, "utf8")).toMatch(/^<svg /);
                return getPreview(file, false);
            })
            .then(function (again) {
                expect(again).toBe(made); // already there: served even when busy
            });
    });

    test("a file with nothing to draw is remembered as empty", function () {
        var zOnly = path.join(tmpDir, "zonly.nc");
        fs.writeFileSync(zOnly, "G90\nG1 Z-0.5 F30\nG0 Z0.5\n");
        return getPreview({ _id: 4343, path: zOnly }, true).then(function (svgPath) {
            expect(svgPath).toBeNull();
            expect(fs.statSync(previews.fileFor(4343)).size).toBe(0);
        });
    });

    test("render keeps a very dense toolpath under the size cap", function () {
        var dense = [[0, 0, -0.1, 1]];
        for (var i = 1; i <= 200000; i++) {
            dense.push([(i % 2000) / 100, Math.floor(i / 2000) * 0.1 + (i % 2) * 0.05, -0.1, 1]);
        }
        expect(previews.render(dense).length).toBeLessThanOrEqual(200 * 1024);
    });
});
