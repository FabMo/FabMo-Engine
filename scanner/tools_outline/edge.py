"""Outline of the template from the point cloud (not the 1 mm surface):
boundary of the cells holding points above mid-height, on a 0.25 mm grid."""
import sys, numpy as np, cv2
D = sys.argv[1]; OUT = sys.argv[2]
CELL = 0.25
P = np.load(D + "/points.npy", mmap_mode="r")
x, y, z = (np.asarray(P[:, i], np.float32) for i in range(3))
print("points", len(x), "x %.1f..%.1f y %.1f..%.1f" % (x.min(), x.max(), y.min(), y.max()))
print("z percentiles 1,25,50,75,99,99.9:", np.round(np.percentile(z[::20], [1, 25, 50, 75, 99, 99.9]), 2))
x0, y0 = float(x.min()), float(y.min())
W = int((x.max() - x0) / CELL) + 1; H = int((y.max() - y0) / CELL) + 1
ix = ((x - x0) / CELL).astype(np.int32); iy = ((y - y0) / CELL).astype(np.int32)
THR = float(sys.argv[3])
on = np.zeros((H, W), np.uint8); on[iy[z > THR], ix[z > THR]] = 1
any_ = np.zeros((H, W), np.uint8); any_[iy, ix] = 1
print("grid", W, H, "cells with points %.1f%%" % (100 * any_.mean()))
k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))      # 2.75 mm: bridges the gaps between laser lines
m = cv2.morphologyEx(on, cv2.MORPH_CLOSE, k)
n, lab, st, _ = cv2.connectedComponentsWithStats(m, 8)
big = 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))
m = (lab == big).astype(np.uint8)
cs, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
c = max(cs, key=len).reshape(-1, 2).astype(np.float64)
B = np.c_[x0 + (c[:, 0] + 0.5) * CELL, y0 + (c[:, 1] + 0.5) * CELL]
print("area %.0f mm2, boundary points %d, bbox x %.2f..%.2f (%.2f) y %.2f..%.2f (%.2f) mm" % (
    m.sum() * CELL * CELL, len(B), B[:, 0].min(), B[:, 0].max(), np.ptp(B[:, 0]), B[:, 1].min(), B[:, 1].max(), np.ptp(B[:, 1])))
print("scan extent margin to bbox: left %.1f right %.1f bottom %.1f top %.1f mm" % (
    B[:, 0].min() - x0, x.max() - B[:, 0].max(), B[:, 1].min() - y0, y.max() - B[:, 1].max()))
np.save(OUT + "/boundary_%s.npy" % sys.argv[3], B); np.save(OUT + "/mask.npy", m); np.save(OUT + "/origin.npy", np.array([x0, y0, CELL]))
# top-surface height near the edge vs the middle (is the sheet lying flat?)
top = z > THR
er = cv2.erode(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (81, 81)))     # 10 mm in from the edge
inner = er[iy, ix] > 0; rim = (m[iy, ix] > 0) & ~inner & top
print("top height: rim (outer 10 mm) median %.2f p5 %.2f p95 %.2f | interior median %.2f max(p99.9) %.2f" % (
    np.median(z[rim]), *np.percentile(z[rim], [5, 95]), np.median(z[inner & top]), np.percentile(z[inner & top], 99.9)))
