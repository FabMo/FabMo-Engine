"""Scanned edge -> straight line + tangent-continuous circular arcs (DXF LINE/ARC)."""
import sys, json, numpy as np
B = np.load(sys.argv[1]); f = np.load(sys.argv[2]); OUT = sys.argv[3]
LAM = float(sys.argv[4]) if len(sys.argv) > 4 else 3e3      # smoothing strength
TOL = float(sys.argv[5]) if len(sys.argv) > 5 else 0.15     # arcs stay this close to the smooth curve, mm
c, d, n, cc = f[0:2], f[2:4], f[4:6], f[6:8]
if d[0] * (-n[1]) - d[1] * (-n[0]) < 0: d = -d      # right-handed frame (no mirror image)
# template frame: X along the straight edge, Y = distance in from it; origin moved later
S = np.c_[(B - c) @ d, -(B - c) @ n]
ctr = np.array([(cc - c) @ d, -(cc - c) @ n])
arc = S[:, 1] > 3.0
A = S[arc]
th = (np.arctan2(A[:, 1] - ctr[1], A[:, 0] - ctr[0]) + np.pi / 2) % (2 * np.pi) - np.pi / 2; r = np.hypot(A[:, 0] - ctr[0], A[:, 1] - ctr[1])
# the two corners, from the ends of the straight edge: the curve is pinned to them
ln = S[np.abs(S[:, 1]) < 1.5, 0]; corners = np.array([[ln.min(), 0.0], [ln.max(), 0.0]])
cth = (np.arctan2(corners[:, 1] - ctr[1], corners[:, 0] - ctr[0]) + np.pi / 2) % (2 * np.pi) - np.pi / 2
keepa = (th > cth.min()) & (th < cth.max()); th, r = th[keepa], r[keepa]
th = np.r_[th, cth]; r = np.r_[r, np.hypot(corners[:, 0] - ctr[0], corners[:, 1] - ctr[1])]
PIN = np.r_[np.zeros(len(th) - 2, bool), True, True]
# --- robust smooth r(theta): penalised least squares on a 0.25 deg grid, Tukey weights (fjords, strays)
G = np.radians(0.25); t0, t1 = th.min(), th.max(); m = int(np.ceil((t1 - t0) / G)) + 1
grid = t0 + G * np.arange(m)
D3 = np.diff(np.eye(m), 3, axis=0); Pm = LAM * D3.T @ D3
fi = (th - t0) / G; i0 = np.clip(np.floor(fi).astype(int), 0, m - 2); a = fi - i0
w = np.ones(len(r)); w[PIN] = 1e5
for it in range(12):
    N = np.zeros((m, m)); bvec = np.zeros(m)
    np.add.at(N, (i0, i0), w * (1 - a) ** 2); np.add.at(N, (i0 + 1, i0 + 1), w * a ** 2)
    np.add.at(N, (i0, i0 + 1), w * a * (1 - a)); np.add.at(N, (i0 + 1, i0), w * a * (1 - a))
    np.add.at(bvec, i0, w * (1 - a) * r); np.add.at(bvec, i0 + 1, w * a * r)
    g = np.linalg.solve(N + Pm, bvec)
    e = r - (g[i0] * (1 - a) + g[i0 + 1] * a)
    sg = max(1.4826 * np.median(np.abs(e[~PIN])), 0.1); u = e / (3.0 * sg)
    w = np.where(np.abs(u) < 1, (1 - u ** 2) ** 2, 0.0)
    w[PIN] = 1e5
print("smooth curve: edge noise sigma %.3f mm; %.1f%% of edge points rejected as fjords/strays (inside %.1f%%, outside %.1f%%)" % (
    sg, 100 * (w == 0).mean(), 100 * ((w == 0) & (e < 0)).mean(), 100 * ((w == 0) & (e > 0)).mean()))
C = ctr + g[:, None] * np.c_[np.cos(grid), np.sin(grid)]            # dense smooth curve, increasing theta (CCW)
T = np.gradient(C, axis=0); T /= np.linalg.norm(T, axis=1)[:, None]
left = lambda v: np.array([-v[1], v[0]])
def circ(P, Tn, Q):
    """Circle through P with tangent Tn that passes through Q -> centre, signed radius (+ = CCW)."""
    N = left(Tn); v = Q - P; den = 2 * (v @ N)
    if abs(den) < 1e-9: return None, np.inf
    R = (v @ v) / den
    return P + N * R, R
