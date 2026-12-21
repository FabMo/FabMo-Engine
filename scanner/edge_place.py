#!/usr/bin/env python3
"""Edges of the surface placed between the cells of its grid.

The surface is a grid of heights. A drop - the side of a watch strap, the
rim of a part - can only fall BETWEEN two cells, so an edge that crosses
the grid at an angle comes out as a staircase: it sits on one grid line for
a run of cells, then jumps a whole cell (0.25 mm at Best detail, and the
viewer's wall faces are 0.5 mm). Smoothing does not touch it (a step is
what it is built to keep) and neither does where the points are put
(frame_dither): it is the grid's own.

straighten() finds the drops and follows each along the surface. Where the
staircase jumps a cell, the true edge is passing from one row of cells to
the next, so the middle of each jump is a point on it; the edge is put on
the line through those points (never more than half a cell from where the
grid had it). The cells beside it get heights part-way between the two
sides: a short ramp `ramp_mm` wide whose half-way height lies on the line.
A mesh drawn through the cell heights - the viewer's, the OBJ's, a section -
then shows a straight edge. The wall leans by the ramp width over its
height. An edge that runs along the grid has no jumps and is left alone.
The line is also evened out along the edge (SMOOTH_MM), which takes out the
cell or two by which the edge itself is found differently from one laser
line to the next; MAX_MOVE_MM bounds how far an edge can be moved in all.

Cosmetic, like smooth_surface: the surface changes, the points do not.

STATUS (2026-12-21): new. test_edge_place.py (synthetic); tried on the hand
scan's watch strap. sweep.process_dir uses it when the edge_subcell setting
is on.
"""
import numpy as np
import cv2

MIN_STEP_MM = 0.75       # a drop of at least this between neighbouring cells is an edge
RAMP_MM = 0.5            # the ramp an edge is given (walltex.WALL_CELL_MM: the viewer's wall faces) ...
RAMP_MIN_CELLS = 1.0     # ... and never narrower than this many cells
SMOOTH_MM = 3.0          # the edge line is evened out over this length of edge ...
MAX_MOVE_MM = 0.5        # ... and the edge is never moved further than this (or half a cell)
MIN_RUN = 5              # cells of edge needed to say where its line is
OTHER_SHARE = 0.5        # another drop inside an edge's ramp may be at most this share of its height
MAX_SLOPE = 1.0          # an edge steeper than this across the pass's direction belongs to the other pass


def _runs(R):
    """Runs of True down the columns of R -> (x, y0, y1) arrays, y1 inclusive."""
    Rt = np.ascontiguousarray(R.T)                       # so that nonzero() goes column by column
    pad = np.zeros((Rt.shape[0], 1), bool)
    start = Rt & ~np.hstack([pad, Rt[:, :-1]])
    end = Rt & ~np.hstack([Rt[:, 1:], pad])
    x, y0 = np.nonzero(start)
    _, y1 = np.nonzero(end)
    return x, y0, y1


def _fit(p, w=0, cap=0.5):
    """Where the edge really runs, from its staircase p (the edge's row in
    each column of one stretch of edge). The staircase jumps where the true
    edge passes from one row to the next, so the middle of every jump is a
    point ON the true edge: the edge is drawn through those points. Exact
    for a straight edge at any angle, and it follows a curve. Before the
    first jump and after the last the nearest piece is carried on. Nothing
    moves more than half a cell (that much is the grid's doing; more would
    be the object's shape) - unless w: see below. -> (edge row per column,
    its slope), or None if the edge has no jump (it runs along the grid:
    nothing to place)."""
    n = len(p)
    j = np.nonzero(np.abs(np.diff(p)) > 1e-6)[0]
    if not len(j):
        return None
    xk = j + 0.5
    pk = 0.5 * (p[j] + p[j + 1])
    x = np.arange(n, dtype=np.float64)
    fit = np.interp(x, xk, pk)
    if len(j) >= 2:
        s0 = (pk[1] - pk[0]) / (xk[1] - xk[0])
        s1 = (pk[-1] - pk[-2]) / (xk[-1] - xk[-2])
    else:                                    # one jump: a line that crosses one row in this stretch
        s0 = s1 = (p[j[0] + 1] - p[j[0]]) / float(n)
    left, right = x < xk[0], x > xk[-1]
    fit[left] = pk[0] + s0 * (x[left] - xk[0])
    fit[right] = pk[-1] + s1 * (x[right] - xk[-1])
    fit = np.clip(fit, p - 0.5, p + 0.5)
    if w >= 1 and n >= 3:
        # the edge itself is found a cell or two out from one laser line to
        # the next (hand scan, watch strap: 0.2 mm rms, 0.6 mm worst, about
        # a smooth curve): a running mean along it, carried on straight
        # past both ends, and no further than `cap` cells from the grid's
        pad = np.r_[fit[0] + (fit[1] - fit[0]) * np.arange(-w, 0), fit,
                    fit[-1] + (fit[-1] - fit[-2]) * np.arange(1, w + 1)]
        fit = np.convolve(pad, np.ones(2 * w + 1) / (2 * w + 1), "valid")
        fit = np.clip(fit, p - cap, p + cap)
    return fit, np.gradient(fit) if n > 1 else np.zeros(n)


