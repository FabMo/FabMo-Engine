"""Rotary scan (first experiment, 2026-12-28): the part turns on the indexer
(B axis, 1 unit = 1 degree at the chuck) under a parked head, laser on, and
every camera frame is one profile ALONG the part. One turn gives the whole
way round over the length of the laser line.

The indexer on the PRS lies along Y and the laser line along X at head
heading 0, so the head is turned a quarter turn (setting pan_heading_deg
+90 or -90) to lay the line along the part.

Two steps, both from the command line (nothing in the app or the daemon):

  python3 rotary.py bar <name> --diameter 25.4
      A straight round bar in the chuck. The head sweeps X across it at
      B 0, 90 and 180: a cylinder is fitted to each, the middle of the
      B 0 and B 180 fits is the indexer's axis (the bar's run-out cancels),
      and the B 90 fit says which way +B turns. -> rotary.json

  python3 rotary.py scan <name> [--degrees 370] [--speed 6]
      Head parked where it is, one turn of B at constant speed.
      -> captures/rotary/<name>/: cloud.ply (part frame, mm), radius.npy
      (radius over angle and length), radius.png, model.stl, scan.json

  python3 rotary.py process <name>      the second half of scan, again

Frame of the results: origin on the indexer's axis, Y along it, the part
as it stands at B 0 (so scans made without re-chucking lie on each other).

Angles are timed like positions in continuous.py: a straight line through
(arrival time, B) of the status reports during the constant-speed move.
The scan starts from the B the machine reports and leaves B one turn on;
it never unwinds.
"""

import json
import math
import os
import struct
import threading
import time

import cv2
import numpy as np

import continuous

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "captures", "rotary")
CAL = os.path.join(HERE, "rotary.json")
IN_TO_MM = 25.4
RUN_DEG = 5.0            # degrees before / after the scan range (reach constant speed)
POSITION_DPS = 30.0      # B speed between scans (never a rapid: 321 deg/s on this unit)
MAX_DPS = 30.0
ANG_STEP_DEG = 0.5       # radius map cell round the part
LEN_STEP_MM = 0.5        # and along it


def rot(axis, ang):
    """Right-handed turn by ang (rad) about axis."""
    a = np.asarray(axis, float)
    return cv2.Rodrigues((a / np.linalg.norm(a) * ang).reshape(3, 1))[0]


# ------------------------------------------------------------------ capture
class _BLog(threading.Thread):
    def __init__(self, fabmo, out_key, period=0.02):
        threading.Thread.__init__(self, daemon=True)
        self.fabmo, self.out_key, self.period = fabmo, out_key, period
        self.stop = threading.Event()
        self.rows = []                 # (t arrival monotonic, B, laser output)
        self.last = None

    def run(self):
        while not self.stop.is_set():
            try:
                s = self.fabmo.status()
                self.last = s
                self.rows.append((time.monotonic(), s["posb"], s.get(self.out_key)))
            except Exception:
                pass
            time.sleep(self.period)


def _quit(fabmo, laser_out):
    try:
        for _ in range(3):
            if fabmo.status()["state"] == "idle":
                break
            fabmo.quit()
            try:
                fabmo.wait_idle(timeout=5.0)
                break
            except RuntimeError:
                pass
    finally:
        fabmo.set_output(laser_out, 0)


def turn_to(fabmo, b):
    """B to an angle at POSITION_DPS, verified."""
    s = fabmo.run_gcode("G90 G1 F%.1f B%.4f" % (POSITION_DPS * 60.0, b))
    if abs(s["posb"] - b) > 0.05:
        raise RuntimeError("B is at %.3f, not %.3f" % (s["posb"], b))


def capture(fabmo, cap, outdir, degrees, speed_dps, laser_out, latency_ms=0.0, log=print,
            photo=False, abort=None):
    """One constant-speed turn of B with the laser on, every frame kept.
    -> manifest (also written). The laser is switched off and the job
    stopped on any error or Ctrl-C.
    photo: the same turn with the laser off (colour for the scan's points);
    frames are then kept by where B is, not by the laser output."""
    if not 0 < speed_dps <= MAX_DPS:
        raise ValueError("speed must be 0..%g deg/s" % MAX_DPS)
    if not 10 <= degrees <= 1080:
        raise ValueError("degrees must be 10..1080")
    s0 = fabmo.status()
    if s0["state"] != "idle":
        raise RuntimeError("machine is %s (must be idle)" % s0["state"])
    if s0.get("posb") is None:
        raise RuntimeError("the machine reports no B axis")
    os.makedirs(outdir, exist_ok=True)
    out = "out%d" % laser_out
    b0 = float(s0["posb"])
    b1 = b0 + degrees
    prog = "\n".join([
        "G90", "M100 ({%s:0})" % out,
        "G1 F%.1f B%.4f" % (POSITION_DPS * 60.0, b0 - RUN_DEG),
        "G4 P0.8" if photo else "M100 ({%s:1})" % out, "G4 P0.8",
        "G1 F%.2f B%.4f" % (speed_dps * 60.0, b1 + RUN_DEG),
        "M100 ({%s:0})" % out]) + "\n"
    dur = (degrees + 2 * RUN_DEG) / speed_dps + 3.0
    import fabmo_client
    pose = fabmo_client.pose()
    man = {"kind": "rotary", "units": "inches", "origin": pose, "b_start": b0, "degrees": degrees,
           "speed_dps": speed_dps, "laser_output": laser_out, "latency_ms": latency_ms,
           "created": time.strftime("%Y-%m-%d %H:%M:%S"), "complete": False, "shots": [],
           "photo": bool(photo), "window": [None, None]}
    log("rotary: head at %s; B %.2f -> %.2f at %.1f deg/s (~%.0f s)" % (pose, b0, b1, speed_dps, dur))
    st = _BLog(fabmo, out)
    fr = continuous._FrameLog(cap, outdir)
    st.start()
    fr.start()
    t0 = time.time()
    started = False
    phase = 0
    try:
        time.sleep(0.5)
        fabmo.start_gcode(prog)
        started = True
        while True:
            if abort is not None and abort.is_set():
                import sweep
                raise sweep.Aborted()                # the finally below stops the turn
            if fr.error is not None:
                raise fr.error
            s = st.last
            if s is not None and photo:
                p = s["posb"]
                if phase == 0 and abs(p - (b0 - RUN_DEG)) < 0.05:
                    phase = 1                        # at the start, dwelling
                elif phase == 1 and p > b0 - RUN_DEG + 0.3:
                    man["window"][0] = time.monotonic()
                    fr.record.set()
                    phase = 2
                elif phase == 2 and p >= b1 + RUN_DEG - 0.3:
                    man["window"][1] = time.monotonic()
                    break
                if s["state"] in ("idle", "stopped", "dead") and time.time() - t0 > 3:
                    if phase == 2:
                        man["window"][1] = time.monotonic()
                        break
                    raise RuntimeError("job ended before the turn (%s)" % s["state"])
            elif s is not None:
                on = s.get(out) == 1
                if on and not fr.record.is_set():
                    fr.record.set()
                if fr.record.is_set() and not on and time.time() - t0 > 2:
                    break
                if s["state"] in ("idle", "stopped", "dead") and time.time() - t0 > 2:
                    if fr.record.is_set():
                        break
                    raise RuntimeError("job ended before the turn (%s)" % s["state"])
            if time.time() - t0 > dur + 60:
                raise RuntimeError("the turn took too long")
            time.sleep(0.03)
        fr.record.clear()
        fabmo.wait_idle(timeout=60.0)
        man["complete"] = True
    finally:
        fr.record.clear()
        fr.stop.set()
        st.stop.set()
        fr.join(timeout=2)
        st.join(timeout=2)
        try:
            if started and not man["complete"]:
                _quit(fabmo, laser_out)
        finally:
            man["status_log"] = [list(r) for r in st.rows]
            man["frames"] = [list(f) for f in fr.frames]
            man["bad_frames"] = fr.bad
            man["duration_s"] = round(time.time() - t0, 1)
            _assign(man, log)
            with open(os.path.join(outdir, "manifest.json"), "w") as fh:
                json.dump(man, fh)
    log("rotary: %d frames recorded, %d in the turn, %d damaged; %.0f s"
        % (len(man["frames"]), len(man["shots"]), fr.bad, man["duration_s"]))
    return man


