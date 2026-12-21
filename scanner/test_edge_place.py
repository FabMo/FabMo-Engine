#!/usr/bin/env python3
"""Checks of edge_place.straighten on made-up surfaces (no scan needed):
    python3 test_edge_place.py
  - a straight drop crossing the grid at an angle: how far its half-way
    line is from the true edge, before and after, in a mesh through every
    cell and through every second one (the viewer's wall faces);
  - both sides keep their heights away from the edge, nothing comes out
    higher or lower than the surface was there, empty cells stay empty;
  - a low step (under MIN_STEP_MM) and level ground are not touched;
  - a block square to the grid is left as it is.
Exits non-zero if a check fails.
"""
import sys
import numpy as np

import edge_place

CELL = 0.25
N = 240


def cliff(angle_deg, height=8.0, tilt=0.03):
    """Level-ish ground with everything on one side of a line raised.
    -> (grid, signed distance of each cell centre from the line (mm), the
    ground without the drop)."""
    v = (np.arange(N) + 0.5) * CELL
    X, Y = np.meshgrid(v, v)
    a = np.radians(angle_deg)
    d = (X - v.mean()) * -np.sin(a) + (Y - v.mean()) * np.cos(a)
    ground = (tilt * X + 0.5 * tilt * Y).astype(np.float32)
    return ground + np.where(d > 0, height, 0.0).astype(np.float32), d, ground


def edge_error(g, d, ground, height, k):
    """Where a mesh through every k-th cell puts the half-way height, as a
    distance from the true line: rms and worst, mm. Measured along the grid
    direction that crosses the edge most squarely."""
    s = (g - ground)[::k, ::k]
    ds = d[::k, ::k]
    mid = 0.5 * height
    errs = []
    for axis in (0, 1):
        a0 = s if axis == 0 else s.T
        d0 = ds if axis == 0 else ds.T
        cross = (a0[:-1] - mid) * (a0[1:] - mid) < 0
        f = (mid - a0[:-1]) / np.where(cross, a0[1:] - a0[:-1], 1.0)
        dist = d0[:-1] + f * (d0[1:] - d0[:-1])          # true distance of the crossing point
        inner = np.zeros_like(cross)
        inner[4:-4, 4:-4] = True
        errs.append(dist[cross & inner])
    e = errs[int(np.argmax([len(x) for x in errs]))]
    return float(np.sqrt(np.mean(e ** 2))), float(np.abs(e).max())


def main():
    bad = []
    print("a straight 8 mm drop; half-way line against the true edge, mm (rms / worst)")
    print("  angle | every cell: before  after | every 2nd cell: before  after")
    for ang in (3, 8, 20, 40, 50, 70, 87):
        g, d, ground = cliff(ang)
        out, st = edge_place.straighten(g, CELL)
        r = [edge_error(x, d, ground, 8.0, k) for k in (1, 2) for x in (g, out)]
        print("   %3d  |  %.3f/%.3f  %.3f/%.3f |  %.3f/%.3f  %.3f/%.3f   (%d of %d placed)"
              % ((ang,) + tuple(v for p in r for v in p) + (st["placed"], st["edge_cells"])))
        # near 45 degrees the staircase is one cell per cell, the least there
        # is to gain (and the ramp is built along the grid, not square to
        # the edge); within 20 degrees of the grid it should be 3 x or better
        want = 0.34 if min(ang, 90 - ang) <= 20 else 0.7
        if not (r[1][0] < want * r[0][0] and r[3][0] < want * r[2][0]):
            bad.append("%d deg: the edge is not %.1f times as straight" % (ang, 1 / want))
        far = np.abs(d) > 4 * CELL
        if np.abs(out - g)[far].max() > 1e-6:
            bad.append("%d deg: heights away from the edge changed" % ang)
        if out.max() > g.max() + 1e-4 or out.min() < g.min() - 1e-4:
            bad.append("%d deg: a height outside the surface's range" % ang)

    g, d, _ = cliff(8)
    g[100:104, 60:70] = np.nan
    out, _ = edge_place.straighten(g, CELL)
    if not np.array_equal(np.isnan(out), np.isnan(g)):
        bad.append("empty cells did not stay empty")

    g, d, _ = cliff(8, height=0.4)
    out, st = edge_place.straighten(g, CELL)
    print("a 0.4 mm step: %d cells changed" % int((np.abs(out - g) > 1e-6).sum()))
    if (np.abs(out - g) > 1e-6).any():
        bad.append("a step under MIN_STEP_MM was touched")

    g = np.zeros((N, N), np.float32)
    g[80:160, 80:160] = 5.0                              # a block square to the grid
    out, st = edge_place.straighten(g, CELL)
    ch = np.abs(out - g) > 1e-6
    print("a block square to the grid: %d cells changed, block area %.2f -> %.2f mm2 at half height"
          % (int(ch.sum()), (g > 2.5).sum() * CELL ** 2, (out > 2.5).sum() * CELL ** 2))
    if ch.any():
        bad.append("a block square to the grid was touched")

    for b in bad:
        print("FAILED:", b)
    print("ok" if not bad else "%d check(s) failed" % len(bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
