"""Photo texture for the steep faces of a scan: walls.jpg + walls.bin.

The scan's texture (texture.py) is an overhead picture, so a vertical face
has no area in it. But the camera looks down at an angle and sees the faces
turned towards it in the photo frames. Here every steep triangle of the
height surface (the same ones the viewer colours from their top edge, see
viewer.js _wallFaces) gets its own small patch in a second image, the wall
atlas, painted from the one photo frame that looks at it most squarely
without anything in the way.

Unlike texture.py this goes through the camera model: a point on a wall was
never on the laser line in the frame that shows it best. The model is tied
to this scan first (fit_views): the scan's own points know which pixel they
were measured at, which fixes where the camera was in the scan's
coordinates, row by row.

Faces the camera never saw (those turned away from it, or hidden behind
something taller) keep the colour of their top edge.

The photos are evened out first (photo_gain): the overhead texture is made
from one band of the image, the walls from all over it, and the picture is
not equally bright everywhere (lens fall-off, light that moves with the
head). Flat ground that both show gives the ratio, as a smooth function of
the place in the image.

walls.bin: one record per wall triangle, little-endian:
    3 x uint32   grid nodes (row * width + column of surface.bin), in the
                 viewer's winding order
    6 x float32  u, v in walls.jpg for each of them (v up)
"""

import os
import time

import cv2
import numpy as np

import camera

IN_TO_MM = 25.4
WALL_RISE, WALL_MIN_MM = 1.5, 0.4     # as in viewer.js / texture.py
CAND_STEP_MM = 6.0       # head positions tried per row, this far apart
MIN_FACING = 0.12        # cos of the angle between the face normal and the sight line
PAINT_CHUNK = 400000     # wall texels projected into a photo at a time
ROUNDS = 8               # next-best frames tried when the best one is blocked
MARGIN_PX = 6            # stay this far inside the photo
PAD = 1                  # texels around each patch
RAY_TOL_MM = 0.3         # a sight line may pass this far under the surface
MAX_ATLAS = 4096
SHARE = {}               # scan folder -> camera placement and brightness, while it is processed


# ------------------------------------------------------------ camera model
def _on_sheet(rows, cols, cal):
    """Laser-sheet points seen at image (rows, cols): machine axes, mm,
    relative to the camera — as sweep.triangulate_shot makes them."""
    import sweep
    px = np.c_[cols, rows].reshape(-1, 1, 2).astype(np.float64)
    u = cv2.undistortPoints(px, cal["K"], cal["D"]).reshape(-1, 2)
    r = np.c_[u, np.ones(len(u))]
    X = r * (cal["c"] / (r @ cal["m"]))[:, None]
    return sweep.line_correct(X @ cal["R_mc"], cal)


def fit_views(shots, P, sid, cal, log=print, n_fit=150000, rc=None):
    """Where the camera was, in the coordinates of the finished scan.
    P: (N, 6) [x, y, z, signal, image row, image column] (or the first
    columns, with the last two in rc), sid: shot of each point. Per row of the scan, the affine map (levelling, row registration)
    from [camera-relative point + head position] to the finished point.
    -> {row: (A, b, rms_mm)}"""
    rc = P[:, 4:6] if rc is None else rc
    ok = np.isfinite(rc[:, 0]) & np.isfinite(rc[:, 1])
    row_of = np.array([s.get("row") or 0 for s in shots])
    pose = np.array([[s["pose"][a] for a in "xyz"] for s in shots], float) * IN_TO_MM
    views = {}
    rng = np.random.default_rng(0)
    for r in np.unique(row_of[sid[ok]]):
        k = np.nonzero(ok & (row_of[sid] == r))[0]
        if len(k) > n_fit:
            k = rng.choice(k, n_fit, replace=False)
        # a head turned by hand (scan from several directions): the sheet
        # point turns with the head, the head position does not, so the two
        # get a map each: finished = A @ sheet point + B @ position + b
        turned = abs(float(shots[int(sid[k[0]])]["pose"].get("b") or 0.0)) > 0.01
        S = _on_sheet(rc[k, 0], rc[k, 1], cal)
        M = np.c_[S, pose[sid[k]], np.ones(len(S))] if turned else \
            np.c_[S + pose[sid[k]], np.ones(len(S))]
        T = P[k, :3].astype(np.float64)
        good = np.ones(len(k), bool)
        for _ in range(3):                               # points moved by averaging: out
            co = np.linalg.lstsq(M[good], T[good], rcond=None)[0]
            res = np.linalg.norm(M @ co - T, axis=1)
            good = res < max(3 * np.median(res), 0.05)
        rms = float(np.sqrt((res[good] ** 2).mean()))
        if turned:
            views[int(r)] = (co[:3].T.copy(), co[6].copy(), rms, co[3:6].T.copy())
        else:
            views[int(r)] = (co[:3].T.copy(), co[3].copy(), rms)
        log("walls: camera placed in row %d from %d points, rms %.3f mm (%.0f%% used)"
            % (r, len(k), rms, 100.0 * good.mean()))
    return views


