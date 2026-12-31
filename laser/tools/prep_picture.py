#!/usr/bin/env python3
"""Picture -> darkness array for build_shaded.js. Luminance stretched between the 1st and 99th
percentile, resized to width_in * lpi. Writes float32 (rows*cols, row 0 = top) and prints rows cols.
  prep_picture.py in.jpg out.f32 --width 4 --lpi 100"""
import argparse, cv2, numpy as np
ap = argparse.ArgumentParser(); ap.add_argument("src"); ap.add_argument("out")
ap.add_argument("--width", type=float, required=True); ap.add_argument("--lpi", type=int, default=100)
a = ap.parse_args()
im = cv2.imread(a.src); h, w = im.shape[:2]
cols = int(round(a.width * a.lpi)); rows = int(round(cols * h / w))
im = cv2.resize(im, (cols, rows), interpolation=cv2.INTER_AREA if cols < w else cv2.INTER_CUBIC).astype(np.float32) / 255
lum = 0.0722 * im[:, :, 0] + 0.7152 * im[:, :, 1] + 0.2126 * im[:, :, 2]
lo, hi = np.percentile(lum, [1, 99])
lum = np.clip((lum - lo) / (hi - lo), 0, 1)
(1 - lum).astype(np.float32).tofile(a.out)
print(rows, cols)