def _assign(man, log=print):
    """B at every frame from the straight-line fit of the status reports."""
    man["fit"] = None
    b0, b1 = man["b_start"], man["b_start"] + man["degrees"]
    w = man.get("window") or [None, None]
    rows = [r for r in man["status_log"] if r[2] == 1]
    if man.get("photo"):
        rows = [r for r in man["status_log"] if w[0] is not None and w[0] <= r[0] <= (w[1] or 1e18)]
    fit = continuous._fit_rows(rows, 1,
                               b0 - RUN_DEG * 0.5, b1 + RUN_DEG * 0.5)
    if isinstance(fit, str):
        log("rotary: " + fit)
        return
    v, c, rms, n = fit
    man["fit"] = {"speed_dps": v, "rms_deg": rms, "n": n}
    log("rotary: fitted %.4f deg/s (commanded %.2f), residual %.3f deg rms over %d reports"
        % (v, man["speed_dps"], rms, n))
    lat = man["latency_ms"] / 1000.0
    for ts, f in man["frames"]:
        b = v * (ts + lat) + c
        if b0 <= b <= b1:
            man["shots"].append({"b": float(b), "img_on": f, "t": ts})


# ------------------------------------------------------------ triangulation
def head_transform(heading):
    """(M, c) as sweep.head_turn, (None, 0) for a head at heading 0."""
    import sweep
    if abs(heading) < 0.01:
        return None, np.zeros(3)
    return sweep.head_turn(heading)


def triangulate(items, heading, colour, workers=4, progress=None, pix=False):
    """items: [(image path, pose dict in inches)] -> list of (N, 4) float32
    [x, y, z, signal], mm, work coordinates, one per item. pix: (N, 6),
    with each point's image row and column."""
    from multiprocessing import Pool
    M, c = head_transform(heading)
    jobs = []
    for i, (path, pose) in enumerate(items):
        dp = np.array([pose[a] for a in "xyz"], float) * IN_TO_MM + c
        jobs.append((i, path, M, dp, None))
    out = [None] * len(jobs)
    with Pool(workers) as pool:
        band = continuous._stripe_band(jobs, pool, colour=colour)
        full = [j[:4] + (band, colour, None, pix) for j in jobs]
        for n, res in enumerate(pool.imap_unordered(continuous._tri, full, chunksize=4)):
            out[res[0]] = res[1].astype(np.float32)
            if progress and n % 200 == 0:
                progress(n, len(jobs))
    return out


# ----------------------------------------------------------------- the axis
def _axis_dist(p, P):
    """Distance of points P from the line x = x0 + ax (y - ym), z = z0 + az (y - ym);
    p = (x0, z0, ax, az, ym)."""
    x0, z0, ax, az, ym = p
    u = np.array([ax, 1.0, az])
    u /= np.linalg.norm(u)
    d = P[:, :3] - np.array([x0, ym, z0])
    perp = d - np.outer(d @ u, u)
    return np.linalg.norm(perp, axis=1)


def fit_cylinder(P, radius_guess, fix_radius=False, iters=25):
    """Cylinder lying roughly along Y through the highest points of P (mm).
    -> dict(point [x, y, z], dir, radius, rms, n). The points used are those
    within 0.6 radius of the top, then those within 3 sigma of the fit."""
    P = np.asarray(P, float)[:, :3]
    top = np.percentile(P[:, 2], 99.5)
    Q = P[P[:, 2] > top - 0.6 * radius_guess]
    if len(Q) < 200:
        raise RuntimeError("too few points on the bar (%d)" % len(Q))
    ym = float(np.median(Q[:, 1]))
    hi = Q[Q[:, 2] > top - 0.05 * radius_guess]
    p = np.array([np.median(hi[:, 0]), top - radius_guess, 0.0, 0.0])
    R = float(radius_guess)
    keep = np.ones(len(Q), bool)
    for it in range(iters):
        S = Q[keep]

        def res(v):
            return _axis_dist(np.r_[v[:4], ym], S) - (R if fix_radius else v[4])
        v = np.r_[p, R]
        r0 = res(v)
        n = 4 if fix_radius else 5
        J = np.zeros((len(S), n))
        for k in range(n):
            dv = v.copy()
            h = 1e-4 if k in (2, 3) else 1e-3
            dv[k] += h
            J[:, k] = (res(dv) - r0) / h
        step, *_ = np.linalg.lstsq(J, -r0, rcond=None)
        p = p + step[:4]
        if not fix_radius:
            R = R + step[4]
        if it >= 3 and it % 3 == 0:                  # tighten the selection
            d = _axis_dist(np.r_[p, ym], Q) - R
            sig = max(0.15, 1.4826 * np.median(np.abs(d[keep] - np.median(d[keep]))))
            keep = np.abs(d) < 3.0 * sig
            if keep.sum() < 200:
                raise RuntimeError("the cylinder fit lost its points")
        if np.abs(step).max() < 1e-6:
            break
    d = _axis_dist(np.r_[p, ym], Q[keep]) - R
    u = np.array([p[2], 1.0, p[3]])
    u /= np.linalg.norm(u)
    return {"point": [float(p[0]), ym, float(p[1])], "dir": u.tolist(), "radius": float(R),
            "rms": float(d.std()), "n": int(keep.sum()),
            "y_range": [float(Q[keep][:, 1].min()), float(Q[keep][:, 1].max())]}


def axis_from_fits(fits):
    """fits: {B angle (0, 180, optionally 90): fit_cylinder result} ->
    axis dict: the indexer's axis is midway between the bar at B and at
    B + 180; the bar at B 90 says which way +B turns (if the bar runs out
    enough to tell)."""
    a, b = fits[0], fits[180]
    ym = a["point"][1]

    def at(f, y):                                    # the bar's centre at height y along Y
        u = np.array(f["dir"])
        return np.array(f["point"]) + u * ((y - f["point"][1]) / u[1])
    pa, pb = at(a, ym), at(b, ym)
    C = 0.5 * (pa + pb)
    u = np.array(a["dir"]) + np.array(b["dir"])
    u /= np.linalg.norm(u)
    e0 = pa - C
    run = float(np.linalg.norm(e0))
    sign, margin = None, None
    if 90 in fits:
        e90 = at(fits[90], ym) - C
        errs = {s: float(np.linalg.norm(rot(u, math.radians(90.0 * s)) @ e0 - e90)) for s in (1, -1)}
        margin = abs(errs[1] - errs[-1])
        if run > 0.1 and margin > 0.1:
            sign = 1 if errs[1] < errs[-1] else -1
    return {"point_mm": C.tolist(), "dir": u.tolist(), "bar_runout_mm": run,
            "tilt_between_fits_deg": float(np.degrees(np.arccos(
                min(1.0, abs(float(np.dot(a["dir"], b["dir"]))))))),
            "sign": sign, "sign_margin_mm": margin,
            "bar_radius_mm": [fits[k]["radius"] for k in sorted(fits)],
            "fit_rms_mm": [fits[k]["rms"] for k in sorted(fits)]}


def _g55(fabmo):
    drv = fabmo.config().get("driver", {})
    return {a: float(drv.get("g55" + a, 0) or 0) for a in "xyz"}


def load_axis(fabmo=None, log=print):
    """rotary.json, moved to today's work zero if the zero has changed."""
    with open(CAL) as fh:
        ax = json.load(fh)
    P = np.array(ax["point_mm"], float)
    if fabmo is not None and ax.get("g55"):
        now = _g55(fabmo)
        d = np.array([(ax["g55"][a] - now[a]) * IN_TO_MM for a in "xyz"])
        if np.abs(d).max() > 0.01:
            log("rotary: work zero moved since the axis was measured (%s mm) - allowed for" %
                np.round(d, 2).tolist())
            P = P + d
    return P, np.array(ax["dir"], float), ax


