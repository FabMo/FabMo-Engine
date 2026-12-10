"""Laser line check: how bright, how wide and how complete the laser line is
in the camera at the scan exposure, for setting the laser's brightness and
focus by hand. The daemon's "linecheck" job switches the laser on and calls
measure() on each frame until stopped; the app shows picture() and the
numbers.

Why it matters: the camera's JPEG stores a dim line mostly in its colour
planes, in coarse steps (a blue line of level 30 came out with 0.26 px of
random error a frame, 0.16 mm of height; 2026-12-10). A brighter line loses
less to that; a clipped one has a flat top and no centre. The line is also
brightest when it is thinnest, so the same number finds the focus."""
import time

import cv2
import numpy as np

import stripe

CLIP = 245                # laser channel from here on is clipped
# Provisional (2026-12-10, not yet backed by a noise measurement at several
# brightnesses): the peak of the line, median over its length, 0-255.
DIM_BELOW = 80
GOOD_FROM = 120
CLIPPED_MAX = 0.03        # more of the line than this clipped: too bright
HALF = 14                 # rows either side of the line that are looked at

LAST = {"t": 0.0, "jpg": None, "m": None}


def measure(frame, colour="red"):
    """-> dict: found (share of the image width with a line), peak (median
    over the line of its highest laser-channel value, 0-255), peak_lo /
    peak_hi (10th / 90th percentile), clipped (share of the line at CLIP or
    more), width_px (median width at half height), verdict, text; and the
    line itself as "_pts" for picture()."""
    cm, _cf = stripe.channels(colour)
    pts = stripe.extract_on_only(frame, colour=colour)
    h, w = frame.shape[:2]
    m = {"found": 0.0, "peak": 0, "peak_lo": 0, "peak_hi": 0, "clipped": 0.0, "width_px": 0.0,
         "verdict": "none", "text": "No laser line found in the picture", "_pts": pts}
    if len(pts) < 50:
        return m
    c = pts[:, 1].astype(int)
    r = np.clip(np.round(pts[:, 0]).astype(int), HALF, h - HALF - 1)
    prof = np.stack([frame[r + o, c, cm] for o in range(-HALF, HALF + 1)], 1).astype(np.float32)
    base = np.minimum(prof[:, :3].mean(1), prof[:, -3:].mean(1))
    pk = prof.max(1)
    above = prof - base[:, None] > 0.5 * (pk - base)[:, None]
    m.update(found=round(len(pts) / float(w), 3), peak=int(np.median(pk)),
             peak_lo=int(np.percentile(pk, 10)), peak_hi=int(np.percentile(pk, 90)),
             clipped=round(float((pk >= CLIP).mean()), 3),
             width_px=round(float(np.median(above.sum(1))), 1), _pk=pk, _c=c)
    if m["clipped"] > CLIPPED_MAX:
        m.update(verdict="bright", text="Too bright: %d%% of the line is clipped. Turn the laser down"
                 % round(100 * m["clipped"]))
    elif m["peak"] < DIM_BELOW:
        m.update(verdict="dim", text="Too dim (%d of 255). Turn the laser up" % m["peak"])
    elif m["peak"] < GOOD_FROM:
        m.update(verdict="low", text="Usable, on the dim side (%d of 255)" % m["peak"])
    else:
        m.update(verdict="good", text="Good (%d of 255)" % m["peak"])
    return m


def picture(frame, m, width=1000, strip=90, plot=150):
    """JPEG bytes: the band of the frame around the line (as the camera has
    it, no brightening) over a plot of the line's peak along its length,
    with the good range shaded and the clip level marked."""
    h, w = frame.shape[:2]
    pts = m.get("_pts")
    row = int(np.median(pts[:, 0])) if pts is not None and len(pts) else h // 2
    half = int(strip * w / width / 2)
    r0 = max(0, min(h - 2 * half, row - half))
    top = cv2.resize(frame[r0:r0 + 2 * half], (width, strip), interpolation=cv2.INTER_AREA)
    g = np.full((plot, width, 3), 24, np.uint8)
    y = lambda v: int(plot - 6 - (plot - 12) * v / 255.0)
    cv2.rectangle(g, (0, y(CLIP)), (width, y(GOOD_FROM)), (40, 70, 40), -1)
    cv2.line(g, (0, y(CLIP)), (width, y(CLIP)), (60, 60, 220), 1)
    cv2.line(g, (0, y(DIM_BELOW)), (width, y(DIM_BELOW)), (90, 90, 90), 1)
    if "_pk" in m:
        x = (m["_c"] * (width / float(w))).astype(int)
        for xi, v in zip(x[::2], m["_pk"][::2]):
            g[min(plot - 1, max(0, y(v))), min(width - 1, xi)] = (235, 235, 235)
    ok, buf = cv2.imencode(".jpg", np.vstack([top, g]), [cv2.IMWRITE_JPEG_QUALITY, 88])
    return buf.tobytes()


def public(m):
    return {k: v for k, v in m.items() if not k.startswith("_")}


def update(frame, colour):
    m = measure(frame, colour)
    LAST.update(t=time.time(), jpg=picture(frame, m), m=public(m))
    return m
