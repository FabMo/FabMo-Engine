#!/usr/bin/env python3
"""Checks of puck.py on made-up cameras and pictures (no machine, no camera):
    python3 test_puck.py
  - rim points with pixel noise: the camera's angles and its distance from
    the spindle come back, and the stated uncertainty is honest;
  - drawn pictures of a puck (light top, dark side, noise, blur, lens
    distortion) through find_rim: the same;
  - a puck the same finish all over, on a dark ground, read by the
    outline of the whole puck (top's rim behind, bottom's in front);
  - a head taken off and put back turned and shifted: compare() says by
    how much;
  - stray rim points in one photo are dropped;
  - a rim seen half a pixel too big all round does not move the camera,
    and a puck of the wrong size is refused;
  - photos along one line, or too few, are refused;
  - the puck's centre from dowel touches;
  - the probing sequence against a pretend machine: centre found from a
    start anywhere over the puck, never below the puck's bottom, never pushed
    into it, lifted clear when it gives up.
Exits non-zero if a check fails.
"""
import math
import sys

import cv2
import numpy as np

import puck

W, H = 1920, 1080
K = np.array([[1450.0, 0, 955.0], [0, 1455.0, 560.0], [0, 0, 1]])
D = np.array([-0.11, 0.06, 0.0008, -0.0006, 0.0])
DIA = 50.0
TALL = 12.0
FAILS = []


def check(name, ok, detail=""):
    print("%s  %s  %s" % ("ok  " if ok else "FAIL", name, detail))
    if not ok:
        FAILS.append(name)


def mount(cant_deg=30.0, extra=(0.0, 0.0, 0.0)):
    """Camera looking down, canted toward +Y, then turned a little more."""
    base = np.array([[1.0, 0, 0], [0, -1, 0], [0, 0, -1]])
    Rx = cv2.Rodrigues(np.array([math.radians(cant_deg), 0, 0]).reshape(3, 1))[0]
    Re = cv2.Rodrigues(np.radians(np.array(extra, float)).reshape(3, 1))[0]
    return Re @ Rx @ base


def stops(P, R, t, standoff=260.0):
    """Machine positions (mm) of puck.py's own grid, started with the puck
    in the middle of the view."""
    C0 = P - standoff * (R.T @ np.array([0, 0, 1.0]))
    m0 = (C0 - t) / 25.4
    g = puck.grid_positions({"x": m0[0], "y": m0[1], "z": m0[2]})
    return np.array(g) * 25.4


def project(X, R, t, m):
    rvec = cv2.Rodrigues(R)[0]
    tvec = -R @ (m + t)
    return cv2.projectPoints(np.asarray(X, float).reshape(-1, 1, 3), rvec, tvec, K, D)[0].reshape(-1, 2)


def circle(P, n=400, dz=0.0, dia=DIA):
    a = np.linspace(0, 2 * math.pi, n, endpoint=False)
    return np.c_[P[0] + dia / 2 * np.cos(a), P[1] + dia / 2 * np.sin(a), np.full(n, P[2] - dz)]


