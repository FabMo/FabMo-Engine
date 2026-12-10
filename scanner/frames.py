"""From a point of a scan back to the camera frame it was measured in.

For working on the processing: pick a point in the viewer, see the frame
whose laser line gave it, with the line the processing finds drawn on it,
and step through the frames either side.

The cloud does not record which frame a point came from, so it is found
again: the frames whose head position puts the laser line within a
millimetre of the point are triangulated (continuous._tri, the function the
processing uses) and the one with a point nearest the picked one wins;
among equals, a frame the processing used (every n-th, line_step_in).

Limits: continuous scans from above with the head at its reference heading
(not cross / multi-heading / side scans). The line is looked for in a band
of image rows worked out here from a sample of frames, as the processing
does but not from the same sample; and at Best detail the processing
averages the frames between the used ones into each line, which the
drawing does not show - it is this one frame's line.
"""

import json
import os
import threading

import cv2
import numpy as np

IN_TO_MM = 25.4
AXES = ("x", "y", "z")
WINDOW_IN = 0.04            # frames this close (along the sweep) to the point are tried
HALF_LINE_MM = 135.0        # the laser line reaches this far either side of the head
MAX_TRY = 90

_LOCK = threading.Lock()    # one search at a time: each decodes ~50 frames
_SCANS = {}                 # capdir -> (manifest mtime, dict)


def _scan(capdir):
    path = os.path.join(capdir, "manifest.json")
    mt = os.path.getmtime(path)
    hit = _SCANS.get(capdir)
    if hit and hit[0] == mt:
        return hit[1]
    with open(path) as fh:
        man = json.load(fh)
    if man.get("kind") != "continuous" or man.get("mount") == "side":
        raise ValueError("camera frames can be looked up for continuous scans from above only")
    shots = man["shots"]
    if not shots:
        raise ValueError("the scan has no frames")
    ax = man.get("axis", "y")
    pose = np.array([[s["pose"][a] for a in AXES] for s in shots], float)
    sp = pose[:, AXES.index(ax)]
    step = float(np.median(np.abs(np.diff(sp)))) if len(sp) > 1 else 0.01
    want = float(man.get("line_step_in", 0.02))
    try:
        with open(os.path.join(capdir, "scan.json")) as fh:
            detail = json.load(fh).get("detail") or "standard"
    except (IOError, ValueError):
        detail = man.get("detail") or "standard"
    import sweep
    d = sweep.DETAIL.get(detail, sweep.DETAIL["standard"])
    if d["line_step_in"]:
        want = min(want, d["line_step_in"])
    sc = {"man": man, "shots": shots, "pose": pose, "ax": AXES.index(ax),
          "cross": 1 - AXES.index(ax) if ax in ("x", "y") else 0,
          "rows": np.array([int(s.get("row") or 0) for s in shots]),
          "turned": np.array([abs(float(s["pose"].get("b") or 0.0)) > 0.01 for s in shots]),
          "every": max(1, int(want / max(step, 1e-6) + 0.2)), "detail": detail,
          "colour": man.get("laser_color") or sweep.laser_colour(), "line_at": None}
    _SCANS.clear()                                   # one scan's manifest in memory at a time
    _SCANS[capdir] = (mt, sc)
    return sc


def _tri(capdir, sc, i, band=None):
    """Shot i -> (N, 6) x, y, z (mm, as in the cloud before levelling),
    signal, image row, image column. band: image rows to look in."""
    import continuous
    s = sc["shots"][i]
    dp = (sc["pose"][i] - sc["pose"][0]) * IN_TO_MM
    off = None
    if s.get("off_a"):
        off = (os.path.join(capdir, s["off_a"]), os.path.join(capdir, s["off_b"]),
               float(s.get("off_w", 0.0)))
    dark = os.path.join(capdir, s["img_on2"]) if s.get("img_on2") else None
    # _tri keeps the calibration it loaded and sets OpenCV to one thread, for
    # the processing's worker processes: neither may stick in the daemon
    nthreads = cv2.getNumThreads()
    try:
        return continuous._tri((i, os.path.join(capdir, s["img_on"]), None, dp, band,
                                sc["colour"], off, True, None, dark))[1]
    finally:
        continuous._CAL.pop("cal", None)
        cv2.setNumThreads(nthreads)