def biarc(P0, T0, P1, T1):
    v = P1 - P0; t = T0 + T1; den = 2 * (1 - T0 @ T1)
    dd = (v @ v) / (4 * (v @ T1)) if den < 1e-10 else (-(v @ t) + np.sqrt((v @ t) ** 2 + den * (v @ v))) / den
    J = (P0 + dd * T0 + P1 - dd * T1) / 2
    c1, R1 = circ(P0, T0, J); c2, R2 = circ(P1, -T1, J); R2 = -R2
    return J, (c1, R1), (c2, R2)
def dev(i, j):
    J, (c1, R1), (c2, R2) = biarc(C[i], T[i], C[j], T[j])
    if c1 is None or c2 is None: return 9e9, None
    seg = C[i:j + 1]; k = int(np.argmin(np.linalg.norm(seg - J, axis=1)))
    e1 = np.abs(np.linalg.norm(seg[:k + 1] - c1, axis=1) - abs(R1)); e2 = np.abs(np.linalg.norm(seg[k:] - c2, axis=1) - abs(R2))
    return max(e1.max(), e2.max()), (J, (c1, R1), (c2, R2))
arcs, i = [], 0
while i < m - 1:
    lo, hi = i + 1, m - 1
    if dev(i, hi)[0] <= TOL: j = hi
    else:
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if dev(i, mid)[0] <= TOL: lo = mid
            else: hi = mid
        j = lo
    _, (J, a1, a2) = dev(i, j)
    arcs.append((C[i], J, a1)); arcs.append((J, C[j], a2)); i = j
# --- extend the first and last arc to the straight edge (y = 0): the sharp corners
def hit(centre, R, near):
    dx = np.sqrt(max(R * R - centre[1] ** 2, 0)); xs = np.array([centre[0] - dx, centre[0] + dx])
    return np.array([xs[np.argmin(np.abs(xs - near[0]))], 0.0])
pa, pb, (ca, Ra) = arcs[0]; arcs[0] = (hit(ca, Ra, pa), pb, (ca, Ra))
pa, pb, (cb, Rb) = arcs[-1]; arcs[-1] = (pa, hit(cb, Rb, pb), (cb, Rb))
E0, E1 = arcs[-1][1], arcs[0][0]              # corners: curve runs CCW from E1 (x max) to E0 (x min)
shift = np.array([E0[0], 0.0])
arcs = [(p - shift, q - shift, (cn - shift, R)) for p, q, (cn, R) in arcs]
Sx = S - shift; L = arcs[0][0][0]
# --- how far is the scanned edge from the final outline
def dist_outline(Q):
    best = np.abs(Q[:, 1]) + np.where((Q[:, 0] < 0) | (Q[:, 0] > L), 1e3, 0)        # the straight edge
    for p, q, (cn, R) in arcs:
        a0, a1 = np.arctan2(*(p - cn)[::-1]), np.arctan2(*(q - cn)[::-1]); aq = np.arctan2(Q[:, 1] - cn[1], Q[:, 0] - cn[0])
        span = (a1 - a0) % (2 * np.pi) if R > 0 else (a0 - a1) % (2 * np.pi)
        rel = (aq - a0) % (2 * np.pi) if R > 0 else (a0 - aq) % (2 * np.pi)
        dd = np.where(rel <= span, np.abs(np.hypot(Q[:, 0] - cn[0], Q[:, 1] - cn[1]) - abs(R)), np.minimum(np.linalg.norm(Q - p, axis=1), np.linalg.norm(Q - q, axis=1)))
        best = np.minimum(best, dd)
    return best
dv = dist_outline(Sx)
print("%d arcs. Scanned edge vs final outline: median %.2f mm, 90%% within %.2f, 99%% within %.2f, worst %.2f mm" % (
    len(arcs), np.median(dv), *np.percentile(dv, [90, 99]), dv.max()))