def picture(P, R, t, m, rng, tones=(228, 38, 118), dia=DIA, tall=TALL):
    """A puck on a table; tones = (top, side, table), by default a light top,
    a dark side and a mid-grey table. Drawn 8x
    oversize in a window round the puck and shrunk, so where the rim falls
    in the pixels does not hang on how OpenCV fills an outline."""
    S = 8
    top, bot = project(circle(P, 1500, dia=dia), R, t, m), project(circle(P, 1500, dz=tall, dia=dia), R, t, m)
    both = np.vstack([top, bot])
    x0, y0 = np.floor(both.min(0)).astype(int) - 8
    x1, y1 = np.ceil(both.max(0)).astype(int) + 8
    big = np.full(((y1 - y0) * S, (x1 - x0) * S), tones[2], np.uint8)
    to = lambda p: np.round((p - [x0, y0] + 0.5) * S - 0.5).astype(np.int32)   # noqa: E731
    hull = cv2.convexHull(both.astype(np.float32)).reshape(-1, 2)
    cv2.fillPoly(big, [to(hull)], tones[1])
    cv2.fillPoly(big, [to(top)], tones[0])
    img = np.full((H, W), tones[2], np.uint8)
    img[y0:y1, x0:x1] = cv2.resize(big, (x1 - x0, y1 - y0), interpolation=cv2.INTER_AREA)
    img = cv2.GaussianBlur(img, (0, 0), 1.2).astype(np.float32)
    img += rng.normal(0, 3.0, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


class FakeMachine(object):
    """A dowel in a spindle over a round puck: just enough of fabmo_client
    for puck.probe. Positions in inches."""

    def __init__(self, centre, top, R, r, start, wired=True):
        self.c, self.top, self.R, self.r, self.wired = np.array(centre, float), top, R, r, wired
        self.p = dict(zip("xyz", start))
        self.lowest = start[2]
        self.crashed = False
        self.furthest = 0.0
        self.moves = 0
        self.polls = 0                                    # the operator bridges puck and dowel
        self.bridged = wired                              # ... on the 3rd to 5th look, if it is wired

    def _in(self, p=None, slack=0.0):
        p = p or self.p
        return (np.hypot(p["x"] - self.c[0], p["y"] - self.c[1]) < self.R + self.r - slack
                and p["z"] < self.top - slack)

    def status(self):
        self.polls += 1
        bridge = self.bridged and self.moves == 0 and 3 <= self.polls <= 5
        s = {"state": "idle", "unit": "in",
             "in1": bool(bridge or (self.wired and self._in(slack=-1e-6)))}
        s.update({"pos" + k: v for k, v in self.p.items()})
        return s

    def pose(self):
        return dict(self.p, b=0.0)

    def check_envelope(self, pts):
        pass

    def _walk(self, target, probing):
        a = np.array([self.p[k] for k in "xyz"])
        b = np.array([target.get(k, self.p[k]) for k in "xyz"])
        n = int(np.linalg.norm(b - a) / 0.0002) + 1
        for i in range(1, n + 1):
            q = dict(zip("xyz", a + (b - a) * i / n))
            if self._in(q):
                if probing and self.wired:
                    break                                 # stops at the touch
                if self._in(q, slack=0.003):
                    self.crashed = True                   # driven into the puck
            self.p = q
        self.lowest = min(self.lowest, self.p["z"])
        if self.p["z"] < self.top:                        # down beside the puck: how far out?
            self.furthest = max(self.furthest, float(np.hypot(self.p["x"] - self.c[0],
                                                              self.p["y"] - self.c[1])))
        self.moves += 1

    def goto(self, x=None, y=None, z=None, **kw):
        self._walk({k: v for k, v in (("x", x), ("y", y), ("z", z)) if v is not None}, False)
        return self.status()

    def run_sbp(self, cmd):
        w = [v.strip() for v in cmd.split(",")]
        self._walk({w[0][1].lower(): float(w[1])}, True)
        return self.status(), True


def probing():
    R, r, top = 44.45 / 25.4 / 2, 0.125, 1.30
    c = (20.0, 14.0)
    for name, dx, dy in (("started on centre", 0.0, 0.0), ("started 0.3 in off", 0.25, -0.17),
                         ("started near the edge", -0.55, 0.62),
                         ("started with the dowel half off the edge", 0.93, 0.1)):
        fm = FakeMachine(c, top, R, r, (c[0] + dx, c[1] + dy, top + 0.3))
        got, rad, miss = puck.probe(fm, 44.45, 9.525, 0.25, note=lambda s: None)
        check("dowel probing, %s" % name,
              abs(got[0] - c[0]) < 0.001 and abs(got[1] - c[1]) < 0.001 and abs(got[2] - top) < 0.001
              and not fm.crashed and fm.lowest > top - 9.525 / 25.4 + 0.1
              and abs(fm.p["x"] - c[0]) < 0.002 and fm.p["z"] > top + 0.2
              and fm.furthest < R + r + 0.5 + 0.01,
              "centre off %.4f, %.4f in; down %.3f at most, %.2f in from the centre at most; %d moves"
              % (got[0] - c[0], got[1] - c[1], top - fm.lowest, fm.furthest, fm.moves))
    for name, fm, want in (
            ("puck not wired", FakeMachine(c, top, R, r, (c[0], c[1], top + 0.3), wired=False), "never came on"),
            ("started beside the puck", FakeMachine(c, top, R, r, (c[0] + 1.5, c[1], top + 0.3)), "nothing touched"),
            ("wrong diameter given", FakeMachine(c, top, R * 0.9, r, (c[0], c[1], top + 0.3)), "check both diameters")):
        try:
            puck.probe(fm, 44.45, 9.525, 0.25, note=lambda s: None, wire_timeout=1.0)
            check("probing refused: " + name, False)
        except RuntimeError as e:
            ok = want in str(e) and not fm.crashed and fm.p["z"] >= top + 0.2
            if not fm.wired:
                ok = ok and fm.moves == 0                 # an unwired puck cannot stop the dowel
            check("probing refused: " + name, ok, "%s... ; left %.2f in above the top"
                  % (str(e)[:38], fm.p["z"] - top))


def errors(res, R, t, P):
    Rs = np.array(res["R_machine_to_camera"])
    ang = math.degrees(math.acos(min(1.0, (np.trace(Rs.T @ R) - 1) / 2)))
    off = float(np.linalg.norm(np.array(res["camera_offset_mm"]) - t))
    return ang, off


def main():
    rng = np.random.default_rng(7)
    P = np.array([310.0, 205.0, 18.0])
    R = mount(30.0, (0.7, -0.4, 1.1))
    t = np.array([62.0, -41.0, 95.0])
    M = stops(P, R, t)

    # every view must have the whole rim in the picture
    rims = [project(circle(P), R, t, m) for m in M]
    inside = all((r[:, 0] > 5).all() and (r[:, 0] < W - 5).all() and
                 (r[:, 1] > 5).all() and (r[:, 1] < H - 5).all() for r in rims)
    check("the grid keeps the puck in view", inside, "%d stops" % len(M))

    # --- exact rim + pixel noise, several draws
    angs, offs, sds = [], [], []
    for _ in range(8):
        views = [(m, r[::3] + rng.normal(0, 0.25, r[::3].shape)) for m, r in zip(M, rims)]
        res = puck.solve(views, K, D, DIA, P)
        a, o = errors(res, R, t, P)
        angs.append(a), offs.append(o), sds.append((res["angle_sd_deg"], res["position_sd_mm"]))
    check("rim points, 0.25 px noise: angle", max(angs) < 0.05, "worst %.4f deg" % max(angs))
    check("rim points, 0.25 px noise: camera offset", max(offs) < 0.10, "worst %.4f mm" % max(offs))
    sd = np.mean(sds, 0)
    check("stated uncertainty is the size of the real error",
          np.mean(angs) < 4 * sd[0] and np.mean(offs) < 4 * sd[1] and sd[0] < 0.05,
          "says %.4f deg %.4f mm, was %.4f deg %.4f mm" % (sd[0], sd[1], np.mean(angs), np.mean(offs)))

    # --- drawn pictures through the rim finder
    views, found = [], 0
    last = None
    worst_px = 0.0
    for m in M:
        r = project(circle(P, 4000), R, t, m)
        pts = puck.find_rim(picture(P, R, t, m, rng), expect=last)
        if pts is None:
            continue
        found += 1
        last = pts.mean(0)
        # distance of each found point from the true rim (points 0.2 px apart)
        dd = np.sqrt(((pts[:, None, :] - r[None, :, :]) ** 2).sum(2)).min(1)
        worst_px = max(worst_px, float(np.sqrt(np.mean(dd ** 2))))
        views.append((m, pts))
    check("rim found in every drawn picture", found == len(M), "%d of %d" % (found, len(M)))
    check("found rim lies on the true rim", worst_px < 0.6, "worst photo %.2f px rms" % worst_px)
    res = puck.solve(views, K, D, DIA, P)
    a, o = errors(res, R, t, P)
    check("drawn pictures: angle", a < 0.08, "%.4f deg" % a)
    check("drawn pictures: camera offset", o < 0.25, "%.4f mm (rim fit %.3f mm, %s)"
          % (o, res["rim_rms_mm"], res["grade"]))

    # --- the puck planned (2026-12-28): aluminium, bead-blasted all over,
    # 1.75 in across and 3/8 in thick, on something dark. No line between
    # top and side to speak of, so it is read by its outline.
    dia, tall = 44.45, 9.525
    plain = None
    for name, tones in (("top and side alike", (190, 190, 45)),
                        ("side a little darker", (195, 150, 45)),
                        ("side much darker", (195, 95, 45))):
        views, last = [], None
        for m in M:
            pts = puck.find_rim(picture(P, R, t, m, rng, tones, dia, tall), expect=last)
            if pts is not None:
                last = pts.mean(0)
                views.append((m, pts))
        plain = plain if name != "top and side alike" else views
        try:
            res = puck.solve(views, K, D, dia, P, thickness_mm=tall)
            a, o = errors(res, R, t, P)
            check("plain puck, %s" % name, len(views) == len(M) and a < 0.05 and o < 0.25,
                  "%.4f deg %.4f mm, fit %.3f mm, read as %s, seen %.2f mm across"
                  % (a, o, res["rim_rms_mm"], res["edge_used"], res["diameter_seen_mm"]))
        except RuntimeError as e:
            check("plain puck, %s" % name, False, "%d photos: %s" % (len(views), e))
    # the same outline points read the wrong way must fit visibly worse
    res_puck = puck.solve(plain, K, D, dia, P, thickness_mm=tall, edge="puck")
    try:
        res_top = puck.solve(plain, K, D, dia, P, thickness_mm=tall, edge="top")
        check("an outline read as the top's rim fits visibly worse",
              res_top["rim_rms_mm"] > 4 * res_puck["rim_rms_mm"],
              "top %.3f mm, whole puck %.3f mm" % (res_top["rim_rms_mm"], res_puck["rim_rms_mm"]))
    except RuntimeError as e:
        check("an outline read as the top's rim is refused", "mm across" in str(e), str(e)[:34])

    # --- head off and on again
    R2 = mount(30.0, (0.7 + 0.35, -0.4, 1.1 - 0.5))
    t2 = t + np.array([0.8, -0.5, 0.3])
    M2 = stops(P, R2, t2)
    v2 = [(m, project(circle(P), R2, t2, m)[::3] + rng.normal(0, 0.25, (134, 2))) for m in M2]
    res2 = puck.solve(v2, K, D, DIA, P)
    c = puck.compare(res, res2)
    true_ang = math.degrees(math.acos((np.trace(R.T @ R2) - 1) / 2))
    check("remount: turn reported", abs(c["turned_deg"] - true_ang) < 0.1,
          "%.3f deg (true %.3f)" % (c["turned_deg"], true_ang))
    check("remount: shift reported", abs(c["shifted_mm"] - np.linalg.norm(t2 - t)) < 0.3,
          "%.3f mm (true %.3f)" % (c["shifted_mm"], np.linalg.norm(t2 - t)))

    # --- strays in one photo
    views = [(m, r[::3] + rng.normal(0, 0.25, r[::3].shape)) for m, r in zip(M, rims)]
    bad = views[4][1].copy()
    bad[:25] += rng.normal(0, 12.0, (25, 2))
    views[4] = (views[4][0], bad)
    res = puck.solve(views, K, D, DIA, P)
    a, o = errors(res, R, t, P)
    check("stray points dropped", res["points_dropped"] >= 15 and a < 0.05 and o < 0.12,
          "%d dropped, %.4f deg %.4f mm" % (res["points_dropped"], a, o))

    # --- a rim that looks too big all the way round (a light top blooming)
    views = []
    for m, r in zip(M, rims):
        r = r[::3]
        u = (r - r.mean(0)) / np.linalg.norm(r - r.mean(0), axis=1)[:, None]
        views.append((m, r + 0.5 * u + rng.normal(0, 0.25, r.shape)))
    res = puck.solve(views, K, D, DIA, P)
    a, o = errors(res, R, t, P)
    check("rim 0.5 px too big: goes to the diameter, not the camera",
          o < 0.12 and a < 0.05 and 0.1 < res["diameter_seen_mm"] - DIA < 0.3,
          "%.4f mm, %.4f deg, seen %.2f mm across" % (o, a, res["diameter_seen_mm"]))
    try:
        puck.solve(views, K, D, DIA * 1.1, P)
        check("refuses a puck of the wrong size", False)
    except RuntimeError as e:
        check("refuses a puck of the wrong size", True, str(e)[:44])

    # --- refused
    line = [(m, r) for m, r in zip(M[:3], rims[:3])] * 3
    for name, vs in (("one line", line), ("too few", list(zip(M, rims))[:4])):
        try:
            puck.solve(vs, K, D, DIA, P)
            check("refuses photos: " + name, False)
        except RuntimeError as e:
            check("refuses photos: " + name, True, str(e)[:50])

    # --- dowel touches
    a = np.radians([10, 95, 185, 260])
    T = np.c_[12.2 + 1.125 * np.cos(a), 8.07 + 1.125 * np.sin(a)] + rng.normal(0, 0.0005, (4, 2))
    c, r, miss = puck.centre_from_touches(T, 0.71)
    check("centre from touches", abs(c[0] - 12.2) < 0.002 and abs(c[1] - 8.07) < 0.002 and
          abs(r - 1.125) < 0.002, "%.4f, %.4f r %.4f" % (c[0], c[1], r))
    try:
        puck.centre_from_touches(T[:2].tolist() + [((T[0] + T[1]) / 2 + [0.02, 0.02]).tolist()], 0.7)
        check("refuses touches on one side", False)
    except ValueError:
        check("refuses touches on one side", True)

    probing()

    if FAILS:
        print("\n%d FAILED: %s" % (len(FAILS), ", ".join(FAILS)))
        sys.exit(1)
    print("\nall checks passed")


if __name__ == "__main__":
    main()
