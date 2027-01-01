"""Where the head's camera looks: a picture that knows where it is.

A picture from the head camera is only useful for setting something up or
checking a cut if a spot in it can be named in the machine's own numbers.
"Sight" is what that takes, for one head (the bit, or the burning laser):

    point on the surface = head position + offset + A . (u, v)

(u, v) is a pixel measured from the centre of the lens-corrected picture
(x right, y down - vision.py's convention), A is 2x2 in mm per pixel (it
carries scale, the camera's turn about Z and the flip between picture and
machine), and offset is how far the centre of the picture is from where the
head itself is, in mm. All of it belongs to one height of the head above the
surface; see at_height().

It is found from ONE MARK the head made (a poke of the bit, a dot burned by
the laser) seen from a handful of head positions: every view of the mark is
two equations, mark = position + offset + A . (u, v), and A and offset are
their least-squares answer (solve()). No lens model, no mount.json and no
puck are needed, which is why this is the first way of knowing where the
camera looks; camera.json only makes it hold across the whole picture
(straight lines straight) and lets the scale follow a change of height.

Kept in sight.json next to the other calibration files:
    {"heads": {"bit": {"A_mm_per_px": [[..],[..]], "offset_mm": [x, y],
                       "z_above_mm": h, "size": [w, h], "focal_px": f|null,
                       "rms_mm": r, "views": n, "when": "..."}}}

Nothing here moves the machine, opens the camera or switches a laser.
"""

import json
import math
import os
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
SIGHT_FILE = os.path.join(HERE, "sight.json")
HEADS = ("bit", "laser")

MIN_VIEWS = 4
MIN_SPREAD_PX = 40.0        # the mark must have been seen this far apart, both ways
MAX_RMS_MM = 0.5            # a worse fit than this is not a mark seen square-on
HEIGHT_TOL_MM = 0.5         # a picture taken this far from the calibrated height is "as calibrated"


def mm_per(unit):
    return 1.0 if str(unit or "").lower().startswith("mm") else 25.4


# ------------------------------------------------------------------ the file

def load(path=None):
    try:
        with open(path or SIGHT_FILE) as fh:
            d = json.load(fh)
        return d if isinstance(d.get("heads"), dict) else {"heads": {}}
    except (OSError, ValueError, AttributeError):
        return {"heads": {}}


def head(name, path=None):
    """The sight of one head, or None when it has not been found."""
    return load(path)["heads"].get(name)


def save(name, entry, path=None):
    if name not in HEADS:
        raise ValueError("no head called %r (bit or laser)" % (name,))
    path = path or SIGHT_FILE
    d = load(path)
    d["heads"][name] = entry
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(d, fh, indent=1)
    os.replace(tmp, path)
    return entry


# ------------------------------------------------------------------ solving

