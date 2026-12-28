"""Check a cut against its toolpath, from a scan of it.

The idea (Brian, Dec 2026): run the first moves of a job, pause, take a quick
laser scan of what was cut and compare depth, width and position with what
the toolpath asked for, before committing the rest of the sheet.

This is the measuring half only. It takes an ordinary processed scan (the
height grid in surface.bin) and the centreline the bit was sent along, and
measures the groove it finds there. Pausing the job, moving the head over the
cut and taking the scan are not here.

How a groove is measured: every `station_mm` along the path a profile is read
ACROSS the path. The uncut surface is the median of the two flanks; the floor
is the low part of the middle; the walls are where the profile crosses half
the depth. From those: depth, width, and how far the middle of the groove sits
to the side of the path. Sideways offsets from stretches running in different
directions are combined into one XY shift of the cut.

Everything is in mm, in the scan's coordinates (machine work XY).
"""

import json
import os

import numpy as np

# how close a measurement must be to be called a match (guesses, to be tuned
# on real cuts): a laser scan resolves about this well across a narrow slot
TOLERANCE_MM = {"depth": 0.5, "width": 0.5, "position": 0.5}


def load_surface(capdir):
    """(grid [row=y, col=x] of heights with NaN where nothing was seen,
    origin (x, y) of cell [0, 0], cell size) from a processed scan."""
    with open(os.path.join(capdir, "scan.json")) as fh:
        meta = json.load(fh)["surface"]
    g = np.fromfile(os.path.join(capdir, "surface.bin"), "<f4").reshape(
        meta["height"], meta["width"]).astype(float)
    return g, np.array(meta["origin_mm"][:2], float), float(meta["cell_mm"])


def _sample(grid, origin, cell, pts):
    """Heights at XY points (nearest cell; NaN outside the scan)."""
    ij = np.floor((pts - origin) / cell).astype(int)
    h, w = grid.shape
    ok = (ij[:, 0] >= 0) & (ij[:, 0] < w) & (ij[:, 1] >= 0) & (ij[:, 1] < h)
    z = np.full(len(pts), np.nan)
    z[ok] = grid[ij[ok, 1], ij[ok, 0]]
    return z


def _crossing(t, z, level, i_in, step):
    """Walk from index i_in (inside the groove) outward by `step` to where the
    profile rises through `level`; the position, interpolated. None if the
    profile runs out or has a hole first."""
    i = i_in
    while 0 <= i + step < len(z):
        a, b = z[i], z[i + step]
        if np.isnan(b):
            return None
        if b >= level:
            f = (level - a) / (b - a) if b != a else 0.0
            return t[i] + f * (t[i + step] - t[i])
        i += step
    return None


def _stations(path, dia, station_mm):
    """Points along the path to measure at: (position, unit direction), kept
    clear of the path's ends and corners, where the bit's round end or the
    other leg of the corner would be in the profile."""
    out = []
    keep = 0.75 * dia
    for a, b in zip(path[:-1], path[1:]):
        L = float(np.hypot(*(b - a)))
        if L < 2 * keep + 1e-6:
            continue
        d = (b - a) / L
        n = max(1, int((L - 2 * keep) / station_mm) + 1)
        for s in np.linspace(keep, L - keep, n):
            out.append((a + d * s, d))
    return out


