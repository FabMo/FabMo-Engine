/*
 * The setting map (dashboard/static/js/setting_map.json) tells the coach
 * where each setting lives on screen. It is generated from the configuration
 * app's markup plus hand-written overrides, so it can rot two ways: the app
 * changes and nobody regenerates, or an override points at a field that has
 * been renamed or removed. Both fail here.
 */
"use strict";

var fs = require("fs");
var path = require("path");
var builder = require("../scripts/build-setting-map.js");

var APPS = path.join(__dirname, "../dashboard/apps");

// app id (package.json "id") -> the app's index.html
function appMarkup() {
    var out = {};
    fs.readdirSync(APPS).forEach(function (dir) {
        var pkg = path.join(APPS, dir, "package.json");
        var html = path.join(APPS, dir, "index.html");
        if (!fs.existsSync(pkg) || !fs.existsSync(html)) return;
        var id = JSON.parse(fs.readFileSync(pkg, "utf8")).id;
        if (id) out[id] = fs.readFileSync(html, "utf8").replace(/<!--[\s\S]*?-->/g, "");
    });
    return out;
}

describe("setting map", function () {
    var committed = fs.readFileSync(builder.OUTPUT, "utf8");
    var map = JSON.parse(committed);
    var markup = appMarkup();

    test("is up to date with the configuration app (npm run setting-map)", function () {
        expect(builder.serialize(builder.build())).toBe(committed);
    });

    test("covers the settings the troubleshooting flow points at", function () {
        ["machine.units", "opensbp.jogxy_speed", "driver.xfr", "machine.envelope.xmax", "machine.di1ac"].forEach(
            function (name) {
                expect(map[name]).toBeDefined();
            },
        );
        expect(map["opensbp.jogxy_speed"]).toMatchObject({
            app: "config",
            tab: "#tabpanel2",
            field: "#opensbp-jogxy_speed",
        });
    });

    test("every entry names an app, a field and a label", function () {
        Object.keys(map).forEach(function (name) {
            var e = map[name];
            expect([name, typeof e.app, typeof e.field, typeof e.label]).toEqual([name, "string", "string", "string"]);
        });
    });

    test("every mapped field still exists in its app, inside its tab", function () {
        var broken = [];
        Object.keys(map).forEach(function (name) {
            var e = map[name];
            var html = markup[e.app];
            if (!html) return broken.push(name + ": no system app with id " + e.app);
            // Only plain #id selectors can be checked against static markup.
            var id = /^#([\w-]+)$/.exec(e.field);
            if (!id) return;
            var at = html.search(new RegExp('\\bid="' + id[1] + '"'));
            if (at === -1) return broken.push(name + ": " + e.field + " is not in " + e.app);
            if (!e.tab) return;
            var tabId = /^#([\w-]+)$/.exec(e.tab);
            var open = tabId ? html.search(new RegExp('<section\\b[^>]*\\bid="' + tabId[1] + '"')) : -1;
            if (open === -1) return broken.push(name + ": tab " + e.tab + " is not in " + e.app);
            var close = html.indexOf("</section>", open);
            if (at < open || at > close) broken.push(name + ": " + e.field + " is not inside " + e.tab);
            if (html.indexOf('href="' + e.tab + '"') === -1) broken.push(name + ": no tab link for " + e.tab);
        });
        expect(broken).toEqual([]);
    });

    test("overrides are entries or null", function () {
        var overrides = JSON.parse(fs.readFileSync(builder.OVERRIDES, "utf8"));
        Object.keys(overrides).forEach(function (name) {
            var o = overrides[name];
            expect(o === null || (typeof o === "object" && !Array.isArray(o))).toBe(true);
        });
    });
});
