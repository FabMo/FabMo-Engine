#!/usr/bin/env python3
"""Turn an image (or a built-in test strip) into raster G-code for the FabMo-G2
laser toolhead (sbv300 laser firmware: tool 5, PWM on output 15).

Scan lines run along X (stepping over in Y) or, with --scan Y, along Y
(stepping over in X); lines alternate direction. A run of pixels with the same
darkness becomes one G1 move carrying its own S word.

  --mode M4  motion-synced pulses: S = pulse density (S/1000 of th2mxp pulses
             per mm), beam off when stopped. This is the mode that engraves.
  --mode M3  DOES NOT RASTER on firmware 101.57.68: power only changes when an
             M3/M5 line executes, an S word on a move is ignored. Kept for
             single-power fills only.

Nothing here talks to the machine: it only writes a .nc file.

Examples
  img2laser.py photo.jpg out.nc --width 3 --x 10 --y 30
  img2laser.py --strip out.nc --x 10 --y 30          # 10-patch darkness test
"""
import argparse
import sys

import cv2
import numpy as np


def load_image(path, width_in, lpi, invert, gamma):
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if img is None:
        sys.exit("could not read image: " + path)
    if img.ndim == 3 and img.shape[2] == 4:  # flatten transparency onto white
        alpha = img[:, :, 3:4].astype(np.float32) / 255.0
        img = (img[:, :, :3].astype(np.float32) * alpha + 255.0 * (1 - alpha)).astype(np.uint8)
    if img.ndim == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    if img.dtype != np.uint8:
        img = cv2.normalize(img, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)
    cols = max(1, int(round(width_in * lpi)))
    rows = max(1, int(round(cols * img.shape[0] / img.shape[1])))
    img = cv2.resize(img, (cols, rows), interpolation=cv2.INTER_AREA)
    dark = 1.0 - img.astype(np.float32) / 255.0  # 0 = white (no burn), 1 = black
    if invert:
        dark = 1.0 - dark
    return np.power(dark, gamma)


def strip_image(patches, patch_in, height_in, lpi):
    """Darkness ramp, lightest patch first (at low X), with a gap between patches."""
    pw = int(round(patch_in * lpi))
    gap = max(1, int(round(0.05 * lpi)))
    rows = int(round(height_in * lpi))
    dark = np.zeros((rows, patches * pw + (patches - 1) * gap), np.float32)
    for i in range(patches):
        x0 = i * (pw + gap)
        dark[:, x0:x0 + pw] = (i + 1) / float(patches)
    return dark


