/*
 * ai_chat/loom_apps.js
 *
 * A Loom design with controls is a small app: change a value, get the piece
 * again. This is what lets the chat show those controls and rebuild the
 * piece when the person moves one, and keep designs as favorites - all
 * without going through the AI.
 *
 * Loom's service takes plain JSON-RPC over https and needs no account. Only
 * two of its tools are used here: loom_file (the design's recipe, for its
 * controls) and loom_build (apply new control values; an empty change simply
 * builds the design as it stands).
 */
var fs = require("fs");

var DESIGN_ID = /^ld_[A-Za-z0-9_-]{6,80}$/;
var CALL_LIMIT_MS = 120000;

function isDesignId(id) {
    return typeof id === "string" && DESIGN_ID.test(id);
}

// One tool call on Loom's service -> { text, pictures: [{type, data}] }.
function call(url, tool, args) {
    var controller = new AbortController();
    var timer = setTimeout(function () {
        controller.abort();
    }, CALL_LIMIT_MS);
    return fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: { name: tool, arguments: args },
        }),
        signal: controller.signal,
        redirect: "error",
    })
        .then(function (response) {
            return response.text().then(function (raw) {
                if (!response.ok) {
                    throw new Error("Loom answered " + response.status + ".");
                }
                return raw;
            });
        })
        .then(function (raw) {
            // either plain JSON, or one JSON message in an event stream
            var body = raw;
            if (!/^\s*\{/.test(raw)) {
                var lines = raw.split(/\r?\n/).filter(function (l) {
                    return l.indexOf("data:") === 0;
                });
                body = lines.length ? lines[lines.length - 1].slice(5) : "";
            }
            var message;
            try {
                message = JSON.parse(body);
            } catch (e) {
                throw new Error("Loom's answer could not be read.");
            }
            if (message.error) {
                throw new Error(message.error.message || "Loom refused that.");
            }
            var content = (message.result && message.result.content) || [];
            var out = { text: "", pictures: [], failed: !!(message.result && message.result.isError) };
            content.forEach(function (part) {
                if (part.type === "text") {
                    out.text += (out.text ? "\n" : "") + part.text;
                } else if (part.type === "image" && part.data) {
                    out.pictures.push({ type: part.mimeType || "image/png", data: part.data });
                }
            });
            if (out.failed) {
                throw new Error(out.text.split("\n")[0].slice(0, 300) || "Loom refused that.");
            }
            return out;
        })
        .catch(function (err) {
            if (err && err.name === "AbortError") {
                throw new Error("Loom took too long to answer.");
            }
            if (err && err.cause && /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH/.test(String(err.cause.code))) {
                throw new Error("Loom could not be reached. Is the machine on the internet?");
            }
            throw err;
        })
        .finally(function () {
            clearTimeout(timer);
        });
}

// The controls of a design, from its recipe, in the shape the page draws.
function readControls(recipeText) {
    var recipe;
    try {
        recipe = JSON.parse(recipeText);
    } catch (e) {
        return [];
    }
    return (recipe.controls || [])
        .map(function (c) {
            var type = c.type === "number" || c.type === "choice" ? c.type : "text";
            var out = { id: String(c.id || ""), type: type, label: String(c.label || c.id || ""), value: c.default };
            if (type === "number") {
                ["min", "max", "step"].forEach(function (k) {
                    if (typeof c[k] === "number" && isFinite(c[k])) {
                        out[k] = c[k];
                    }
                });
                out.value = typeof c.default === "number" ? c.default : parseFloat(c.default) || 0;
            } else if (type === "choice") {
                out.options = (c.options || []).map(function (o) {
                    return { value: String(o.value), label: String(o.label || o.value) };
                });
                out.value = String(c.default === undefined ? "" : c.default);
            } else {
                out.value = String(c.default === undefined ? "" : c.default);
            }
            return out;
        })
        .filter(function (c) {
            return /^[A-Za-z0-9_]{1,40}$/.test(c.id);
        })
        .slice(0, 40);
}