def project(Q, view, pose_mm, cal):
    """Finished-scan points Q (N, 3) -> image rows, cols and depth along the
    camera axis, for the camera at head position pose_mm."""
    A, b = view[0], view[1]
    if len(view) > 3:                    # turned head: position mapped by its own matrix
        Pc = (np.asarray(Q, np.float64) - b - view[3] @ pose_mm) @ np.linalg.inv(A).T
    else:
        Pc = (np.asarray(Q, np.float64) - b) @ np.linalg.inv(A).T - pose_mm
    corr = cal.get("corr")
    if corr is not None:
        Pc[:, 2] += np.interp(Pc[:, 0], corr[0], corr[1])
    Xc = Pc @ cal["R_mc"].T
    uv = cv2.projectPoints(Xc.reshape(-1, 1, 3), np.zeros(3), np.zeros(3),
                           cal["K"], cal["D"])[0].reshape(-1, 2)
    return uv[:, 1], uv[:, 0], Xc[:, 2]


def centre(view, pose_mm):
    """Camera centre in finished-scan coordinates."""
    return (view[3] if len(view) > 3 else view[0]) @ pose_mm + view[1]


# --------------------------------------------------------------- geometry
def wall_tris(Z, thr):
    """The viewer's triangles of height grid Z that rise more than thr.
    -> (n, 3) flat node indices, in the viewer's order and winding"""
    H, W = Z.shape
    ok = np.isfinite(Z)
    a = np.arange(H * W, dtype=np.int64).reshape(H, W)[:-1, :-1]
    va, vb, vd, ve = ok[:-1, :-1], ok[:-1, 1:], ok[1:, :-1], ok[1:, 1:]
    t1 = va & vb & ve
    t2 = va & ve & vd
    t3 = ~t2 & ~ve & va & vb & vd
    t4 = ~t2 & ~t3 & ~va & vb & ve & vd
    out = []
    for m, off in ((t1, (0, 1, W + 1)), (t2, (0, W + 1, W)), (t3, (0, 1, W)),
                   (t4, (1, W + 1, W))):
        q = a[m]
        out.append(np.c_[q + off[0], q + off[1], q + off[2]])
    tri = np.vstack(out)
    z = Z.ravel()[tri]
    tri = tri[z.max(1) - z.min(1) > thr]
    return tri[np.argsort(tri[:, 0], kind="stable")]


