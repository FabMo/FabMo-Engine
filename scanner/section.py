"""Cross-section vectors of a processed scan: where a plane cuts the scan's
height surface, as polylines, written as a DXF for CAM (VCarve, Aspire...).

The surface is the one the STL export makes (sweep.surface_stl): the scan's
height grid with the saved edits applied - turned by the saved
reorientation, cells with no data at table level, everything under a saved
"discard below" plane flattened onto it. Positions are the viewer's (mm,
machine X/Y directions, z = height above the table), so a plane through
points picked in the app cuts where they were picked.

Planes:
    {"kind": "z", "value": mm}           horizontal, at a height: the part's
                                         outline there (closed loops)
    {"kind": "x" | "y", "value": mm}     upright, square to X or Y: a profile
    {"kind": "points", "points": [[x, y, z] x 3]}   through three points
    {"kind": "parallel", "axis": "x"|"y"|"z", "point": [x, y, z]}
                                         square to an axis, through a point

The scan is a height map seen from above, so a section shows what the
camera saw: an upright plane gives the top profile, not undercuts.

The DXF is 2D, in the plane's own coordinates (a horizontal section: X and
Y; an upright one: along the plane and Z), moved so the lower-left of the
section is at 0,0 like the cut-a-copy file. Units mm or inches (DXF itself
has none: the CAM program asks on import).

    python3 section.py <session> z 5
"""

import json
import os
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
IN_TO_MM = 25.4
MIN_LENGTH_MM = 3.0         # loose bits shorter than this are dropped (noise, specks)
SIMPLIFY_MM = 0.03          # polyline simplification tolerance
SMOOTH_MM = 0.4             # polylines are smoothed over about this length (0: off)


# ------------------------------------------------------------- the surface

def model_grid(capdir, edits=None):
    """The scan's height grid as the app shows it with the saved edits.
    -> (g (H, W) heights mm, x of column 0, y of row 0, cell mm)"""
    import sweep
    with open(os.path.join(capdir, "scan.json")) as fh:
        scan = json.load(fh)
    meta = scan["surface"]
    H, W, cell = meta["height"], meta["width"], meta["cell_mm"]
    import retouch                      # the operator's brush strokes, if any
    g = retouch.surface(capdir)[0]
    ox, oy = meta["origin_mm"][0] + cell / 2, meta["origin_mm"][1] + cell / 2
    edits = edits or {}
    if edits.get("rotate_deg") or edits.get("pitch_deg"):
        bounds = scan.get("bounds_mm") or {
            "min": [ox, oy, 0], "max": [ox + (W - 1) * cell, oy + (H - 1) * cell, 0]}
        g, ox, oy = sweep.reorient_grid(g, cell, ox, oy,
                                        sweep.orientation_matrix(edits.get("rotate_deg"),
                                                                 edits.get("pitch_deg")),
                                        sweep.orientation_pivot(bounds))
    g = np.where(np.isfinite(g), g, 0.0)          # no data: table level (as the STL)
    if edits.get("below_mm") is not None:
        g = np.maximum(g, float(edits["below_mm"]))
    return g, float(ox), float(oy), float(cell)


# ------------------------------------------------------------- the plane

def plane_of(spec):
    """-> (unit normal n, point p, e1, e2): the plane, and its own 2D axes
    for the drawing (e1 right, e2 up)."""
    kind = spec.get("kind")
    ax = {"x": 0, "y": 1, "z": 2}
    if kind in ("x", "y", "z"):
        n = np.eye(3)[ax[kind]]
        p = n * float(spec["value"])
    elif kind == "parallel":
        n = np.eye(3)[ax[spec["axis"]]]
        p = np.asarray(spec["point"], float)
    elif kind == "points":
        a, b, c = [np.asarray(q, float) for q in spec["points"]]
        n = np.cross(b - a, c - a)
        if np.linalg.norm(n) < 1e-6:
            raise ValueError("the three points are in a line: they do not make a plane")
        n /= np.linalg.norm(n)
        if n[2] < 0 or (abs(n[2]) < 1e-9 and (n[0] < 0 or (n[0] == 0 and n[1] < 0))):
            n = -n                                  # a consistent side
        p = a
    else:
        raise ValueError("plane kind must be z, x, y, points or parallel")
    if abs(n[2]) > 0.999:                           # horizontal: draw in X, Y
        e1, e2 = np.array([1.0, 0, 0]), np.array([0, 1.0, 0])
    else:
        e2 = np.array([0, 0, 1.0]) - n * n[2]       # "up" as seen in the plane
        e2 /= np.linalg.norm(e2)
        e1 = np.cross(e2, n)
        if e1[0] < -1e-9 or (abs(e1[0]) < 1e-9 and e1[1] < 0):
            e1 = -e1                                # left to right along +X (or +Y)
    return n, p, e1, e2


