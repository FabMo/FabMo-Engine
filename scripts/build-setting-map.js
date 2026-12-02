#!/usr/bin/env node
/*
 * build-setting-map.js generates dashboard/static/js/setting_map.json: where
 * each machine setting lives on screen. The coach's "show me where" uses it
 * to open the right app and tab and spotlight the field (coach.js
 * showSetting), and it is meant to double as the allow-list of settings an
 * assistant may read -- one file controls both what can be read and what can
 * be pointed at.
 *
 * Most of it is derived. The configuration app gives its inputs ids of the
 * form <branch>-<key> (machine-units, opensbp-jogxy_speed,
 * machine-envelope-xmin), so the setting name and the field selector follow
 * from the id; the tab is the tabpanel <section> that contains the field.
 * Labels come from the nearest <label>/<legend> in the app's markup, and the
 * unit from the "postfix" span beside the field.
 *
 * Settings that live in another app, are built by script, or need a better
 * label go in setting_map_overrides.json (same entry shape, merged over the
 * generated entries; a null value removes one).
 *
 *   node scripts/build-setting-map.js          rewrite setting_map.json
 *   node scripts/build-setting-map.js --check  exit 1 if it is out of date
 *
 * test/settingMap.test.js fails when the committed map is stale or a mapped
 * selector no longer exists in its app.
 */
"use strict";

var fs = require("fs");
var path = require("path");

var ROOT = path.join(__dirname, "..");
var CONFIG_APP_ID = "config";
var CONFIG_HTML = path.join(ROOT, "dashboard/apps/configuration.fma/index.html");
var OVERRIDES = path.join(ROOT, "dashboard/static/js/setting_map_overrides.json");
var OUTPUT = path.join(ROOT, "dashboard/static/js/setting_map.json");

// Config branches whose fields follow the <branch>-<key> id convention.
var BRANCHES = ["machine", "opensbp", "driver", "engine"];

var ENTITIES = { "&amp;": "&", "&nbsp;": " ", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

// The unit shown beside a field. The configuration app fills most of these
// in by script from the machine's units, keyed by class; the rest are
// plain text. (The a/b/c-axis ones depend on whether the axis is rotary and
// are left out.)
var UNIT_CLASSES = {
    ips_mmps_label: { in: "in/sec", mm: "mm/sec" },
    in_mm_label: { in: "in", mm: "mm" },
    inpm3_mmpm3_label: { in: "in/min\u00b3", mm: "mm/min\u00b3" },
};

function unitAfter(html) {
    var end = html.search(/<label\b|<legend\b|<(?:input|select|textarea)\b|<\/section>/);
    var m = /<span\b[^>]*class="postfix([^"]*)"[^>]*>([\s\S]*?)<\/span>/.exec(end === -1 ? html : html.slice(0, end));
    if (!m) return null;
    var classes = m[1].trim().split(/\s+/);
    for (var i = 0; i < classes.length; i++) {
        if (UNIT_CLASSES[classes[i]]) return UNIT_CLASSES[classes[i]];
    }
    if (/axis/.test(m[1])) return null;
    return plainText(m[2]) || null;
}

// Visible text of a label/legend: drop the tooltip span (and everything
// after it -- tooltips trail the caption), strip tags, collapse whitespace.
function plainText(html) {
    var cut = html.search(/<span[^>]*class="[^"]*tooltip/);
    if (cut !== -1) html = html.slice(0, cut);
    return html
        .replace(/<[^>]*>/g, " ")
        .replace(/&[a-z#0-9]+;/gi, function (e) {
            return ENTITIES[e] !== undefined ? ENTITIES[e] : " ";
        })
        .replace(/\s+/g, " ")
        .trim();
}

function attr(tag, name) {
    var m = new RegExp("\\b" + name + '="([^"]*)"').exec(tag);
    return m ? m[1] : null;
}