def _line_at(capdir, sc):
    """Where the laser line is in a frame's own coordinates: mm ahead of the
    head position along the sweep, as a function of the position along the
    line (it is a little turned and bowed in plan: 2-3 mm at its ends), and
    the band of image rows it is found in (as the processing: the rows the
    lines of a sample of frames fall in, and a margin).
    -> (polynomial coefficients, (row0, row1))"""
    if sc["line_at"] is None:
        ax, cr = sc["ax"], sc["cross"]
        n = len(sc["shots"])
        U, V, R = [], [], []
        for i in np.linspace(0, n - 1, 14).astype(int)[1:-1]:
            if not os.path.isfile(os.path.join(capdir, sc["shots"][i]["img_on"])):
                continue
            P = _tri(capdir, sc, int(i))
            if len(P) > 50:
                rel = (sc["pose"][i] - sc["pose"][0]) * IN_TO_MM
                U.append(P[:, cr] - rel[cr])
                V.append(P[:, ax] - rel[ax])
                R.append(P[:, 4])
        if not U:
            raise ValueError("the camera frames of this scan are not there (deleted, or on a USB "
                             "stick that is not plugged in), or show no laser line")
        U, V, R = np.concatenate(U), np.concatenate(V), np.concatenate(R)
        co = np.polyfit(U, V, 2)
        for _ in range(3):                           # without the points up on the part
            e = V - np.polyval(co, U)
            keep = np.abs(e - np.median(e)) < 3 * max(1.4826 * np.median(np.abs(e - np.median(e))), 0.05)
            co = np.polyfit(U[keep], V[keep], 2)
        sc["line_at"] = (co, (max(0, int(R.min()) - 120), int(R.max()) + 120))
    return sc["line_at"]


def info(capdir, i, sc=None):
    sc = sc or _scan(capdir)
    i = int(i)
    if not 0 <= i < len(sc["shots"]):
        raise ValueError("no frame %d (the scan has %d)" % (i, len(sc["shots"])))
    s = sc["shots"][i]
    same = np.flatnonzero(sc["rows"] == sc["rows"][i])
    k = int(np.searchsorted(same, i))
    nxt = lambda step: int(same[min(max(k + step, 0), len(same) - 1)])
    return {"index": i, "file": s["img_on"], "row": int(sc["rows"][i]), "rows": int(sc["rows"].max()) + 1,
            "pose": {a: round(float(v), 5) for a, v in zip(AXES, sc["pose"][i])},
            "used": i % sc["every"] == 0, "every": sc["every"], "detail": sc["detail"],
            "frames": len(sc["shots"]), "prev": nxt(-1), "next": nxt(1),
            "prev_used": nxt(-sc["every"]) // sc["every"] * sc["every"] if i % sc["every"] else nxt(-sc["every"]),
            "next_used": nxt(sc["every"]) // sc["every"] * sc["every"] if i % sc["every"] else nxt(sc["every"]),
            "exists": os.path.isfile(os.path.join(capdir, s["img_on"]))}


