"""Find the head height at which the laser line is sharpest on the part.

The laser's focus is fixed (and so is the camera's: camera_focus, which the
lens calibration belongs to), and it is sharp over a short range of
distance only. Instead of refocusing the laser for every part, the head is
moved in Z until the surface that matters is at that distance.

How it is used: put the head so that the laser line lies across the part of
the object whose height stands for the detail wanted, in the MIDDLE of the
picture, and LOWER the head as far as is safe. search() goes up to the Z
switch (zref.probe - the search is then also a height check), comes down in
steps to where the head was put, measuring the line's width at each stop,
looks again in fine steps around the best one, and leaves the head there.
It never goes lower than where it started.

What is measured (measure()): the line's width at half its height, in the
middle `band` of the picture, median over the columns and over a few
frames. A nearer surface is also a larger picture of the same line, so
with a laser calibration the width is turned into millimetres on the
surface (pixels x distance / focal length) before stops are compared;
without one (focus is found BEFORE calibrating) it stays in pixels, which
favours the far end by a few per cent over the search.
"""
import json
import os
import time

import cv2
import numpy as np

import stripe

HERE = os.path.dirname(os.path.abspath(__file__))
HALF = 30                 # rows either side of the line that are looked at
MIN_COLS = 40             # columns of the band that must show a line
FRAMES = 3                # frames per stop
SETTLE_S = 0.35
MIN_SPAN_IN = 0.2         # less room than this between the start and the top: nothing to search
COARSE_STOPS = 20         # at most about this many stops on the way down
APPROACH_IN = 0.05        # the best height is always arrived at from this far above

LAST = {"t": 0.0, "jpg": None}


def _widths(prof):
    """Width at half height of each row of prof (one line profile per
    column, across the line), by interpolating the two crossings; NaN where
    the profile does not come down on both sides."""
    n, L = prof.shape
    base = np.minimum(prof[:, :3].mean(1), prof[:, -3:].mean(1))
    pk = prof.max(1)
    a = prof - (base + 0.5 * (pk - base))[:, None]
    i0 = prof.argmax(1)[:, None]
    idx = np.arange(L)[None, :]
    left = np.where((a <= 0) & (idx < i0), idx, -1).max(1)
    right = np.where((a <= 0) & (idx > i0), idx, L).min(1)
    ok = (left >= 0) & (right < L) & (pk - base > 4)
    r = np.arange(n)
    l, rr = np.clip(left, 0, L - 2), np.clip(right, 1, L - 1)
    with np.errstate(divide="ignore", invalid="ignore"):
        xl = l + (0 - a[r, l]) / (a[r, l + 1] - a[r, l])
        xr = rr - 1 + a[r, rr - 1] / (a[r, rr - 1] - a[r, rr])
    w = (xr - xl).astype(np.float32)
    w[~ok] = np.nan
    return w, pk


def _range_mm(row, col, cal):
    """Distance along the camera's axis to the laser sheet at a pixel, and
    the focal length in pixels (None, None without a calibration)."""
    if cal is None:
        return None, None
    d = cv2.undistortPoints(np.array([[[float(col), float(row)]]], np.float32),
                            cal["K"], cal["D"]).ravel()
    ray = np.array([d[0], d[1], 1.0])
    den = float(cal["m"] @ ray)
    if abs(den) < 1e-9:
        return None, None
    z = cal["c"] / den
    return (z, float(cal["K"][1, 1])) if z > 0 else (None, None)


def load_cal():
    """Lens + laser sheet in the camera's frame, or None when either is
    missing (the mount is not needed for a distance from the camera)."""
    try:
        with open(os.path.join(HERE, "camera.json")) as fh:
            cam = json.load(fh)
        with open(os.path.join(HERE, "laser.json")) as fh:
            las = json.load(fh)
        return {"K": np.array(cam["camera_matrix"]), "D": np.array(cam["dist_coeffs"]),
                "m": np.array(las["plane_normal_cam"]), "c": float(las["plane_offset_mm"])}
    except (IOError, ValueError, KeyError):
        return None


def measure(frame, colour="red", band=0.3, cal=None):
    """The line in the middle `band` (share of the picture's width) of one
    frame -> dict with width_px, width_mm (None without cal), peak, clipped,
    cols (columns with a line), row; or None when there is no line there."""
    cm, _cf = stripe.channels(colour)
    pts = stripe.extract_on_only(frame, colour=colour)
    h, w = frame.shape[:2]
    c0, c1 = w * (0.5 - band / 2.0), w * (0.5 + band / 2.0)
    if len(pts):
        pts = pts[(pts[:, 1] >= c0) & (pts[:, 1] < c1)]
    if len(pts) < MIN_COLS:
        return None
    c = pts[:, 1].astype(int)
    r = np.clip(np.round(pts[:, 0]).astype(int), HALF, h - HALF - 1)
    prof = np.stack([frame[r + o, c, cm] for o in range(-HALF, HALF + 1)], 1).astype(np.float32)
    wd, pk = _widths(prof)
    good = np.isfinite(wd)
    if good.sum() < MIN_COLS:
        return None
    row, col = float(np.median(pts[:, 0])), float(np.median(pts[:, 1]))
    m = {"width_px": float(np.median(wd[good])), "width_mm": None, "peak": int(np.median(pk[good])),
         "clipped": float((pk[good] >= 245).mean()), "cols": int(good.sum()), "row": row}
    z, f = _range_mm(row, col, cal)
    if z is not None:
        m["width_mm"] = m["width_px"] * z / f
        m["range_mm"] = z
    return m


