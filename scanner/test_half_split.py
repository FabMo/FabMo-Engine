#!/usr/bin/env python3
"""Checks of the two-halves split that feeds surface_features, on made-up
laser lines (no capture needed):   python3 test_half_split.py
  - average_stripes(halves=) returns the same averaged line as without;
  - its difference is one draw of the averaged line's noise: the right size,
    unrelated to the average's own error, and not fooled by a slope;
  - sweep.half_difference_grid puts the differences in the right cells.
The triangulation of real frames (continuous._tri) is NOT exercised here:
it needs a capture and its calibration.
"""
import os
import sys
import tempfile
import numpy as np

import continuous
import sweep

W = 600


def frames(n, centre_at, noise, rng, slope_rows=0.0, step_at=None):
    """n + 1 lines of one group: the row of the line per column for each
    frame, in sweep order. slope_rows: the line moves this many rows from
    one frame to the next (a slope under a moving head)."""
    cols = np.arange(W)
    base = 300 + 20 * np.sin(cols / 90.0)
    if step_at:
        base = base + np.where(cols > step_at, 40.0, 0.0)
    out = []
    for k in range(n + 1):
        row = base + slope_rows * (k - centre_at) + noise * rng.standard_normal(W)
        out.append(np.c_[row, cols, np.full(W, 100.0)])
    return base, out


def split(fr, centre_at):
    centre = fr[centre_at]
    others = fr[:centre_at] + fr[centre_at + 1:]
    return centre, others


def main():
    rng = np.random.default_rng(3)
    bad = []
    for n_others, centre_at in ((1, 0), (2, 1), (3, 1), (5, 2), (7, 3)):
        errs, diffs, same = [], [], True
        for _ in range(40):
            base, fr = frames(n_others, centre_at, 0.25, rng)
            centre, others = split(fr, centre_at)
            plain = continuous.average_stripes(centre, others)
            both, diff = continuous.average_stripes(centre, others, halves=centre_at + 1)
            same &= np.array_equal(plain, both)
            errs.append(both[:, 0] - base)
            diffs.append(diff)
        e, d = np.concatenate(errs), np.concatenate(diffs)
        corr = float(np.corrcoef(e, d)[0, 1])
        print("%d frames: averaged line noise %.4f px, half difference %.4f px, related %.3f, same line: %s"
              % (n_others + 1, e.std(), d.std(), corr, same))
        if not same:
            bad.append("%d frames: the averaged line changed" % (n_others + 1))
        if abs(d.std() / e.std() - 1) > 0.08:
            bad.append("%d frames: difference %.4f is not the average's noise %.4f" % (n_others + 1, d.std(), e.std()))
        if abs(corr) > 0.05:
            bad.append("%d frames: difference related to the average's error (%.3f)" % (n_others + 1, corr))

    # a slope: the line moves 0.3 rows per frame, no noise. What the
    # difference then shows is the split's own leak, per frame count.
    for n_others, centre_at in ((1, 0), (2, 1), (3, 1), (5, 2), (7, 3)):
        base, fr = frames(n_others, centre_at, 0.0, rng, slope_rows=0.3)
        centre, others = split(fr, centre_at)
        _, diff = continuous.average_stripes(centre, others, halves=centre_at + 1)
        leak = float(np.nanmax(np.abs(diff)))
        print("%d frames on a slope of 0.3 px per frame: difference %.3f px" % (n_others + 1, leak))
        if n_others + 1 in (3, 4, 8) and leak > 0.01:   # 2 and 6 cannot be balanced
            bad.append("%d frames: a slope shows as a difference (%.3f px)" % (n_others + 1, leak))

    # a missing frame and a frame that disagrees (across a step) leave NaN or a value, never a crash
    base, fr = frames(3, 1, 0.25, rng, step_at=300)
    centre, others = split(fr, 1)
    others[0] = None
    others[2] = others[2].copy()
    others[2][:, 0] += 10.0                         # off by more than AVG_AGREE_PX: not averaged in
    st, diff = continuous.average_stripes(centre, others, halves=2)
    print("missing + disagreeing frame: %d columns, %d with a difference" % (len(st), int(np.isfinite(diff).sum())))
    if len(st) != W or not np.isfinite(diff).any():
        bad.append("missing/disagreeing frames not handled")

    # the grid of differences
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, sweep.HALF_DIFF_FILE)
        lo, cell, shape = np.array([10.0, 20.0]), 0.25, (40, 60)
        xs, ys = np.meshgrid(np.arange(60), np.arange(0, 40, 2))        # every other row has a line
        rec = np.c_[lo[0] + (xs.ravel() + 0.5) * cell, lo[1] + (ys.ravel() + 0.5) * cell,
                    (xs.ravel() * 0.01).astype(np.float32)].astype("<f4")
        np.r_[rec, rec].tofile(path)                 # two points per cell: their mean
        D = sweep.half_difference_grid(path, lo, cell, shape, "y", 0.75)
        ok = np.allclose(D[0], np.arange(60) * 0.01, atol=1e-5) and np.isfinite(D[1:-1]).all()
        print("difference grid: %s, rows between lines bridged: %s" % (
            "right cells" if np.allclose(D[0], np.arange(60) * 0.01, atol=1e-5) else "WRONG",
            bool(np.isfinite(D[1:-1]).all())))
        if not ok:
            bad.append("half_difference_grid")

    print()
    for line in bad:
        print("FAIL", line)
    print("ok" if not bad else "%d failed" % len(bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
