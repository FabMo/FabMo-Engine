#!/usr/bin/env python3
"""Defocus test block: rows of patches at different S, each patch higher above
focus than the last. Writes a .nc file only; run it with engrave.py.

  defocus_grid.py out.nc --x 9 --y 40.47 [--s 100,200,350] [--zmax 1.0] [--steps 11] [--feed 120]

Patches run along +X (one Z per column, Z0 = focus), rows stack along +Y.
"""
import argparse

ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("--x", type=float, required=True)
ap.add_argument("--y", type=float, required=True)
ap.add_argument("--s", default="100,200,350")
ap.add_argument("--zmax", type=float, default=1.0)
ap.add_argument("--steps", type=int, default=11)
ap.add_argument("--feed", type=int, default=120)
a = ap.parse_args()
P, GAP, OV, LPI = 0.30, 0.05, 0.15, 100
SS = [int(v) for v in a.s.split(",")]
ZS = [a.zmax * i / (a.steps - 1) for i in range(a.steps)]
o = ["(Laser Engrave: defocus block, Z 0 to %.2f in above focus, S %s, F%d)" % (a.zmax, a.s, a.feed),
     "(columns along X from X%.2f, one Z each; rows along Y from Y%.2f, one S each; Z0 = focus)" % (a.x, a.y),
     "(Run T5 M6 on its own BEFORE this file)", "G20", "G90", "M4 S0"]
n = int(round(P * LPI))
ys = [a.y + r * (P + GAP) for r in range(len(SS))]
for k, z in enumerate(ZS):
    xs = a.x + k * (P + GAP)
    o.append("G0 X%.4f Y%.4f S0" % (xs, ys[0] - OV))
    o.append("G1 Z%.4f S0 F30" % z)
    for i in range(n):
        x = xs + i / LPI
        pts = [(ys[0] - OV, 0)]
        for y0, s in zip(ys, SS):
            pts += [(y0, 0), (y0 + P, s)]
        pts.append((ys[-1] + P + OV, 0))
        if i % 2:                                  # back the other way: same patches, same S
            ysq = [p[0] for p in pts][::-1]
            sq = [0] + [p[1] for p in pts][:0:-1]
            pts = list(zip(ysq, sq))
        o.append("G0 X%.4f Y%.4f S0" % (x, pts[0][0]))
        for y, s in pts[1:]:
            o.append("G1 Y%.4f S%d F%d" % (y, s, a.feed))
o += ["S0", "M5", "G1 Z%.4f F30" % max(a.zmax, 0.5), "T0 M6", ""]
open(a.out, "w").write("\n".join(o))
print("%d lines; X %.2f..%.2f  Y %.2f..%.2f" % (len(o), a.x, a.x + a.steps * P + (a.steps - 1) * GAP,
                                                ys[0] - OV, ys[-1] + P + OV))
