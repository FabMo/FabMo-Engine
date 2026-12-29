"""Where the camera sits on the spindle, from a round puck (first cut, 2026-12-28).

The scanner head comes off and goes back on, and never quite the same way:
a little turned, a little shifted. A scan is only useful for setting a cut
up if we know where the camera is relative to the SPINDLE. This finds it.

A round puck with a flat top stays put on the machine (table, or the
indexer's base). Two measurements of the same puck:

  1. the spindle: a dowel in the collet touches the puck's side from
     several directions and its top once (centre_from_touches). Needed
     once, and again when the puck is moved.           -> puck.json
  2. the camera: photos of the puck from a grid of machine positions. The
     puck does not move, so the way its rim shifts between the photos is
     fixed by how the camera is seated: three angles and three distances,
     all six solved together (solve).                  -> mount.json

Geometry, as everywhere in the scanner (mount_check.py): a point X in the
machine's frame is seen by the camera at

    X_cam = R_mc . (X - m - t)

m = the position the machine reports, t = the camera's centre measured from
that position ("camera_offset_mm"), R_mc = mount.json's R_machine_to_camera.
The photos alone give R_mc and d = P - t (P = centre of the puck's top);
the dowel gives P, and so t.

What is fitted: every rim point found in every photo is sent back along
its line of sight to the level of the puck's top, and should land one
radius from the centre. The machine's own moves set the scale, and the
radius is fitted with the rest: a light top that blooms in the photo, or
an edge found slightly inside or outside the real one, changes the size
the puck seems to have and not where the camera is put (half a pixel of
bloom was 0.7 mm of camera offset with the diameter held; test_puck.py).
The diameter given is a starting value and a check - a rim that comes out
more than 4% off it is refused. The top is taken as parallel to the
machine's XY (half a degree out changes nothing that matters).

    python3 puck.py place --touch x,y --touch x,y --touch x,y --top z
                    [--diameter 44.45 --thickness 9.5]
                                         positions as the dashboard shows them
    python3 puck.py probe [--dowel 0.25] [--input 1]
                                         the touches made by the machine: dowel
                                         anywhere over the puck first
                                         (the machine MOVES)
    python3 puck.py find  [--write]      photo grid + solve (the machine MOVES)
    python3 puck.py solve [dir] [--write]   the solve again, from kept photos

Without --write nothing is replaced: the result is printed with how far it
is from the mount.json in use. Every solve is added to mount_history.json,
which is where wear shows.

NOT DONE: nothing in the app or the daemon; the laser's height on the puck as a second opinion on Z; nothing
reads camera_offset_mm yet. Tested on made-up pictures only
(test_puck.py) - finding the edge in a real photo of a real puck is the
part most likely to need work.

The puck's finish. A puck that is the same all over (bead-blasted
aluminium) shows no clear line between its top and its side, so the
OUTLINE of the whole puck is used: the far half of it is the top's rim,
the near half the bottom's, the flanks the wall. That needs the puck's
thickness (place --thickness) and something of another shade under it
that reaches well past it in the photo; it also means the puck's side
must be square to its top and its bottom sitting flat. A puck with a top
of its own shade is read by the top's rim alone. Which was used is
reported ("edge read as").
"""

import argparse
import json
import math
import os
import shutil
import time

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
IN_TO_MM = 25.4
CAP_DIR = os.path.join(HERE, "captures", "cal_puck")
PLACE = os.path.join(HERE, "puck.json")
HISTORY = os.path.join(HERE, "mount_history.json")

# inches. A square grid centred on where the head was put, then the middle
# and the corners again higher up. Z only ever goes UP from the start.
GRID = {"n": 3, "step": 0.8, "z_up": [1.0]}
MIN_VIEWS = 6
MIN_SPREAD_MM = 5.0         # the positions must spread at least this far in two directions
DIAMETER_TOL = 0.04         # the rim seen may differ this much from the diameter given
GOOD_MM, OK_MM = 0.08, 0.2  # grades of the rim fit (guesses until a real head is measured)


# ------------------------------------------------------------- the spindle

def centre_from_touches(touches, top_z):
    """Centre of the puck's top from the positions the machine reported with
    a dowel touching its side (three or more [x, y], any units, spread round
    the puck) and its top (z). The touch positions lie on a circle round the
    puck's centre whose radius is puck + dowel, so neither diameter is
    needed. -> ([x, y, z], radius of that circle, worst miss)."""
    T = np.asarray(touches, float)
    if len(T) < 3:
        raise ValueError("three or more touches round the puck are needed")
    A = np.c_[2 * T, np.ones(len(T))]
    sol, _, rank, _ = np.linalg.lstsq(A, (T ** 2).sum(1), rcond=None)
    if rank < 3:
        raise ValueError("the touches are in a line: spread them round the puck")
    c = sol[:2]
    r = math.sqrt(max(0.0, sol[2] + c @ c))
    miss = np.abs(np.linalg.norm(T - c, axis=1) - r)
    spread = np.ptp(np.unwrap(np.sort(np.arctan2(T[:, 1] - c[1], T[:, 0] - c[0]))))
    if spread < math.radians(100):
        raise ValueError("the touches cover only %.0f degrees of the puck: spread them "
                         "further round it" % math.degrees(spread))
    return [float(c[0]), float(c[1]), float(top_z)], float(r), float(miss.max())