# ------------------------------------------------------------- contouring

def _contour(F, X, Y, Z):
    """Marching squares: the curves where the node field F (H, W) is 0 on
    the grid surface (X, Y, Z node positions), as 3D polylines."""
    H, W = F.shape
    pos = F > 0
    # crossing points on horizontal edges (r, c)-(r, c+1) and vertical edges (r, c)-(r+1, c)
    def cross(f0, f1, a0, a1):
        t = f0 / (f0 - f1)
        return a0 + (a1 - a0) * t[..., None]
    P3 = np.stack([X, Y, Z], -1)
    hpos = pos[:, :-1] != pos[:, 1:]
    vpos = pos[:-1, :] != pos[1:, :]
    with np.errstate(divide="ignore", invalid="ignore"):
        hpt = cross(F[:, :-1], F[:, 1:], P3[:, :-1], P3[:, 1:])
        vpt = cross(F[:-1, :], F[1:, :], P3[:-1, :], P3[1:, :])
    # edge ids: horizontal (r, c) -> r * (W-1) + c; vertical -> NH + r * W + c
    NH = H * (W - 1)
    hid = lambda r, c: r * (W - 1) + c
    vid = lambda r, c: NH + r * W + c
    # per cell: corners a=(r,c) b=(r,c+1) c=(r+1,c+1) d=(r+1,c); edges
    # top (a-b) = h(r,c), right (b-c) = v(r,c+1), bottom (d-c) = h(r+1,c), left (a-d) = v(r,c)
    a, b = pos[:-1, :-1], pos[:-1, 1:]
    c_, d = pos[1:, 1:], pos[1:, :-1]
    case = a * 1 + b * 2 + c_ * 4 + d * 8
    rr, cc = np.nonzero((case != 0) & (case != 15))
    case = case[rr, cc]
    T, R, B, L = hid(rr, cc), vid(rr, cc + 1), hid(rr + 1, cc), vid(rr, cc)
    centre = (F[rr, cc] + F[rr, cc + 1] + F[rr + 1, cc + 1] + F[rr + 1, cc]) > 0
    segs = []
    one = {1: (L, T), 2: (T, R), 3: (L, R), 4: (R, B), 6: (T, B), 7: (L, B),
           8: (B, L), 9: (T, B), 11: (R, B), 12: (R, L), 13: (T, R), 14: (L, T)}
    for k, (e0, e1) in one.items():
        m = case == k
        if m.any():
            segs.append(np.c_[e0[m], e1[m]])
    for k in (5, 10):                               # saddles: decided by the centre
        m = case == k
        if not m.any():
            continue
        cm = centre[m][:, None]
        Lm, Tm, Rm, Bm = L[m], T[m], R[m], B[m]
        if k == 5:      # a and c positive: joined through a positive centre
            s1 = np.where(cm, np.c_[Lm, Bm], np.c_[Lm, Tm])
            s2 = np.where(cm, np.c_[Tm, Rm], np.c_[Rm, Bm])
        else:           # b and d positive
            s1 = np.where(cm, np.c_[Lm, Tm], np.c_[Lm, Bm])
            s2 = np.where(cm, np.c_[Rm, Bm], np.c_[Tm, Rm])
        segs += [s1, s2]
    if not segs:
        return []
    S = np.concatenate(segs)
    pts = np.concatenate([hpt.reshape(-1, 3), vpt.reshape(-1, 3)])
    # chain the segments through their shared edge points
    nbr = {}
    for i, (u, v) in enumerate(S.tolist()):
        nbr.setdefault(u, []).append(v)
        nbr.setdefault(v, []).append(u)
    seen = set()
    lines = []
    def walk(start):
        line = [start]
        prev, cur = None, start
        while True:
            nxt = [q for q in nbr[cur] if q != prev and (min(cur, q), max(cur, q)) not in seen]
            if not nxt:
                break
            q = nxt[0]
            seen.add((min(cur, q), max(cur, q)))
            line.append(q)
            prev, cur = cur, q
            if q == start:
                break
        return line
    # open chains first (from their ends), then the loops
    for e, ns in nbr.items():
        if len(ns) == 1 and not any((min(e, q), max(e, q)) in seen for q in ns):
            lines.append(walk(e))
    for u, v in S.tolist():
        if (min(u, v), max(u, v)) not in seen:
            lines.append(walk(u))
    return [pts[np.array(l)] for l in lines if len(l) >= 2]