// What the person set, held to what each control allows. Loom itself does not
// refuse a value outside a control's range, so that is done here. Returns
// only the controls whose value really changes.
function changedValues(controls, values) {
    var changes = [];
    controls.forEach(function (c) {
        if (!values || !Object.prototype.hasOwnProperty.call(values, c.id)) {
            return;
        }
        var v = values[c.id];
        if (c.type === "number") {
            v = typeof v === "number" ? v : parseFloat(v);
            if (!isFinite(v)) {
                throw new Error(c.label + " needs a number.");
            }
            if (typeof c.min === "number") {
                v = Math.max(c.min, v);
            }
            if (typeof c.max === "number") {
                v = Math.min(c.max, v);
            }
            v = Math.round(v * 1e6) / 1e6;
        } else if (c.type === "choice") {
            v = String(v);
            var known = (c.options || []).some(function (o) {
                return o.value === v;
            });
            if (!known) {
                throw new Error(c.label + " has no choice '" + v.slice(0, 40) + "'.");
            }
        } else {
            v = String(v).slice(0, 200);
        }
        if (v !== c.value) {
            changes.push({ id: c.id, value: v });
        }
    });
    return changes;
}

function buildArguments(design, changes) {
    return {
        design: design,
        summary: changes.length
            ? "Changed at the machine: " +
              changes
                  .map(function (c) {
                      return c.id + " = " + c.value;
                  })
                  .join(", ")
            : "Opened at the machine; nothing changed",
        declined: [],
        actions: changes.map(function (c) {
            return { kind: "set_control", control: { id: c.id, default: c.value } };
        }),
    };
}

// ---- a design as an installed dashboard app --------------------------------

// The dashboard app id of a design's app. One app per design: installing it
// again replaces it.
function appId(design) {
    return "loom-" + String(design).replace(/^ld_/, "");
}

function designOfApp(id) {
    var m = /^loom-(.+)$/.exec(String(id || ""));
    return m && isDesignId("ld_" + m[1]) ? "ld_" + m[1] : null;
}

// The picture of the piece, as the app's icon (a PNG file), or null.
function iconFrom(picture) {
    var m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(picture || ""));
    if (!m || m[1].length > 400000) {
        return null;
    }
    return Buffer.from(m[1], "base64");
}

// The files of the app for `design`: the shared app page (templateDir), the
// card drawing code it shares with the chat, and what makes it this design's.
// -> { "index.html": Buffer, ... }
function packageFiles(app, templateDir, shared, fallbackIcon) {
    if (!isDesignId(app.design)) {
        throw new Error("Only a Loom design can be installed as an app.");
    }
    var name =
        String(app.name || "Loom design")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 60) || "Loom design";
    var files = {};
    fs.readdirSync(templateDir).forEach(function (file) {
        files[file] = fs.readFileSync(require("path").join(templateDir, file));
    });
    Object.keys(shared).forEach(function (file) {
        files[file] = fs.readFileSync(shared[file]);
    });
    files["design.json"] = Buffer.from(JSON.stringify({ design: app.design, name: name }, null, 1));
    files["package.json"] = Buffer.from(
        JSON.stringify(
            {
                name: name,
                main: "./index.html",
                icon: "icon.png",
                icon_color: "#f4ead8",
                version: "1.0.0",
                author: "Made with FabMo Loom",
                id: appId(app.design),
                description:
                    name +
                    ": set the values, see the piece and its cuts, and add it to the job queue. A FabMo Loom design.",
                loom_design: app.design,
            },
            null,
            1,
        ),
    );
    files["icon.png"] = iconFrom(app.picture) || fs.readFileSync(fallbackIcon);
    return files;
}

// Does `link` point at a program of `design` on one of `hosts`?
function programOfDesign(link, design, hosts) {
    try {
        var u = new URL(String(link));
        return (
            u.protocol === "https:" &&
            hosts.indexOf(u.hostname.toLowerCase()) !== -1 &&
            u.pathname.indexOf("/" + design + "/") !== -1 &&
            /\.sbp$/i.test(u.pathname)
        );
    } catch (e) {
        return false;
    }
}

exports.isDesignId = isDesignId;
exports.call = call;
exports.readControls = readControls;
exports.changedValues = changedValues;
exports.buildArguments = buildArguments;
exports.appId = appId;
exports.designOfApp = designOfApp;
exports.packageFiles = packageFiles;
exports.programOfDesign = programOfDesign;