def _blocked(Q, C, Z, lo, cell, step):
    """Is the sight line from each Q (n, 3) to its camera centre C (n, 3)
    cut by the surface Z? -> bool (n,)"""
    H, W = Z.shape
    Zf = np.where(np.isfinite(Z), Z, -np.inf).astype(np.float32)
    ztop = float(np.nanmax(Z))
    d = C - Q
    d /= np.linalg.norm(d, axis=1)[:, None]
    hs = np.maximum(np.hypot(d[:, 0], d[:, 1]), 0.2)
    dl = step / hs                                     # `step` mm across the table per step
    blocked = np.zeros(len(Q), bool)
    act = np.arange(len(Q))
    k = 1.0
    while len(act) and k < 4000:
        p = Q[act] + d[act] * (dl[act] * (k + 0.5))[:, None]
        c = np.floor((p[:, 0] - lo[0]) / cell).astype(np.int64)
        r = np.floor((p[:, 1] - lo[1]) / cell).astype(np.int64)
        inside = (c >= 0) & (c < W) & (r >= 0) & (r < H) & (p[:, 2] <= ztop)
        hit = np.zeros(len(act), bool)
        hit[inside] = Zf[r[inside], c[inside]] > p[inside, 2] + RAY_TOL_MM
        blocked[act[hit]] = True
        act = act[inside & ~hit]
        k += 1.0
    return blocked