def _pass(g, out, cell, cfg):
    """Edges that run along the rows of g (the drop is between one row and
    the next): placed, written into out. -> (cells of edge found, placed)."""
    H, W = g.shape
    T = cfg["min_step_mm"]
    measured = np.isfinite(g)
    # a single empty cell in an edge (common at the foot of a drop) would
    # cut the edge in two: for finding it, the cell is given the lower of
    # its two neighbours' heights. It stays empty in the result.
    g = g.copy()
    hole = ~measured[1:-1, :] & measured[:-2, :] & measured[2:, :]
    g[1:-1, :][hole] = np.minimum(g[:-2, :], g[2:, :])[hole]
    r_full = max(cfg["ramp_mm"] / cell, cfg["ramp_min_cells"])
    w_smooth = int(round(cfg["smooth_mm"] / cell / 2.0))
    cap = max(0.5, cfg["max_move_mm"] / cell)
    with np.errstate(invalid="ignore"):
        dz = g[1:, :] - g[:-1, :]                        # (H-1, W): between row y and y + 1
        any_riser = np.abs(dz) > T
    absdz = np.nan_to_num(np.abs(dz), nan=np.inf).astype(np.float32)
    cnt = np.vstack([np.zeros((1, W), np.int32), np.cumsum(any_riser, axis=0, dtype=np.int32)])
    csum = np.vstack([np.zeros((1, W)), np.cumsum(np.nan_to_num(g, nan=0.0), axis=0, dtype=np.float64)])
    found = placed = 0
    for sign in (1.0, -1.0):
        with np.errstate(invalid="ignore"):
            R = (sign * dz) > T
        if not R.any():
            continue
        _, lab = cv2.connectedComponents(R.astype(np.uint8), connectivity=8)
        x, y0, y1 = _runs(R)
        a = g[y0, x]                                     # the side the run starts from
        b = g[y1 + 1, x]
        n_mid = y1 - y0
        with np.errstate(invalid="ignore", divide="ignore"):
            mid = (n_mid * b - (csum[y1 + 1, x] - csum[y0 + 1, x])) / (b - a)
        p = y0 + 0.5 + np.where(n_mid > 0, np.clip(mid, 0, n_mid), 0.0)   # the edge, in rows
        comp = lab[y0, x]
        found += len(x)
        # one edge per column of a component, in runs of neighbouring columns
        order = np.lexsort((x, comp))
        x, y0, y1, p, comp = x[order], y0[order], y1[order], p[order], comp[order]
        same = (comp[1:] == comp[:-1])
        dup = np.zeros(len(x), bool)
        dup[1:] |= same & (x[1:] == x[:-1])
        dup[:-1] |= same & (x[1:] == x[:-1])
        cut = np.ones(len(x), bool)
        cut[1:] = ~(same & (x[1:] == x[:-1] + 1) & (np.abs(p[1:] - p[:-1]) <= 1.5)) | dup[1:] | dup[:-1]
        seg = np.cumsum(cut) - 1
        size = np.bincount(seg)
        fit = np.full(len(x), np.nan)
        slope = np.zeros(len(x))
        starts = np.nonzero(cut)[0]
        for s0 in starts[size[seg[starts]] >= cfg["min_run"]]:
            s1 = s0 + size[seg[s0]]
            if dup[s0:s1].any():
                continue
            f = _fit(p[s0:s1], w_smooth, cap)
            if f is not None:
                fit[s0:s1], slope[s0:s1] = f
        ok = np.isfinite(fit) & (np.abs(slope) <= cfg["max_slope"])
        x, y0, y1, fit = x[ok], y0[ok], y1[ok], fit[ok]
        # The rows either side that keep their height, and the ramp between.
        # Where another edge is too close for the full ramp (the tiers of a
        # watch strap, a few cells apart), the narrowest one is tried.
        todo = np.ones(len(x), bool)
        for r in ([r_full, cfg["ramp_min_cells"]] if r_full > cfg["ramp_min_cells"] else [r_full]):
            ya = np.minimum(np.ceil(fit - r / 2.0).astype(int) - 1, y0)
            yb = np.maximum(np.floor(fit + r / 2.0).astype(int) + 1, y1 + 1)
            ok = todo & (ya >= 1) & (yb <= H - 2)
            yac, ybc = np.clip(ya, 1, H - 2), np.clip(yb, 1, H - 2)
            A, B = g[yac, x], g[ybc, x]
            # no other edge inside - but a small one does not count (the
            # dip often found at the foot of a drop is a step back up of a
            # third of it): nothing over OTHER_SHARE of this edge's height
            crowded = ok & ((cnt[ybc, x] - cnt[yac, x]) != (y1 - y0 + 1))
            if crowded.any():
                c = np.nonzero(crowded)[0]
                other = np.zeros(len(c), np.float32)
                for d in range(0, int((ybc[c] - yac[c]).max())):
                    yy = yac[c] + d
                    m = (yy < ybc[c]) & ((yy < y0[c]) | (yy > y1[c]))
                    other[m] = np.maximum(other[m], absdz[yy[m], x[c][m]])
                with np.errstate(invalid="ignore"):
                    ok[c] = other <= cfg["other_share"] * np.abs(B[c] - A[c])
            # each side's own slope, carried on under the ramp (level where
            # the next cell out is another edge, or empty)
            sa = np.where(any_riser[yac - 1, x], 0.0, np.nan_to_num(A - g[yac - 1, x], nan=0.0))
            sb = np.where(any_riser[ybc, x], 0.0, np.nan_to_num(g[ybc + 1, x] - B, nan=0.0))
            ok &= np.isfinite(A) & np.isfinite(B)
            todo &= ~ok
            xs, fs, yas, ybs, A, B, sa, sb = x[ok], fit[ok], ya[ok], yb[ok], A[ok], B[ok], sa[ok], sb[ok]
            placed += len(xs)
            # nothing may come out higher or lower than the column was there
            top = np.maximum(A, B)
            bot = np.minimum(A, B)
            for d in range(1, int((ybs - yas).max()) if len(xs) else 0):
                m = (yas + d) < ybs
                v = g[yas[m] + d, xs[m]]
                top[m] = np.fmax(top[m], v)
                bot[m] = np.fmin(bot[m], v)
            for d in range(1, int((ybs - yas).max()) if len(xs) else 0):
                m = (yas + d) < ybs
                y = yas[m] + d
                t = np.clip((y - fs[m]) / r + 0.5, 0.0, 1.0)
                lo = A[m] + sa[m] * d
                hi = B[m] - sb[m] * (ybs[m] - y)
                keep = measured[y, xs[m]]
                out[y[keep], xs[m][keep]] = np.clip(lo + (hi - lo) * t, bot[m], top[m])[keep]
    return found, placed


def straighten(grid, cell, **over):
    """-> (grid with its edges placed, {"edge_cells": found, "placed": cells of
    edge put on a line}). grid: heights in mm, NaN = empty, row = y."""
    cfg = {"min_step_mm": MIN_STEP_MM, "ramp_mm": RAMP_MM, "ramp_min_cells": RAMP_MIN_CELLS,
           "min_run": MIN_RUN, "smooth_mm": SMOOTH_MM, "max_move_mm": MAX_MOVE_MM,
           "max_slope": MAX_SLOPE, "other_share": OTHER_SHARE}
    cfg.update(over)
    g = np.asarray(grid, np.float32)
    out = g.copy()
    f1, p1 = _pass(g, out, cell, cfg)                    # edges running along x
    gt = np.ascontiguousarray(g.T)
    ot = np.ascontiguousarray(out.T)
    f2, p2 = _pass(gt, ot, cell, dict(cfg, max_slope=cfg["max_slope"] - 1e-6))   # ... along y
    out = np.ascontiguousarray(ot.T)
    return out, {"edge_cells": int(f1 + f2), "placed": int(p1 + p2)}