def solve(views, mark, unit, z_above, size, focal_px=None):
    """A and offset from views of one mark.

    views    [{"x", "y", "u", "v"}]: the head's position (machine units) and
             the mark's pixel from the picture's centre, one per picture
    mark     {"x", "y"}: where the head was when it made the mark
    unit     "in" or "mm": the unit of the positions
    z_above  head Z minus the surface's Z when the pictures were taken
    size     (w, h) of the pictures the pixels were measured in
    Raises ValueError, in words for the person, when the views cannot give
    an answer or give a poor one."""
    k = mm_per(unit)
    if len(views) < MIN_VIEWS:
        raise ValueError("the mark has to be seen from at least %d places (%d given)" % (MIN_VIEWS, len(views)))
    uv = np.array([[float(v["u"]), float(v["v"])] for v in views])
    pos = np.array([[float(v["x"]), float(v["y"])] for v in views]) * k
    m = np.array([float(mark["x"]), float(mark["y"])]) * k
    c = uv - uv.mean(axis=0)
    sv = np.linalg.svd(c, compute_uv=False)
    spread = sv / math.sqrt(len(views))
    if spread[-1] < MIN_SPREAD_PX:
        raise ValueError("the mark was seen along one line only, or hardly moved in the picture: "
                         "it has to move both across and up the picture")
    # mark - position = offset + A . (u, v), one pair of equations per view
    G = np.hstack([np.ones((len(views), 1)), uv])
    sol, _, _, _ = np.linalg.lstsq(G, m - pos, rcond=None)
    offset, A = sol[0], sol[1:].T
    miss = (G @ sol) - (m - pos)
    rms = float(np.sqrt((miss ** 2).sum(axis=1).mean()))
    sx, sy = np.linalg.norm(A[:, 0]), np.linalg.norm(A[:, 1])
    if not (sx > 0 and sy > 0) or abs(np.linalg.det(A)) < 1e-12:
        raise ValueError("the views do not give a scale for the picture")
    if rms > MAX_RMS_MM:
        raise ValueError("the views do not agree with each other (%.2f mm): was it the same mark in "
                         "every picture, and was the machine still?" % rms)
    if not 0.9 <= sx / sy <= 1.1:
        raise ValueError("the picture's scale across (%.4f mm a pixel) and up (%.4f) differ: the camera "
                         "is not looking straight down at the surface" % (sx, sy))
    return {
        "A_mm_per_px": A.tolist(), "offset_mm": offset.tolist(),
        "z_above_mm": float(z_above) * k, "size": [int(size[0]), int(size[1])],
        "focal_px": float(focal_px) if focal_px else None,
        "rms_mm": rms, "views": len(views),
        "when": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


# ------------------------------------------------------------------ using it

def at_height(entry, z_above_mm, size=None):
    """(A, offset, note) for a picture of `size` taken with the head
    z_above_mm over the surface. A camera that has moved up sees more: with
    the lens known (focal_px) the scale follows the height; without it the
    picture is placed as calibrated and the note says so. The offset is kept
    (true for a camera looking straight down)."""
    A = np.array(entry["A_mm_per_px"], float)
    offset = np.array(entry["offset_mm"], float)
    note = None
    if size and entry.get("size") and int(size[0]) != int(entry["size"][0]):
        A = A * (entry["size"][0] / float(size[0]))     # the same view in a different number of pixels
    dz = float(z_above_mm) - float(entry["z_above_mm"])
    if abs(dz) > HEIGHT_TOL_MM:
        f = entry.get("focal_px")
        H = math.sqrt(abs(np.linalg.det(np.array(entry["A_mm_per_px"], float)))) * f if f else None
        if H and H + dz > 0.2 * H:
            A = A * ((H + dz) / H)
            note = ("the head is %.1f mm %s than when the camera's sight was found; the scale has been "
                    "worked out for this height, and the centre may be off by a little"
                    % (abs(dz), "higher" if dz > 0 else "lower"))
        else:
            note = ("the head is %.1f mm %s than when the camera's sight was found and the lens is not "
                    "calibrated, so the scale of this picture is not known: sizes and places in it are "
                    "wrong. Put the head back at that height, or find the sight again at this one"
                    % (abs(dz), "higher" if dz > 0 else "lower"))
    return A, offset, note


def place(entry, machine, size, surface_z=0.0, shrink=1.0):
    """Where a picture is. machine: {"x", "y", "z", "unit"} (the head when it
    was taken); size: (w, h) of the full picture; shrink: what the picture
    handed out was scaled by (vision.jpeg's k). Everything returned is in the
    machine's unit and in the pixels of the picture handed out:
      centre     the point at the middle of the picture
      matrix     2x2, units per pixel: point = centre + matrix . (px - w/2, py - h/2)
      covers     [width, height] of what the picture shows
      per_pixel  units per pixel
      turned_deg how far the picture's "right" is turned from machine +X
      mirrored   True when the picture is a mirror image of the table
    """
    k = mm_per(machine.get("unit"))
    z_above = (float(machine["z"]) - float(surface_z)) * k
    A, offset, note = at_height(entry, z_above, size)
    M = A / k / float(shrink)
    centre = np.array([float(machine["x"]), float(machine["y"])]) + offset / k
    w, h = size[0] * shrink, size[1] * shrink
    per = math.sqrt(abs(np.linalg.det(M)))
    return {
        "unit": "mm" if k == 1.0 else "in",
        "centre": centre.tolist(), "matrix": M.tolist(),
        "width_px": int(round(w)), "height_px": int(round(h)),
        "covers": [float(np.linalg.norm(M[:, 0]) * w), float(np.linalg.norm(M[:, 1]) * h)],
        "per_pixel": per,
        "turned_deg": float(math.degrees(math.atan2(M[1, 0], M[0, 0]))),
        "mirrored": bool(np.linalg.det(M) > 0),     # y runs down the picture, so a true view has det < 0
        "surface_z": float(surface_z), "head_above_surface": z_above / k,
        "note": note,
    }


def to_machine(pl, px, py):
    """A pixel of the picture handed out -> the point on the surface."""
    d = np.array([px - pl["width_px"] / 2.0, py - pl["height_px"] / 2.0])
    return (np.array(pl["centre"]) + np.array(pl["matrix"]) @ d).tolist()


def to_pixel(pl, x, y):
    d = np.linalg.solve(np.array(pl["matrix"]), np.array([x, y], float) - np.array(pl["centre"]))
    return [float(d[0] + pl["width_px"] / 2.0), float(d[1] + pl["height_px"] / 2.0)]


def aim(entry, x, y, machine, surface_z=0.0):
    """Where the head has to be for the middle of the picture to be on
    (x, y). Z is not part of it: the head stays at the height it is at."""
    k = mm_per(machine.get("unit"))
    _, offset, note = at_height(entry, (float(machine["z"]) - float(surface_z)) * k)
    return {"x": float(x) - offset[0] / k, "y": float(y) - offset[1] / k,
            "unit": "mm" if k == 1.0 else "in", "note": note}


# ------------------------------------------------------------------ the grid

def grid_step(span, lines=6):
    """A round spacing (1, 2, 5 x a power of ten) giving about `lines` lines
    across `span`."""
    raw = span / float(lines)
    if not raw > 0:
        return 1.0
    p = 10 ** math.floor(math.log10(raw))
    for m in (1, 2, 5, 10):
        if raw <= m * p:
            return m * p
    return 10 * p


def _label(v, step):
    places = max(0, -int(math.floor(math.log10(step) + 1e-9)))
    return ("%.*f" % (places, v)).replace("-0.", "-.") if places else "%d" % round(v)


def draw_grid(img, pl):
    """The machine's own grid marked in the picture (a copy) without covering
    what it shows: a tick where each round X and Y leaves the picture, with
    its number, a small cross where they meet, and a larger cross at the
    centre. White over a dark edge, to read on any surface. -> (picture, step)."""
    import cv2
    out = img.copy()
    w, h = out.shape[1], out.shape[0]
    corners = np.array([to_machine(pl, 0, 0), to_machine(pl, w, 0), to_machine(pl, w, h), to_machine(pl, 0, h)])
    lo, hi = corners.min(axis=0), corners.max(axis=0)
    step = grid_step(min(pl["covers"]))
    t = max(1, int(round(w / 900.0)))
    font, fs = cv2.FONT_HERSHEY_SIMPLEX, max(0.45, w / 1800.0)
    tick = max(10.0, w / 50.0)
    arm = max(4, w // 160)
    keep = tick + 40 * fs + 16

    def stroke(p, q, col=(255, 255, 255), th=None):
        p = (int(round(p[0])), int(round(p[1])))
        q = (int(round(q[0])), int(round(q[1])))
        cv2.line(out, p, q, (0, 0, 0), (th or t) + 2, cv2.LINE_AA)
        cv2.line(out, p, q, col, th or t, cv2.LINE_AA)

    def text(s, at):
        (tw, th), _ = cv2.getTextSize(s, font, fs, t + 2)
        x = int(min(max(at[0] - tw / 2.0, 2), w - tw - 2))
        y = int(min(max(at[1] + th / 2.0, th + 2), h - 3))
        cv2.putText(out, s, (x, y), font, fs, (0, 0, 0), t + 3, cv2.LINE_AA)
        cv2.putText(out, s, (x, y), font, fs, (255, 255, 255), t, cv2.LINE_AA)

    def values(axis):
        v = math.ceil(lo[axis] / step - 1e-9) * step
        while v <= hi[axis] + 1e-9:
            yield v
            v += step

    for axis, name in ((0, "X"), (1, "Y")):
        for v in values(axis):
            a = [v, lo[1] - step] if axis == 0 else [lo[0] - step, v]
            b = [v, hi[1] + step] if axis == 0 else [hi[0] + step, v]
            pa, pb = to_pixel(pl, *a), to_pixel(pl, *b)
            ok, p, q = cv2.clipLine((0, 0, w, h), (int(round(pa[0])), int(round(pa[1]))),
                                    (int(round(pb[0])), int(round(pb[1]))))
            if not ok:
                continue
            p, q = np.array(p, float), np.array(q, float)
            n = np.linalg.norm(q - p)
            if n < 3 * tick:
                continue                    # only clips a corner
            d = (q - p) / n
            stroke(p, p + d * tick)
            stroke(q, q - d * tick)
            # the number at the end nearer the top (a line running up the
            # picture) or nearer the left (one running across it)
            end, inward = (p, d) if (p[1] < q[1] if abs(d[1]) > abs(d[0]) else p[0] < q[0]) else (q, -d)
            text("%s%s" % (name, _label(v, step)), end + inward * (tick + 14 * fs + 8))
    for x in values(0):
        for y in values(1):
            c = to_pixel(pl, x, y)
            if keep < c[0] < w - keep and keep < c[1] < h - keep:     # clear of the numbers
                ux = np.array(to_pixel(pl, x + step, y)) - c
                ux = ux / np.linalg.norm(ux) * arm
                uy = np.array([-ux[1], ux[0]])
                stroke(c - ux, c + ux)
                stroke(c - uy, c + uy)
    c = np.array([w / 2.0, h / 2.0])
    r = max(8, w // 60)
    stroke(c - [r, 0], c + [r, 0], (60, 220, 255))
    stroke(c - [0, r], c + [0, r], (60, 220, 255))
    return out, step
