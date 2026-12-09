"""Retouching a processed scan: brush strokes that heal, clone, smooth or fill
its height surface (and, for heal and clone, its photo), like the clone and
healing brushes of a photo editor.

Strokes are kept in <scan>/retouch.json, in mm in the scan's own plan
coordinates (before any saved reorientation), and replayed on whatever grid
needs them: the viewer's surface.bin and texture.jpg (cached in
<scan>/.retouch/), the STL and section exports, the cut-a-copy surface, the
textured OBJ. The scan itself is never changed: undo drops the last stroke,
clear drops them all, and re-processing keeps them.

A stroke: {"tool": "heal" | "clone" | "smooth" | "fill",
           "size_mm": brush diameter, "softness": 0..1 (share of the radius
           that fades out), "strength": 0..1,
           "pts": [[x, y], ...] the brush centre along the stroke (mm),
           "off": [dx, dy] source - destination (heal, clone)}

  clone   the source's heights (colours) copied as they are
  heal    the source's detail, set on the destination's surroundings: the
          plane fitted to a ring round the brush at the source is swapped
          for the one at the destination (for colour, the ring's mean)
  smooth  the mean of the heights round each cell (photo unchanged)
  fill    the plane fitted to the ring round the brush: spikes, specks and
          small holes flattened into what is round them (photo unchanged)

Within one stroke every cell takes the brush position that weighs it most,
so going over the same place again in one stroke does not pile up; a new
stroke works on the result of the last.
"""

import base64
import json
import os
import threading
import time

import numpy as np

TOOLS = ("heal", "clone", "smooth", "fill")
RT_DIR = ".retouch"
SPACING = 0.25              # brush positions along a stroke, in brush radii
RING_MIN_CELLS = 2          # the ring round the brush: at least this many cells wide...
RING_FRAC = 0.3             # ... or this share of the radius
SMOOTH_FRAC = 1.0 / 3.0     # smooth: averaging half-width, share of the radius
MAX_STROKES = 2000
LOCK = threading.Lock()


# ------------------------------------------------------------- strokes

def path(capdir):
    return os.path.join(capdir, "retouch.json")


def load(capdir):
    try:
        with open(path(capdir)) as fh:
            return json.load(fh).get("strokes", [])
    except (OSError, ValueError, AttributeError):
        return []


def _save(capdir, strokes):
    if not strokes:
        try:
            os.remove(path(capdir))
        except OSError:
            pass
        return
    tmp = path(capdir) + ".tmp"
    with open(tmp, "w") as fh:
        json.dump({"strokes": strokes}, fh)
    os.replace(tmp, path(capdir))


def clean_stroke(st):
    """A stroke from the app, checked. -> dict or ValueError"""
    tool = st.get("tool")
    if tool not in TOOLS:
        raise ValueError("tool must be one of %s" % ", ".join(TOOLS))
    pts = [[float(p[0]), float(p[1])] for p in st.get("pts") or []]
    if not pts:
        raise ValueError("a stroke needs at least one point")
    size = float(st.get("size_mm", 0))
    if not 0.2 <= size <= 200:
        raise ValueError("brush size must be 0.2 to 200 mm")
    out = {"tool": tool, "size_mm": size,
           "softness": min(1.0, max(0.0, float(st.get("softness", 0.5)))),
           "strength": min(1.0, max(0.0, float(st.get("strength", 1.0)))),
           "pts": pts[:5000]}
    if tool in ("heal", "clone"):
        off = st.get("off")
        if not off or len(off) != 2:
            raise ValueError("set the source first (Alt-click)")
        out["off"] = [float(off[0]), float(off[1])]
    return out


def _resample(pts, step):
    P = np.asarray(pts, float).reshape(-1, 2)
    if len(P) < 2:
        return P
    seg = np.linalg.norm(np.diff(P, axis=0), axis=1)
    s = np.r_[0, np.cumsum(seg)]
    if s[-1] <= 0:
        return P[:1]
    n = max(2, int(np.ceil(s[-1] / step)) + 1)
    t = np.linspace(0, s[-1], n)
    return np.c_[np.interp(t, s, P[:, 0]), np.interp(t, s, P[:, 1])]


def _falloff(d, R, soft):
    Ri = R * (1.0 - soft)
    w = np.ones_like(d)
    if R > Ri:
        m = d > Ri
        w[m] = 0.5 * (1 + np.cos(np.pi * np.clip((d[m] - Ri) / (R - Ri), 0, 1)))
    w[d > R] = 0
    return w