// One pass over the markup in document order, tracking the enclosing
// tabpanel and the most recent legend and label.
function scanConfigApp(html) {
    html = html.replace(/<!--[\s\S]*?-->/g, "");
    var tabNames = {};
    var tabRe = /<a\b[^>]*href="(#tabpanel\d+)"[^>]*>([\s\S]*?)<\/a>/g;
    var m;
    while ((m = tabRe.exec(html))) {
        if (!tabNames[m[1]]) tabNames[m[1]] = plainText(m[2]);
    }

    var entries = {};
    var tab = null;
    var group = null;
    var label = null; // the label seen since the previous field, if any
    var labelsFor = {};
    var forRe = /<label\b[^>]*\bfor="([^"]+)"[^>]*>([\s\S]*?)<\/label>/g;
    while ((m = forRe.exec(html))) labelsFor[m[1]] = plainText(m[2]);

    var tokenRe =
        /<section\b[^>]*>|<\/section>|<legend\b[^>]*>[\s\S]*?<\/legend>|<label\b[^>]*>|<(?:input|select|textarea)\b[^>]*>/g;
    while ((m = tokenRe.exec(html))) {
        var tok = m[0];
        if (/^<section/.test(tok)) {
            if (attr(tok, "role") === "tabpanel") {
                tab = "#" + attr(tok, "id");
                group = null;
                label = null;
            }
        } else if (tok === "</section>") {
            tab = null;
        } else if (/^<legend/.test(tok)) {
            group = plainText(tok) || null;
            label = null;
        } else if (/^<label/.test(tok)) {
            // A label may wrap its field: its caption is the text up to the
            // field (or the closing tag), whichever comes first.
            var rest = html.slice(tokenRe.lastIndex);
            var end = rest.search(/<\/label>|<(?:input|select|textarea)\b/);
            label = plainText(end === -1 ? "" : rest.slice(0, end)) || null;
        } else {
            var id = attr(tok, "id");
            var parts = id ? id.split("-") : [];
            if (!tab || parts.length < 2 || BRANCHES.indexOf(parts[0]) === -1) continue;
            if (attr(tok, "type") === "hidden") continue;
            var entry = {
                app: CONFIG_APP_ID,
                tab: tab,
                tabName: tabNames[tab] || null,
                field: "#" + id,
            };
            if (group) entry.group = group;
            var text = labelsFor[id] || label;
            if (text) entry.label = text;
            var unit = unitAfter(html.slice(tokenRe.lastIndex));
            if (unit) entry.unit = unit;
            entries[parts.join(".")] = entry;
            label = null; // a label captions the next field only
        }
    }
    return entries;
}

function build() {
    var map = scanConfigApp(fs.readFileSync(CONFIG_HTML, "utf8"));
    var overrides = JSON.parse(fs.readFileSync(OVERRIDES, "utf8"));
    Object.keys(overrides).forEach(function (name) {
        if (overrides[name] === null) delete map[name];
        else map[name] = Object.assign({}, map[name], overrides[name]);
    });
    var sorted = {};
    Object.keys(map)
        .sort()
        .forEach(function (name) {
            sorted[name] = map[name];
        });
    return sorted;
}

function serialize(map) {
    return JSON.stringify(map, null, 4) + "\n";
}

module.exports = {
    build: build,
    serialize: serialize,
    scanConfigApp: scanConfigApp,
    OUTPUT: OUTPUT,
    OVERRIDES: OVERRIDES,
};

if (require.main === module) {
    var text = serialize(build());
    if (process.argv.indexOf("--check") !== -1) {
        var current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
        if (current !== text) {
            console.error("setting_map.json is out of date: run `npm run setting-map`.");
            process.exit(1);
        }
        console.log("setting_map.json is up to date.");
    } else {
        fs.writeFileSync(OUTPUT, text);
        console.log("Wrote " + Object.keys(JSON.parse(text)).length + " settings to " + path.relative(ROOT, OUTPUT));
    }
}