rise = max(cn[1] + abs(R) for p, q, (cn, R) in arcs if min(p[0], q[0]) <= cn[0] <= max(p[0], q[0])) if any(min(p[0], q[0]) <= cn[0] <= max(p[0], q[0]) for p, q, (cn, R) in arcs) else max(max(p[1], q[1]) for p, q, _ in arcs)
ap = max(((cn[0], cn[1] + abs(R)) for p, q, (cn, R) in arcs if min(p[0], q[0]) <= cn[0] <= max(p[0], q[0])), key=lambda t: t[1], default=None)
if ap: print("highest point of the arch is %.1f mm (%.3f in) from the left corner: %.1f mm %s of the middle" % (ap[0], ap[0] / 25.4, abs(ap[0] - L / 2), "right" if ap[0] > L / 2 else "left"))
def width_at(y):
    xs = []
    for p, q, (cn, R) in arcs:
        if abs(y - cn[1]) < abs(R):
            dx = np.sqrt(R * R - (y - cn[1]) ** 2)
            for x in (cn[0] - dx, cn[0] + dx):
                if min(p[0], q[0]) - 1e-6 <= x <= max(p[0], q[0]) + 1e-6 and min(p[1], q[1]) - 1e-6 <= y <= max(p[1], q[1]) + 1e-6: xs.append(x)
    return (min(xs), max(xs)) if len(xs) >= 2 else None
for yy in (100.0, 200.0, 300.0, 400.0):
    wv = width_at(yy)
    if wv: print("  at %.0f mm (%.2f in) above the straight edge: curve is %.1f mm in from the left corner and %.1f mm in from the right; width %.1f mm (%.3f in)" % (yy, yy / 25.4, wv[0], L - wv[1], wv[1] - wv[0], (wv[1] - wv[0]) / 25.4))
print("straight edge %.2f mm (%.3f in); rise %.2f mm (%.3f in)" % (L, L / 25.4, rise, rise / 25.4))
print(" arc   radius mm (in)       sweep deg   length mm   from (x, y) mm")
for k, (p, q, (cn, R)) in enumerate(arcs):
    a0, a1 = np.arctan2(*(p - cn)[::-1]), np.arctan2(*(q - cn)[::-1]); span = (a1 - a0) % (2 * np.pi) if R > 0 else (a0 - a1) % (2 * np.pi)
    print(" %2d   %8.1f (%7.3f) %s  %6.1f     %7.1f     (%.1f, %.1f)" % (k + 1, abs(R), abs(R) / 25.4, "   " if R > 0 else "REV", np.degrees(span), abs(R) * span, p[0], p[1]))
def dxf(units):
    k = 1 / 25.4 if units == "in" else 1.0
    o = ["0", "SECTION", "2", "HEADER", "9", "$ACADVER", "1", "AC1009", "9", "$INSUNITS", "70", "1" if units == "in" else "4", "0", "ENDSEC", "0", "SECTION", "2", "ENTITIES"]
    o += ["0", "LINE", "8", "OUTLINE", "10", "0.0", "20", "0.0", "11", "%.5f" % (L * k), "21", "0.0"]
    for p, q, (cn, R) in arcs:
        a0, a1 = np.degrees(np.arctan2(*(p - cn)[::-1])), np.degrees(np.arctan2(*(q - cn)[::-1]))
        if R < 0: a0, a1 = a1, a0                                   # DXF arcs run counter-clockwise
        o += ["0", "ARC", "8", "OUTLINE", "10", "%.5f" % (cn[0] * k), "20", "%.5f" % (cn[1] * k), "40", "%.5f" % (abs(R) * k), "50", "%.6f" % (a0 % 360), "51", "%.6f" % (a1 % 360)]
    o += ["0", "ENDSEC", "0", "EOF"]
    return "\n".join(o) + "\n"
for un in ("in", "mm"):
    open("%s_%s.dxf" % (OUT, un), "w").write(dxf(un))
np.save(OUT + "_edge.npy", Sx); json.dump([[p.tolist(), q.tolist(), cn.tolist(), float(R)] for p, q, (cn, R) in arcs], open(OUT + "_arcs.json", "w"))
