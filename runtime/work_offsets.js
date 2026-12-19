// Working coordinates and offsets for the SC command (machine.coordinates).
//
// The working coordinates are a BASE plus any number of ADDED offsets:
//   SC,0     base = table base (no offset)
//   SC,1     base = the user zero (what the zeroing commands set)
//   SC,N     base = entry N of the offset table (an indexer, a fixture...)
//   SC,N,1   add entry N on top of the base (a second spindle, a knife...)
//   SC,N,0   take entry N off again
// A plain SC,N replaces the base and drops every added offset.
//
// SD,N,x,y,z,a,b,c sets entry N up (define): the point given, in the working
// coordinates in force when SD runs, is where zero goes when N is applied.
// Each entry keeps that point two ways, so either form of SC does what was
// meant: as a place measured from table base (x..c, used by SC,N) and as the
// distance from the zero SD was given in (shift, used by SC,N,1). An axis
// left blank is null in both: SC,N leaves that axis at the user zero, and
// SC,N,1 adds nothing to it. Zeroing a blank axis while N is the base moves
// the user zero.
//
// G2 is only ever given the total, in its G55 offset, so everything that
// already reads g55 as "the work offset" (bounds, keepout zones, soft limits,
// the keypad, system variables 7-12) needs no knowledge of any of this.
//
// Zeroing (ZX, VA, the keypad...) rewrites G55 directly and does not come
// through here. settle() is how that is taken into account: before the next
// change it compares G55 with what was last applied and puts the difference
// into the base in force, leaving the added offsets alone. Zeroing while in
// SC,0 makes the result the user zero (SC,1): table base itself cannot move.
//
// Everything here is plain data in, plain data out; values are in the
// machine's units (degrees for a rotary axis), like the g55 settings.
//
// An entry that is in use must not be deleted from the table: its offset
// would be taken for a zeroing of the base at the next settle().
//
// An accessory fitted to the machine gets an entry of its own with a fixed
// number, so shipped macros can call it on any tool: the indexer is 2 (a
// place on the table: SC,2), the knife is 3 (it rides with the spindle:
// SC,3,1 / SC,3,0). Each entry says which way it is meant to be called in
// `applies` ("base" or "add"); that is for the people reading it - SC itself
// takes either form for any entry.

var AXES = ["x", "y", "z", "a", "b", "c"];
var FIRST_CODE = 2; // 0 and 1 are table base and the user zero
var EPS = 0.000005;
var ACCESSORY = {
    indexer: { code: 2, applies: "base" },
    knife: { code: 3, applies: "add" },
};

function round(v) {
    return Number(v.toFixed(5));
}

function zeros() {
    var v = {};
    AXES.forEach(function (ax) {
        v[ax] = 0;
    });
    return v;
}

function cleanVector(v) {
    var out = zeros();
    if (v && typeof v === "object") {
        AXES.forEach(function (ax) {
            var n = Number(v[ax]);
            if (isFinite(n)) out[ax] = round(n);
        });
    }
    return out;
}

// An entry's values: a number, or null for an axis left blank.
function cleanBlankable(v) {
    var out = {};
    AXES.forEach(function (ax) {
        var raw = v && typeof v === "object" ? v[ax] : null;
        var n = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
        out[ax] = isFinite(n) ? round(n) : null;
    });
    return out;
}

function sameBlankable(a, b) {
    return AXES.every(function (ax) {
        if (a[ax] === null || b[ax] === null) return a[ax] === b[ax];
        return Math.abs(a[ax] - b[ax]) <= EPS;
    });
}

function same(a, b) {
    return AXES.every(function (ax) {
        return Math.abs(a[ax] - b[ax]) <= EPS;
    });
}

// Arrays posted as JSON can arrive as {"0": ..., "1": ...}.
function toArray(v) {
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
        return Object.keys(v)
            .sort(function (a, b) {
                return Number(a) - Number(b);
            })
            .map(function (k) {
                return v[k];
            });
    }
    return [];
}

function findEntry(c, code) {
    for (var i = 0; i < c.offsets.length; i++) {
        if (c.offsets[i].code === code) return c.offsets[i];
    }
    return null;
}

