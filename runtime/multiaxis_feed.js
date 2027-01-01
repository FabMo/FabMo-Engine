/*
 * runtime/multiaxis_feed.js
 *
 * The feed (F) to send G2 for a straight feed move of more than one kind of axis.
 *
 * G2 gives F one meaning per move (FabMo-G2-Core plan_line.cpp, _calculate_vmaxes):
 *   - a move with any X, Y or Z in it: F is the speed along the X/Y/Z path, and the
 *     rotary axes (A, B, C) turn at whatever rate brings them to their targets at the
 *     same moment, held back only by each axis's maximum feedrate;
 *   - a move of rotary axes alone: F is the speed in degrees along the A/B/C path.
 * So the speed set for a rotary axis is not looked at in a move with a linear axis: a
 * short X move with a long B move turns B at its maximum. And the speed set for a rotary
 * axis, sent as F for such a move, is taken as a distance.
 *
 * This works out the F that keeps every axis at or under its own speed: the move takes
 * the longest of the times each one needs, and F is the path length over that time.
 * Where no rotary axis holds the move back, the linear feed comes back untouched.
 */

function size(v) {
    v = Math.abs(Number(v));
    return isFinite(v) ? v : 0;
}

// Work out the feed for one move.
//           dist - how far each axis goes, eg: { X: 1, B: 1000 } (sign does not matter;
//                  an axis that is missing or 0 is not moving)
//     linearFeed - the feed for the linear part, per minute (as F would have been)
//    rotarySpeed - the speed set for each rotary axis, per minute, eg: { A: 180, B: 1500 }
//   planningMode - G2's plmo setting: 3 (the default) measures the linear path over
//                  X, Y and Z; 2 and 4 over X and Y, or Z alone when X and Y are still
// Returns the F to send (per minute).
exports.feedFor = function (dist, linearFeed, rotarySpeed, planningMode) {
    dist = dist || {};
    rotarySpeed = rotarySpeed || {};
    var xy = Math.sqrt(size(dist.X) * size(dist.X) + size(dist.Y) * size(dist.Y));
    var z = size(dist.Z);
    var linear;
    if (planningMode === 2 || planningMode === 4) {
        linear = xy > 0 ? xy : z;
    } else {
        linear = Math.sqrt(xy * xy + z * z);
    }

    // The time the slowest rotary axis needs, and the length of the rotary path
    var rotaryTime = 0;
    var rotarySquare = 0;
    var turning = [];
    ["A", "B", "C"].forEach(function (axis) {
        var d = size(dist[axis]);
        if (d === 0) {
            return;
        }
        turning.push(axis);
        rotarySquare += d * d;
        var speed = Number(rotarySpeed[axis]);
        if (speed > 0) {
            rotaryTime = Math.max(rotaryTime, d / speed);
        }
    });

    if (linear > 0) {
        if (!(linearFeed > 0) || rotaryTime <= linear / linearFeed) {
            return linearFeed;
        }
        return linear / rotaryTime;
    }
    if (turning.length === 1 && Number(rotarySpeed[turning[0]]) > 0) {
        return Number(rotarySpeed[turning[0]]);
    }
    if (turning.length && rotaryTime > 0) {
        return Math.sqrt(rotarySquare) / rotaryTime;
    }
    return linearFeed;
};