def _simplify(P, tol):
    """Douglas-Peucker on a polyline (N, D). -> mask of the points kept"""
    if len(P) < 3:
        return np.ones(len(P), bool)
    keep = np.zeros(len(P), bool)
    keep[0] = keep[-1] = True
    stack = [(0, len(P) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        a, b = P[i], P[j]
        ab = b - a
        L = np.dot(ab, ab)
        Q = P[i + 1:j] - a
        if L < 1e-18:
            d = np.linalg.norm(Q, axis=1)
        else:
            t = np.clip(Q @ ab / L, 0, 1)
            d = np.linalg.norm(Q - t[:, None] * ab, axis=1)
        k = int(np.argmax(d))
        if d[k] > tol:
            keep[i + 1 + k] = True
            stack += [(i, i + 1 + k), (i + 1 + k, j)]
    return keep


def _smooth(P, closed, n):
    """Moving average over 2n+1 points (ends kept for an open line)."""
    if n < 1 or len(P) < 2 * n + 2:
        return P
    k = 2 * n + 1
    if closed:
        Q = np.concatenate([P[-n - 1:-1], P, P[1:n + 1]])
        c = np.cumsum(np.vstack([np.zeros((1, P.shape[1])), Q]), 0)
        S = (c[k:] - c[:-k]) / k
        S[-1] = S[0]
        return S
    c = np.cumsum(np.vstack([np.zeros((1, P.shape[1])), P]), 0)
    S = P.copy()
    S[n:-n] = (c[k:] - c[:-k]) / k
    return S


def section(capdir, spec, edits=None, min_length_mm=MIN_LENGTH_MM, smooth_mm=SMOOTH_MM,
            simplify_mm=SIMPLIFY_MM):
    """The polylines where the plane cuts the surface.
    -> dict: lines [{"xyz": (N, 3) mm, "uv": (N, 2) mm in the plane, "closed"}],
       plane {n, p, e1, e2}"""
    g, ox, oy, cell = model_grid(capdir, edits)
    n, p, e1, e2 = plane_of(spec)
    H, W = g.shape
    X, Y = np.meshgrid(ox + cell * np.arange(W), oy + cell * np.arange(H))
    F = (X - p[0]) * n[0] + (Y - p[1]) * n[1] + (g - p[2]) * n[2]
    F[F == 0] = 1e-9                                # no node exactly on the plane
    if spec.get("kind") == "z" or (spec.get("kind") == "parallel" and spec.get("axis") == "z"):
        # an outline should close: a border of "below" round the grid
        F = np.pad(F, 1, constant_values=-1.0)
        X, Y = np.meshgrid(ox + cell * (np.arange(W + 2) - 1), oy + cell * (np.arange(H + 2) - 1))
        g = np.pad(g, 1, mode="edge")
    raw = _contour(F, X, Y, g)
    ns = max(0, int(round(smooth_mm / cell / 2))) if smooth_mm else 0
    lines = []
    for L in raw:
        closed = len(L) > 3 and np.allclose(L[0], L[-1])
        seg = np.linalg.norm(np.diff(L, axis=0), axis=1).sum()
        if seg < min_length_mm:
            continue
        L = _smooth(L, closed, ns)
        uv = np.c_[(L - p) @ e1, (L - p) @ e2]
        k = _simplify(uv, simplify_mm)
        lines.append({"xyz": L[k], "uv": uv[k], "closed": bool(closed), "length_mm": float(seg)})
    lines.sort(key=lambda l: -l["length_mm"])
    return {"lines": lines, "plane": {"n": n.tolist(), "p": p.tolist(),
                                      "e1": e1.tolist(), "e2": e2.tolist()}}


# ------------------------------------------------------------- output

def dxf(lines, units="mm"):
    """DXF R12 text: one POLYLINE per line (closed flag on loops), moved so
    the drawing's lower-left is at 0,0. -> (text, (w, h) in the units)"""
    k = 1.0 / IN_TO_MM if units == "in" else 1.0
    allp = np.concatenate([l["uv"] for l in lines]) if lines else np.zeros((1, 2))
    lo = allp.min(0)
    size = (allp.max(0) - lo) * k
    out = ["0", "SECTION", "2", "HEADER",
           "9", "$ACADVER", "1", "AC1009",
           "9", "$INSUNITS", "70", "1" if units == "in" else "4",
           "9", "$EXTMIN", "10", "0.0", "20", "0.0",
           "9", "$EXTMAX", "10", "%.4f" % size[0], "20", "%.4f" % size[1],
           "0", "ENDSEC",
           "0", "SECTION", "2", "ENTITIES"]
    for l in lines:
        uv = (l["uv"] - lo) * k
        closed = l["closed"]
        if closed and len(uv) > 1 and np.allclose(uv[0], uv[-1]):
            uv = uv[:-1]
        out += ["0", "POLYLINE", "8", "SECTION", "66", "1", "10", "0.0", "20", "0.0", "30", "0.0",
                "70", "1" if closed else "0"]
        for x, y in uv:
            out += ["0", "VERTEX", "8", "SECTION", "10", "%.4f" % x, "20", "%.4f" % y, "30", "0.0"]
        out += ["0", "SEQEND", "8", "SECTION"]
    out += ["0", "ENDSEC", "0", "EOF"]
    return "\n".join(out) + "\n", (float(size[0]), float(size[1]))


def make_section(capdir, spec, edits=None, units="mm", log=print, **kw):
    """Section the scan, write section.dxf and section.json beside it.
    -> summary dict (and the polylines for the app's overlay)"""
    t0 = time.time()
    res = section(capdir, spec, edits, **kw)
    lines = res["lines"]
    if not lines:
        raise RuntimeError("the plane does not cut the scan")
    text, size = dxf(lines, units)
    with open(os.path.join(capdir, "section.dxf"), "w") as fh:
        fh.write(text)
    info = {"plane": spec, "units": units, "lines": len(lines),
            "closed": sum(1 for l in lines if l["closed"]),
            "length_mm": round(sum(l["length_mm"] for l in lines), 1),
            "size": [round(size[0], 4), round(size[1], 4)],
            "points": int(sum(len(l["uv"]) for l in lines)),
            "edits": edits or {},
            "created": time.strftime("%Y-%m-%d %H:%M:%S")}
    with open(os.path.join(capdir, "section.json"), "w") as fh:
        json.dump(info, fh, indent=2)
    log("section: %s -> %d lines (%d closed), %.0f mm long, %.2f x %.2f %s; %.1f s"
        % (spec, info["lines"], info["closed"], info["length_mm"], size[0], size[1], units,
           time.time() - t0))
    info["overlay"] = [np.round(l["xyz"], 3).tolist() for l in lines]
    return info


def main():
    import sweep  # noqa: F401  (path check)
    session, kind, val = sys.argv[1], sys.argv[2], float(sys.argv[3])
    capdir = os.path.join(HERE, "data", "scans", session)
    try:
        with open(os.path.join(capdir, "edits.json")) as fh:
            edits = json.load(fh)
    except (OSError, ValueError):
        edits = {}
    info = make_section(capdir, {"kind": kind, "value": val}, edits)
    info.pop("overlay")
    print(json.dumps(info, indent=2))


if __name__ == "__main__":
    main()