def measure(grid, origin, cell, path_mm, bit_dia_mm, depth_mm, station_mm=1.0, tol=None):
    """Measure the groove along path_mm (list of [x, y]) and compare it with a
    cut `depth_mm` deep by a bit `bit_dia_mm` across. Returns a dict (see
    `summary` and `stations`)."""
    tol = dict(TOLERANCE_MM, **(tol or {}))
    path = np.asarray(path_mm, float)[:, :2]
    dia, depth = float(bit_dia_mm), abs(float(depth_mm))
    if len(path) < 2 or not dia > 0 or not depth > 0:
        raise ValueError("a path of two or more points, a bit diameter and a depth are needed")
    reach = dia / 2 + max(dia, 4.0)             # how far each side the profile runs
    flank_from = dia / 2 + min(dia / 2, 1.5)    # the uncut surface is judged from beyond here
    step = min(cell, 0.25)
    t = np.arange(-reach, reach + step / 2, step)
    stations, skipped = [], {"outside_scan": 0, "no_groove": 0, "floor_not_seen": 0}
    for p, d in _stations(path, dia, station_mm):
        nrm = np.array([-d[1], d[0]])           # to the LEFT of the direction of travel
        z = _sample(grid, origin, cell, p + t[:, None] * nrm)
        left, right = z[t > flank_from], z[t < -flank_from]
        if np.isfinite(left).mean() < 0.5 or np.isfinite(right).mean() < 0.5:
            skipped["outside_scan"] += 1
            continue
        top = float(np.nanmedian(np.r_[left, right]))
        mid = np.abs(t) <= dia / 2 + 1.0
        zm = np.where(mid, z, np.nan)
        if np.isfinite(zm[mid]).mean() < 0.3:
            skipped["floor_not_seen"] += 1      # shadowed: the laser or camera could not see in
            continue
        i_min = int(np.nanargmin(zm))
        # the floor: the low tenth of what was seen in the middle (one noisy
        # cell is not the floor, and neither are the walls)
        d_found = top - float(np.nanpercentile(zm[mid], 10))
        if d_found < max(0.15, 0.2 * depth):
            skipped["no_groove"] += 1
            continue
        level = top - d_found / 2
        lo = _crossing(t, z, level, i_min, -1)
        hi = _crossing(t, z, level, i_min, +1)
        st = {"x": round(float(p[0]), 3), "y": round(float(p[1]), 3),
              "depth_mm": round(d_found, 3), "width_mm": None, "offset_mm": None,
              "normal": [float(nrm[0]), float(nrm[1])]}
        if lo is not None and hi is not None:
            st["width_mm"] = round(float(hi - lo), 3)
            st["offset_mm"] = round(float((hi + lo) / 2), 3)    # + = left of the path
        stations.append(st)

    out = {"expected": {"depth_mm": depth, "width_mm": dia}, "tolerance_mm": tol,
           "stations": stations, "skipped": skipped, "summary": None, "match": None,
           "message": ""}
    if len(stations) < 3:
        why = max(skipped, key=skipped.get) if any(skipped.values()) else "path_too_short"
        out["message"] = {
            "outside_scan": "The scan does not cover the cut.",
            "no_groove": "No cut was found along the path.",
            "floor_not_seen": "The bottom of the cut is not visible in the scan.",
            "path_too_short": "The path is too short to measure.",
        }[why]
        if why == "no_groove":
            out["match"] = False
        return out

    dep = np.array([s["depth_mm"] for s in stations])
    wid = np.array([s["width_mm"] for s in stations if s["width_mm"] is not None])
    walls = [s for s in stations if s["offset_mm"] is not None]
    sm = {"stations": len(stations),
          "depth_mm": round(float(np.median(dep)), 3),
          "depth_error_mm": round(float(np.median(dep)) - depth, 3),
          "depth_spread_mm": round(float(np.percentile(dep, 90) - np.percentile(dep, 10)), 3),
          "width_mm": None, "width_error_mm": None, "shift_mm": None, "shift_known": "none"}
    if len(wid) >= 3:
        sm["width_mm"] = round(float(np.median(wid)), 3)
        sm["width_error_mm"] = round(float(np.median(wid)) - dia, 3)
        # one XY shift that explains every sideways offset: offset = normal . shift
        N = np.array([s["normal"] for s in walls])
        o = np.array([s["offset_mm"] for s in walls])
        sv = np.linalg.svd(N, compute_uv=False)
        if sv[-1] > 0.2 * sv[0]:                 # stretches in more than one direction
            shift = np.linalg.lstsq(N, o, rcond=None)[0]
            sm["shift_known"] = "xy"
        else:                                    # a straight cut: only across it is known
            n0 = N[0]
            shift = n0 * float(np.median(o * (N @ n0)))
            sm["shift_known"] = "across"
        sm["shift_mm"] = [round(float(shift[0]), 3), round(float(shift[1]), 3)]
        sm["shift_size_mm"] = round(float(np.hypot(*shift)), 3)
    for s in stations:
        del s["normal"]
    out["summary"] = sm

    bad = []
    if abs(sm["depth_error_mm"]) > tol["depth"]:
        bad.append("depth is %.2f mm %s" % (abs(sm["depth_error_mm"]),
                                             "too deep" if sm["depth_error_mm"] > 0 else "too shallow"))
    if sm["width_error_mm"] is not None and abs(sm["width_error_mm"]) > tol["width"]:
        bad.append("width is %.2f mm %s" % (abs(sm["width_error_mm"]),
                                             "too wide" if sm["width_error_mm"] > 0 else "too narrow"))
    if sm["shift_mm"] is not None and sm["shift_size_mm"] > tol["position"]:
        bad.append("position is off by %.2f mm (X %+.2f, Y %+.2f)" % (
            sm["shift_size_mm"], sm["shift_mm"][0], sm["shift_mm"][1]))
    out["match"] = not bad
    if bad:
        out["message"] = "The cut does not match the toolpath: " + "; ".join(bad) + "."
    elif sm["width_mm"] is None:
        out["message"] = "Depth matches the toolpath; the walls were not clear enough to check width and position."
    else:
        out["message"] = "The cut matches the toolpath."
    return out


def check_scan(capdir, path, bit_dia, depth, units="in", **kw):
    """measure() on a scan folder, with the path, bit and depth given in the
    job's units ("in" or "mm")."""
    k = 25.4 if str(units).lower().startswith("in") else 1.0
    grid, origin, cell = load_surface(capdir)
    out = measure(grid, origin, cell, np.asarray(path, float)[:, :2] * k,
                  float(bit_dia) * k, float(depth) * k, **kw)
    out["units_given"] = "in" if k != 1.0 else "mm"
    return out
