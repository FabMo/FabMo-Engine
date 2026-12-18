import sys, numpy as np
B = np.load(sys.argv[1])
def mad_sigma(r): return 1.4826 * np.median(np.abs(r - np.median(r)))
def fit_line(Q):
    keep = np.ones(len(Q), bool)
    for _ in range(12):
        c = Q[keep].mean(0); u, s, vt = np.linalg.svd(Q[keep] - c); d = vt[0]; n = np.array([-d[1], d[0]])
        r = (Q - c) @ n; sg = max(mad_sigma(r[keep]), 0.05); k2 = np.abs(r) < 2.5 * sg
        if (k2 == keep).all(): break
        keep = k2
    return c, d, n, r, keep, sg
def fit_circle(Q, keep=None):
    keep = np.ones(len(Q), bool) if keep is None else keep
    for _ in range(25):
        q = Q[keep]; A = np.c_[2 * q, np.ones(len(q))]; b = (q ** 2).sum(1)
        sol = np.linalg.lstsq(A, b, rcond=None)[0]; cx, cy = sol[:2]; R = np.sqrt(sol[2] + cx * cx + cy * cy)
        for _g in range(20):                       # geometric refinement (Gauss-Newton)
            dx, dy = q[:, 0] - cx, q[:, 1] - cy; rr = np.hypot(dx, dy)
            J = np.c_[-dx / rr, -dy / rr, -np.ones(len(q))]; e = rr - R
            st = np.linalg.lstsq(J, -e, rcond=None)[0]; cx += st[0]; cy += st[1]; R += st[2]
        r = np.hypot(Q[:, 0] - cx, Q[:, 1] - cy) - R
        sg = max(mad_sigma(r[keep]), 0.05); k2 = np.abs(r) < 2.5 * sg
        if (k2 == keep).all(): break
        keep = k2
    return np.array([cx, cy]), R, r, keep, sg
# 1. the straight edge: boundary points near the X- side
xs = B[:, 0]; cand = xs < xs.min() + 4.0
c, d, n, _, _, _ = fit_line(B[cand])
if n[0] > 0: n = -n                                 # n points away from the part (toward X-)
dist = (B - c) @ n                                  # + outside the line, - into the part
on_line = np.abs(dist) < 1.5
c, d, n2, rl, kl, sgl = fit_line(B[on_line]); n = n2 if n2[0] < 0 else -n2
dist = (B - c) @ n; t = (B - c) @ d
L = B[on_line]; tl = (L - c) @ d; rl = (L - c) @ n
print("LINE: %d pts, direction %.3f deg from Y, robust sigma %.3f mm, inliers %.1f%%, rms(inl) %.3f" % (
    len(L), np.degrees(np.arctan2(d[0], d[1])) % 180, sgl, 100 * kl.mean(), np.sqrt((rl[kl] ** 2).mean())))
print("  outliers inside (>0.3 mm into part): %.1f%%  outside: %.1f%%  worst in %.2f  worst out %.2f mm" % (
    100 * (rl < -0.3).mean(), 100 * (rl > 0.3).mean(), rl.min(), rl.max()))
# straightness: residual along the edge in 10 bins
ed = np.linspace(tl.min(), tl.max(), 11)
print("  line residual by tenth of its length (median, mm):", " ".join("%+.2f" % np.median(rl[(tl >= a) & (tl < b)]) for a, b in zip(ed[:-1], ed[1:])))
# 2. the arc: everything more than 3 mm inside the line
A = B[dist < -3.0]
cc, R, ra, ka, sga = fit_circle(A)
print("ARC: %d pts, centre (%.2f, %.2f) R %.3f mm (%.4f in), robust sigma %.3f, inliers %.1f%%, rms(inl) %.3f" % (
    len(A), cc[0], cc[1], R, R / 25.4, sga, 100 * ka.mean(), np.sqrt((ra[ka] ** 2).mean())))
print("  outliers inside (>0.3): %.1f%%  outside: %.1f%%  worst in %.2f  worst out %.2f mm" % (
    100 * (ra < -0.3).mean(), 100 * (ra > 0.3).mean(), ra.min(), ra.max()))
ang = np.degrees(np.arctan2((A - cc) @ d, (A - cc) @ (-n)))   # 0 = apex direction, +-90 = toward the corners
bins = np.arange(-100, 101, 10)
print("  arc residual by 10 deg (median mm | n):")
for a, b in zip(bins[:-1], bins[1:]):
    m = (ang >= a) & (ang < b)
    if m.sum() > 20: print("   %+4d..%+4d  %+.2f  p10 %+.2f p90 %+.2f  n=%d" % (a, b, np.median(ra[m]), *np.percentile(ra[m], [10, 90]), m.sum()))
# 3. geometry
h = (cc - c) @ n                                    # centre: + outside the line (beyond the straight edge), - inside the part
half = np.sqrt(max(R * R - h * h, 0)); chord = 2 * half; rise = R - h if h > -R else 0
print("GEOMETRY: centre is %.2f mm %s the straight edge; chord (line cut by the circle) %.2f mm (%.3f in); rise %.2f mm (%.3f in); diameter %.2f mm (%.3f in)" % (
    abs(h), "outside" if h > 0 else "inside", chord, chord / 25.4, R - h, (R - h) / 25.4, 2 * R, 2 * R / 25.4))
print("  measured straight-edge extent along the line: %.2f mm (ends at t %.2f, %.2f; circle crosses at %.2f, %.2f)" % (
    np.ptp(tl), tl.min(), tl.max(), (cc - c) @ d - half, (cc - c) @ d + half))
# corners: boundary points explained by neither
rc = np.hypot(B[:, 0] - cc[0], B[:, 1] - cc[1]) - R
un = (np.abs(dist) > 0.6) & (np.abs(rc) > 0.6)
print("  boundary points >0.6 mm from both line and arc: %d (%.1f%%)" % (un.sum(), 100 * un.mean()))
np.save(sys.argv[1].replace("boundary", "fit"), np.r_[c, d, n, cc, R])