def _ring_fit(G, r, c, R_c, ring_c, colour):
    """Plane (height) or mean (colour) of the finite cells in the ring round
    grid position (r, c) (radii in cells). -> function(dr, dc) -> values, or None"""
    H, W = G.shape[:2]
    k = int(np.ceil(R_c + ring_c)) + 1
    r0, r1 = max(0, int(r) - k), min(H, int(r) + k + 2)
    c0, c1 = max(0, int(c) - k), min(W, int(c) + k + 2)
    if r0 >= r1 or c0 >= c1:
        return None
    rr, cc = np.mgrid[r0:r1, c0:c1]
    d = np.hypot(rr - r, cc - c)
    ring = (d > R_c) & (d <= R_c + ring_c)
    V = G[r0:r1, c0:c1][ring]
    dr, dc = (rr - r)[ring], (cc - c)[ring]
    if colour:
        ok = np.isfinite(V).all(1)
        if ok.sum() < 3:
            return None
        m = V[ok].mean(0)
        return lambda a, b: np.broadcast_to(m, np.shape(a) + (len(m),))
    ok = np.isfinite(V)
    if ok.sum() < 3:
        return None
    if ok.sum() < 6:
        m = float(V[ok].mean())
        return lambda a, b: np.full(np.shape(a), m)
    A = np.c_[dr[ok], dc[ok], np.ones(ok.sum())]
    k_ = np.linalg.lstsq(A, V[ok], rcond=None)[0]
    return lambda a, b: k_[0] * a + k_[1] * b + k_[2]