# Dowel probing (inches, inches/second). The puck sits on an insulator and
# is wired to an input; the spindle, and so the dowel, is grounded.
PROBE = {"input": 1,
         "down_max": 0.5,      # the top must be found within this far below the start
         "clear": 0.25,        # travel height above the top between touches
         "standoff": 0.25,     # gap between dowel and puck before a side touch
         "walk": 0.5,          # step when walking off the top to find an edge
         "depth_max": 0.2,     # side touches at most this far below the top
         "fast": 0.2, "slow": 0.05,
         "back": 0.05,         # pull-off between the fast and the slow touch
         "past": 0.03}         # how far past the fast touch the slow one may go
POS_TOL = 0.002


def _probe(fabmo, axis, target, speed, inp):
    """One probing move (OpenSBP PX / PY / PZ: stops when the input comes
    on). -> the position where it stopped, or None when it reached the
    target without a touch."""
    s, ran = fabmo.run_sbp("P%s, %.4f, %.3f, %d" % (axis.upper(), target, speed, inp))
    if not ran:
        raise RuntimeError("the machine did not make the probing move")
    return None if abs(s["pos" + axis] - target) < POS_TOL else s["pos" + axis]


def _touch(fabmo, axis, toward, limit, inp, g):
    """Fast touch, pull off, slow touch. toward: +1 or -1 along axis; limit:
    where the fast move gives up. -> position of the slow touch."""
    first = _probe(fabmo, axis, limit, g["fast"], inp)
    if first is None:
        raise RuntimeError("nothing touched going %s%s: is the wire on input %d, and the "
                           "dowel over the middle of the puck at the start?"
                           % ("+" if toward > 0 else "-", axis.upper(), inp))
    fabmo.goto(**{axis: first - toward * g["back"]})
    if fabmo.status().get("in%d" % inp):
        raise RuntimeError("input %d stays on after pulling off the puck" % inp)
    second = _probe(fabmo, axis, first + toward * g["past"], g["slow"], inp)
    if second is None:
        raise RuntimeError("the slow touch going %s%s found nothing where the fast one did"
                           % ("+" if toward > 0 else "-", axis.upper()))
    return second


def wire_check(fabmo, inp, note=print, timeout=60.0, poll=0.1):
    """Nothing but the input stops the dowel at the puck, so before any move
    the operator proves the wire: the grounding clip, before it goes on the
    dowel, is tapped on the top of the puck. Raises unless the input is
    seen to come on and go off again."""
    note("Tap the top of the puck with the grounding clip, then put the clip on the dowel ...")
    seen, end = False, time.time() + timeout
    while time.time() < end:
        on = bool(fabmo.status().get("in%d" % inp))
        if on:
            seen = True
        elif seen:
            note("Input %d works." % inp)
            return
        time.sleep(poll)
    raise RuntimeError("input %d %s - nothing was moved" % (
        inp, "came on and stayed on" if seen else "never came on: check the wire to the puck"))


