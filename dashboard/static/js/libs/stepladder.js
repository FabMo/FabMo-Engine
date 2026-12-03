/*
 * StepLadder — the "simple sizes" the on-screen step arrows move a keypad
 * fixed-distance field through (0.001, 0.005, 0.01, 0.05, 0.1, 0.5 ...).
 *
 * The field stays free entry: any distance can still be typed. The arrows
 * are only a shortcut along the ladder. From a typed value that is not on
 * the ladder, an arrow goes to the nearest rung in that direction (0.03 up
 * -> 0.05, down -> 0.01) and walks the ladder from there.
 *
 * The ladder has ends on purpose. Arrow presses never take the distance
 * above the top rung, so repeated clicks cannot run a nudge up to a dangerous
 * size; a larger typed value is left alone by Up and brought to the top
 * rung by Down.
 */

(function (root, factory) {
    /* CommonJS */
    if (typeof module == "object" && module.exports) module.exports = factory();
    /* AMD module */ else if (typeof define == "function" && define.amd) define(factory);
    /* Browser global */ else root.StepLadder = factory();
})(this, function () {
    "use strict";

    var LADDERS = {
        // Lengths, by field and unit
        xy: {
            in: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1],
            mm: [0.01, 0.05, 0.1, 0.5, 1, 5, 10],
        },
        z: {
            in: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5],
            mm: [0.01, 0.05, 0.1, 0.5, 1, 5, 10],
        },
        // Angles (the ABC field when it holds degrees): same in either unit
        degrees: [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 45, 90],
    };

    // The ABC distance is a length only when A/B/C are set up as linear
    // axes and none is rotary — the same rule the engine uses to decide
    // whether to unit-convert abc_increment (config/machine_config.js).
    //   modes - [aam, bam, cam], numbers or strings; missing entries ignored
    function abcIsLength(modes) {
        var m = (modes || []).map(Number);
        return m.indexOf(2) !== -1 && m.indexOf(1) === -1 && m.indexOf(3) === -1;
    }

    // The ladder for a field.
    //   field    - "xy" | "z" | "abc"
    //   unit     - "in" | "mm" (anything else is treated as inches)
    //   abcModes - [aam, bam, cam], only consulted for "abc"
    function ladderFor(field, unit, abcModes) {
        var u = unit === "mm" ? "mm" : "in";
        if (field === "abc") {
            return abcIsLength(abcModes) ? LADDERS.xy[u] : LADDERS.degrees;
        }
        return (LADDERS[field] || LADDERS.xy)[u];
    }

    // The value an arrow click moves to.
    //   value  - current field content (number or string)
    //   dir    - +1 (Up, larger) or -1 (Down, smaller)
    //   ladder - ascending array of rungs
    // Returns a rung, or the unchanged number when there is nowhere to go
    // (already at an end, or above the top with Up). A blank, non-numeric or
    // non-positive value goes to the smallest rung — the safe one.
    function step(value, dir, ladder) {
        var v = parseFloat(value);
        if (!isFinite(v) || v <= 0) {
            return ladder[0];
        }
        // Tolerance so 0.1 typed, stored and re-read still counts as the rung
        var eps = function (rung) {
            return rung * 1e-6;
        };
        var i;
        if (dir > 0) {
            for (i = 0; i < ladder.length; i++) {
                if (ladder[i] > v + eps(ladder[i])) {
                    return ladder[i];
                }
            }
            return v; // at or above the top: Up never grows past the ladder
        }
        for (i = ladder.length - 1; i >= 0; i--) {
            if (ladder[i] < v - eps(ladder[i])) {
                return ladder[i];
            }
        }
        return ladder[0]; // at or below the bottom
    }

    return { step: step, ladderFor: ladderFor, abcIsLength: abcIsLength, LADDERS: LADDERS };
});
