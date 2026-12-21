#!/usr/bin/env python3
"""Scores surface_features on the made-up surfaces of synth_surfaces:
    python3 test_surface_features.py
Prints, per scene and region, the error against the true surface (RMS, mm)
of the unsmoothed mean, today's smooth_surface ("now"), smooth_surface_strong
and adaptive_smooth, and what the detector found there. Exits non-zero if
what is known to work stops working. What does not work yet is printed, not
asserted: relief near the noise level (0.15 mm pads, 0.3 mm creases) is kept
less well than by today's filter.
"""
import sys
import numpy as np

import sweep
import synth_surfaces as S
import surface_features as F

PLAIN = {"board": ["bare", "bare_right"], "hand": ["smooth_skin", "steep_skin"],
         "emboss": ["tops_and_floor"]}
STEPS = {"board": ["part_edge"], "emboss": ["edges"]}


def rms(x, t, m):
    return float(np.sqrt(np.nanmean((x[m] - t[m]) ** 2)))


def main(noise_mm=0.085, seed=1):
    bad = []
    for name, make in S.SCENES.items():
        sc = make()
        t, cell = sc["truth"], sc["cell"]
        a, b = S.halves(sc, noise_mm=noise_mm, seed=seed)
        out, f = F.adaptive_smooth(a, b, cell)
        m = f["mean"]
        now = sweep.smooth_surface(m, cell)
        strong = sweep.smooth_surface_strong(m, cell)
        level = np.abs(np.gradient(t, cell)[0]) + np.abs(np.gradient(t, cell)[1]) < 0.02
        true_noise = float(np.std((m - t)[level])) if level.sum() > 500 else None
        print("\n%s: noise found %.3f mm%s; %s" % (
            name, f["noise_mm"], "" if true_noise is None else " (on level surface it is %.3f)" % true_noise,
            F.summary(f)["share"]))
        print("  %-15s %6s | %6s %6s %6s %6s | %5s" % ("region", "cells", "raw", "now", "strong", "adapt", "keep"))
        for r, mask in sc["regions"].items():
            e = [rms(x, t, mask) for x in (m, now, strong, out)]
            print("  %-15s %6d | %6.3f %6.3f %6.3f %6.3f | %5.2f" % (r, mask.sum(), *e, f["keep"][mask].mean()))
            if r in PLAIN.get(name, []):
                if e[3] > 0.8 * e[1]:
                    bad.append("%s/%s: plain surface not 20%% better than now (%.3f vs %.3f)" % (name, r, e[3], e[1]))
                if f["keep"][mask].mean() > 0.15:
                    bad.append("%s/%s: detail kept on plain surface (%.2f)" % (name, r, f["keep"][mask].mean()))
            if r in STEPS.get(name, []) and e[3] > 1.05 * e[1]:
                bad.append("%s/%s: steps worse than now (%.3f vs %.3f)" % (name, r, e[3], e[1]))
        if true_noise is not None and abs(f["noise_mm"] - true_noise) > 0.15 * true_noise:
            bad.append("%s: noise found %.3f, is %.3f" % (name, f["noise_mm"], true_noise))
    print()
    for line in bad:
        print("FAIL", line)
    print("ok" if not bad else "%d failed" % len(bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