def _box_mean(G, r0, r1, c0, c1, k):
    """NaN-aware mean over (2k+1)^2 boxes, for the cells [r0:r1, c0:c1]."""
    H, W = G.shape
    R0, R1, C0, C1 = max(0, r0 - k), min(H, r1 + k), max(0, c0 - k), min(W, c1 + k)
    sub = G[R0:R1, C0:C1]
    ok = np.isfinite(sub)
    S = np.pad(np.where(ok, sub, 0).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    N = np.pad(ok.astype(np.float64).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    rr = np.arange(r0, r1) - R0
    cc = np.arange(c0, c1) - C0
    a0 = np.clip(rr - k, 0, sub.shape[0])[:, None]
    a1 = np.clip(rr + k + 1, 0, sub.shape[0])[:, None]
    b0 = np.clip(cc - k, 0, sub.shape[1])[None, :]
    b1 = np.clip(cc + k + 1, 0, sub.shape[1])[None, :]
    s = S[a1, b1] - S[a0, b1] - S[a1, b0] + S[a0, b0]
    n = N[a1, b1] - N[a0, b1] - N[a1, b0] + N[a0, b0]
    with np.errstate(invalid="ignore", divide="ignore"):
        return np.where(n > 0, s / n, np.nan)


def apply_stroke(G, ox, oy, cell, st, colour=False):
    """Apply one stroke to the grid G in place: G (H, W) heights or (H, W, 3)
    colours, NaN = no data; cell centres at ox + c*cell, oy + r*cell (rows
    = +Y). Colour grids only take heal and clone. -> (r0, r1, c0, c1)
    changed, or None"""
    tool = st["tool"]
    if colour and tool not in ("heal", "clone"):
        return None
    H, W = G.shape[:2]
    R = st["size_mm"] / 2.0
    R_c = R / cell
    if R_c < 0.5:
        return None
    ring_c = max(RING_MIN_CELLS, RING_FRAC * R_c)
    pts = _resample(st["pts"], max(cell, SPACING * R))
    C = np.c_[(pts[:, 1] - oy) / cell, (pts[:, 0] - ox) / cell]       # (row, col)
    off = st.get("off") or [0.0, 0.0]
    offr, offc = int(round(off[1] / cell)), int(round(off[0] / cell))
    k = int(np.ceil(R_c)) + 1
    r0 = max(0, int(np.floor(C[:, 0].min())) - k)
    r1 = min(H, int(np.ceil(C[:, 0].max())) + k + 1)
    c0 = max(0, int(np.floor(C[:, 1].min())) - k)
    c1 = min(W, int(np.ceil(C[:, 1].max())) + k + 1)
    if r0 >= r1 or c0 >= c1:
        return None
    shape = (r1 - r0, c1 - c0) + G.shape[2:]
    Wm = np.zeros(shape[:2])
    T = np.full(shape, np.nan)
    G0 = G                                          # read the state before this stroke
    blur = None
    if tool == "smooth":
        blur = _box_mean(G0, r0, r1, c0, c1, max(1, int(round(SMOOTH_FRAC * R_c))))
    for cr, cc_ in C:
        a0, a1 = max(r0, int(cr) - k), min(r1, int(cr) + k + 2)
        b0, b1 = max(c0, int(cc_) - k), min(c1, int(cc_) + k + 2)
        if a0 >= a1 or b0 >= b1:
            continue
        rr, cc = np.mgrid[a0:a1, b0:b1]
        w = st["strength"] * _falloff(np.hypot(rr - cr, cc - cc_), R_c, st["softness"])
        if not (w > 0).any():
            continue
        if tool in ("clone", "heal"):
            sr, sc = rr + offr, cc + offc
            inside = (sr >= 0) & (sr < H) & (sc >= 0) & (sc < W)
            S = np.full(rr.shape + G.shape[2:], np.nan)
            S[inside] = G0[sr[inside], sc[inside]]
            if tool == "heal":
                fs = _ring_fit(G0, cr + offr, cc_ + offc, R_c, ring_c, colour)
                fd = _ring_fit(G0, cr, cc_, R_c, ring_c, colour)
                if fs is None or fd is None:
                    continue
                S = S - fs(rr - cr, cc - cc_) + fd(rr - cr, cc - cc_)
            tv = S
        elif tool == "fill":
            fd = _ring_fit(G0, cr, cc_, R_c, ring_c, colour)
            if fd is None:
                continue
            tv = fd(rr - cr, cc - cc_)
        else:
            tv = blur[a0 - r0:a1 - r0, b0 - c0:b1 - c0]
        ok = np.isfinite(tv) if tv.ndim == 2 else np.isfinite(tv).all(-1)
        wr = Wm[a0 - r0:a1 - r0, b0 - c0:b1 - c0]
        better = (w > wr) & ok
        wr[better] = w[better]
        T[a0 - r0:a1 - r0, b0 - c0:b1 - c0][better] = tv[better]
    m = Wm > 0
    if not m.any():
        return None
    win = G[r0:r1, c0:c1]
    old = win[m].astype(np.float64)
    w = Wm[m] if win.ndim == 2 else Wm[m][:, None]
    new = np.where(np.isfinite(old), (1 - w) * old + w * T[m], T[m])
    if colour:
        new = np.clip(new, 0, 255)
    win[m] = new
    return r0, r1, c0, c1


def apply_all(G, ox, oy, cell, strokes, colour=False):
    for st in strokes:
        apply_stroke(G, ox, oy, cell, st, colour)
    return G


# ------------------------------------------------------------- the scan's own grids

def _surface_meta(capdir):
    with open(os.path.join(capdir, "scan.json")) as fh:
        scan = json.load(fh)
    return scan


def _read_surface(capdir, scan):
    m = scan["surface"]
    g = np.fromfile(os.path.join(capdir, "surface.bin"), "<f4").reshape(m["height"], m["width"])
    cell = m["cell_mm"]
    return g.astype(np.float64), m["origin_mm"][0] + cell / 2, m["origin_mm"][1] + cell / 2, cell


def _read_texture(capdir, scan, raw=None):
    """texture.jpg (or the retouched working copy raw, .npy) as a grid
    (rows = +Y, as the height grid), NaN where the photo has nothing
    (black). -> (I, ox, oy, texel) or None"""
    import cv2
    t = scan.get("texture")
    f = os.path.join(capdir, "texture.jpg")
    if not t or t.get("error") or not os.path.isfile(f):
        return None
    img = np.load(raw) if raw and os.path.isfile(raw) else cv2.imread(f)
    if img is None:
        return None
    I = img[::-1].astype(np.float32)
    I[(img[::-1] == 0).all(-1)] = np.nan
    tx = float(t["texel_mm"])
    return I, t["origin_mm"][0] + tx / 2, t["origin_mm"][1] + tx / 2, tx


def _texture_bgr(I):
    out = np.nan_to_num(I, nan=0.0)
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)[::-1]


def _cache_ok(capdir, n):
    d = os.path.join(capdir, RT_DIR)
    try:
        with open(os.path.join(d, "state.json")) as fh:
            s = json.load(fh)
    except (OSError, ValueError):
        return False
    srcs = {f: os.path.getmtime(os.path.join(capdir, f)) for f in ("surface.bin", "texture.jpg")
            if os.path.exists(os.path.join(capdir, f))}
    return s.get("n") == n and s.get("digest") == _digest(load(capdir)[:n]) and \
        s.get("src") == srcs and os.path.isfile(os.path.join(d, "surface.bin"))


def _digest(strokes):
    import hashlib
    return hashlib.sha1(json.dumps(strokes, sort_keys=True).encode()).hexdigest()


def _write_cache(capdir, n, G, I):
    import cv2
    d = os.path.join(capdir, RT_DIR)
    os.makedirs(d, exist_ok=True)
    G.astype("<f4").tofile(os.path.join(d, "surface.bin.tmp"))
    os.replace(os.path.join(d, "surface.bin.tmp"), os.path.join(d, "surface.bin"))
    if I is not None:
        bgr = _texture_bgr(I)
        # the working copy without JPEG loss (strokes are applied to it one after
        # another); the JPEG is what the viewer gets
        np.save(os.path.join(d, "texture.tmp.npy"), bgr)
        os.replace(os.path.join(d, "texture.tmp.npy"), os.path.join(d, "texture.npy"))
        ok, buf = cv2.imencode(".jpg", bgr, [cv2.IMWRITE_JPEG_QUALITY, 95])
        with open(os.path.join(d, "texture.jpg.tmp"), "wb") as fh:
            fh.write(buf.tobytes())
        os.replace(os.path.join(d, "texture.jpg.tmp"), os.path.join(d, "texture.jpg"))
    srcs = {f: os.path.getmtime(os.path.join(capdir, f)) for f in ("surface.bin", "texture.jpg")
            if os.path.exists(os.path.join(capdir, f))}
    with open(os.path.join(d, "state.json"), "w") as fh:
        json.dump({"n": n, "digest": _digest(load(capdir)[:n]), "src": srcs,
                   "made": time.strftime("%Y-%m-%d %H:%M:%S")}, fh)


# The retouched surface and photo of the scan being worked on are kept in
# memory between strokes (reading and writing them took ~1.5 s a stroke on
# the Pi); the files in .retouch/ are written FLUSH_S after the last stroke,
# or at once when something needs them.
FLUSH_S = 2.0
_MEM = {}                   # capdir -> {"n", "src", "G", "geo", "I", "tgeo", "dirty", "timer"}


def _srcs(capdir):
    return {f: os.path.getmtime(os.path.join(capdir, f)) for f in ("surface.bin", "texture.jpg")
            if os.path.exists(os.path.join(capdir, f))}


def _flush(capdir):
    """Write the in-memory state to .retouch/ if it changed (call with LOCK)."""
    m = _MEM.get(capdir)
    if m and m["dirty"]:
        _write_cache(capdir, m["n"], m["G"], m["I"])
        m["dirty"] = False


def _flush_later(capdir):
    m = _MEM[capdir]
    if m.get("timer"):
        m["timer"].cancel()

    def go():
        with LOCK:
            _flush(capdir)
    m["timer"] = threading.Timer(FLUSH_S, go)
    m["timer"].daemon = True
    m["timer"].start()


def _state(capdir, strokes):
    """The retouched surface and photo for the strokes as they are now, from
    memory, the .retouch/ files, or replayed (call with LOCK)."""
    m = _MEM.get(capdir)
    src = _srcs(capdir)
    if m and m["n"] == len(strokes) and m["src"] == src:
        return m
    scan = _surface_meta(capdir)
    sm = scan["surface"]
    if strokes and _cache_ok(capdir, len(strokes)):
        cell = sm["cell_mm"]
        G = np.fromfile(os.path.join(capdir, RT_DIR, "surface.bin"), "<f4") \
            .reshape(sm["height"], sm["width"]).astype(np.float64)
        geo = (sm["origin_mm"][0] + cell / 2, sm["origin_mm"][1] + cell / 2, cell)
        tex = _read_texture(capdir, scan, os.path.join(capdir, RT_DIR, "texture.npy"))
        dirty = False
    else:
        G, ox, oy, cell = _read_surface(capdir, scan)
        apply_all(G, ox, oy, cell, strokes)
        geo = (ox, oy, cell)
        tex = _read_texture(capdir, scan)
        if tex is not None:
            apply_all(tex[0], tex[1], tex[2], tex[3], strokes, colour=True)
        dirty = True
    for k in list(_MEM):                    # one scan at a time is retouched
        if k != capdir:
            _flush(k)
            del _MEM[k]
    m = {"n": len(strokes), "src": src, "G": G, "geo": geo,
         "I": tex[0] if tex is not None else None, "tgeo": tex[1:] if tex is not None else None,
         "dirty": dirty, "timer": None}
    _MEM[capdir] = m
    return m


def rebuild(capdir):
    """Replay every stroke on the scan's surface and photo into .retouch/."""
    with LOCK:
        _MEM.pop(capdir, None)
        strokes = load(capdir)
        if strokes:
            _state(capdir, strokes)
            _flush(capdir)


def current(capdir, name):
    """Path of the file the viewer should get for surface.bin / texture.jpg:
    the retouched copy when the scan has strokes, else the scan's own."""
    strokes = load(capdir)
    if not strokes:
        return os.path.join(capdir, name)
    with LOCK:
        _state(capdir, strokes)
        _flush(capdir)
    p = os.path.join(capdir, RT_DIR, name)
    return p if os.path.isfile(p) else os.path.join(capdir, name)


def surface(capdir):
    """The scan's height grid with its strokes applied (float64, NaN = no
    data). -> (g, x of column 0 centre, y of row 0 centre, cell)"""
    strokes = load(capdir)
    if not strokes:
        scan = _surface_meta(capdir)
        return _read_surface(capdir, scan)
    with LOCK:
        m = _state(capdir, strokes)
        return (m["G"].copy(),) + tuple(m["geo"])


def add_stroke(capdir, stroke):
    """Append a stroke and apply it to the retouched surface and photo.
    -> dict for the app: strokes, and the changed patches."""
    import cv2
    st = clean_stroke(stroke)
    with LOCK:
        strokes = load(capdir)
        if len(strokes) >= MAX_STROKES:
            raise ValueError("too many strokes on this scan (%d)" % MAX_STROKES)
        m = _state(capdir, strokes)
        G, (ox, oy, cell) = m["G"], m["geo"]
        out = {}
        bb = apply_stroke(G, ox, oy, cell, st)
        if bb:
            r0, r1, c0, c1 = bb
            out["surface"] = {"r0": r0, "r1": r1, "c0": c0, "c1": c1,
                              "data": base64.b64encode(G[r0:r1, c0:c1].astype("<f4").tobytes()).decode()}
        I = m["I"]
        if I is not None:
            tox, toy, tx = m["tgeo"]
            tb = apply_stroke(I, tox, toy, tx, st, colour=True)
            if tb:
                r0, r1, c0, c1 = tb
                Ht = I.shape[0]
                patch = _texture_bgr(I[r0:r1, c0:c1])            # image rows: top = largest Y
                ok, buf = cv2.imencode(".png", patch)
                out["texture"] = {"top": int(Ht - r1), "left": int(c0),
                                  "png": base64.b64encode(buf.tobytes()).decode()}
        strokes.append(st)
        _save(capdir, strokes)
        m["n"] = len(strokes)
        m["dirty"] = True
        _flush_later(capdir)
    out["strokes"] = len(strokes)
    return out


def undo(capdir, clear=False):
    with LOCK:
        strokes = load(capdir)
        strokes = [] if clear else strokes[:-1]
        _save(capdir, strokes)
        _MEM.pop(capdir, None)
        if strokes:
            _state(capdir, strokes)
            _flush(capdir)
    return {"strokes": len(strokes)}


# ------------------------------------------------------------- OBJ

def obj_files(capdir, log=print):
    """The textured OBJ with the strokes applied, made in .retouch/ from the
    scan's own model.obj (its mesh grid) and the retouched photo.
    -> directory holding model.obj, model.mtl, texture.jpg"""
    import texture
    d = os.path.join(capdir, RT_DIR)
    current(capdir, "texture.jpg")
    objp = os.path.join(d, "model.obj")
    if os.path.isfile(objp) and os.path.getmtime(objp) >= max(
            os.path.getmtime(path(capdir)), os.path.getmtime(os.path.join(capdir, "model.obj"))):
        return d
    scan = _surface_meta(capdir)
    t = scan["texture"]
    cell = float(t.get("mesh_cell_mm") or 0.5)
    lo = np.array(t["origin_mm"], float)
    V = []
    with open(os.path.join(capdir, "model.obj")) as fh:
        for line in fh:
            if line.startswith("v "):
                V.append(line[2:])
            elif V and line.startswith("vt"):
                break
    V = np.loadtxt(V, ndmin=2)
    ix = np.rint((V[:, 0] - lo[0]) / cell).astype(int)
    iy = np.rint((V[:, 1] - lo[1]) / cell).astype(int)
    Z = np.full((iy.max() + 1, ix.max() + 1), np.nan)
    Z[iy, ix] = V[:, 2]
    apply_all(Z, lo[0], lo[1], cell, load(capdir))
    texture.write_obj(d, Z, lo, cell, (t["width"] * t["texel_mm"], t["height"] * t["texel_mm"]),
                      None, log)
    return d
