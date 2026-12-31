#!/usr/bin/env python3
"""Power sweep at fixed heights above focus: patches along +X, one S each;
one row per height, rows stacked along +Y. Scan lines run along Y.
Writes a .nc file only; run it with engrave.py.

  defocus_sweep.py out.nc --x 16.58 --y 40.17 [--s 100,110,...] [--z 0.6,0.9] [--feed 120]
"""
import argparse

ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("--x", type=float, required=True)
ap.add_argument("--y", type=float, required=True)
ap.add_argument("--s", default=",".join(str(v) for v in range(100, 201, 10)))
ap.add_argument("--z", default="0.6,0.9")
ap.add_argument("--feed", type=int, default=120)
a = ap.parse_args()
P, GAP, OV, LPI = 0.30, 0.05, 0.15, 100
SS = [int(v) for v in a.s.split(",")]
ZS = [float(v) for v in a.z.split(",")]
o = ["(Laser Engrave: power sweep raised, S %s, Z %s in above focus, F%d)" % (a.s, a.z, a.feed),
     "(patches along X from X%.2f, one S each; rows along Y from Y%.2f, one Z each; Z0 = focus)" % (a.x, a.y),
     "(Run T5 M6 on its own BEFORE this file)", "G20", "G90", "M4 S0"]
n = int(round(P * LPI))
line = 0
for r, z in enumerate(ZS):
    y0 = a.y + r * (P + GAP)
    o.append("G0 X%.4f Y%.4f S0" % (a.x, y0 - OV))
    o.append("G1 Z%.4f S0 F30" % z)
    for k, s in enumerate(SS):
        for i in range(n):
            x = a.x + k * (P + GAP) + i / LPI
            ys = [y0 - OV, y0, y0 + P, y0 + P + OV]
            if line % 2:
                ys.reverse()
            o.append("G0 X%.4f Y%.4f S0" % (x, ys[0]))
            o.append("G1 Y%.4f S0 F%d" % (ys[1], a.feed))
            o.append("G1 Y%.4f S%d F%d" % (ys[2], s, a.feed))
            o.append("G1 Y%.4f S0 F%d" % (ys[3], a.feed))
            line += 1
o += ["S0", "M5", "G1 Z%.4f F30" % max(ZS), "T0 M6", ""]
open(a.out, "w").write("\n".join(o))
print("%d lines, %d scan lines; X %.2f..%.2f  Y %.2f..%.2f  Z up to %.2f" % (
    len(o), line, a.x, a.x + len(SS) * P + (len(SS) - 1) * GAP, a.y - OV, a.y + len(ZS) * P + (len(ZS) - 1) * GAP + OV, max(ZS)))
