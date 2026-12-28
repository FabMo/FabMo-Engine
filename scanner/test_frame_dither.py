#!/usr/bin/env python3
"""Checks of continuous.dithered_stripes on made-up laser lines (no capture
needed):   python3 test_frame_dither.py
  - points are spread over the travel of the line's frames;
  - on a slope each point has the height of the place it is put at;
  - noise per point against the full average;
  - an edge crossing the sweep at an angle (the watch on the arm): how well
    it is located, against average_stripes.
The triangulation of real frames (continuous._tri) is NOT exercised here.
"""
import sys
import numpy as np

import continuous

W = 600
STEP = 40.0            # rows the line jumps at the edge


def line_frames(n, pos0, noise, rng, slope_rows=0.0, edge=None):
    """n frames of one line at sweep places pos0 .. pos0 + n - 1 (frames).
    edge: place of a step per column; a frame beyond it sees the high side."""
    cols = np.arange(W)
    out, places = [], []
    for k in range(n):
        p = pos0 + k
        row = 300 + slope_rows * p + noise * rng.standard_normal(W)
        if edge is not None:
            row = row + np.where(p > edge, STEP, 0.0)
        out.append(np.c_[row, cols, np.full(W, 100.0)])
        places.append(float(p))
    return out, places


def main():
    rng = np.random.default_rng(5)
    bad = []
    print("frames  spread of places   noise: full average  dithered  ratio   slope error")
    for n in (3, 4, 6, 8, 12):
        at = (n - 1) // 2
        e_full, e_dith, pl_all, slope_err = [], [], [], []
        for t in range(30):
            fr, places = line_frames(n, 0, 0.25, rng)
            rel = [p - places[at] for p in places]
            full = continuous.average_stripes(fr[at], fr[:at] + fr[at + 1:])
            st, place, _ = continuous.dithered_stripes(fr, rel, seed=t, centre=at)
            e_full.append(full[:, 0] - 300)
            e_dith.append(st[:, 0] - 300)
            pl_all.append(place[st[:, 1].astype(int)])
            fr, places = line_frames(n, 0, 0.0, rng, slope_rows=0.3)
            st, place, _ = continuous.dithered_stripes(fr, places, seed=t, centre=at)
            slope_err.append(st[:, 0] - (300 + 0.3 * place[st[:, 1].astype(int)]))
        ef, ed, pl = np.concatenate(e_full).std(), np.concatenate(e_dith).std(), np.concatenate(pl_all)
        se = float(np.abs(np.concatenate(slope_err)).max())
        print("%4d    %5.2f of %d frames    %.4f px          %.4f px  %.2f    %.4f px"
              % (n, pl.max() - pl.min(), n, ef, ed, ed / ef, se))
        if pl.max() - pl.min() < 0.5 * (n - 1):
            bad.append("%d frames: points not spread (%.2f)" % (n, pl.max() - pl.min()))
        if se > 1e-3:
            bad.append("%d frames: a point on a slope is not at its place's height (%.4f px)" % (n, se))
        if ed / ef > 2.0:
            bad.append("%d frames: noise %.2f times the full average's" % (n, ed / ef))

    # The watch: a straight edge crossing the sweep at an angle, 24 lines of
    # n frames. Per 8 columns (about a surface cell), where is the edge?
    # Taken as halfway between the last low point and the first high one.
    print("\nedge at an angle: error of its place along the sweep, in line steps (rms)")
    for n in (3, 6, 12):
        at = (n - 1) // 2
        lines = 24
        cols = np.arange(W)
        edge = n * (4.0 + 14.0 * cols / W)                    # crosses 14 lines over the width
        pts = {"lines": [], "dithered": []}
        for g in range(lines):
            fr, places = line_frames(n, g * n, 0.25, rng, edge=edge)
            full = continuous.average_stripes(fr[at], fr[:at] + fr[at + 1:])
            pts["lines"].append(np.c_[full[:, 1], np.full(len(full), places[at]), full[:, 0]])
            st, place, _ = continuous.dithered_stripes(fr, places, seed=g, centre=at)
            pts["dithered"].append(np.c_[st[:, 1], place[st[:, 1].astype(int)], st[:, 0]])
        res = {}
        for name, parts in pts.items():
            P = np.concatenate(parts)                         # col, place, row
            err, wrong = [], 0
            high = P[:, 2] > 300 + STEP / 2
            wrong = int((high != (P[:, 1] > edge[P[:, 0].astype(int)])).sum())
            for c0 in range(0, W, 8):
                m = (P[:, 0] >= c0) & (P[:, 0] < c0 + 8)
                lo_ = P[m & ~high, 1]
                hi_ = P[m & high, 1]
                if len(lo_) and len(hi_):
                    err.append(0.5 * (lo_.max() + hi_.min()) - edge[c0:c0 + 8].mean())
            res[name] = (float(np.sqrt(np.mean(np.square(err)))) / n, wrong, len(P))
            print("  %2d frames per line, %-8s  %.3f   (%d of %d points on the wrong side of the edge)"
                  % (n, name, res[name][0], wrong, len(P)))
        if res["dithered"][0] > 0.6 * res["lines"][0]:
            bad.append("%d frames: edge not located better (%.3f vs %.3f)" % (n, res["dithered"][0], res["lines"][0]))
        if res["dithered"][1] > 0.002 * res["dithered"][2]:
            bad.append("%d frames: %d dithered points on the wrong side of the edge" % (n, res["dithered"][1]))

    # halves from the run: one draw of the point's noise
    n, at = 8, 3
    e, d = [], []
    for t in range(40):
        fr, places = line_frames(n, 0, 0.25, rng)
        st, place, diff = continuous.dithered_stripes(fr, places, seed=t, halves=True, centre=at)
        c = st[:, 1].astype(int)
        e.append(st[:, 0] - 300)
        d.append(diff[c])
    e, d = np.concatenate(e), np.concatenate(d)
    ok = np.isfinite(d)
    print("\nhalf difference of dithered points (8 frames): point noise %.4f px, difference %.4f px, related %.3f"
          % (e[ok].std(), d[ok].std(), np.corrcoef(e[ok], d[ok])[0, 1]))
    if abs(d[ok].std() / e[ok].std() - 1) > 0.1 or abs(np.corrcoef(e[ok], d[ok])[0, 1]) > 0.05:
        bad.append("half difference of dithered points is not the points' noise")

    print()
    for line in bad:
        print("FAIL", line)
    print("ok" if not bad else "%d failed" % len(bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