def to_gcode(dark, lpi, x0, y0, feed, smin, smax, levels, mode, overscan, tool, scan="X"):
    """scan="X": lines run along X and step over in Y. scan="Y": lines run along
    Y and step over in X. The picture lands the same way up either way."""
    rows, cols = dark.shape
    px = 1.0 / lpi
    q = np.round(dark * (levels - 1)).astype(int)  # quantise so equal runs merge
    svals = [0] + [int(round(smin + (smax - smin) * k / (levels - 1.0))) for k in range(1, levels)]
    # grid[line, k]: one scan line per entry, k counted along the scan axis in the + direction
    if scan == "X":
        grid = q[::-1, :]          # line 0 = bottom row (lowest Y), k along +X
        u0, v0, U, V = x0, y0, "X", "Y"
    else:
        grid = q[::-1, :].T        # line 0 = left column (lowest X), k along +Y
        u0, v0, U, V = y0, x0, "Y", "X"
    nlines, n = grid.shape
    out = []
    w = out.append
    w("(img2laser: %d x %d px, %.3f x %.3f in, %d lines/in, %s, scan along %s, F%g, S%d-%d)"
      % (cols, rows, cols * px, rows * px, lpi, mode, U, feed, smin, smax))
    w("G20")
    w("G90")
    if tool is not None:
        w("T%d M6" % tool)
    w("%s S0" % mode)
    burn_in = 0.0
    lines = 0
    for i in range(nlines):
        row = grid[i]
        nz = np.nonzero(row)[0]
        if nz.size == 0:
            continue
        first, last = int(nz[0]), int(nz[-1]) + 1  # burn span [first, last) in pixels
        v = v0 + i * px
        runs = []
        start = first
        for c in range(first + 1, last + 1):
            if c == last or row[c] != row[start]:
                runs.append((start, c, int(row[start])))
                start = c
        if lines % 2 == 0:  # in the + direction
            ua, ub = u0 + first * px, u0 + last * px
            w("G0 %s%.4f %s%.4f S0" % (U, ua - overscan, V, v))
            if overscan > 0:
                w("G1 %s%.4f S0 F%g" % (U, ua, feed))
            for a, b, lev in runs:
                w("G1 %s%.4f S%d F%g" % (U, u0 + b * px, svals[lev], feed))
            if overscan > 0:
                w("G1 %s%.4f S0" % (U, ub + overscan))
        else:  # in the - direction
            ua, ub = u0 + last * px, u0 + first * px
            w("G0 %s%.4f %s%.4f S0" % (U, ua + overscan, V, v))
            if overscan > 0:
                w("G1 %s%.4f S0 F%g" % (U, ua, feed))
            for a, b, lev in reversed(runs):
                w("G1 %s%.4f S%d F%g" % (U, u0 + a * px, svals[lev], feed))
            if overscan > 0:
                w("G1 %s%.4f S0" % (U, ub - overscan))
        burn_in += (last - first) * px
        lines += 1
    w("S0")
    w("M5")
    if tool is not None:
        w("T0 M6")
    ox, oy = (overscan, 0.0) if scan == "X" else (0.0, overscan)
    info = dict(cols=cols, rows=rows, width=cols * px, height=rows * px, lines=lines,
                gcode_lines=len(out),
                xmin=x0 - ox, xmax=x0 + (cols if scan == "X" else cols - 1) * px + ox,
                ymin=y0 - oy, ymax=y0 + (rows - 1 if scan == "X" else rows) * px + oy,
                minutes=(burn_in + lines * 2 * overscan) / feed + lines * 0.5 / 60.0)
    return out, info


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("image", nargs="?", help="input image (omit with --strip)")
    p.add_argument("output", help="output G-code file")
    p.add_argument("--strip", action="store_true", help="make a darkness test strip instead of an image")
    p.add_argument("--patches", type=int, default=10)
    p.add_argument("--patch-size", type=float, default=0.3, help="strip patch width, inches")
    p.add_argument("--strip-height", type=float, default=0.3, help="strip height, inches")
    p.add_argument("--width", type=float, default=3.0, help="engraved width, inches")
    p.add_argument("--lpi", type=int, default=100, help="scan lines (and pixels) per inch")
    p.add_argument("--x", type=float, required=True, help="X of the lower-left corner, inches")
    p.add_argument("--y", type=float, required=True, help="Y of the lower-left corner, inches")
    p.add_argument("--feed", type=float, default=60.0, help="inches per minute")
    p.add_argument("--smin", type=int, default=0, help="S for the lightest burning level")
    p.add_argument("--smax", type=int, default=1000, help="S for black")
    p.add_argument("--levels", type=int, default=32, help="grey levels incl. white")
    p.add_argument("--mode", choices=["M4", "M3"], default="M4")
    p.add_argument("--scan", choices=["X", "Y"], default="X",
                   help="axis the scan lines run along; the other axis steps over")
    p.add_argument("--overscan", type=float, default=0.15, help="run-up/run-out past each line, inches")
    p.add_argument("--gamma", type=float, default=1.0, help=">1 lightens midtones, <1 darkens")
    p.add_argument("--invert", action="store_true")
    p.add_argument("--tool", type=int, default=None,
                   help="put T<n> M6 / T0 M6 in the file. Leave off (default) and run the file with "
                        "engrave.py: M4 only fires on moves planned AFTER the tool change has executed, "
                        "so the tool must be selected in a separate run before the file is sent")
    a = p.parse_args()

    if a.strip:
        dark = strip_image(a.patches, a.patch_size, a.strip_height, a.lpi)
        levels = a.patches + 1
    else:
        if not a.image:
            p.error("an image is required unless --strip is given")
        dark = load_image(a.image, a.width, a.lpi, a.invert, a.gamma)
        levels = a.levels
    out, info = to_gcode(dark, a.lpi, a.x, a.y, a.feed, a.smin, a.smax, levels, a.mode, a.overscan, a.tool, a.scan)
    with open(a.output, "w") as f:
        f.write("\n".join(out) + "\n")
    print("%(cols)d x %(rows)d px = %(width).2f x %(height).2f in, %(lines)d scan lines, "
          "%(gcode_lines)d G-code lines, about %(minutes).1f min" % info)
    print("travel: X %(xmin).3f to %(xmax).3f, Y %(ymin).3f to %(ymax).3f" % info)


if __name__ == "__main__":
    main()
