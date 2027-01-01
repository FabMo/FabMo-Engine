/*
 * ai_chat/design_preview.js
 *
 * What the chat shows the person when a design service (FabMo Loom, ShopBot
 * Toolpaths) reports a VERIFIED program: the facts of the piece and the cuts
 * themselves, read from the program that would actually run, so the person
 * approves what the machine will do and not a description of it.
 *
 * Pure functions; ai_chat.js does the fetching. Nothing here changes a file
 * or talks to the machine.
 */

var MAX_POINTS = 16000; // of cut path sent to the page, over all operations
var MAX_PROGRAMS = 4;

// The verified programs a build report offers: their links, and what the
// report says about the piece. `hosts` are the only places a link may be on.
function readReport(text, hosts) {
    text = String(text || "");
    if (!/\bVERIFIED\b/.test(text) || /\bNOT VERIFIED\b|\bUNVERIFIED\b/i.test(text)) {
        return null;
    }
    var programs = [];
    var seen = {};
    var re = /https:\/\/[^\s)>"']+\.sbp\b/gi;
    var m;
    while ((m = re.exec(text)) && programs.length < MAX_PROGRAMS) {
        var url;
        try {
            url = new URL(m[0]);
        } catch (e) {
            continue;
        }
        if (url.protocol !== "https:" || hosts.indexOf(url.hostname.toLowerCase()) === -1 || seen[url.href]) {
            continue;
        }
        seen[url.href] = true;
        programs.push(url.href);
    }
    if (!programs.length) {
        return null;
    }
    var out = { programs: programs };
    var design = /\bDESIGN\s+(\S+)\s+·\s+revision\s+(\d+)/.exec(text);
    if (design) {
        out.design = design[1];
        out.revision = parseInt(design[2], 10);
    }
    var minutes = /about\s+([\d.]+)\s*(min|hour|h)\w*\s+of machine time/i.exec(text);
    if (minutes) {
        out.minutes = Math.round(parseFloat(minutes[1]) * (/^h/i.test(minutes[2]) ? 60 : 1));
    }
    var page = /Design page[^\n]*?(https:\/\/[^\s)>"']+)/.exec(text);
    if (page) {
        try {
            var p = new URL(page[1]);
            if (hosts.indexOf(p.hostname.toLowerCase()) !== -1) {
                out.page = p.href;
            }
        } catch (e) {
            // no page link
        }
    }
    return out;
}

function nameFromLink(link) {
    try {
        var file = decodeURIComponent(new URL(link).pathname.split("/").pop() || "");
        return (
            file
                .replace(/\.sbp$/i, "")
                .replace(/[-_]+/g, " ")
                .trim() || "Design"
        );
    } catch (e) {
        return "Design";
    }
}

function round(n) {
    return Math.round(n * 1000) / 1000;
}

// Read an OpenSBP program's own header and moves: the stock, the bits, and
// for each operation the paths the bit cuts (below the surface), as seen
// from above. Only straight moves are followed; anything else is counted in
// `skipped` so the page can say the picture is incomplete rather than wrong.
function readProgram(text) {
    var lines = String(text || "").split(/\r?\n/);
    var out = { name: null, stock: null, units: "in", tools: [], operations: [], skipped: 0, points: 0 };
    var pos = { x: 0, y: 0, z: 0 };
    var op = null;
    var path = null;
    var tool = null;
    var bounds = null;

    function operation(name, strategy) {
        op = { name: name, strategy: strategy || "", tool: tool, depth: 0, paths: [] };
        out.operations.push(op);
        path = null;
    }

    function cutTo(x, y, z) {
        // Below the surface at the end of the move, or leaving a cut sideways.
        // Lifting straight out of a cut is not a cut.
        var cutting = z < -1e-6 || (pos.z < -1e-6 && (x !== pos.x || y !== pos.y));
        if (cutting && (x !== pos.x || y !== pos.y || z !== pos.z)) {
            if (!op) {
                operation("Cut", "");
            }
            if (!path) {
                path = [round(pos.x), round(pos.y), round(pos.z)];
                op.paths.push(path);
            }
            path.push(round(x), round(y), round(z));
            op.depth = Math.min(op.depth, z);
            [pos, { x: x, y: y }].forEach(function (p) {
                if (!bounds) {
                    bounds = { xmin: p.x, xmax: p.x, ymin: p.y, ymax: p.y };
                }
                bounds.xmin = Math.min(bounds.xmin, p.x);
                bounds.xmax = Math.max(bounds.xmax, p.x);
                bounds.ymin = Math.min(bounds.ymin, p.y);
                bounds.ymax = Math.max(bounds.ymax, p.y);
            });
        } else {
            path = null; // a move through the air ends the stroke
        }
        pos = { x: x, y: y, z: z };
    }

    function num(v, fallback) {
        if (v === undefined || v === null || String(v).trim() === "") {
            return fallback;
        }
        var n = parseFloat(v);
        return isFinite(n) ? n : fallback;
    }

    lines.forEach(function (raw, index) {
        var line = raw.trim();
        if (!line) {
            return;
        }
        if (line.charAt(0) === "'") {
            var c = line.slice(1).trim();
            var m;
            if (index === 0 && !out.name) {
                out.name = c.replace(/^Loom\s*[—-]\s*/i, "").trim() || null;
            }
            if ((m = /^Stock:\s*([\d.]+)\s*x\s*([\d.]+)\s*x\s*([\d.]+)\s*(in|mm)?/i.exec(c))) {
                out.stock = { w: parseFloat(m[1]), h: parseFloat(m[2]), t: parseFloat(m[3]) };
                if (m[4]) {
                    out.units = m[4].toLowerCase();
                }
            } else if ((m = /^Tool\s+(\d+):\s*(.+)$/i.exec(c))) {
                out.tools.push({ number: parseInt(m[1], 10), name: m[2].trim() });
            } else if ((m = /^Tool change:\s*T(\d+)/i.exec(c))) {
                tool = parseInt(m[1], 10);
                if (op && !op.paths.length) {
                    op.tool = tool;
                }
            } else if ((m = /^-+\s*Operation:\s*(.+?)\s*(?:\(([^)]*)\))?\s*-+$/i.exec(c))) {
                operation(m[1], m[2]);
            }
            return;
        }
        var parts = line.split(",");
        var cmd = parts[0].trim().toUpperCase();
        switch (cmd) {
            case "M2":
            case "J2":
                cutTo(num(parts[1], pos.x), num(parts[2], pos.y), pos.z);
                break;
            case "M3":
            case "J3":
                cutTo(num(parts[1], pos.x), num(parts[2], pos.y), num(parts[3], pos.z));
                break;
            case "MX":
            case "JX":
                cutTo(num(parts[1], pos.x), pos.y, pos.z);
                break;
            case "MY":
            case "JY":
                cutTo(pos.x, num(parts[1], pos.y), pos.z);
                break;
            case "MZ":
            case "JZ":
                cutTo(pos.x, pos.y, num(parts[1], pos.z));
                break;
            case "CG":
            case "CC":
            case "CP":
            case "CR":
            case "CA":
                out.skipped++; // arcs and canned shapes are not drawn
                break;
            default:
                if ((m = /^&TOOL\s*=\s*(\d+)/i.exec(line))) {
                    tool = parseInt(m[1], 10);
                    if (op && !op.paths.length) {
                        op.tool = tool;
                    }
                }
        }
    });

    out.operations = out.operations.filter(function (o) {
        return o.paths.length;
    });
    out.operations.forEach(function (o) {
        o.depth = round(-o.depth);
    });
    out.bounds = bounds
        ? { xmin: round(bounds.xmin), xmax: round(bounds.xmax), ymin: round(bounds.ymin), ymax: round(bounds.ymax) }
        : null;

    // Keep what goes to the page small: thin long strokes evenly, ends kept.
    var total = 0;
    out.operations.forEach(function (o) {
        o.paths.forEach(function (p) {
            total += p.length / 3;
        });
    });
    var keep = total > MAX_POINTS ? Math.ceil(total / MAX_POINTS) : 1;
    out.operations.forEach(function (o) {
        o.paths = o.paths.map(function (p) {
            var n = p.length / 3;
            var flat = [];
            for (var i = 0; i < n; i++) {
                if (keep === 1 || i % keep === 0 || i === n - 1) {
                    flat.push(p[i * 3], p[i * 3 + 1]); // from above: x and y
                }
            }
            out.points += flat.length / 2;
            return flat;
        });
    });
    out.thinned = keep > 1;
    return out;
}

exports.readReport = readReport;
exports.readProgram = readProgram;
exports.nameFromLink = nameFromLink;