def _sample(img, rows, cols, wide=4096):
    """img at (rows, cols), bilinear -> (n, 3). (cv2.remap takes maps of up
    to 32767 on a side, so the list is folded into a block.)"""
    n = len(rows)
    m = -(-n // wide) * wide
    mr = np.zeros(m, np.float32)
    mc = np.zeros(m, np.float32)
    s = img.shape[1] / float(camera.WIDTH)
    if s != 1.0:        # photo pass at a larger camera mode: same view, s x the pixels
        rows, cols = camera.photo_pixel(rows, cols, s)
    mr[:n], mc[:n] = rows, cols
    out = cv2.remap(img, mc.reshape(-1, wide), mr.reshape(-1, wide), cv2.INTER_LINEAR)
    return out.reshape(-1, 3)[:n]


def _pack(w, h, width):
    """Shelf packing of patches (w, h) px, tallest first. -> x, y, height"""
    order = np.lexsort((np.arange(len(w)), -h))
    x = np.zeros(len(w), np.int64)
    y = np.zeros(len(w), np.int64)
    cx = cy = shelf = 0
    for i in order:
        if cx + w[i] > width:
            cy += shelf
            cx = shelf = 0
        if shelf == 0:
            shelf = int(h[i])
        x[i], y[i] = cx, cy
        cx += int(w[i])
    return x, y, cy + shelf


# ------------------------------------------------------------- brightness
GAIN_BINS = (9, 16)      # image rows x columns the ratio is measured in
GAIN_FRAMES = 24         # photos looked at
GAIN_POINTS = 8000       # ... flat-ground points in each


def _poly(rows, cols):
    y = np.asarray(rows, np.float64) / camera.HEIGHT - 0.5
    x = np.asarray(cols, np.float64) / camera.WIDTH - 0.5
    return np.c_[np.ones_like(x), x, y, x * x, x * y, y * y]


def photo_gain(cands, use, views, Cc, cal, Z, lo, cell, mosaic, mosaic_lo, texel, log=print):
    """How much brighter (B, G, R) a photo is than the overhead texture, by
    place in the image: flat ground seen in photos `use` (indices into
    cands), compared with the same ground in the mosaic, median per image
    bin, quadratic surface through the bins. -> (6, 3) coefficients for
    _poly, or None when there is too little to go by."""
    H, W = Z.shape
    ks = 2 * max(1, int(round(1.5 / cell))) + 1
    k = np.ones((ks, ks), np.uint8)
    relief = cv2.dilate(np.nan_to_num(Z, nan=1e6), k) - cv2.erode(np.nan_to_num(Z, nan=-1e6), k)
    flat = np.flatnonzero(relief.ravel() < 0.4)
    if len(flat) < 2000:
        return None
    rng = np.random.default_rng(1)
    if len(flat) > 400000:
        flat = rng.choice(flat, 400000, replace=False)
    Q = np.c_[lo[0] + (flat % W + 0.5) * cell, lo[1] + (flat // W + 0.5) * cell, Z.ravel()[flat]]
    soft = cv2.blur(mosaic, (5, 5))
    mc = np.floor((Q[:, 0] - mosaic_lo[0]) / texel).astype(int)
    mr = mosaic.shape[0] - 1 - np.floor((Q[:, 1] - mosaic_lo[1]) / texel).astype(int)
    ok = (mc >= 2) & (mc < mosaic.shape[1] - 2) & (mr >= 2) & (mr < mosaic.shape[0] - 2)
    Q, mr, mc = Q[ok], mr[ok], mc[ok]
    whole = cv2.erode(mosaic.any(2).astype(np.uint8), np.ones((5, 5), np.uint8))[mr, mc] > 0
    Q, ref = Q[whole], soft[mr[whole], mc[whole]].astype(np.float32)
    pos, ratio = [], []
    for j in use[np.linspace(0, len(use) - 1, min(GAIN_FRAMES, len(use))).astype(int)]:
        r, pose, f = cands[j]
        near = np.flatnonzero((np.abs(Q[:, 0] - Cc[j, 0]) < 170) & (np.abs(Q[:, 1] - Cc[j, 1]) < 170))
        if len(near) < 200:
            continue
        pr, pc, dep = project(Q[near], views[r], pose, cal)
        inside = np.flatnonzero((pr > 4) & (pr < camera.HEIGHT - 5) & (pc > 4) &
                                (pc < camera.WIDTH - 5) & (dep > 0))
        if len(inside) > GAIN_POINTS:
            inside = rng.choice(inside, GAIN_POINTS, replace=False)
        img = cv2.imread(f)
        if img is None or not len(inside):
            continue
        col = _sample(cv2.blur(img, (5, 5)), pr[inside], pc[inside]).astype(np.float32)
        rf = ref[near[inside]]
        good = (rf.min(1) > 25) & (col.max(1) < 250) & (rf.max(1) < 250)
        pos.append(np.c_[pr[inside], pc[inside]][good])
        ratio.append((col / np.maximum(rf, 1))[good])
    if not pos:
        return None
    pos, ratio = np.vstack(pos), np.vstack(ratio)
    nb = GAIN_BINS
    b = (np.clip((pos[:, 0] * nb[0] / camera.HEIGHT).astype(int), 0, nb[0] - 1) * nb[1] +
         np.clip((pos[:, 1] * nb[1] / camera.WIDTH).astype(int), 0, nb[1] - 1))
    at, med = [], []
    for i in np.unique(b):
        m = b == i
        if m.sum() >= 40:
            at.append(pos[m].mean(0))
            med.append(np.median(ratio[m], axis=0))
    if len(at) < 30:
        return None
    at, med = np.array(at), np.array(med)
    co = np.linalg.lstsq(_poly(at[:, 0], at[:, 1]), med, rcond=None)[0]
    g = lambda r, c: (_poly([r], [c]) @ co)[0].mean()
    log("walls: photo brightness against the overhead texture: x%.2f at the image centre, "
        "x%.2f top, x%.2f bottom, x%.2f left, x%.2f right (%d places, fit to %.3f)"
        % (g(540, 960), g(60, 960), g(1020, 960), g(540, 60), g(540, 1860), len(at),
           float(np.sqrt(((_poly(at[:, 0], at[:, 1]) @ co - med) ** 2).mean()))))
    return co


def _even(col, rows, cols, gain):
    """Photo samples (n, 3) at (rows, cols) -> as bright as the overhead texture."""
    if gain is None:
        return col
    g = np.clip(_poly(rows, cols) @ gain, 0.4, 2.5)
    return np.clip(col / g + 0.5, 0, 255).astype(np.uint8)


# ------------------------------------------------------------------ build
def paint(capdir, name, tex, shots, P, sid, Z, lo, cell, texel, mosaic=None, mosaic_lo=None,
          log=print, progress=None, cal=None, rc=None, tri=None, share=None):
    """Wall atlas for height grid Z (rows = Y, node (r, c) at lo + (c + 0.5,
    r + 0.5) * cell — surface.bin). tex: texture.json of the photo pass.
    mosaic: the overhead texture as an array with +Y down (as written to
    texture.jpg), its origin mosaic_lo, same texel — for the faces no photo
    shows, and for the brightness. tri: the steep triangles (n, 3) of flat
    node indices; default the viewer's (wall_tris). share: a dict that
    carries the camera placement and the brightness from one call to the
    next. Writes <name>.jpg. -> {"tri", "uv" (n, 3, 2; v up), "info"} or None"""
    import sweep
    import texture
    t0 = time.time()
    share = SHARE.setdefault(capdir, {}) if share is None else share
    cal = cal or sweep.load_cal()
    thr = max(WALL_RISE * cell, WALL_MIN_MM)
    if tri is None:
        tri = wall_tris(Z, thr)
    if not len(tri):
        return None
    H, W = Z.shape
    if "views" not in share:
        share["views"] = fit_views(shots, P, sid, cal, log, rc=rc)
    views = share["views"]
    rr, cc = tri // W, tri % W
    V = np.stack([lo[0] + (cc + 0.5) * cell, lo[1] + (rr + 0.5) * cell,
                  Z.ravel()[tri]], axis=2).astype(np.float64)        # (n, 3 corners, xyz)
    n = np.cross(V[:, 1] - V[:, 0], V[:, 2] - V[:, 0])
    n /= np.linalg.norm(n, axis=1)[:, None]
    n[n[:, 2] < 0] *= -1                                 # out of the part
    es = np.c_[-n[:, 1], n[:, 0], np.zeros(len(n))]
    es /= np.linalg.norm(es, axis=1)[:, None]            # along the wall, level
    et = np.cross(n, es)                                 # up the wall
    s = np.einsum("nkj,nj->nk", V - V[:, :1], es)
    t = np.einsum("nkj,nj->nk", V - V[:, :1], et)
    smin, tmin = s.min(1), t.min(1)
    # the walls' own texel: the overhead texture's, made coarser until the
    # atlas fits. (A surface on a 0.25 mm grid has ~20 x the steep faces of
    # a 1 mm one, each with its padding: 636,543 faces wanted 4096 x 8708 px
    # on 2026-12-03 and got no photo at all. Little is lost: the camera
    # looks down the walls at ~30 deg, so a photo pixel covers about twice
    # its width up a vertical face anyway.)
    wtexel = float(texel)
    while True:
        pw = np.ceil((s.max(1) - smin) / wtexel).astype(np.int64) + 2 * PAD
        ph = np.ceil((t.max(1) - tmin) / wtexel).astype(np.int64) + 2 * PAD
        if float((pw * ph).sum()) * 1.2 <= MAX_ATLAS * MAX_ATLAS or wtexel >= 6 * texel:
            break
        wtexel *= 1.25
    if wtexel != texel:
        log("walls: %d steep faces - wall texels %.2f mm (overhead texture %.2f) so the "
            "atlas fits" % (len(tri), wtexel, texel))
    cen = V.mean(1)

    # ---- which photo shows each face best
    ax = tex["axis"]
    cands = []                                           # (row, pose_mm, file)
    for tr in tex["rows"]:
        r = tr["row"] or 0
        fr = sorted(tr["frames"])
        if r not in views or not fr:
            continue
        pos = np.array([p for p, _ in fr])
        want = np.arange(pos[0], pos[-1], CAND_STEP_MM / IN_TO_MM)
        for j in np.unique(np.clip(np.searchsorted(pos, want), 0, len(fr) - 1)):
            pose = np.array([tr["origin"]["x"], tr["origin"]["y"], tr["origin"]["z"]], float)
            pose["xyz".index(tr.get("axis") or ax)] = pos[j]
            cands.append((r, pose * IN_TO_MM, os.path.join(capdir, texture.TEX_DIR, tr["dir"],
                                                           fr[j][1])))
    # the ROUNDS best-facing photos of each face (a full faces x photos table
    # was 3 GB on a four-direction scan at fine detail: 2026-12-03, daemon
    # killed; only the ROUNDS best are ever tried anyway)
    top_s = np.full((len(tri), ROUNDS), -np.inf, np.float32)
    top_j = np.full((len(tri), ROUNDS), -1, np.int32)
    Cc = np.zeros((len(cands), 3))
    corners = cen[:, None, :] + 0.9 * (V - cen[:, None, :])
    for j, (r, pose, _f) in enumerate(cands):
        Cc[j] = centre(views[r], pose)
        dv = Cc[j] - cen
        dist = np.linalg.norm(dv, axis=1)
        face = np.einsum("nj,nj->n", n, dv) / dist
        near = np.nonzero((face > MIN_FACING) & (np.abs(dv[:, 0]) < 220) &
                          (np.abs(dv[:, 1]) < 220))[0]
        if not len(near):
            continue
        pr, pc, dep = project(corners[near].reshape(-1, 3), views[r], pose, cal)
        inside = ((pr > MARGIN_PX) & (pr < camera.HEIGHT - 1 - MARGIN_PX) & (pc > MARGIN_PX) &
                  (pc < camera.WIDTH - 1 - MARGIN_PX) & (dep > 0)).reshape(-1, 3).all(1)
        idx = near[inside]
        if len(idx):
            sc = face[idx].astype(np.float32)
            slot = top_s[idx].argmin(1)                  # its weakest so far
            better = sc > top_s[idx, slot]
            top_s[idx[better], slot[better]] = sc[better]
            top_j[idx[better], slot[better]] = j
    chosen = np.full(len(tri), -1)
    todo = np.arange(len(tri))
    step = max(cell, 0.5)
    for _ in range(ROUNDS):
        slot = top_s[todo].argmax(1)
        ok = np.isfinite(top_s[todo, slot])
        todo, slot = todo[ok], slot[ok]
        if not len(todo):
            break
        best = top_j[todo, slot]
        if cell <= 0.3:                  # faces this small: one sight line, from the middle
            blk = _blocked(cen[todo] + n[todo] * 0.05, Cc[best], Z, lo, cell, step)
        else:
            Q = corners[todo].reshape(-1, 3) + np.repeat(n[todo], 3, axis=0) * 0.05
            blk = _blocked(Q, np.repeat(Cc[best], 3, axis=0), Z, lo, cell, step)
            blk = blk.reshape(-1, 3).any(1)
        chosen[todo[~blk]] = best[~blk]
        top_s[todo[blk], slot[blk]] = -np.inf
        todo = todo[blk]
    del top_s, top_j
    seen = chosen >= 0
    log("walls: %d steep faces, %d (%.0f%%) seen in a photo; %.0f s"
        % (len(tri), seen.sum(), 100.0 * seen.mean(), time.time() - t0))

    # ---- atlas
    area = int((pw * ph).sum())
    width = int(min(MAX_ATLAS, max(64, np.ceil(np.sqrt(area * 1.1) / 16) * 16)))
    x0, y0, height = _pack(pw, ph, width)
    if height > MAX_ATLAS:
        log("walls: the wall texture would be %d x %d px - too large, not made" % (width, height))
        return None
    atlas = np.zeros((height, width, 3), np.uint8)
    filled = np.zeros((height, width), bool)

    # faces no photo shows (and whatever a photo misses): the top edge's colour
    if mosaic is not None:
        have = mosaic.any(2)                             # black = nothing measured there
        if "gain" not in share:
            try:
                share["gain"] = photo_gain(cands, np.unique(chosen[seen]), views, Cc, cal, Z, lo,
                                           cell, mosaic, mosaic_lo, texel, log) if seen.any() \
                    else None
            except Exception as e:
                log("walls: photo brightness not matched (%s)" % e)
                share["gain"] = None
        if have.any() and not have.all():                # ... takes the nearest colour
            _d, lab = cv2.distanceTransformWithLabels((~have).astype(np.uint8), cv2.DIST_L2, 3,
                                                      labelType=cv2.DIST_LABEL_PIXEL)
            at = np.zeros(int(lab.max()) + 1, np.int64)
            at[lab[have]] = np.flatnonzero(have)
            mosaic = mosaic.reshape(-1, 3)[at[lab]]
        tops = texture._wall_tops(Z, thr)
        hi = tri[np.arange(len(tri)), Z.ravel()[tri].argmax(1)]
        src = tops[hi]
        mc = np.floor((lo[0] + (src % W + 0.5) * cell - mosaic_lo[0]) / texel).astype(int)
        mr = np.floor((lo[1] + (src // W + 0.5) * cell - mosaic_lo[1]) / texel).astype(int)
        mc = np.clip(mc, 0, mosaic.shape[1] - 1)
        mr = np.clip(mosaic.shape[0] - 1 - mr, 0, mosaic.shape[0] - 1)
        base = mosaic[mr, mc]
    else:
        base = np.full((len(tri), 3), 96, np.uint8)
    gain = share.get("gain")
    for i in range(len(tri)):
        atlas[y0[i]:y0[i] + ph[i], x0[i]:x0[i] + pw[i]] = base[i]
        filled[y0[i]:y0[i] + ph[i], x0[i]:x0[i] + pw[i]] = True

    order = np.nonzero(seen)[0]
    order = order[np.argsort(chosen[order], kind="stable")]
    cnt = pw[order] * ph[order]
    first = np.r_[0, np.cumsum(cnt)]
    bounds = np.r_[0, np.nonzero(np.diff(chosen[order]))[0] + 1, len(order)]
    for g in range(len(bounds) - 1):
        if progress and g % 5 == 0:
            progress(g, len(bounds) - 1)
        ids = order[bounds[g]:bounds[g + 1]]
        if not len(ids):
            continue
        j = int(chosen[ids[0]])
        r, pose, f = cands[j]
        img = cv2.imread(f)
        if img is None:
            continue
        # in pieces: all the texels of one photo's faces at once took several
        # GB with small texels (4K photo pass, 2026-12-03)
        a = bounds[g]
        while a < bounds[g + 1]:
            b = int(np.searchsorted(first, first[a] + PAINT_CHUNK, side="right")) - 1
            b = min(max(b, a + 1), bounds[g + 1])
            ids = order[a:b]
            k0 = first[a]
            own = np.repeat(np.arange(len(ids)), cnt[a:b])
            loc = np.arange(first[b] - k0) - np.repeat(first[a:b] - k0, cnt[a:b])
            a = b
            ti = ids[own]
            ix, iy = loc % pw[ti], loc // pw[ti]
            ss = smin[ti] + (ix + 0.5 - PAD) * wtexel
            tt = tmin[ti] + (iy + 0.5 - PAD) * wtexel
            Q = V[ti, 0] + es[ti] * ss[:, None] + et[ti] * tt[:, None]
            pr, pc, _d = project(Q, views[r], pose, cal)
            inside = (pr >= 0) & (pr <= camera.HEIGHT - 1) & (pc >= 0) & (pc <= camera.WIDTH - 1)
            col = _even(_sample(img, pr, pc), pr, pc, gain)
            ay, axx = y0[ti] + iy, x0[ti] + ix
            atlas[ay[inside], axx[inside]] = col[inside]

    # the gaps between patches take their neighbours' colour, so the JPEG
    # has no hard black edges to ring into the patches
    if not filled.all():
        img2, _m = texture._fill_small(atlas, filled, n=6)
        atlas = np.where(filled[..., None], atlas, np.clip(img2 + 0.5, 0, 255).astype(np.uint8))
    cv2.imwrite(os.path.join(capdir, name + ".jpg"), atlas, [cv2.IMWRITE_JPEG_QUALITY, 93])

    # ---- where each corner is in the atlas (v up)
    uv = np.empty((len(tri), 3, 2), np.float32)
    uv[:, :, 0] = (x0[:, None] + PAD + (s - smin[:, None]) / wtexel) / width
    uv[:, :, 1] = 1.0 - (y0[:, None] + PAD + (t - tmin[:, None]) / wtexel) / height
    info = {"faces": int(len(tri)), "seen_pct": round(100.0 * float(seen.mean()), 1),
            "width": width, "height": int(height), "texel_mm": round(wtexel, 4),
            "photos_used": int(len(bounds) - 1), "brightness_matched": gain is not None,
            "fit_rms_mm": round(max(v_[2] for v_ in views.values()), 3)}
    log("walls: %d faces painted from %d photos -> %s.jpg %d x %d px; %.0f s"
        % (seen.sum(), len(bounds) - 1, name, width, height, time.time() - t0))
    return {"tri": tri, "uv": uv, "info": info}


WALL_CELL_MM = 0.5       # the viewer's walls are made of faces about this size


def wall_tris_coarse(Z, k, thr):
    """Wall faces for a FINE height grid, on every k-th node: the two
    triangles of each k x k block of cells whose corners are all measured
    and where one of the two rises more than thr. Same node numbering,
    order and winding as wall_tris (which this is for k = 1, but for the
    blocks' flat halves, which are included: the viewer draws both and
    leaves out the block's fine triangles).

    Why: a 0.25 mm surface has ~20 x the steep faces of a 1 mm one -
    636,543 on the first four-direction scan, 37 minutes of choosing and
    painting photos and wall texels of 0.37 mm to make them fit. The walls
    do not need the surface's grid: the camera resolves ~0.3 mm up them."""
    H, W = Z.shape
    r = np.arange(0, H - k, k)
    c = np.arange(0, W - k, k)
    if not len(r) or not len(c):
        return np.zeros((0, 3), np.int64)
    a = (r[:, None] * W + c[None, :]).ravel()
    b, d, e = a + k, a + k * W, a + k * W + k
    z = Z.ravel()
    za, zb, zd, ze = z[a], z[b], z[d], z[e]
    full = np.isfinite(za) & np.isfinite(zb) & np.isfinite(zd) & np.isfinite(ze)
    with np.errstate(invalid="ignore"):
        r1 = np.maximum(np.maximum(za, zb), ze) - np.minimum(np.minimum(za, zb), ze)
        r2 = np.maximum(np.maximum(za, ze), zd) - np.minimum(np.minimum(za, ze), zd)
        wall = full & ((r1 > thr) | (r2 > thr))
    a, b, d, e = a[wall], b[wall], d[wall], e[wall]
    tri = np.empty((2 * len(a), 3), np.int64)
    tri[0::2] = np.c_[a, b, e]
    tri[1::2] = np.c_[a, e, d]
    return tri


def build(capdir, *args, **kw):
    """paint() for the viewer's surface: walls.jpg + walls.bin (see the top
    of this file). On a grid finer than WALL_CELL_MM the walls are made on
    every k-th node (wall_tris_coarse; "step": k in the result).
    -> dict for scan.json["texture"]["walls"], or None"""
    Z, cell = args[4], float(args[6])
    k = max(1, int(round(WALL_CELL_MM / cell)))
    if k > 1 and kw.get("tri") is None:
        kw["tri"] = wall_tris_coarse(Z, k, max(WALL_RISE * k * cell, WALL_MIN_MM))
    res = paint(capdir, "walls", *args, **kw)
    if res is None:
        return None
    res["info"]["step"] = k
    rec = np.zeros(len(res["tri"]), dtype=[("i", "<u4", 3), ("uv", "<f4", 6)])
    rec["i"] = res["tri"]
    rec["uv"] = res["uv"].reshape(-1, 6)
    rec.tofile(os.path.join(capdir, "walls.bin"))
    return dict(res["info"], files=["walls.jpg", "walls.bin"])