def picture(frame, m, band, width=640, strip=120):
    """JPEG: the stretch of the frame around the line, the band marked."""
    h, w = frame.shape[:2]
    row = int(m["row"]) if m else h * 3 // 4
    half = int(strip * w / width / 2)
    r0 = max(0, min(h - 2 * half, row - half))
    img = cv2.resize(frame[r0:r0 + 2 * half], (width, strip), interpolation=cv2.INTER_AREA)
    for x in (0.5 - band / 2.0, 0.5 + band / 2.0):
        cv2.line(img, (int(x * width), 0), (int(x * width), strip), (80, 220, 80), 1)
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return buf.tobytes() if ok else None


def _stop(fabmo, grab, z, colour, band, cal, extra=None):
    """Go to z, measure FRAMES frames -> one reading (median of them).
    extra(row | None) -> dict: further readings taken at this stop, kept
    with it (row: where the line is in the picture, None when not seen)."""
    out = _stop_line(fabmo, grab, z, colour, band, cal)
    if extra is not None:
        out.update(extra(out.pop("_row", None)) or {})
    out.pop("_row", None)
    return out


def _stop_line(fabmo, grab, z, colour, band, cal):
    fabmo.goto(z=z)
    time.sleep(SETTLE_S)
    ms, frame, m = [], None, None
    for _ in range(FRAMES):
        frame = grab()
        m = measure(frame, colour, band, cal)
        if m is not None:
            ms.append(m)
    LAST.update(t=time.time(), jpg=picture(frame, m, band))
    if len(ms) < (FRAMES + 1) // 2:
        return {"z": round(z, 4), "width": None,
                "_row": float(np.median([x["row"] for x in ms])) if ms else None}
    key = "width_mm" if ms[0]["width_mm"] is not None else "width_px"
    out = {"z": round(z, 4), "width": round(float(np.median([x[key] for x in ms])), 3),
           "width_px": round(float(np.median([x["width_px"] for x in ms])), 2),
           "peak": int(np.median([x["peak"] for x in ms])),
           "clipped": round(float(np.median([x["clipped"] for x in ms])), 3),
           "unit": "mm" if key == "width_mm" else "px",
           "_row": float(np.median([x["row"] for x in ms]))}
    if ms[0].get("range_mm") is not None:
        out["range_mm"] = round(float(np.median([x["range_mm"] for x in ms])), 1)
    return out


def _best(stops):
    """The sharpest height from the stops around the minimum: the vertex of
    a parabola through them when they bend the right way, else the best
    stop itself. -> (z, width there)"""
    got = [s for s in stops if s["width"] is not None]
    i = min(range(len(got)), key=lambda k: got[k]["width"])
    zb, wb = got[i]["z"], got[i]["width"]
    near = sorted(got, key=lambda s: abs(s["z"] - zb))[:5]
    if len(near) >= 3:
        z = np.array([s["z"] for s in near]) - zb
        a, b, c = np.polyfit(z, [s["width"] for s in near], 2)
        if a > 0:
            v = float(np.clip(-b / (2 * a), z.min(), z.max()))
            return zb + v, float(a * v * v + b * v + c)
    return zb, wb


MIN_RANGE_MM = 60.0       # going down: stop when the surface is this near the camera
RISE = 1.15               # going down: stop once the line is this much wider than its narrowest