// A clean copy of machine.coordinates, whatever was stored or posted.
function normalize(raw) {
    raw = raw && typeof raw === "object" ? raw : {};
    var seen = {};
    var offsets = [];
    toArray(raw.offsets).forEach(function (e) {
        if (!e || typeof e !== "object") return;
        var code = Number(e.code);
        if (!(code >= FIRST_CODE) || code !== Math.floor(code) || seen[code]) return;
        seen[code] = true;
        var entry = cleanBlankable(e);
        entry.shift = cleanBlankable(e.shift);
        entry.code = code;
        entry.name = typeof e.name === "string" ? e.name : "";
        entry.accessory = ACCESSORY[e.accessory] ? e.accessory : "";
        entry.applies = e.applies === "add" || e.applies === "base" ? e.applies : "base";
        // Where zeroing has moved this entry to while it was the base; null =
        // still where it was set up.
        // Blank axes are blank here too.
        entry.current = null;
        if (e.current && typeof e.current === "object") {
            var cur = cleanBlankable(e.current);
            AXES.forEach(function (ax) {
                if (entry[ax] === null) cur[ax] = null;
                else if (cur[ax] === null) cur[ax] = entry[ax];
            });
            if (!sameBlankable(cur, entry)) entry.current = cur;
        }
        offsets.push(entry);
    });
    offsets.sort(function (a, b) {
        return a.code - b.code;
    });

    var base = Number(raw.base);
    if (!(base === 0 || base === 1 || seen[base])) base = 1;

    var added = [];
    toArray(raw.added).forEach(function (code) {
        code = Number(code);
        if (seen[code] && code !== base && added.indexOf(code) === -1) added.push(code);
    });

    return { base: base, added: added, user: cleanVector(raw.user), offsets: offsets };
}

function baseVector(c) {
    if (c.base === 0) return zeros();
    if (c.base === 1) return cleanVector(c.user);
    var e = findEntry(c, c.base);
    var user = cleanVector(c.user);
    var at = e.current || e;
    var v = {};
    AXES.forEach(function (ax) {
        v[ax] = e[ax] === null ? user[ax] : at[ax];
    });
    return v;
}

function addedSum(c) {
    var sum = zeros();
    c.added.forEach(function (code) {
        var e = findEntry(c, code);
        AXES.forEach(function (ax) {
            sum[ax] = round(sum[ax] + (e.shift[ax] || 0));
        });
    });
    return sum;
}

// The offset from table base to the working zero: what goes in G55.
function total(c) {
    c = normalize(c);
    var b = baseVector(c);
    var a = addedSum(c);
    var t = {};
    AXES.forEach(function (ax) {
        t[ax] = round(b[ax] + a[ax]);
    });
    return t;
}

// Take account of zeroing done since the last change. g55 is the offset G2
// has now ({x, y, z, a, b, c}); returns the updated coordinates.
function settle(c, g55) {
    c = normalize(c);
    g55 = cleanVector(g55);
    var a = addedSum(c);
    var residual = {};
    AXES.forEach(function (ax) {
        residual[ax] = round(g55[ax] - a[ax]);
    });
    if (same(residual, baseVector(c))) return c;

    if (c.base === 0 || c.base === 1) {
        c.base = 1;
        c.user = residual;
    } else {
        // A blank axis is the user zero's; the rest move the entry.
        var e = findEntry(c, c.base);
        var cur = {};
        AXES.forEach(function (ax) {
            if (e[ax] === null) {
                c.user[ax] = residual[ax];
                cur[ax] = null;
            } else {
                cur[ax] = residual[ax];
            }
        });
        e.current = sameBlankable(cur, e) ? null : cur;
    }
    return c;
}

// Apply one SC command. mode: undefined = make `code` the base, 1 = add it,
// 0 = take it off. Throws an Error worded for the operator.
function select(c, code, mode) {
    c = normalize(c);
    code = Number(code);
    if (!(code >= 0) || code !== Math.floor(code)) {
        throw new Error("SC needs a coordinate system number (0 = table base, 1 = user zero, 2 and up = offsets).");
    }
    var known = code === 0 || code === 1 || !!findEntry(c, code);
    if (!known) {
        throw new Error("SC: there is no offset " + code + " set up on this tool.");
    }

    if (mode === undefined || mode === null || mode === "") {
        c.base = code;
        c.added = [];
        return c;
    }

    mode = Number(mode);
    if (mode !== 0 && mode !== 1) {
        throw new Error("SC: the second value must be 1 (add the offset) or 0 (take it off).");
    }
    if (code < FIRST_CODE) {
        throw new Error("SC: " + code + " is a coordinate system, not an offset; it cannot be added or taken off.");
    }
    var at = c.added.indexOf(code);
    if (mode === 1) {
        if (code === c.base) {
            throw new Error("SC: offset " + code + " is already the working coordinate system.");
        }
        if (at === -1) c.added.push(code);
    } else if (at !== -1) {
        c.added.splice(at, 1);
    }
    return c;
}