# --------------------------------------------------------------- processing
def to_part_frame(P, b_deg, A, u, sign):
    """Work-coordinate points seen when the chuck stood b_deg on from the
    reference -> where they are on the part at the reference angle,
    relative to the axis point A."""
    return (P - A) @ rot(u, -math.radians(b_deg) * sign).T


def cylindrical(Q, u):
    """-> (s along the axis, angle deg 0..360, radius), with angle 0 = straight up
    at the reference and increasing right-handed about u."""
    u = np.asarray(u, float) / np.linalg.norm(u)
    up = np.array([0.0, 0.0, 1.0])
    e1 = up - u * (up @ u)
    e1 /= np.linalg.norm(e1)
    e2 = np.cross(u, e1)
    s = Q @ u
    x, y = Q @ e1, Q @ e2
    return s, np.degrees(np.arctan2(y, x)) % 360.0, np.hypot(x, y)


def radius_grid(s, ang, r, turn=None):
    """Median radius per cell -> (grid [angle, length], s0). turn: per point
    0 / 1, to grid only the first (0) or second (1) time round."""
    m = np.ones(len(s), bool) if turn is None else turn
    s0 = math.floor(s.min() / LEN_STEP_MM) * LEN_STEP_MM
    na, ns = int(round(360.0 / ANG_STEP_DEG)), int((s.max() - s0) / LEN_STEP_MM) + 1
    ia = np.minimum((ang[m] / ANG_STEP_DEG).astype(int), na - 1)
    js = ((s[m] - s0) / LEN_STEP_MM).astype(int)
    key = ia * ns + js
    order = np.lexsort((r[m], key))
    key, rr = key[order], r[m][order]
    first = np.r_[0, np.flatnonzero(np.diff(key)) + 1]
    count = np.diff(np.r_[first, len(key)])
    G = np.full(na * ns, np.nan, np.float32)
    G[key[first]] = rr[first + count // 2]
    return G.reshape(na, ns), s0


def write_stl(path, G, s0, u_axis=(0.0, 1.0, 0.0)):
    """The radius grid wrapped back round the axis (Y), open at the ends."""
    na, ns = G.shape
    a = np.radians((np.arange(na) + 0.5) * ANG_STEP_DEG)
    s = s0 + (np.arange(ns) + 0.5) * LEN_STEP_MM
    X = G * np.sin(a)[:, None]            # angle 0 = up (+Z), right-handed about +Y
    Z = G * np.cos(a)[:, None]
    Y = np.broadcast_to(s, G.shape)
    V = np.stack([X, Y, Z], -1)
    ok = np.isfinite(G)
    tris = []
    for i in range(na):
        k = (i + 1) % na
        q = ok[i, :-1] & ok[i, 1:] & ok[k, :-1] & ok[k, 1:]
        j = np.flatnonzero(q)
        if not len(j):
            continue
        a_, b_, c_, d_ = V[i, j], V[i, j + 1], V[k, j], V[k, j + 1]
        tris.append(np.stack([a_, c_, b_], 1))
        tris.append(np.stack([b_, c_, d_], 1))
    T = np.concatenate(tris) if tris else np.zeros((0, 3, 3))
    rec = np.zeros(len(T), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
    rec["v"] = T
    with open(path, "wb") as fh:
        fh.write(b"rotary scan".ljust(80, b" "))
        fh.write(struct.pack("<I", len(T)))
        fh.write(rec.tobytes())
    return len(T)


def process(outdir, sign=None, s_range=None, r_max=None, log=print):
    import sweep
    with open(os.path.join(outdir, "manifest.json")) as fh:
        man = json.load(fh)
    if not man["shots"]:
        raise RuntimeError("no frames with an angle in this scan")
    A, u, cal = load_axis()
    if man.get("g55") and cal.get("g55"):
        A = A + np.array([(cal["g55"][a] - man["g55"][a]) * IN_TO_MM for a in "xyz"])
    sign = sign or cal.get("sign") or 1
    if not cal.get("sign"):
        log("rotary: which way +B turns is not known from the calibration: using %+d "
            "(the other gives the mirror image; --sign)" % sign)
    t = time.time()
    items = [(os.path.join(outdir, s["img_on"]), man["origin"]) for s in man["shots"]]
    parts = triangulate(items, float(man.get("heading", 0.0)), man.get("laser_color") or
                        sweep.laser_colour())
    b0 = man["shots"][0]["b"]
    Qs, turns = [], []
    for sh, P in zip(man["shots"], parts):
        if P is None or not len(P):
            continue
        P = P[P[:, 2] > A[2] - 5.0]                  # not the table under the part
        if not len(P):
            continue
        db = sh["b"] - b0
        # the chuck's own angle, so every scan is in the same part frame (the part as at B 0)
        Q = to_part_frame(P[:, :3].astype(float), sh["b"] % 360.0, A, u, sign)
        Qs.append(np.c_[Q, P[:, 3], np.full(len(Q), db)])
        turns.append(np.full(len(Q), db >= 360.0))
    if not Qs:
        raise RuntimeError("the laser line was not found above the axis in any frame")
    Q = np.concatenate(Qs)
    second = np.concatenate(turns)
    s, ang, r = cylindrical(Q[:, :3], u)
    keep = np.ones(len(Q), bool)
    if s_range:
        keep &= (s >= s_range[0]) & (s <= s_range[1])
    if r_max:
        keep &= r <= r_max
    Q, s, ang, r, second = Q[keep], s[keep], ang[keep], r[keep], second[keep]
    log("rotary: %d points from %d frames in %.0f s" % (len(Q), len(parts), time.time() - t))
    np.save(os.path.join(outdir, "points.npy"), Q.astype(np.float32))
    sweep.write_ply(os.path.join(outdir, "cloud.ply"), Q)
    G, s0 = radius_grid(s, ang, r, ~second)
    stats = {"points": int(len(Q)), "frames": len(parts), "sign": sign, "s0_mm": s0,
             "radius_mm": [float(np.nanmin(G)), float(np.nanmedian(G)), float(np.nanmax(G))],
             "length_mm": [float(s.min()), float(s.max())],
             "covered": float(np.isfinite(G).mean()),
             "deg_per_frame": float(np.median(np.diff([x["b"] for x in man["shots"]]))),
             "fit": man.get("fit")}
    if second.any():                                 # the part of the turn seen twice
        G2, s02 = radius_grid(s, ang, r, second)
        off = int(round((s02 - s0) / LEN_STEP_MM))
        n = min(G.shape[1] - max(off, 0), G2.shape[1] - max(-off, 0))
        d = G2[:, max(-off, 0):max(-off, 0) + n] - G[:, max(off, 0):max(off, 0) + n]
        d = d[np.isfinite(d)]
        if len(d) > 50:
            stats["seam"] = {"cells": int(len(d)), "median_mm": float(np.median(d)),
                             "rms_mm": float(np.sqrt(np.mean(d ** 2)))}
            log("rotary: where the turn overlaps itself the radius differs by %.3f mm rms "
                "(median %+.3f) over %d cells" % (stats["seam"]["rms_mm"],
                                                  stats["seam"]["median_mm"], len(d)))
    np.save(os.path.join(outdir, "radius.npy"), G)
    lo, hi = np.nanpercentile(G, [1, 99])
    img = np.where(np.isfinite(G), 1 + 254 * np.clip((G - lo) / max(hi - lo, 1e-6), 0, 1), 0)
    cv2.imwrite(os.path.join(outdir, "radius.png"), img.astype(np.uint8))
    stats["triangles"] = write_stl(os.path.join(outdir, "model.stl"), G, s0)
    stats["radius_png_range_mm"] = [float(lo), float(hi)]
    with open(os.path.join(outdir, "scan.json"), "w") as fh:
        json.dump(stats, fh, indent=1)
    log("rotary: radius %.2f..%.2f mm (median %.2f), length %.1f mm, %.0f%% of the surface covered"
        % (stats["radius_mm"][0], stats["radius_mm"][2], stats["radius_mm"][1],
           s.max() - s.min(), 100 * stats["covered"]))
    return stats


def merge(outdir, names, log=print):
    """Scans of the same chucking (different head positions) as one model:
    their points are already in the same part frame."""
    import sweep
    _, u, _ = load_axis()
    Q = np.concatenate([np.load(os.path.join(OUT, n, "points.npy")) for n in names])
    os.makedirs(outdir, exist_ok=True)
    s, ang, r = cylindrical(Q[:, :3].astype(float), u)
    # the scans in the order given: a cell takes the first scan that has it
    # (they differ by ~0.1 mm; a median over all of them prints ripples)
    owner = np.concatenate([np.full(len(np.load(os.path.join(OUT, n, "points.npy"), mmap_mode="r")), k)
                            for k, n in enumerate(names)])
    G, s0 = None, math.floor(s.min() / LEN_STEP_MM) * LEN_STEP_MM
    ends = np.array([s.min(), s.max()])
    for k in range(len(names)):
        m = owner == k
        g, _ = radius_grid(np.r_[s[m], ends], np.r_[ang[m], 0.0, 0.0], np.r_[r[m], np.nan, np.nan])
        G = g if G is None else np.where(np.isfinite(G), G, g)
    np.save(os.path.join(outdir, "radius.npy"), G)
    sweep.write_ply(os.path.join(outdir, "cloud.ply"), Q)
    n = write_stl(os.path.join(outdir, "model.stl"), G, s0)
    stats = {"from": list(names), "points": int(len(Q)), "covered": float(np.isfinite(G).mean()),
             "s0_mm": s0, "triangles": n,
             "covered_each": {}}
    for nm in names:
        P = np.load(os.path.join(OUT, nm, "points.npy"))
        s1, a1, r1 = cylindrical(P[:, :3].astype(float), u)
        keep = (s1 >= s.min()) & (s1 <= s.max())
        g1, s01 = radius_grid(np.r_[s1[keep], s.min(), s.max()], np.r_[a1[keep], 0, 0],
                              np.r_[r1[keep], np.nan, np.nan])
        stats["covered_each"][nm] = float(np.isfinite(g1).mean())
    with open(os.path.join(outdir, "scan.json"), "w") as fh:
        json.dump(stats, fh, indent=1)
    log("rotary: merged %s: %d points, %.0f%% of the surface covered (each alone: %s)"
        % (", ".join(names), len(Q), 100 * stats["covered"],
           ", ".join("%.0f%%" % (100 * v) for v in stats["covered_each"].values())))
    return stats


def publish(name, scan_name=None, max_points=3000000, log=print, dst=None):
    """Put a rotary result where the scanner app lists scans (data/scans):
    the radius map (radius.bin) and its unrolled photo (texture.jpg) for
    the app's wrapped surface, and the cloud for its Points view. All in a
    frame with the indexer's axis exactly along Y, starting at Y 0, and
    lifted so that nothing is below Z 0."""
    import scan_settings
    src = name if os.path.isabs(name) else os.path.join(OUT, name)
    dst = dst or os.path.join(scan_settings.DATA_DIR, "scans", scan_name or ("rotary_" + name))
    _, u, _ = load_axis()
    u = u / np.linalg.norm(u)
    with open(os.path.join(src, "scan.json")) as fh:
        st = json.load(fh)
    G = np.load(os.path.join(src, "radius.npy")).astype(np.float32)
    if os.path.exists(os.path.join(src, "points.npy")):
        Q = np.load(os.path.join(src, "points.npy"), mmap_mode="r")
        turns = st.get("turns") or (st.get("stations", 1) * 3 if "stations" in st else 1)
    else:                                            # a merge: its parts
        Q = np.concatenate([np.load(os.path.join(OUT, n, "points.npy"))[:, :3] for n in st["from"]])
        turns = len(st["from"])
    k = max(1, -(-len(Q) // max_points))
    s, ang, r = cylindrical(np.asarray(Q[::k, :3], dtype=float), u)
    s0 = st.get("s0_mm")
    if s0 is None:
        s0 = math.floor(float(s.min()) / LEN_STEP_MM) * LEN_STEP_MM
    lift = float(np.nanmax(G)) + 1.0
    a = np.radians(ang)
    P = np.c_[r * np.sin(a), s - s0, r * np.cos(a) + lift].astype(np.float32)
    os.makedirs(dst, exist_ok=True)
    P.astype("<f4").tofile(os.path.join(dst, "points.bin"))
    G.astype("<f4").tofile(os.path.join(dst, "radius.bin"))
    tex = os.path.exists(os.path.join(src, "texture.jpg"))
    if tex:
        import shutil
        shutil.copy(os.path.join(src, "texture.jpg"), os.path.join(dst, "texture.jpg"))
        thumb = cv2.imread(os.path.join(src, "texture.jpg"))
    else:
        lo, hi = np.nanpercentile(G, [1, 99])
        thumb = np.where(np.isfinite(G), 1 + 254 * np.clip((G - lo) / max(hi - lo, 1e-6), 0, 1),
                         0).astype(np.uint8)
    cv2.imwrite(os.path.join(dst, "heightmap.png"), thumb)
    # the app's downloads: solid, textured mesh, cloud
    import shutil
    import sweep
    for n in ("model.stl", "model.obj", "model.mtl"):
        if os.path.exists(os.path.join(src, n)):
            shutil.copy(os.path.join(src, n), os.path.join(dst, n))
    sweep.write_ply(os.path.join(dst, "cloud.ply"), P)
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    with open(os.path.join(dst, "manifest.json"), "w") as fh:
        json.dump({"kind": "rotary", "complete": True, "created": now, "shots": [],
                   "rotary_source": os.path.relpath(src, dst)}, fh)
    cols = np.flatnonzero(np.isfinite(G).any(0))
    with open(os.path.join(dst, "scan.json"), "w") as fh:
        json.dump({"n_points": int(len(P)), "n_shots": 0, "mount": "rotary",
                   "bounds_mm": {"min": P.min(0).tolist(), "max": P.max(0).tolist()},
                   "rotary": {"na": int(G.shape[0]), "ns": int(G.shape[1]),
                              "ang_step_deg": ANG_STEP_DEG, "len_step_mm": LEN_STEP_MM,
                              "y0_mm": 0.0, "lift_mm": lift, "texture": bool(tex),
                              "turns": int(turns), "stations": int(st.get("stations", 1)),
                              "length_mm": float((cols[-1] - cols[0] + 1) * LEN_STEP_MM),
                              "radius_max_mm": float(np.nanmax(G))},
                   "processed": now}, fh)
    log("rotary: published as scan %s (%d points, surface %d x %d%s)"
        % (os.path.basename(dst), len(P), G.shape[0], G.shape[1], ", textured" if tex else ""))
    return dst


# ------------------------------------------------------------------- focus
# The lens focus is fixed (camera_focus: the lens calibration belongs to
# it), sharp at the table-scan distance. A part on the indexer is usually
# nearer: on 2026-12-28 the photos of a 90 mm turning were four times less
# sharp than the lens could give. So the HEAD is raised until the part is
# at the sharp distance: focus.search finds where the laser line is
# narrowest, and at every stop of it a photo (laser off, texture exposure)
# is scored here as well; the head is left where the PHOTO is sharpest when
# that is a clear peak, since the laser line is found well either way.
FOCUS_HALF_ROWS = 90      # rows either side of the line that are scored
FOCUS_PEAK = 1.25         # a clear peak: this much sharper than the worse end of the search
FOCUS_DIFF_IN = 0.04      # photo and laser heights nearer than this: keep the laser's


def photo_sharpness(frame, row, band=0.3):
    """Mean absolute Laplacian of the picture around image row `row`, in the
    middle `band` of its width: higher = sharper."""
    g = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float32)
    h, w = g.shape
    r0, r1 = max(0, int(row) - FOCUS_HALF_ROWS), min(h, int(row) + FOCUS_HALF_ROWS)
    c0, c1 = int(w * (0.5 - band / 2.0)), int(w * (0.5 + band / 2.0))
    if r1 - r0 < 20:
        return None
    return float(np.abs(cv2.Laplacian(g[r0:r1, c0:c1], cv2.CV_32F, ksize=3)).mean())


def focus_photo_hook(fabmo, grab, laser_out, band=0.3):
    """-> extra(row) for focus.search: one photo with the laser off at the
    texture exposure, scored around the line's row; the laser and the scan
    exposure are put back for the next stop."""
    import camera
    last = [None]

    def extra(row):
        row = last[0] if row is None else row
        if row is None:
            return {"photo": None}
        last[0] = row
        fabmo.set_output(laser_out, 0)
        try:
            camera.set_exposure("texture", settle=0.7)
            frame = grab()
            return {"photo": photo_sharpness(frame, row, band)}
        finally:
            camera.set_exposure("scan", settle=0.7)
            fabmo.set_output(laser_out, 1)
    return extra


def focus_choice(r):
    """From a focus.search result with photo scores -> (z, text): the height
    to scan at. The photo's sharpest stop when it is a clear peak inside the
    searched range, else the laser's (where the search left the head)."""
    got = [x for x in r["stops"] if x.get("photo") is not None]
    if len(got) < 4:
        return r["z"], "no photo reading; head left where the laser line is sharpest"
    got.sort(key=lambda x: x["z"])
    i = max(range(len(got)), key=lambda k: got[k]["photo"])
    best, ends = got[i], (got[0]["photo"], got[-1]["photo"])
    text = "photo sharpest at Z %.3f (%.1f; %.1f at the bottom and %.1f at the top of the search)" % (
        best["z"], best["photo"], ends[0], ends[1])
    if i == 0:
        return r["z"], text + " - that is the LOWEST the search went, so the part may still be " \
            "too far for the photo; head left where the laser line is sharpest"
    if i == len(got) - 1:
        return r["z"], text + " - that is the TOP of the travel: the part is nearer than the " \
            "head can back off; head left where the laser line is sharpest"
    if best["photo"] < FOCUS_PEAK * min(ends):
        return r["z"], text + " - no clear peak; head left where the laser line is sharpest"
    if abs(best["z"] - r["z"]) < FOCUS_DIFF_IN:
        return r["z"], text + ", the same height as the laser line's"
    return best["z"], text + "; the laser line is narrowest at Z %.3f. Head put at the photo's height" % r["z"]


# ------------------------------------------------- stations, colour, stitching
TEX_SCALE = 2            # texture cells per radius cell, each way
DARK_BIAS_MM = 0.06      # the long exposure reads this much low (part1, 2026-12-28)


def rotv(V, ang, u):
    """Each row of V turned by its own angle (rad) about the unit vector u."""
    c, s_ = np.cos(ang)[:, None], np.sin(ang)[:, None]
    return V * c + np.cross(u, V) * s_ + np.outer(V @ u, u) * (1 - c)


def turn_points(d, A, u, sign, log=print):
    """One recorded turn -> dict of per-point arrays: Q (part frame), b (the
    chuck's angle, deg), row / col (image pixel), sig."""
    import sweep
    with open(os.path.join(d, "manifest.json")) as fh:
        man = json.load(fh)
    items = [(os.path.join(d, s["img_on"]), man["origin"]) for s in man["shots"]]
    parts = triangulate(items, float(man.get("heading", 0.0)),
                        man.get("laser_color") or sweep.laser_colour(), pix=True)
    Q, B, RC, S = [], [], [], []
    for sh, P in zip(man["shots"], parts):
        if P is None or not len(P):
            continue
        P = P[P[:, 2] > A[2] - 5.0]
        if not len(P):
            continue
        b = sh["b"] % 360.0
        Q.append(to_part_frame(P[:, :3].astype(float), b, A, u, sign).astype(np.float32))
        B.append(np.full(len(P), b, np.float32))
        RC.append(P[:, 4:6])
        S.append(P[:, 3])
    out = {"Q": np.concatenate(Q), "b": np.concatenate(B), "rc": np.concatenate(RC),
           "sig": np.concatenate(S)}
    log("rotary: %s: %d points from %d frames" % (os.path.relpath(d, OUT), len(out["Q"]), len(parts)))
    return out


def photo_colours(T, pdir, log=print):
    """Colour for the points of a turn from the laser-off turn in pdir: the
    photo taken at the same chuck angle, at the pixel the laser line was
    found at - the same surface point, with no camera model in between.
    -> (N, 3) uint8 RGB, and how far (deg) the photos were from the frames."""
    with open(os.path.join(pdir, "manifest.json")) as fh:
        pman = json.load(fh)
    pb = np.array([s["b"] % 360.0 for s in pman["shots"]])
    order = np.argsort(pb)
    pbs = np.r_[pb[order][-1] - 360.0, pb[order], pb[order][0] + 360.0]
    idx = np.r_[order[-1], order, order[0]]
    j = np.searchsorted(pbs, T["b"]).clip(1, len(pbs) - 1)
    j = np.where(np.abs(pbs[j - 1] - T["b"]) < np.abs(pbs[j] - T["b"]), j - 1, j)
    gap = np.abs(pbs[j] - T["b"])
    which = idx[j]
    rgb = np.zeros((len(which), 3), np.uint8)
    o = np.argsort(which, kind="stable")
    cuts = np.r_[0, np.flatnonzero(np.diff(which[o])) + 1, len(o)]
    for a_, b_ in zip(cuts[:-1], cuts[1:]):
        k = o[a_:b_]
        img = cv2.imread(os.path.join(pdir, pman["shots"][which[k[0]]]["img_on"]))
        if img is None:
            continue
        r = np.rint(T["rc"][k, 0]).astype(int).clip(0, img.shape[0] - 1)
        c = np.rint(T["rc"][k, 1]).astype(int).clip(0, img.shape[1] - 1)
        rgb[k] = img[r, c, ::-1]
    log("rotary: colour from %d photos, nearest one %.2f deg from each frame (median; max %.2f)"
        % (len(cuts) - 1, float(np.median(gap)), float(gap.max())))
    return rgb


def _coarse(Q, u, s0, ns):
    """Mean radius on a 1 deg x 1 mm grid."""
    s, a, r = cylindrical(Q, u)
    j = np.floor(s - s0).astype(int)
    m = (j >= 0) & (j < ns)
    S, N = np.zeros((360, ns)), np.zeros((360, ns))
    np.add.at(S, (a[m].astype(int) % 360, j[m]), r[m])
    np.add.at(N, (a[m].astype(int) % 360, j[m]), 1)
    return np.where(N > 0, S / np.maximum(N, 1), np.nan)


def fit_station(ref, s0, Q, b, u, sign, start, log=print):
    """Where a station's points really are: the work-coordinate shift (mm)
    that makes them agree with the coarse grid `ref` of the stations before
    it, where they overlap. The head's move along Y is exact, but the
    triangulated frame is tilted at this detent, so a 2 in move is several
    mm off in it. -> (shift, disagreement mm, cells compared)"""
    ang = -np.radians(b.astype(float)) * sign
    Q = Q.astype(float)

    def cost(dl):
        g = _coarse(Q + rotv(np.tile(dl, (len(Q), 1)), ang, u), u, s0, ref.shape[1])
        x = g - ref
        x = x[np.isfinite(x)]
        if len(x) < 1500:
            return 9.0, len(x)
        return float(1.4826 * np.median(np.abs(x))), len(x)
    best = np.array(start, float)
    bc, n = cost(best)
    c0 = cost(np.zeros(3))[0]
    for step in (2.0, 1.0, 0.5, 0.25, 0.1):
        moved = True
        while moved:
            moved = False
            for k in range(3):
                for sg in (1.0, -1.0):
                    t = best.copy()
                    t[k] += sg * step
                    c, m = cost(t)
                    if c < bc - 1e-4:
                        best, bc, n, moved = t, c, m, True
    log("rotary: station shift %s mm: disagreement %.3f mm over %d cells (unshifted %.2f)"
        % (np.round(best, 2).tolist(), bc, n, c0))
    return best, bc, n


def _cells(s, ang, s0, ns, scale):
    na = int(round(360.0 / ANG_STEP_DEG)) * scale
    ia = np.minimum((ang / (ANG_STEP_DEG / scale)).astype(int), na - 1)
    js = ((s - s0) / (LEN_STEP_MM / scale)).astype(int)
    m = (js >= 0) & (js < ns * scale)
    return ia, js, m, na


def write_obj(outdir, G, s0, tex_name="texture.jpg"):
    """The radius grid as a textured mesh (uv = length, angle)."""
    na, ns = G.shape
    a = np.radians((np.arange(na + 1) % na + 0.5) * ANG_STEP_DEG)
    Gw = np.vstack([G, G[:1]])                       # the seam row again, with its own uv
    s = s0 + (np.arange(ns) + 0.5) * LEN_STEP_MM
    ok = np.isfinite(Gw)
    vid = np.full(Gw.shape, -1, int)
    vid[ok] = np.arange(ok.sum()) + 1
    X, Z = Gw * np.sin(a)[:, None], Gw * np.cos(a)[:, None]
    Y = np.broadcast_to(s, Gw.shape)
    U = np.broadcast_to((np.arange(ns) + 0.5) / ns, Gw.shape)
    V = np.broadcast_to(1.0 - (np.arange(na + 1) + 0.5)[:, None] / na, Gw.shape)
    q = ok[:-1, :-1] & ok[:-1, 1:] & ok[1:, :-1] & ok[1:, 1:]
    i, j = np.nonzero(q)
    a_, b_, c_, d_ = vid[i, j], vid[i, j + 1], vid[i + 1, j], vid[i + 1, j + 1]
    with open(os.path.join(outdir, "model.mtl"), "w") as fh:
        fh.write("newmtl scan\nKa 1 1 1\nKd 1 1 1\nmap_Kd %s\n" % tex_name)
    with open(os.path.join(outdir, "model.obj"), "w") as fh:
        fh.write("mtllib model.mtl\nusemtl scan\n")
        np.savetxt(fh, np.c_[X[ok], Y[ok], Z[ok]], fmt="v %.3f %.3f %.3f")
        np.savetxt(fh, np.c_[U[ok], V[ok]], fmt="vt %.5f %.5f")
        F = np.r_[np.c_[a_, a_, c_, c_, b_, b_], np.c_[b_, b_, c_, c_, d_, d_]]
        np.savetxt(fh, F, fmt="f %d/%d %d/%d %d/%d")
    return int(2 * len(i))


def build(name, log=print):
    """Process what `stations` recorded: every turn's points with their
    photo colour, the stations placed by their overlap, one radius map,
    texture and textured model. -> captures/rotary/<name>/"""
    import sweep
    root = name if os.path.isabs(name) else os.path.join(OUT, name)
    A, u, cal = load_axis()
    u = u / np.linalg.norm(u)
    sign = cal.get("sign") or 1
    stations = sorted(x for x in os.listdir(root) if x.startswith("s") and x[1:].isdigit())
    # how to place the stations and straighten the line's reading: this
    # scan's own stitch.json, else what rotary.json holds for the machine
    model = cal.get("stitch")
    if os.path.exists(os.path.join(root, "stitch.json")):
        with open(os.path.join(root, "stitch.json")) as fh:
            model = json.load(fh)
    t0 = time.time()
    turns, shifts = [], []
    ref, s0c, nsc = None, None, None
    y_first = None
    for k, sdir in enumerate(stations):
        d = os.path.join(root, sdir)
        pdir = os.path.join(d, "photo")
        with open(os.path.join(d, "normal", "manifest.json")) as fh:
            y = json.load(fh)["origin"]["y"]
        y_first = y if y_first is None else y_first
        mine = []
        for kind in ("normal", "dark"):
            if not os.path.isdir(os.path.join(d, kind)):
                continue
            cache = os.path.join(d, kind + ".npz")   # the turn's points as triangulated (no shift)
            if os.path.exists(cache):
                z = np.load(cache)
                T = {"Q": z["Q"], "b": z["b"], "sig": z["sig"], "rgb": z["rgb"] if "rgb" in z else None}
                log("rotary: %s: %d points (kept from the last build)" % (os.path.relpath(cache, OUT), len(T["Q"])))
            else:
                T = turn_points(os.path.join(d, kind), A, u, sign, log)
                T["rgb"] = photo_colours(T, pdir, log) if os.path.isdir(pdir) else None
                del T["rc"]
                np.savez(cache, **{f: T[f] for f in ("Q", "b", "sig", "rgb") if T[f] is not None})
            T["station"], T["kind"] = k, kind
            mine.append(T)
        N = mine[0]
        dl = np.zeros(3)
        if model:
            # the measured error of the line's height reading along its length,
            # then the head's real move per station (stitch.json, see line_model)
            sc = float(np.median(N["Q"][::16].astype(float) @ u))
            move = np.array(model["v_mm_per_station"]) * k if "v_mm_per_station" in model \
                else np.array(model["v_mm_per_in"]) * (y - y_first)
            for T in mine:
                for i in range(0, len(T["Q"]), 1000000):
                    sl = slice(i, i + 1000000)
                    Qd = T["Q"][sl].astype(float)
                    sv = Qd @ u
                    rad = Qd - np.outer(sv, u)
                    rr = np.linalg.norm(rad, axis=1)
                    ds = (sv - sc) / 50.0
                    dr = model["tilt"] * ds + (model["bow"] + model.get("bow_r", 0.0) * (rr - 20.0) / 20.0) * ds ** 2
                    Qd += rad * (dr / np.maximum(rr, 1e-6))[:, None]
                    Qd += rotv(np.tile(move, (len(Qd), 1)),
                               -np.radians(T["b"][sl].astype(float)) * sign, u)
                    T["Q"][sl] = Qd.astype(np.float32)
            if k:
                shifts.append({"station": k, "shift_mm": move.tolist(), "from": "stitch model"})
        elif k:
            # if the indexer is parallel to machine Y, the head really moved
            # along u: the first guess for where this station's points are
            start = (y - y_first) * IN_TO_MM * (u - np.array([0.0, 1.0, 0.0]))
            dl, c, n = fit_station(ref, s0c, N["Q"][::8], N["b"][::8], u, sign, start, log)
            shifts.append({"station": k, "shift_mm": dl.tolist(), "start_mm": start.tolist(),
                           "disagreement_mm": c, "cells": n})
            for T in mine:
                for i in range(0, len(T["Q"]), 1000000):
                    sl = slice(i, i + 1000000)
                    T["Q"][sl] += rotv(np.tile(dl, (len(T["b"][sl]), 1)),
                                       -np.radians(T["b"][sl].astype(float)) * sign, u).astype(np.float32)
        if ref is None:
            s_all = N["Q"].astype(float) @ u
            s0c = math.floor(s_all.min()) - 5.0
            nsc = int(s_all.max() - s0c) + 5 + int(len(stations) * 60)
            ref = _coarse(N["Q"][::4].astype(float), u, s0c, nsc)
        else:
            g = _coarse(N["Q"][::4].astype(float), u, s0c, nsc)
            ref = np.where(np.isfinite(ref), ref, g)
        centre = float(np.median(N["Q"][::16].astype(float) @ u))    # where this station's line sat
        for T in mine:
            T["sc"] = centre
        turns += mine
    # ---- one radius map: a cell takes the first turn that has it
    ext = [(float(x.min()), float(x.max())) for x in (T["Q"] @ u.astype(np.float32) for T in turns)]
    lo, hi = min(e[0] for e in ext), max(e[1] for e in ext)
    s0 = math.floor(lo / LEN_STEP_MM) * LEN_STEP_MM
    ns = int((hi - s0) / LEN_STEP_MM) + 1
    G, best = None, None
    own_grid = {}
    na = int(round(360.0 / ANG_STEP_DEG))
    tex = np.zeros((na * TEX_SCALE, ns * TEX_SCALE, 3), np.float32)
    texn = np.zeros((na * TEX_SCALE, ns * TEX_SCALE), np.float32)
    lowc = np.zeros((na, ns, 3), np.float32)
    lown = np.zeros((na, ns), np.float32)
    for T in turns:                                  # one turn's cylinder coordinates at a time: memory
        s, ang, r = cylindrical(T["Q"].astype(float), u)
        if T["kind"] == "dark":
            r = r + DARK_BIAS_MM
        g, _ = radius_grid(np.r_[s, s0 + 0.01, s0 + (ns - 0.5) * LEN_STEP_MM], np.r_[ang, 0.0, 0.0],
                           np.r_[r, np.nan, np.nan])
        g = g[:, :ns]
        # a cell goes to the station whose line centre is nearest (the line
        # reads worst at its ends), and within a station to the normal turn
        rank = np.abs(s0 + (np.arange(ns) + 0.5) * LEN_STEP_MM - T["sc"]) + (0.01 if T["kind"] == "dark" else 0.0)
        rank = np.broadcast_to(rank.astype(np.float32), g.shape)
        if G is None:
            G, best = np.full(g.shape, np.nan, np.float32), np.full(g.shape, np.inf, np.float32)
        if T["kind"] == "normal":
            own_grid[T["station"]] = (g, T["sc"])
        new = np.isfinite(g) & (rank < best)
        G = np.where(new, g, G)
        best = np.where(new, rank, best)
        if T["rgb"] is None:
            continue
        for scale, acc, cnt in ((1, lowc, lown), (TEX_SCALE, tex, texn)):
            ia, js, m, _ = _cells(s, ang, s0, ns, scale)
            big = np.repeat(np.repeat(new, scale, 0), scale, 1)
            acc[big] = 0                                 # cells taken over from another turn
            cnt[big] = 0
            own = big[ia[m], js[m]]                      # only where this turn owns the cell
            np.add.at(acc, (ia[m][own], js[m][own]), T["rgb"][m][own].astype(np.float32))
            np.add.at(cnt, (ia[m][own], js[m][own]), 1)
    np.save(os.path.join(root, "radius.npy"), G)
    stats = {"stations": len(stations), "turns": len(turns) + sum(
        os.path.isdir(os.path.join(root, x, "photo")) for x in stations), "station_shifts": shifts, "s0_mm": s0, "stitch_model": model,
             "points": int(sum(len(T["Q"]) for T in turns)),
             "covered": float(np.isfinite(G).mean()),
             "length_mm": [lo, hi], "radius_mm": [float(np.nanmin(G)), float(np.nanmax(G))]}
    # how well neighbouring stations agree where one hands over to the next
    seams = []
    for k in sorted(own_grid)[:-1]:
        if k + 1 not in own_grid:
            continue
        mid = 0.5 * (own_grid[k][1] + own_grid[k + 1][1])
        j0 = int((mid - 3.0 - s0) / LEN_STEP_MM)
        d = (own_grid[k + 1][0] - own_grid[k][0])[:, max(j0, 0):j0 + int(6.0 / LEN_STEP_MM)]
        d = d[np.isfinite(d)]
        if len(d) > 100:
            seams.append({"between": [k, k + 1], "at_mm": mid - s0, "cells": int(len(d)),
                          "median_mm": float(np.median(d)),
                          "spread_mm": float(1.4826 * np.median(np.abs(d - np.median(d))))})
            log("rotary: seam between stations %d and %d: step %+.3f mm, spread %.3f mm (%d cells)"
                % (k, k + 1, seams[-1]["median_mm"], seams[-1]["spread_mm"], len(d)))
    stats["seams"] = seams
    have_tex = lown.sum() > 0
    if have_tex:
        low = (lowc / np.maximum(lown, 1)[..., None]).astype(np.uint8)
        hole = ((lown == 0) & np.isfinite(G)).astype(np.uint8)
        if hole.any():
            low = cv2.inpaint(low, hole, 3, cv2.INPAINT_TELEA)
        big = cv2.resize(low, (ns * TEX_SCALE, na * TEX_SCALE), interpolation=cv2.INTER_LINEAR)
        fine = (tex / np.maximum(texn, 1)[..., None]).astype(np.uint8)
        img = np.where((texn > 0)[..., None], fine, big)
        cv2.imwrite(os.path.join(root, "texture.jpg"), img[:, :, ::-1], [cv2.IMWRITE_JPEG_QUALITY, 92])
        stats["texture"] = {"size": [ns * TEX_SCALE, na * TEX_SCALE],
                            "fine_cells": float((texn > 0).mean()), "cells_without_colour": int(hole.sum())}
        stats["triangles"] = write_obj(root, G, s0)
    write_stl(os.path.join(root, "model.stl"), G, s0)
    # every second point is kept on disk (36 M points from three stations)
    Q = np.concatenate([np.c_[T["Q"][::2], T["sig"][::2], T["b"][::2]].astype(np.float32) for T in turns])
    np.save(os.path.join(root, "points.npy"), Q)
    if have_tex:
        np.save(os.path.join(root, "rgb.npy"), np.concatenate([T["rgb"][::2] for T in turns]))
    sweep.write_ply(os.path.join(root, "cloud.ply"), Q)
    stats["seconds"] = round(time.time() - t0)
    with open(os.path.join(root, "scan.json"), "w") as fh:
        json.dump(stats, fh, indent=1)
    log("rotary: %d points, %.1f mm long, %.0f%% covered, %d s" % (stats["points"], hi - lo,
                                                                 100 * stats["covered"], stats["seconds"]))
    return stats


def run_stations(fabmo, root, stations, y_step, dark, texture, degrees, speed, st, heading,
                 abort=None, note=None, log=print):
    """The turns of a whole scan: at each station along Y a normal turn,
    optionally a long-exposure one (dark surfaces) and a laser-off photo
    turn. The caller holds the camera (camera servers stopped). The head
    returns to the first station at the end. note(text, done, total)."""
    import camera
    import sweep
    y0 = fabmo.pose()["y"]
    kinds = [("normal", "scan", "laser turn")] + \
        ([("dark", "dark", "long-exposure turn")] if dark else []) + \
        ([("photo", "texture", "photo turn (laser off)")] if texture else [])
    total, done = stations * len(kinds), 0
    try:
        for k in range(stations):
            # (no travel check on Y: the indexer is outside the recorded Y travel, see _XOnly)
            if k:
                fabmo.goto(y=y0 + k * y_step)
            for name, kind, label in kinds:
                if note:
                    note("rotary scan: %s%s" % (label, ", position %d of %d" % (k + 1, stations)
                                                if stations > 1 else ""), done, total)
                d = os.path.join(root, "s%d" % k, name)
                camera.EXPOSURE_KIND[0] = kind
                cap = continuous.open_raw()
                try:
                    man = capture(fabmo, cap, d, degrees, speed, int(st["laser_output"]),
                                  float(st["continuous_latency_ms"]), photo=(name == "photo"),
                                  abort=abort, log=log)
                finally:
                    cap.release()
                man.update({"exposure": kind, "heading": heading, "g55": _g55(fabmo),
                            "laser_color": sweep.laser_colour(), "station": k})
                with open(os.path.join(d, "manifest.json"), "w") as fh:
                    json.dump(man, fh)
                fps = 25 if name != "normal" or camera.exposure_value("scan") > 150 else 50
                if not man["complete"] or len(man["shots"]) < 0.9 * degrees / speed * fps:
                    raise RuntimeError("the %s at position %d did not record enough frames (%d) - "
                                       "camera drop-out?" % (label, k + 1, len(man["shots"])))
                done += 1
                log("station %d %s: %d frames" % (k, name, len(man["shots"])))
    finally:
        camera.EXPOSURE_KIND[0] = "scan"
        if stations > 1:
            try:
                if fabmo.status()["state"] == "idle":
                    fabmo.goto(y=y0)
            except Exception as e:
                log("rotary: head not returned to the first position (%s)" % e)


def cmd_stations(a):
    import camera_services
    import fabmo_client as fabmo
    import scan_settings
    st = scan_settings.load()
    heading = _heading(st)
    load_axis()
    camera_services.acquire()
    try:
        run_stations(fabmo, os.path.join(OUT, a.name), a.stations, a.y_step, a.dark, a.texture,
                     a.degrees, a.speed, st, heading,
                     log=lambda m: print(m, flush=True))
    finally:
        camera_services.restore()
    print("capture complete", flush=True)


# ---------------------------------------------------------------------- CLI
def _camera(kind="scan"):
    """-> (cap, give_back). The dashboard's camera servers are stopped while
    we hold the camera and started again by give_back()."""
    import camera
    import camera_services
    camera_services.acquire()
    camera.EXPOSURE_KIND[0] = kind         # "dark": long exposure for dark or shiny surfaces
    try:
        cap = continuous.open_raw()
    except Exception:
        camera.EXPOSURE_KIND[0] = "scan"
        camera_services.restore()
        raise

    def give_back():
        cap.release()
        camera.EXPOSURE_KIND[0] = "scan"
        camera_services.restore()
    return cap, give_back


def _heading(st):
    h = float(st.get("pan_heading_deg") or 0.0)
    if abs(abs(h) - 90.0) > 0.01:
        raise SystemExit("The laser line must lie along the indexer (Y): turn the camera head a "
                         "quarter turn and set pan_heading_deg to 90 or -90 (it is %g)." % h)
    return h


class _XOnly(object):
    """fabmo_client for the bar sweeps: the travel check looks at X only.
    The indexer sits outside the recorded Y travel (head at Y -12.3 with
    ymin -0.5, 2026-12-28) and the sweep does not move Y."""

    def __init__(self, fabmo):
        self._f = fabmo

    def __getattr__(self, k):
        return getattr(self._f, k)

    def check_envelope(self, points):
        self._f.check_axis("x", [p[0] for p in points])


def cmd_bar(a):
    import fabmo_client as fabmo
    import scan_settings
    import sweep
    st = scan_settings.load()
    heading = _heading(st)
    outdir = os.path.join(OUT, a.name)
    colour = sweep.laser_colour()
    b_home = float(fabmo.status()["posb"])
    cap, give_back = _camera()
    fits = {}
    try:
        for ang in (0, 90, 180):
            turn_to(fabmo, b_home + ang)
            d = os.path.join(outdir, "b%03d" % ang)
            man = continuous.run_continuous(_XOnly(fabmo), cap, d, "x", -a.half_width, a.half_width,
                                            a.speed or st["continuous_speed_ips"],
                                            int(st["laser_output"]),
                                            float(st["continuous_latency_ms"]))
            if not man["complete"] or not man["shots"]:
                raise SystemExit("the sweep at B %+d did not complete" % ang)
            items = [(os.path.join(d, s["img_on"]), s["pose"]) for s in man["shots"]]
            P = np.concatenate([p for p in triangulate(items, heading, colour) if p is not None])
            np.save(os.path.join(d, "points.npy"), P)
            fits[ang] = fit_cylinder(P, a.diameter / 2.0, fix_radius=a.fix_diameter)
            print("B %+4d: bar centre X %.3f Z %.3f mm, radius %.3f, fit %.3f mm rms, %d points"
                  % (ang, fits[ang]["point"][0], fits[ang]["point"][2], fits[ang]["radius"],
                     fits[ang]["rms"], fits[ang]["n"]))
        turn_to(fabmo, b_home)
    finally:
        give_back()
    ax = axis_from_fits(fits)
    ax.update({"heading": heading, "g55": _g55(fabmo), "bar_diameter_mm": a.diameter,
               "captured_from": os.path.relpath(outdir, HERE),
               "created": time.strftime("%Y-%m-%d %H:%M:%S"), "fits": {str(k): v for k, v in fits.items()}})
    if os.path.exists(CAL):
        os.replace(CAL, os.path.join(HERE, "calib", "rotary.%s.json" % time.strftime("%Y%m%d_%H%M%S")))
    with open(CAL, "w") as fh:
        json.dump(ax, fh, indent=1)
    print(json.dumps({k: ax[k] for k in ("point_mm", "dir", "bar_runout_mm", "sign",
                                         "sign_margin_mm", "bar_radius_mm", "fit_rms_mm")}, indent=1))


def cmd_scan(a):
    import fabmo_client as fabmo
    import scan_settings
    import sweep
    st = scan_settings.load()
    heading = _heading(st)
    load_axis()                                      # fail now, not after the turn
    outdir = os.path.join(OUT, a.name)
    cap, give_back = _camera("dark" if a.dark else "scan")
    try:
        man = capture(fabmo, cap, outdir, a.degrees, a.speed, int(st["laser_output"]),
                      float(st["continuous_latency_ms"]))
    finally:
        give_back()
    man.update({"exposure": "dark" if a.dark else "scan", "heading": heading, "g55": _g55(fabmo), "laser_color": sweep.laser_colour()})
    with open(os.path.join(outdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    if not man["complete"]:
        raise SystemExit("the turn did not complete")
    process(outdir, sign=a.sign, s_range=a.length, r_max=a.r_max)


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("bar", help="find the indexer's axis from a round bar in the chuck")
    p.add_argument("name")
    p.add_argument("--diameter", type=float, required=True, help="bar diameter, mm")
    p.add_argument("--fix-diameter", action="store_true", help="do not fit the radius")
    p.add_argument("--half-width", type=float, default=1.5,
                   help="X sweep each side of where the head is, inches")
    p.add_argument("--speed", type=float, help="in/s")
    p = sub.add_parser("scan", help="one turn of the part under the parked head")
    p.add_argument("name")
    p.add_argument("--degrees", type=float, default=370.0)
    p.add_argument("--speed", type=float, default=6.0, help="deg/s")
    p.add_argument("--dark", action="store_true",
                   help="long exposure (camera_exposure_dark) for dark or shiny surfaces")
    for q in (p, sub.add_parser("process", help="process a recorded turn again")):
        q.add_argument("--sign", type=int, choices=[1, -1])
        q.add_argument("--length", type=float, nargs=2, metavar=("FROM", "TO"),
                       help="keep this stretch along the axis, mm")
        q.add_argument("--r-max", type=float, help="drop points further than this from the axis, mm")
    sub.choices["process"].add_argument("name")
    p = sub.add_parser("stations", help="normal + dark + photo turns at several places along Y")
    p.add_argument("name")
    p.add_argument("--stations", type=int, default=3)
    p.add_argument("--y-step", type=float, default=2.0, help="inches between stations")
    p.add_argument("--degrees", type=float, default=370.0)
    p.add_argument("--speed", type=float, default=6.0)
    p.add_argument("--no-dark", dest="dark", action="store_false")
    p.add_argument("--no-texture", dest="texture", action="store_false")
    sub.add_parser("build", help="process what stations recorded").add_argument("name")
    sub.add_parser("publish", help="show a result in the scanner app's scan list").add_argument("name")
    p = sub.add_parser("merge", help="scans of one chucking as one model")
    p.add_argument("name")
    p.add_argument("scans", nargs="+")
    a = ap.parse_args()
    if a.cmd == "bar":
        cmd_bar(a)
    elif a.cmd == "scan":
        cmd_scan(a)
    elif a.cmd == "stations":
        cmd_stations(a)
    elif a.cmd == "build":
        build(a.name)
    elif a.cmd == "publish":
        publish(a.name)
    elif a.cmd == "merge":
        merge(os.path.join(OUT, a.name), a.scans)
    else:
        process(os.path.join(OUT, a.name), sign=a.sign, s_range=a.length, r_max=a.r_max)