def search(fabmo, grab, laser_out, colour, note, progress, check_abort, band=0.3, ref=None,
           down_to=None, extra=None):
    """Described at the top. ref: the zref.probe(back=False) reading made
    just before (the head is at the pull-back under the switch) with
    "start_z", the height the head was put at. Without a Z switch there is
    no safe range to search, and the search is refused.
    down_to: search DOWNWARD instead, from where the head is (ref made with
    back=True) to this Z at the lowest, in 0.1 steps - for a focus below the
    reach of the normal search. It stops going down as soon as the line has
    clearly widened again (RISE, two stops running), is lost for two stops,
    or the surface is within MIN_RANGE_MM of the camera. Only with an
    operator's word that the way down is clear.
    -> {"z", "below_in", "width", "unit", "stops": [...], "at_end": None |
    "low" | "high", "text"}; the head is left at the best height."""
    if ref is None:
        raise RuntimeError("finding the focus needs the Z switch: the search runs between the "
                           "top of the travel and where the head was put")
    z_low, z_top = float(ref["start_z"]), float(ref["rest_z"])
    home_z = z_low
    if down_to is not None:
        z_top, z_low = z_low, float(down_to)
    span = z_top - z_low
    if down_to is not None and span < MIN_SPAN_IN:
        raise RuntimeError("the head is already at the lowest height allowed (Z %.3f)" % z_low)
    if span < MIN_SPAN_IN:
        raise RuntimeError("the head is at the top of its travel: lower it to the closest that "
                           "is safe over the part, then search again (the search only goes up "
                           "from there)")
    cal = load_cal()
    step = 0.1 if span > 1.0 else 0.05
    step = max(step, span / COARSE_STOPS) if down_to is None else 0.1
    n = max(1, int(round(span / step)))
    coarse_z = [z_top - span * i / n for i in range(n + 1)]
    fine_n = 10
    total = len(coarse_z) + fine_n + 1
    stops, done, finished = [], 0, False
    fabmo.set_output(laser_out, 1)
    try:
        for z in coarse_z:
            check_abort()
            note("Finding focus: coarse steps down (%d of %d)" % (done + 1, len(coarse_z)))
            stops.append(dict(_stop(fabmo, grab, z, colour, band, cal, extra), stage="coarse"))
            done += 1
            progress(done, total)
            if down_to is not None:
                seen = [x["width"] for x in stops if x["width"] is not None]
                last2 = [x["width"] for x in stops[-2:]]
                if len(seen) >= 4 and len(last2) == 2 and (
                        all(w is None for w in last2) or
                        all(w is not None and w > RISE * min(seen) for w in last2)):
                    break
                if (stops[-1].get("range_mm") or 1e9) < MIN_RANGE_MM:
                    break
        z_low = min(x["z"] for x in stops)      # as far down as it went
        got = [s for s in stops if s["width"] is not None]
        if len(got) < 3:
            raise RuntimeError("no laser line in the middle of the picture at %s - put the line "
                               "across the part, in the middle of the camera's view"
                               % ("any height" if not got else "enough heights"))
        zc = min(got, key=lambda s: s["width"])["z"]
        hi, lo = min(z_top, zc + step), max(z_low, zc - step)
        fine_z = [hi - (hi - lo) * i / fine_n for i in range(fine_n + 1)]
        fabmo.goto(z=min(z_top, hi + APPROACH_IN))
        for k, z in enumerate(fine_z):
            check_abort()
            note("Finding focus: fine steps (%d of %d)" % (k + 1, len(fine_z)))
            stops.append(dict(_stop(fabmo, grab, z, colour, band, cal, extra), stage="fine"))
            done += 1
            progress(min(done, total), total)
        fine = [s for s in stops if s["stage"] == "fine"]
        zb, wb = _best(fine if sum(s["width"] is not None for s in fine) >= 3 else stops)
        zb = float(np.clip(zb, z_low, z_top))
        note("Finding focus: going to the sharpest height")
        fabmo.goto(z=min(z_top, zb + APPROACH_IN))
        s = fabmo.goto(z=zb)
        finished = True
    finally:
        try:
            fabmo.set_output(laser_out, 0)
        finally:
            if not finished and not _aborting(check_abort):
                fabmo.goto(z=home_z)        # a failed search leaves the head where it was put
    unit = got[0]["unit"]
    tol = max(0.02, 0.5 * step / 5)
    at_end = "low" if zb - z_low < tol else "high" if z_top - zb < tol else None
    below = float(ref["switch_z"]) - s["posz"]
    text = "Sharpest at Z %.3f (%.3f in below the switch): line %.2f %s wide" % (
        s["posz"], below, wb, unit)
    if at_end == "low":
        text += ". That is the LOWEST the search could go - the true focus is probably lower: " \
                "lower the head if there is room, and search again"
    elif at_end == "high":
        text += ". That is the TOP of the travel - the surface is closer than the focus"
    # stop-to-stop scatter is a few per cent: a real focus has the line clearly
    # wider (8%) at both ends of the search than at its narrowest
    cs = [x for x in stops if x["width"] is not None and x["stage"] == "coarse"]
    widths = [x["width"] for x in cs]
    lo_w, hi_w = min(widths), max(widths)
    ends = (np.median(widths[:2]), np.median(widths[-2:]))
    flat = at_end is None and min(ends) < 1.08 * lo_w
    if flat:
        text = "No clear focus between Z %.3f and Z %.3f: the line's width hardly changed " \
               "(%.2f to %.2f %s), so the head was left at the narrowest reading, Z %.3f, which " \
               "is not a real optimum. The focus is probably outside this range - lower the " \
               "head if there is room, and search again" % (z_low, z_top, lo_w, hi_w, unit, s["posz"])
    near = min((x for x in stops if x["width"] is not None), key=lambda x: abs(x["z"] - zb))
    if near.get("clipped", 0) > 0.2:
        text += ". CAUTION: %d%% of the line is clipped there (too bright for the camera on " \
                "this surface), which widens the reading - search on a darker, matte surface " \
                "for a height that can be trusted" % round(100 * near["clipped"])
    return {"z": round(s["posz"], 4), "below_in": round(below, 4), "width": round(wb, 3),
            "unit": unit, "stops": stops, "at_end": at_end or ("flat" if flat else None), "text": text,
            "start_z": round(z_low, 4), "when": time.strftime("%Y-%m-%d %H:%M:%S")}


def _aborting(check_abort):
    try:
        check_abort()
        return False
    except Exception:
        return True
