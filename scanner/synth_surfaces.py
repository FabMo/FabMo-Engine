#!/usr/bin/env python3
"""Made-up surfaces with known truth, for scoring surface_features: a real
scan cannot say what the surface really was, these can.

Each scene is {"truth": grid (mm), "cell": mm, "regions": {name: mask}}.
halves() adds scanner-like noise twice over, independently - the two half
grids surface_features.analyse() takes.

Noise model (a guess, to be corrected from real captures): every grid row
is one laser line; lines are independent of each other; along a line part
of the noise is shared between neighbouring columns; steeper surface is
noisier. noise_mm is the noise of the two halves' mean on level surface -
0.085 mm is the circuit-board figure for averaged frames in sweep.DETAIL.
"""
import numpy as np
import cv2

CELL = 0.25


def _xy(n, cell=CELL):
    v = (np.arange(n) + 0.5) * cell
    return np.meshgrid(v, v)


def board(n=240, cell=CELL):
    """Circuit board: a level plate, slightly tilted. Left half bare. Right
    half: pads 0.05 mm high (below the noise) and 0.15 mm high, print 0.03 mm high in
    0.5 mm lines, and one 2 mm tall part."""
    X, Y = _xy(n, cell)
    t = (0.004 * X + 0.002 * Y).astype(np.float32)
    pads = np.zeros((n, n), bool)
    for py in np.arange(6, n * cell - 6, 4.0):
        for px in np.arange(n * cell / 2 + 4, n * cell - 14, 3.0):
            pads |= (np.abs(X - px) < 0.75) & (np.abs(Y - py) < 0.5)
    tall = pads & (Y > n * cell / 2)
    pads &= ~tall
    t[pads] += 0.05
    t[tall] += 0.15
    lines = (X > n * cell - 12) & (X < n * cell - 3) & ((Y % 2.0) < 0.5) & (Y > 5) & (Y < 25)
    t[lines] += 0.03
    part = (np.abs(X - (n * cell - 8)) < 3) & (np.abs(Y - (n * cell - 12)) < 4)
    t[part] += 2.0
    edge = cv2.dilate(part.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool) & \
        ~cv2.erode(part.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
    near = cv2.dilate((pads | tall | lines | part).astype(np.uint8), np.ones((9, 9), np.uint8)).astype(bool)
    return {"truth": t, "cell": cell,
            "regions": {"bare": (X < n * cell / 2 - 2), "pads_0.05": pads, "pads_0.15": tall, "print": lines,
                        "part_edge": edge, "bare_right": ~near & (X > n * cell / 2 + 2)}}


def hand(n=240, cell=CELL):
    """Skin: rounded humps up to ~12 mm high, slopes to about 45 degrees.
    Two creases 0.3 mm deep and 0.8 mm wide. One patch of ridges 0.05 mm
    high, 0.6 mm apart (fingerprint). The rest smooth."""
    X, Y = _xy(n, cell)
    L = n * cell
    t = np.zeros((n, n), np.float32)
    for cx, cy, h, s in ((0.3 * L, 0.35 * L, 12, 11), (0.68 * L, 0.4 * L, 10, 9),
                         (0.5 * L, 0.75 * L, 8, 12)):
        t += h * np.exp(-((X - cx) ** 2 + (Y - cy) ** 2) / (2 * s * s))
    crease = np.zeros((n, n), np.float32)
    for y0, k in ((0.3 * L, 0.15), (0.62 * L, -0.1)):
        dist = np.abs(Y - (y0 + k * (X - L / 2) + 1.5 * np.sin(X / 6.0)))
        crease = np.maximum(crease, np.exp(-dist ** 2 / (2 * 0.34 ** 2)))
    t -= 0.3 * crease
    patch = (np.hypot(X - 0.68 * L, Y - 0.42 * L) < 6)
    ridges = 0.06 * (1 + np.sin(2 * np.pi * (X + 0.4 * Y) / 1.0))
    t += np.where(patch, ridges, 0).astype(np.float32)
    creases = crease > 0.3
    near = cv2.dilate((creases | patch).astype(np.uint8), np.ones((9, 9), np.uint8)).astype(bool)
    gy, gx = np.gradient(t, cell)
    steep = np.hypot(gx, gy) > 0.5
    return {"truth": t.astype(np.float32), "cell": cell,
            "regions": {"smooth_skin": ~near & ~steep, "steep_skin": ~near & steep,
                        "creases": creases, "ridges": patch}}


def emboss(n=160, cell=CELL):
    """A level plate with raised bars 1.3 mm high and 2 mm wide (embossed
    lettering): square steps."""
    X, Y = _xy(n, cell)
    bars = ((X % 6.0) < 2.0) & (Y > 6) & (Y < n * cell - 6) & (X > 5) & (X < n * cell - 5)
    t = np.where(bars, 1.3, 0.0).astype(np.float32)
    k = np.ones((5, 5), np.uint8)
    edge = cv2.dilate(bars.astype(np.uint8), k).astype(bool) & ~cv2.erode(bars.astype(np.uint8), k).astype(bool)
    return {"truth": t, "cell": cell,
            "regions": {"edges": edge, "tops_and_floor": ~cv2.dilate(edge.astype(np.uint8), k).astype(bool)}}


SCENES = {"board": board, "hand": hand, "emboss": emboss}


def noise(truth, cell, noise_mm, rng, along_line=0.5, slope_gain=1.0):
    """One draw of scanner-like noise for a grid (see the top of the file).
    along_line: the share of the noise variance that neighbouring columns of
    a line have in common. slope_gain: noise grows by this much per unit
    slope."""
    white = rng.standard_normal(truth.shape).astype(np.float32)
    corr = cv2.GaussianBlur(rng.standard_normal(truth.shape).astype(np.float32), (0, 1), 1.5, sigmaY=0.01)
    corr /= max(float(corr.std()), 1e-9)
    n = np.sqrt(1 - along_line) * white + np.sqrt(along_line) * corr
    gy, gx = np.gradient(truth, cell)
    slope = np.minimum(np.hypot(gx, gy), 1.5)          # a cliff is not a slope
    return (noise_mm * n * (1 + slope_gain * slope)).astype(np.float32)


def halves(scene, noise_mm=0.085, seed=0, **kw):
    """-> (a, b): the scene measured twice, each half with sqrt(2) times the
    noise of their mean."""
    rng = np.random.default_rng(seed)
    t = scene["truth"]
    s = noise_mm * np.sqrt(2.0)
    return t + noise(t, scene["cell"], s, rng, **kw), t + noise(t, scene["cell"], s, rng, **kw)