def locate(capdir, x, y, z=None):
    """The frame that measured the point (x, y[, z]) of the cloud, mm."""
    with _LOCK:
        sc = _scan(capdir)
        pt = np.array([float(x), float(y)])
        ax, cr = sc["ax"], sc["cross"]
        if ax > 1:
            raise ValueError("camera frames can be looked up for sweeps along X or Y only")
        rel = (sc["pose"] - sc["pose"][0]) * IN_TO_MM
        co, band = _line_at(capdir, sc)
        u = pt[cr] - rel[:, cr]                      # the point's position along each frame's line
        miss = np.abs(rel[:, ax] + np.polyval(co, u) - pt[ax])      # the line's distance from the point
        reach = (np.abs(u) < HALF_LINE_MM) & ~sc["turned"]
        used = np.arange(len(miss)) % sc["every"] == 0
        step_mm = float(np.median(np.abs(np.diff(rel[:, ax])))) or 0.05

        def have(i):
            return os.path.isfile(os.path.join(capdir, sc["shots"][i]["img_on"]))

        found, tried = [], set()

        def attempt(cand):
            for i in cand:
                i = int(i)
                if i in tried or not have(i):
                    continue
                tried.add(i)
                P = _tri(capdir, sc, i, band)
                if not len(P):
                    continue
                d = np.hypot(P[:, 0] - pt[0], P[:, 1] - pt[1])
                k = int(np.argmin(d))
                found.append((float(d[k]), i, float(P[k, 5]), float(P[k, 4]), float(P[k, 2]), len(P)))

        # first the frames the processing used whose line passes nearest the
        # point (one or two a row that sees it); only if none of them has the
        # point, every frame within a millimetre
        c1 = np.flatnonzero(reach & used & (miss < 0.75 * sc["every"] * step_mm))
        attempt(c1[np.argsort(miss[c1])][:12])
        if not found or min(f[0] for f in found) > 0.05:
            c2 = np.flatnonzero(reach & (miss < WINDOW_IN * IN_TO_MM))
            attempt(c2[np.argsort(miss[c2])][:MAX_TRY])
        if not found:
            if not len(np.flatnonzero(reach & (miss < WINDOW_IN * IN_TO_MM))):
                raise ValueError("no camera frame was taken with the laser line at that point")
            raise ValueError("the camera frames of this scan are not there (deleted, or on a USB "
                             "stick that is not plugged in), or show no laser line near that point")
        best = min(f[0] for f in found)
        # among frames that fit equally well, one the processing used
        ok = [f for f in found if f[0] <= best + 0.06]
        ok.sort(key=lambda f: (f[1] % sc["every"] != 0, f[0]))
        d, i, col, row, zf, n = ok[0]
        out = info(capdir, i, sc)
        out.update(match_mm=round(d, 3), pixel=[round(col, 2), round(row, 2)], n_points=n,
                   tried=len(tried), point=[float(x), float(y)] + ([float(z)] if z is not None else []))
        return out


def image(capdir, i, overlay=True, mark=None, gain=1.0, quality=88):
    """JPEG of frame i; overlay: the laser line the processing finds in it
    (green, one dot a column); mark: (column, row) of the picked point;
    gain: brightened by this factor (the scan exposure leaves all but the
    line nearly black)."""
    with _LOCK:
        sc = _scan(capdir)
        i = int(i)
        if not 0 <= i < len(sc["shots"]):
            raise ValueError("no frame %d" % i)
        path = os.path.join(capdir, sc["shots"][i]["img_on"])
        img = cv2.imread(path)
        if img is None:
            raise ValueError("frame %s cannot be read" % sc["shots"][i]["img_on"])
        n = 0
        if gain and abs(gain - 1.0) > 1e-3:
            img = cv2.convertScaleAbs(img, alpha=float(min(max(gain, 0.1), 64.0)), beta=0)
        if overlay:
            P = _tri(capdir, sc, i, _line_at(capdir, sc)[1])
            n = len(P)
            if n:
                r = np.clip(np.round(P[:, 4]).astype(int), 0, img.shape[0] - 1)
                c = np.clip(np.round(P[:, 5]).astype(int), 0, img.shape[1] - 1)
                img[r, c] = (0, 255, 0)
        if mark is not None:
            c0, r0 = int(round(mark[0])), int(round(mark[1]))
            for rad, col in ((14, (0, 0, 0)), (13, (0, 255, 255))):
                cv2.circle(img, (c0, r0), rad, col, 1, cv2.LINE_AA)
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                cv2.line(img, (c0 + 18 * dx, r0 + 18 * dy), (c0 + 30 * dx, r0 + 30 * dy),
                         (0, 255, 255), 1, cv2.LINE_AA)
        ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, int(quality)])
        if not ok:
            raise ValueError("frame could not be encoded")
        return buf.tobytes(), n


if __name__ == "__main__":
    import sys
    import time
    t = time.time()
    r = locate(sys.argv[1], float(sys.argv[2]), float(sys.argv[3]))
    print(json.dumps(r), "%.1f s" % (time.time() - t))