// Set entry `code` up (SD). values: up to six numbers for x..c, in the
// working coordinates in force (settle() first, so they are); undefined, null
// or "" leaves that axis blank. Makes the entry if it is not there; one that
// is keeps its name and accessory. Throws an Error worded for the operator.
function define(c, code, values) {
    c = normalize(c);
    code = Number(code);
    if (!(code >= FIRST_CODE) || code !== Math.floor(code)) {
        throw new Error("SD needs an offset number, 2 or higher (0 and 1 are table base and the user zero).");
    }
    values = values || [];
    var inForce = total(c);
    var place = {};
    var shift = {};
    AXES.forEach(function (ax, i) {
        var raw = values[i];
        if (raw === undefined || raw === null || raw === "") {
            place[ax] = shift[ax] = null;
            return;
        }
        var n = Number(raw);
        if (!isFinite(n)) {
            throw new Error("SD: the " + ax.toUpperCase() + " value must be a number.");
        }
        shift[ax] = round(n);
        place[ax] = round(inForce[ax] + n);
    });
    var e = findEntry(c, code);
    if (!e) {
        e = { code: code, name: "", accessory: "", applies: "base" };
        c.offsets.push(e);
    }
    AXES.forEach(function (ax) {
        e[ax] = place[ax];
    });
    e.shift = shift;
    e.current = null;
    return normalize(c);
}

// Change of units. factor multiplies lengths; linear says which of a/b/c are
// lengths ({a: bool, b: bool, c: bool}) - a rotary axis is in degrees.
function convert(c, factor, linear) {
    c = normalize(c);
    linear = linear || {};
    var scale = function (v) {
        if (!v) return;
        ["x", "y", "z"].forEach(function (ax) {
            if (v[ax] !== null) v[ax] = round(v[ax] * factor);
        });
        ["a", "b", "c"].forEach(function (ax) {
            if (linear[ax] && v[ax] !== null) v[ax] = round(v[ax] * factor);
        });
    };
    scale(c.user);
    c.offsets.forEach(function (e) {
        scale(e);
        scale(e.shift);
        scale(e.current);
    });
    return c;
}

// Give each fitted accessory its entry. fitted: {indexer: bool, knife: bool}.
// Nothing is ever removed: an accessory taken off keeps its numbers for when
// it goes back on. An entry already at the accessory's number (set up with
// SD before the accessory was switched on) becomes the accessory's, values
// and all. A new one starts blank, so calling it before it is set up changes
// nothing.
function ensureAccessories(c, fitted) {
    c = normalize(c);
    Object.keys(ACCESSORY).forEach(function (acc) {
        if (!fitted || !fitted[acc]) return;
        var has = c.offsets.some(function (e) {
            return e.accessory === acc;
        });
        if (has) return;
        var code = ACCESSORY[acc].code;
        var there = findEntry(c, code);
        if (there && !there.accessory) {
            there.accessory = acc;
            there.applies = ACCESSORY[acc].applies;
            return;
        }
        while (findEntry(c, code)) code++;
        var entry = { code: code };
        entry.name = "";
        entry.accessory = acc;
        entry.applies = ACCESSORY[acc].applies;
        entry.current = null;
        c.offsets.push(entry);
    });
    return normalize(c);
}

// A settings save. `posted` may carry any of base / added / user / offsets;
// what it leaves out stays as it is, so an editor that sends only the table
// cannot undo an SC done meanwhile. An entry whose set-up values are
// unchanged keeps where zeroing has moved it, unless `current` is posted;
// one posted without `shift` keeps the shift it had.
function merge(c, posted) {
    c = normalize(c);
    posted = posted && typeof posted === "object" ? posted : {};
    var next = { base: c.base, added: c.added, user: c.user, offsets: c.offsets };
    ["base", "added", "user"].forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(posted, k)) next[k] = posted[k];
    });
    if (Object.prototype.hasOwnProperty.call(posted, "offsets")) {
        next.offsets = toArray(posted.offsets).map(function (e) {
            if (!e || typeof e !== "object") return e;
            var old = findEntry(c, Number(e.code));
            if (!old) return e;
            var has = function (k) {
                return Object.prototype.hasOwnProperty.call(e, k);
            };
            var out = Object.assign({}, e);
            if (!has("shift")) out.shift = old.shift;
            if (!has("current") && old.current && sameBlankable(old, cleanBlankable(e))) {
                out.current = old.current;
            }
            return out;
        });
    }
    return normalize(next);
}

// What is in force, for display: {base, added: [codes], names: {code: {name, accessory}}}
function describe(c) {
    c = normalize(c);
    var names = {};
    [c.base].concat(c.added).forEach(function (code) {
        var e = findEntry(c, code);
        if (e) names[code] = { name: e.name, accessory: e.accessory };
    });
    return { base: c.base, added: c.added.slice(), names: names };
}

exports.AXES = AXES;
exports.ACCESSORY = ACCESSORY;
exports.ensureAccessories = ensureAccessories;
exports.merge = merge;
exports.describe = describe;
exports.FIRST_CODE = FIRST_CODE;
exports.normalize = normalize;
exports.total = total;
exports.settle = settle;
exports.select = select;
exports.define = define;
exports.convert = convert;