def probe(fabmo, diameter_mm, thickness_mm, dowel_in=0.25, note=print, settings=None,
          wire_timeout=60.0):
    """Find the puck with a dowel in the collet. Start with the dowel
    ANYWHERE over the puck, less than down_max above it, spindle OFF, the
    grounding clip on the dowel.

      1. the wire is proved (wire_check): nothing moves until it is;
      2. the top, where the dowel stands;
      3. across in X at that Y - wherever on the puck that is, the two
         touches are the same distance either side of the centre, so their
         middle is the centre's X (the touches may be glancing ones);
      4. across in Y through that X: square-on touches, the centre's Y;
      5. across in X again through that Y: square-on this time.
    The centre is fitted to the four square-on touches, and the dowel is
    left above it. In steps 3 and 4 the edge is not known yet, so the dowel
    walks out over the top in steps of `walk`, feeling for the top at each,
    until it goes down past it; the side is touched from there. It never
    comes down more than one step beyond the puck's edge, so that far all
    round (plus the dowel) is all that must be clear of anything higher
    than the surface the puck is on.
    -> (centre [x, y, z] in the coordinates the dashboard shows, radius of
    the touch circle, worst miss), inches. Whatever goes wrong after the
    wire check the dowel is lifted clear before the error is raised."""
    g = dict(PROBE, **(settings or {}))
    inp = int(g["input"])
    st = fabmo.status()
    if st["state"] != "idle":
        raise RuntimeError("machine must be idle")
    if st.get("unit", "in") != "in":
        raise RuntimeError("the scanner works in inches: the machine is set to %s" % st.get("unit"))
    if st.get("in%d" % inp):
        raise RuntimeError("input %d is already on: is the dowel resting on the puck, or the "
                           "puck not insulated from the table?" % inp)
    R, r = diameter_mm / IN_TO_MM / 2.0, dowel_in / 2.0
    depth = min(g["depth_max"], 0.6 * thickness_mm / IN_TO_MM)
    near = R + r + g["standoff"]                          # from the centre, once it is known
    far = 2 * (R + r) + g["walk"]                         # the furthest a walk off the top can end
    o = fabmo.pose()
    fabmo.check_envelope([(o["x"] + sx * far, o["y"] + sy * far)
                          for sx, sy in ((1, 0), (-1, 0), (0, 1), (0, -1))])
    wire_check(fabmo, inp, note, wire_timeout)
    top = None

    def side(ax, sign, at, reach=None):
        """Touch the side coming from `sign` along ax, on the line through
        `at` (x, y). reach: how far out to come down. None when the centre
        is not known yet: walk out from `at` over the top in steps, feeling
        for the top at each, until the dowel goes down past it. -> [x, y]
        of the touch."""
        name = "%s%s" % ("+" if sign > 0 else "-", ax.upper())
        start = {"x": at[0], "y": at[1]}
        if reach is not None:
            note("Touching the side from %s" % name)
            start[ax] += sign * reach
            fabmo.goto(x=start["x"], y=start["y"])
            # down beside the puck as a probing move: a touch here means the
            # dowel is still over the puck, and nothing is forced
            if _probe(fabmo, "z", top - depth, g["fast"], inp) is not None:
                raise RuntimeError("the dowel came down ON the puck where it should have been "
                                   "beside it: check the puck's diameter")
        else:
            note("Walking off the top toward %s" % name)
            out, steps = 0.0, int(math.ceil(2 * (R + r) / g["walk"])) + 3
            for _ in range(steps):
                out += g["walk"]
                start[ax] = {"x": at[0], "y": at[1]}[ax] + sign * out
                fabmo.goto(x=start["x"], y=start["y"])
                z = _probe(fabmo, "z", top - depth, g["fast"], inp)
                if z is None:
                    break                                 # down beside the puck
                fabmo.goto(z=top + g["clear"])
                if z < top - 0.02:                        # caught the wall on the way down:
                    out += 0.1 - g["walk"]                # just past the edge, a little further
            else:
                raise RuntimeError("still on the puck %.2f in out toward %s: check the puck's "
                                   "diameter" % (out, name))
            note("Touching the side from %s" % name)
        hit = _touch(fabmo, ax, -sign, {"x": at[0], "y": at[1]}[ax], inp, g)
        p = fabmo.pose()
        fabmo.goto(**{ax: hit + sign * g["back"] * 2})
        fabmo.goto(z=top + g["clear"])
        return [p["x"], p["y"]]

    try:
        note("Touching the top")
        top = _touch(fabmo, "z", -1, o["z"] - g["down_max"], inp, g)
        fabmo.goto(z=top + g["clear"])
        s0 = (o["x"], o["y"])
        cx = 0.5 * (side("x", 1, s0)[0] + side("x", -1, s0)[0])
        ya, yb = side("y", 1, (cx, s0[1])), side("y", -1, (cx, s0[1]))
        cy = 0.5 * (ya[1] + yb[1])
        xa, xb = side("x", 1, (cx, cy), near), side("x", -1, (cx, cy), near)
        c, rad, miss = centre_from_touches([ya, yb, xa, xb], top)
        if abs(rad - (R + r)) > 0.02:
            raise RuntimeError("the touches fit a circle of radius %.4f in, but puck and dowel "
                               "make %.4f: check both diameters (nothing was saved)" % (rad, R + r))
        fabmo.goto(x=c[0], y=c[1])
        return c, rad, miss
    except Exception:
        try:                                              # up and out of the way, then report
            fabmo.goto(z=(top + g["clear"]) if top is not None else o["z"])
        except Exception:
            pass
        raise


# -------------------------------------------------------------- the photos

def _ellipse_miss(pts, ell):
    """Mean distance of points from an ellipse, as a fraction of its size."""
    (cx, cy), (w, h), ang = ell
    a, b = w / 2.0, h / 2.0
    if a < 1 or b < 1:
        return 1.0
    th = math.radians(ang)
    dx, dy = pts[:, 0] - cx, pts[:, 1] - cy
    u = dx * math.cos(th) + dy * math.sin(th)
    v = -dx * math.sin(th) + dy * math.cos(th)
    return float(np.mean(np.abs(np.hypot(u / a, v / b) - 1.0)))


