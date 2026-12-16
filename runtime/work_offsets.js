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
        var entry = cleanVector(e);
        entry.code = code;
        entry.name = typeof e.name === "string" ? e.name : "";
        entry.accessory = ACCESSORY[e.accessory] ? e.accessory : "";
        entry.applies = e.applies === "add" || e.applies === "base" ? e.applies : "base";
        // Where zeroing has moved this entry to while it was the base; null =
        // still where it was set up.
        entry.current = e.current && typeof e.current === "object" ? cleanVector(e.current) : null;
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
    return cleanVector(e.current || e);
}

function addedSum(c) {
    var sum = zeros();
    c.added.forEach(function (code) {
        var e = findEntry(c, code);
        AXES.forEach(function (ax) {
            sum[ax] = round(sum[ax] + e[ax]);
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
        var e = findEntry(c, c.base);
        e.current = same(residual, cleanVector(e)) ? null : residual;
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

// Change of units. factor multiplies lengths; linear says which of a/b/c are
// lengths ({a: bool, b: bool, c: bool}) - a rotary axis is in degrees.
function convert(c, factor, linear) {
    c = normalize(c);
    linear = linear || {};
    var scale = function (v) {
        if (!v) return;
        ["x", "y", "z"].forEach(function (ax) {
            v[ax] = round(v[ax] * factor);
        });
        ["a", "b", "c"].forEach(function (ax) {
            if (linear[ax]) v[ax] = round(v[ax] * factor);
        });
    };
    scale(c.user);
    c.offsets.forEach(function (e) {
        scale(e);
        scale(e.current);
    });
    return c;
}

// Give each fitted accessory its entry. fitted: {indexer: bool, knife: bool}.
// Nothing is ever removed: an accessory taken off keeps its numbers for when
// it goes back on.
function ensureAccessories(c, fitted) {
    c = normalize(c);
    Object.keys(ACCESSORY).forEach(function (acc) {
        if (!fitted || !fitted[acc]) return;
        var has = c.offsets.some(function (e) {
            return e.accessory === acc;
        });
        if (has) return;
        var code = ACCESSORY[acc].code;
        while (findEntry(c, code)) code++;
        var entry = zeros();
        entry.code = code;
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
// unchanged keeps where zeroing has moved it, unless `current` is posted.
function merge(c, posted) {
    c = normalize(c);
    posted = posted && typeof posted === "object" ? posted : {};
    var next = { base: c.base, added: c.added, user: c.user, offsets: c.offsets };
    ["base", "added", "user"].forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(posted, k)) next[k] = posted[k];
    });
    if (Object.prototype.hasOwnProperty.call(posted, "offsets")) {
        next.offsets = toArray(posted.offsets).map(function (e) {
            if (!e || typeof e !== "object" || Object.prototype.hasOwnProperty.call(e, "current")) return e;
            var old = findEntry(c, Number(e.code));
            if (old && old.current && same(cleanVector(old), cleanVector(e))) {
                return Object.assign({}, e, { current: old.current });
            }
            return e;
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
exports.convert = convert;