def _candidates(gray, min_area):
    """Roundish patches, light or dark, that do not touch the picture's
    edge: [(area, ellipse, outline points)]. Loose enough for a puck seen
    from the side of its top, whose outline is an oval with a flat stretch."""
    h, w = gray.shape
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    otsu, _ = cv2.threshold(blur, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    out = []
    for thr in (otsu, otsu - 25, otsu + 25):
        if not 5 < thr < 250:
            continue
        for kind in (cv2.THRESH_BINARY, cv2.THRESH_BINARY_INV):
            _, bw = cv2.threshold(blur, thr, 255, kind)
            cs = cv2.findContours(bw, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)[-2]
            for c in cs:
                if len(c) < 30:
                    continue
                area = cv2.contourArea(c)
                if area < min_area or area > 0.4 * w * h:
                    continue
                x, y, bw_, bh_ = cv2.boundingRect(c)
                if x <= 1 or y <= 1 or x + bw_ >= w - 1 or y + bh_ >= h - 1:
                    continue
                ell = cv2.fitEllipse(c)
                (_, _), (ew, eh), _ = ell
                if min(ew, eh) < 0.3 * max(ew, eh):
                    continue
                if _ellipse_miss(c.reshape(-1, 2).astype(float), ell) > 0.06:
                    continue
                out.append((area, ell, c.reshape(-1, 2).astype(float)))
    return out


def _on_edge(gray32, outline, n=240, half=5.0):
    """Points on the brightness edge nearest a closed outline: n spokes
    square across it, the steepest place on each to a fraction of a pixel.
    -> (k, 2) pixels."""
    k = max(3, len(outline) // 40) | 1                    # smooth the pixel staircase
    pad = np.r_[outline[-k:], outline, outline[:k]]
    ker = np.ones(k) / k
    sm = np.c_[np.convolve(pad[:, 0], ker, "same"), np.convolve(pad[:, 1], ker, "same")][k:-k]
    idx = np.linspace(0, len(sm), n, endpoint=False).astype(int)
    step = max(2, len(sm) // n)
    tan = sm[(idx + step) % len(sm)] - sm[(idx - step) % len(sm)]
    q = np.c_[tan[:, 1], -tan[:, 0]]
    q /= np.maximum(np.linalg.norm(q, axis=1), 1e-9)[:, None]
    p = sm[idx]
    q *= np.where(((p - sm.mean(0)) * q).sum(1) < 0, -1.0, 1.0)[:, None]   # outward
    offs = np.arange(-half, half + 0.01, 0.5)
    mx = (p[:, :1] + q[:, :1] * offs).astype(np.float32)
    my = (p[:, 1:] + q[:, 1:] * offs).astype(np.float32)
    prof = cv2.remap(gray32, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    g = np.diff(prof, axis=1)                             # at offs + 0.25
    g *= np.sign(np.median(g.sum(1))) or 1.0              # the same sense all the way round
    i = np.argmax(g, axis=1)
    rows = np.arange(n)
    peak = g[rows, i]
    ok = (i > 0) & (i < g.shape[1] - 1) & (peak > 0.35 * np.median(peak))
    i = np.clip(i, 1, g.shape[1] - 2)
    g0, g1, g2 = g[rows, i - 1], g[rows, i], g[rows, i + 1]
    den = g0 - 2 * g1 + g2
    frac = np.where(np.abs(den) > 1e-9, 0.5 * (g0 - g2) / np.where(den == 0, 1, den), 0.0)
    pos = offs[i] + 0.25 + np.clip(frac, -1, 1) * 0.5
    return (p + q * pos[:, None])[ok]


def find_rim(frame, expect=None, min_area=400):
    """The puck's edge in a photo: (k, 2) pixel points round it, or None.
    It may be the rim of the top alone (a top lighter or darker than the
    puck's side) or the outline of the whole puck (the same finish all
    over, standing on something of another shade): solve() works out
    which. With several round things in view the one nearest `expect`
    (x, y pixels) is taken, else the largest."""
    gray = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    cands = _candidates(gray, min_area)
    if not cands:
        return None
    if expect is not None:
        c = min(cands, key=lambda c: np.hypot(c[1][0][0] - expect[0], c[1][0][1] - expect[1]))
    else:
        c = max(cands, key=lambda c: c[0])
    g32 = cv2.GaussianBlur(gray, (0, 0), 1.0).astype(np.float32)
    pts = _on_edge(g32, c[2])
    return pts if len(pts) >= 60 else None


def draw_rim(frame, pts):
    out = frame.copy() if frame.ndim == 3 else cv2.cvtColor(frame, cv2.COLOR_GRAY2BGR)
    for x, y in pts:
        cv2.circle(out, (int(round(x)), int(round(y))), 1, (0, 255, 0), -1)
    return out


# ---------------------------------------------------------------- the solve

def _kabsch(A, B):
    """R minimising |R A_i - B_i| (rows are vectors)."""
    U, _, Vt = np.linalg.svd(B.T @ A)
    return U @ np.diag([1, 1, np.sign(np.linalg.det(U @ Vt))]) @ Vt


def _residuals(p, rays, m, tall):
    """mm: by how much each line of sight misses grazing the puck.
    p = rotation (3), centre of the puck's top - camera centre (3), radius.
    tall = 0 for a point on the rim of the top: the line should cross the
    top's level one radius from the centre. tall = the puck's thickness for
    a point on the outline of the whole puck: the line should come within
    exactly one radius of the puck's axis somewhere between its top and its
    bottom (far side: at the top; near side: at the bottom; flanks: on the
    wall)."""
    R = cv2.Rodrigues(p[:3].reshape(3, 1))[0]
    rm = rays @ R                                         # R^T . ray, machine frame
    v = m - p[3:6]                                        # camera centre - centre of the top
    rz = np.where(np.abs(rm[:, 2]) < 1e-9, 1e-9, rm[:, 2])
    h2 = np.maximum((rm[:, :2] ** 2).sum(1), 1e-12)
    s = -(v[:, :2] * rm[:, :2]).sum(1) / h2               # nearest the axis, seen from above
    z = np.clip(v[:, 2] + s * rz, -tall, 0.0)             # ... kept within the puck's height
    s = (z - v[:, 2]) / rz
    return np.hypot(v[:, 0] + s * rm[:, 0], v[:, 1] + s * rm[:, 1]) - p[6]


def _jac(fun, p):
    steps = np.array([1e-6] * 3 + [1e-4] * 4)
    J = np.empty((len(fun(p)), len(p)))
    for k in range(len(p)):
        d = np.zeros(len(p))
        d[k] = steps[k]
        J[:, k] = (fun(p + d) - fun(p - d)) / (2 * steps[k])
    return J


def _fit(fun, p, iters=60):
    """Levenberg-Marquardt (no scipy on the Pi)."""
    r = fun(p)
    cost, lam = float(r @ r), 1e-3
    for _ in range(iters):
        J = _jac(fun, p)
        A, g = J.T @ J, J.T @ r
        while True:
            try:
                dp = np.linalg.solve(A + lam * np.diag(np.diag(A) + 1e-12), -g)
            except np.linalg.LinAlgError:
                dp = None
            if dp is not None:
                r2 = fun(p + dp)
                c2 = float(r2 @ r2)
                if np.isfinite(c2) and c2 < cost:
                    break
            lam *= 4.0
            if lam > 1e9:
                return p, r
        gain = cost - c2
        p, r, cost, lam = p + dp, r2, c2, lam / 3.0
        if gain < 1e-12 * max(cost, 1e-12) or np.abs(dp).max() < 1e-10:
            break
    return p, r


def solve(views, K, D, diameter_mm, puck_mm=None, thickness_mm=None, edge="auto"):
    """views: [(machine position [x, y, z] mm, edge points (k, 2) pixels)].
    edge: what find_rim's points are - "top" (the rim of the top), "puck"
    (the outline of the whole puck; needs thickness_mm) or "auto" (both
    tried, the better fit kept, photo by photo).
    -> dict: R_machine_to_camera, puck_minus_camera_mm (d = P - t, P the
    centre of the top), the fit (rms and worst view, mm at the puck), how
    well the angles and d are pinned down (one standard deviation), and,
    when the puck's place is given (same coordinates as the positions,
    mm), camera_offset_mm (t)."""
    K, D = np.asarray(K, float), np.asarray(D, float)
    radius = diameter_mm / 2.0
    if edge == "puck" and not thickness_mm:
        raise RuntimeError("the puck's thickness is needed to use its outline")
    if not thickness_mm:
        edge = "top"
    if len(views) < MIN_VIEWS:
        raise RuntimeError("the puck's edge was found in only %d photos (%d needed)"
                           % (len(views), MIN_VIEWS))
    M = np.array([v[0] for v in views], float)
    sv = np.linalg.svd(M - M.mean(0), compute_uv=False) / math.sqrt(len(M))
    if sv[1] < MIN_SPREAD_MM:
        raise RuntimeError("the photos were taken along one line: the head must move in "
                           "two directions for the camera's angle to show")

    rays, mm_, owner, first = [], [], [], []
    for i, (m, pts) in enumerate(views):
        xn = cv2.undistortPoints(np.asarray(pts, np.float64).reshape(-1, 1, 2), K, D).reshape(-1, 2)
        rays.append(np.c_[xn, np.ones(len(xn))])
        mm_.append(np.repeat(np.asarray(m, float)[None], len(xn), 0))
        owner.append(np.full(len(xn), i))
        # rough place of the puck in this view: direction of the rim's middle,
        # distance from how big the rim looks
        (ex, ey), (ew, eh), _ = cv2.fitEllipse((xn * 1000).astype(np.float32))
        depth = radius / (max(ew, eh) / 2000.0)
        b = np.array([ex / 1000.0, ey / 1000.0, 1.0])
        first.append(depth * b / np.linalg.norm(b))
    rays, mm_, owner, first = np.vstack(rays), np.vstack(mm_), np.concatenate(owner), np.array(first)

    # X_cam_i = R (d - m_i): the puck's moves in the camera are the machine's, reversed
    R0 = _kabsch(-(M - M.mean(0)), first - first.mean(0))
    d0 = (M + first @ R0).mean(0)
    p0 = np.r_[cv2.Rodrigues(R0)[0].ravel(), d0, radius]

    def run(whole):
        """Fit with the photos in `whole` read as the puck's outline, the
        rest as the top's rim; drop strays and fit again."""
        tall = np.where(np.asarray(whole)[owner], float(thickness_mm or 0.0), 0.0)
        q, keep = p0.copy(), np.ones(len(rays), bool)
        for _ in range(3):
            fun = lambda x: _residuals(x, rays[keep], mm_[keep], tall[keep])   # noqa: E731
            q, r = _fit(fun, q)
            allr = _residuals(q, rays, mm_, tall)
            lim = max(4.5 * 1.4826 * float(np.median(np.abs(r - np.median(r)))), 0.02)
            new = np.abs(allr) <= lim
            if new.sum() < 0.5 * len(new) or (new == keep).all():
                break
            keep = new
        r = _residuals(q, rays[keep], mm_[keep], tall[keep])
        return q, keep, tall, float(np.sqrt(np.mean(r ** 2)))

    n = len(views)
    if edge == "auto":
        tries = [run([False] * n) + ([False] * n,), run([True] * n) + ([True] * n,)]
        p, keep, tall, rms, whole = min(tries, key=lambda t: t[3])
        # a photo that reads better the other way (the top's rim showed in
        # some, only the outline in others)
        swap = list(whole)
        for i in range(n):
            k = owner == i
            a = np.sqrt(np.mean(_residuals(p, rays[k], mm_[k], tall[k]) ** 2))
            b = np.sqrt(np.mean(_residuals(p, rays[k], mm_[k],
                                           np.full(k.sum(), 0.0 if whole[i] else thickness_mm)) ** 2))
            if b < 0.5 * a:
                swap[i] = not whole[i]
        if swap != list(whole):
            t2 = run(swap)
            if t2[3] < rms:
                p, keep, tall, rms = t2
                whole = swap
    else:
        whole = [edge == "puck"] * n
        p, keep, tall, rms = run(whole)
    fun = lambda x: _residuals(x, rays[keep], mm_[keep], tall[keep])   # noqa: E731
    r = fun(p)
    J = _jac(fun, p)
    try:
        cov = np.linalg.inv(J.T @ J) * (r @ r) / max(1, len(r) - 7)
        sd = np.sqrt(np.diag(cov))
    except np.linalg.LinAlgError:
        sd = np.full(7, np.nan)
    per_view = [float(np.sqrt(np.mean(r[owner[keep] == i] ** 2))) if (owner[keep] == i).any()
                else None for i in range(len(views))]
    R = cv2.Rodrigues(p[:3].reshape(3, 1))[0]
    if abs(2 * p[6] - diameter_mm) > DIAMETER_TOL * diameter_mm:
        raise RuntimeError("the puck looks %.1f mm across, not %.1f: is this the puck in "
                           "puck.json, and has the machine's travel been checked with a tape?"
                           % (2 * p[6], diameter_mm))
    out = {"R_machine_to_camera": R.tolist(),
           "puck_minus_camera_mm": p[3:6].tolist(),
           "rim_rms_mm": rms,
           "rim_worst_view_mm": float(max(v for v in per_view if v is not None)),
           "rim_by_view_mm": per_view,
           "angle_sd_deg": float(np.degrees(sd[:3].max())),
           "position_sd_mm": float(sd[3:6].max()),
           "n_views": len(views), "n_points": int(keep.sum()),
           "points_dropped": int((~keep).sum()),
           "diameter_mm": float(diameter_mm), "diameter_seen_mm": float(2 * p[6]),
           "edge_used": "puck" if all(whole) else "top" if not any(whole) else "mixed",
           "grade": "good" if rms <= GOOD_MM else "ok" if rms <= OK_MM else "poor"}
    if puck_mm is not None:
        out["camera_offset_mm"] = (np.asarray(puck_mm, float) - p[3:6]).tolist()
    return out


def compare(old, new):
    """How far the camera's seat has moved between two results (mount.json
    or solve): degrees, and mm where both have a camera_offset_mm."""
    Ra, Rb = np.array(old["R_machine_to_camera"]), np.array(new["R_machine_to_camera"])
    ang = math.degrees(math.acos(max(-1.0, min(1.0, (np.trace(Ra.T @ Rb) - 1) / 2))))
    out = {"turned_deg": float(ang), "shifted_mm": None}
    if old.get("camera_offset_mm") is not None and new.get("camera_offset_mm") is not None:
        out["shifted_mm"] = float(np.linalg.norm(
            np.array(new["camera_offset_mm"]) - np.array(old["camera_offset_mm"])))
    return out


# --------------------------------------------------------------- the machine

def work_offset(fabmo):
    """[x, y, z] the dashboard's position must have added to give a position
    from the table's base (inches): the puck's place is kept that way, so
    zeroing the tool somewhere else does not move it."""
    drv = fabmo._get("/config")["data"]["config"].get("driver", {})
    return [float(drv.get("g55" + a, 0) or 0) for a in "xyz"]


def grid_positions(origin, grid=None):
    g = dict(GRID, **(grid or {}))
    n, step = int(g["n"]), float(g["step"])
    ups = [float(z) for z in g["z_up"]]
    if any(z <= 0 for z in ups):
        raise RuntimeError("the higher photos must be ABOVE the starting height")
    k = [(i - (n - 1) / 2.0) * step for i in range(n)]
    out = []
    for iy, dy in enumerate(k):
        for dx in (k if iy % 2 == 0 else k[::-1]):        # serpentine
            out.append((origin["x"] + dx, origin["y"] + dy, origin["z"]))
    e = k[0], k[-1]
    for zu in ups:
        for dx, dy in ((0, 0), (e[0], e[0]), (e[1], e[0]), (e[1], e[1]), (e[0], e[1])):
            out.append((origin["x"] + dx, origin["y"] + dy, origin["z"] + zu))
    return out


def capture(fabmo, grab, check_abort=lambda: None, note=print, progress=lambda a, b: None,
            grid=None, outdir=CAP_DIR):
    """Photos of the puck from the grid, head returned to where it was put
    (XY first, at the height it is at, then down) whatever happens. The
    puck must be in view before anything moves. Never goes below the start."""
    frame = grab()
    if find_rim(frame) is None:
        raise RuntimeError("the puck's top must be in view before starting - nothing was moved")
    origin = fabmo.pose()
    if abs(origin.get("b") or 0.0) > 0.1:
        raise RuntimeError("turn the head to heading 0 first (B is at %.1f)" % origin["b"])
    stops = grid_positions(origin, grid)
    fabmo.check_envelope([(x, y) for x, y, _ in stops])
    fabmo.check_axis("z", sorted(set(z for _, _, z in stops)))
    if os.path.isdir(outdir):
        shutil.rmtree(outdir)                             # only ever this step's own photos
    os.makedirs(outdir)
    shots = []
    progress(0, len(stops))
    try:
        for n, (x, y, z) in enumerate(stops):
            check_abort()
            note("Photo %d of %d" % (n + 1, len(stops)))
            if abs(z - fabmo.pose()["z"]) > 1e-4:
                fabmo.goto(z=z)
            fabmo.goto(x=x, y=y)
            time.sleep(0.4)                               # vibration settle
            pose = fabmo.pose()                           # the position actually reached
            frame = grab()
            fname = "img_%03d.jpg" % n
            cv2.imwrite(os.path.join(outdir, fname), frame, [cv2.IMWRITE_JPEG_QUALITY, 97])
            shots.append({"file": fname, "pose": pose})
            progress(n + 1, len(stops))
    finally:
        note("Returning to the start")
        fabmo.goto(x=origin["x"], y=origin["y"])
        fabmo.goto(z=origin["z"])
        with open(os.path.join(outdir, "manifest.json"), "w") as fh:
            json.dump({"units": "inches", "origin": origin,
                       "work_offset": work_offset(fabmo), "shots": shots}, fh, indent=2)
    return outdir


def solve_capture(capdir=CAP_DIR, note=print):
    """solve() on a folder capture() made, with the puck's place from
    puck.json when there is one (else no camera_offset_mm)."""
    with open(os.path.join(capdir, "manifest.json")) as fh:
        man = json.load(fh)
    with open(os.path.join(HERE, "camera.json")) as fh:
        cam = json.load(fh)
    place = _read(PLACE)
    diameter = (place or {}).get("diameter_mm")
    if not diameter:
        raise RuntimeError("the puck's diameter is not known: run 'puck.py place' first")
    views, last = [], None
    for shot in man["shots"]:
        img = cv2.imread(os.path.join(capdir, shot["file"]))
        if img is None:
            continue
        if [img.shape[1], img.shape[0]] != list(cam["image_size"]):
            raise RuntimeError("the photos are %dx%d but the lens was calibrated at %dx%d"
                               % (img.shape[1], img.shape[0], *cam["image_size"]))
        pts = find_rim(img, expect=last)
        if pts is None:
            note("no puck found in %s" % shot["file"])
            continue
        last = pts.mean(0)
        p = shot["pose"]
        views.append(([p[a] * IN_TO_MM for a in "xyz"], pts))
    puck_mm = None
    if place and place.get("centre_base_in"):
        off = man.get("work_offset") or [0.0, 0.0, 0.0]
        puck_mm = [(c - o) * IN_TO_MM for c, o in zip(place["centre_base_in"], off)]
    res = solve(views, cam["camera_matrix"], cam["dist_coeffs"], diameter, puck_mm,
                thickness_mm=place.get("thickness_mm"))
    res["n_shots"] = len(man["shots"])
    return res


# ------------------------------------------------------------------- files

def _read(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (IOError, ValueError):
        return None


def remember(res, written):
    """Add a result to mount_history.json (the last 200 are kept)."""
    hist = _read(HISTORY) or []
    hist.append(dict({k: res.get(k) for k in (
        "R_machine_to_camera", "camera_offset_mm", "rim_rms_mm", "angle_sd_deg",
        "position_sd_mm", "n_views", "grade")}, when=time.strftime("%Y-%m-%d %H:%M:%S"),
        written=bool(written)))
    with open(HISTORY, "w") as fh:
        json.dump(hist[-200:], fh, indent=1)


def write_mount(res):
    """Replace mount.json's orientation and camera offset (old file kept in
    calib_backups/). Everything else in mount.json is left as it was."""
    import calibrate
    mount = _read(os.path.join(HERE, "mount.json")) or {}
    calibrate._backup("mount.json")
    mount.update(R_machine_to_camera=res["R_machine_to_camera"], refined_with="puck.py",
                 puck_rim_rms_mm=res["rim_rms_mm"], puck_when=time.strftime("%Y-%m-%d %H:%M:%S"))
    if res.get("camera_offset_mm") is not None:
        mount["camera_offset_mm"] = res["camera_offset_mm"]
    with open(os.path.join(HERE, "mount.json"), "w") as fh:
        json.dump(mount, fh, indent=2)


def report(res, log=print):
    log("rim fit %.3f mm rms over %d photos (%s; worst photo %.3f mm, %d stray points dropped)"
        % (res["rim_rms_mm"], res["n_views"], res["grade"], res["rim_worst_view_mm"],
           res["points_dropped"]))
    log("the puck looks %.2f mm across (%.2f given); edge read as %s" % (
        res["diameter_seen_mm"], res["diameter_mm"],
        {"top": "the rim of its top", "puck": "the outline of the whole puck",
         "mixed": "the top's rim in some photos, the whole puck's outline in others"}[res["edge_used"]]))
    log("pinned down to about %.3f deg and %.3f mm" % (res["angle_sd_deg"], res["position_sd_mm"]))
    if res.get("camera_offset_mm") is not None:
        log("camera centre from the spindle: X %.2f  Y %.2f  Z %.2f mm" % tuple(res["camera_offset_mm"]))
    else:
        log("no puck.json centre: the camera's angle is found, its distance from the spindle is not")
    old = _read(os.path.join(HERE, "mount.json"))
    if old:
        c = compare(old, res)
        log("against the mount.json in use: turned %.2f deg%s" % (
            c["turned_deg"], "" if c["shifted_mm"] is None else ", shifted %.2f mm" % c["shifted_mm"]))


def _finish(res, write):
    report(res)
    if write and res["grade"] == "poor":
        print("NOT written: the rim fit is poor")
        write = False
    if write:
        write_mount(res)
        print("wrote mount.json")
    remember(res, write)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("place", help="the puck's centre from dowel touches")
    p.add_argument("--touch", action="append", default=[], help="x,y with the dowel touching the side")
    p.add_argument("--top", type=float, help="z with the dowel touching the top")
    p.add_argument("--at", help="x,y,z of the top's centre, when it is already known")
    p.add_argument("--diameter", type=float, help="of the puck, mm")
    p.add_argument("--thickness", type=float, help="of the puck, mm (for a puck the same finish all over)")
    p = sub.add_parser("probe", help="find the puck with a dowel (the machine moves)")
    p.add_argument("--dowel", type=float, default=0.25, help="diameter of the dowel, inches")
    p.add_argument("--input", type=int, default=PROBE["input"], help="input the puck is wired to")
    p = sub.add_parser("find", help="photo grid + solve (the machine moves)")
    p.add_argument("--write", action="store_true")
    p = sub.add_parser("solve", help="solve again from kept photos")
    p.add_argument("dir", nargs="?", default=CAP_DIR)
    p.add_argument("--write", action="store_true")
    a = ap.parse_args()

    if a.cmd == "place":
        import fabmo_client as fabmo
        place = _read(PLACE) or {}
        if a.diameter:
            place["diameter_mm"] = a.diameter
        if a.thickness:
            place["thickness_mm"] = a.thickness
        if a.at:
            c, extra = [float(v) for v in a.at.split(",")], {}
        elif a.touch:
            if a.top is None:
                raise SystemExit("--top is needed with --touch")
            c, r, miss = centre_from_touches([[float(v) for v in t.split(",")] for t in a.touch], a.top)
            extra = {"touch_circle_in": r, "touch_miss_in": miss}
            print("touches fit a circle of radius %.4f, worst miss %.4f" % (r, miss))
        else:
            c = None
        if c is not None:
            off = work_offset(fabmo)
            place.update(centre_base_in=[v + o for v, o in zip(c, off)],
                         when=time.strftime("%Y-%m-%d %H:%M:%S"), **extra)
        with open(PLACE, "w") as fh:
            json.dump(place, fh, indent=2)
        print(json.dumps(place, indent=1))
        return

    if a.cmd == "probe":
        import fabmo_client as fabmo
        place = _read(PLACE) or {}
        if not place.get("diameter_mm") or not place.get("thickness_mm"):
            raise SystemExit("give the puck's size first: puck.py place --diameter .. --thickness ..")
        c, r, miss = probe(fabmo, place["diameter_mm"], place["thickness_mm"], a.dowel,
                           settings={"input": a.input})
        off = work_offset(fabmo)
        place.update(centre_base_in=[v + o for v, o in zip(c, off)], touch_circle_in=r,
                     touch_miss_in=miss, when=time.strftime("%Y-%m-%d %H:%M:%S"))
        with open(PLACE, "w") as fh:
            json.dump(place, fh, indent=2)
        print("puck centre X %.4f  Y %.4f  top Z %.4f (worst touch %.4f off the circle)"
              % (c[0], c[1], c[2], miss))
        return

    if a.cmd == "find":
        import camera
        import fabmo_client as fabmo
        if fabmo.status()["state"] != "idle":
            raise SystemExit("machine must be idle")
        cap = camera.open_camera()
        try:
            capture(fabmo, lambda: camera.grab(cap, flush=8))
        finally:
            cap.release()
        _finish(solve_capture(CAP_DIR), a.write)
    else:
        _finish(solve_capture(a.dir), a.write)


if __name__ == "__main__":
    main()
