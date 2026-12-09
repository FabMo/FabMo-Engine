#!/usr/bin/env python3
"""Texture for a continuous scan: a laser-off photo pass mapped onto the
scanned surface.

    python3 texture.py capture <session>     photo pass (machine moves), then build
    python3 texture.py build <session>       re-run the mapping from what is on disk

Why a separate pass: the scan frames are exposed for the laser (the part is
almost black in them, and blue where it is measured). The photo pass repeats
the scan's sweeps with the laser off at camera_exposure_texture and is stored
in <scan>/texture/ with the gantry position of every frame.

How colour gets onto the surface — as a line-scan camera would. Every
measured point remembers the image row and column its laser line was found
at. A photo frame taken at the same gantry position shows that same spot of
the part at that same pixel, whatever the calibration errors are, so no
projection through the camera model is involved. Between two scanned lines
the row and the 3D position are interpolated column by column, which gives
one coloured surface point per photo frame and image column: about
0.1 x 0.13 mm apart, much denser than the scan lines.

Outputs in the scan folder: texture.jpg (overhead mosaic, one pixel per
texture_texel_mm), model.obj + model.mtl (textured mesh on a
texture_mesh_cell_mm grid, mm, z = 0 at the table), cloud_rgb.ply (coloured
points). The part and the work zero must not have moved since the scan.
"""

import json
import os
import shutil
import sys
import time

import cv2
import numpy as np

import camera
import jpegband

IN_TO_MM = 25.4
HERE = os.path.dirname(os.path.abspath(__file__))
TEX_DIR = "texture"
MAX_ROW_JUMP_PX = 14.0      # neighbouring scan lines further apart in the image: a step in
#                             the surface, not interpolated across
MAX_LINE_GAP = 3.5          # ... or further apart along the sweep than this many line steps
BORROW_GAP_STEPS = 3.0      # photo frames further apart than this many frame steps: a gap
#                             (camera stall) — filled from the frames on either side
MAX_BORROW_MM = 5.0         # ... up to this far away
# What the app's Texture choice means. "high": 4K photos only show in the
# texture with a slow pass and small texels (test of 2026-12-03: clearly
# sharper than standard; ~5 x the photo-pass time, ~6 x the photo files).
# "standard" = the texture_* settings as they are.
QUALITY = {"standard": {},
           "high": {"texture_resolution": "4k", "texture_speed_ips": 0.06,
                    "texture_texel_mm": 0.07}}
KEEP_STEP_IN = 0.004        # photo frames kept at most this often at 1080p (finer in
#                             proportion at the larger camera modes)
FINE_COL_JUMP_PX = 3.0      # larger photo mode: neighbouring scan columns whose line rows
#                             differ by more are not interpolated between


def has_texture(capdir):
    return os.path.isfile(os.path.join(capdir, TEX_DIR, "texture.json"))


# ------------------------------------------------------------------ capture
def plan_rows(origin, axis, start, end, rows=1, row_spacing=0.0, row_start=0.0,
              laser_output=9, latency_ms=0.0, as_rows=None):
    """The sweeps a continuous scan is about to make from `origin`, in the
    form capture() takes as `plan` — for a photo pass BEFORE the scan."""
    other = "y" if axis == "x" else "x"
    as_rows = (rows > 1 or bool(row_start)) if as_rows is None else as_rows
    items = []
    for r in range(int(rows)):
        o = dict(origin)
        o[other] = origin[other] + row_start + r * row_spacing
        items.append((r if as_rows else None, o, "row%d" % r if as_rows else ""))
    return {"axis": axis, "start": start, "end": end, "laser_output": laser_output,
            "latency_ms": latency_ms, "rows": items}


def capture(fabmo, cap_box, capdir, progress=None, abort=None, log=print, settings=None,
            plan=None, quality=None):
    """Photo pass over a continuous scan (single sweep or rows): a finished
    one (read from its manifest), or one about to be made (`plan`, see
    plan_rows). cap_box = [camera, open_fn]; the camera is reopened at the
    texture exposure and again at the scan exposure afterwards. Writes
    <capdir>/texture/texture.json and returns it."""
    import camera
    import continuous
    import scan_settings
    st = dict(settings or scan_settings.load())
    if quality:
        if quality not in QUALITY:
            raise RuntimeError("texture quality must be one of %s" % ", ".join(QUALITY))
        st.update(QUALITY[quality])
    if plan is None:
        with open(os.path.join(capdir, "manifest.json")) as fh:
            man = json.load(fh)
        if man.get("kind") != "continuous":
            raise RuntimeError("texture works on continuous scans (single sweep or rows)")
        rows = continuous._row_items(man)
    else:
        man, rows = plan, plan["rows"]
    ax = man["axis"]
    speed = float(st["texture_speed_ips"])
    res_name = str(st.get("texture_resolution") or "1080p").lower()
    if res_name not in camera.SIZES:
        raise RuntimeError("texture_resolution must be one of %s" % ", ".join(camera.SIZES))
    size = camera.SIZES[res_name]
    scale = size[0] / float(camera.WIDTH)
    tdir = os.path.join(capdir, TEX_DIR)
    os.makedirs(tdir, exist_ok=True)
    home = fabmo.pose()
    out = {"exposure": int(st["camera_exposure_texture"]), "speed_ips": speed, "axis": ax,
           "created": time.strftime("%Y-%m-%d %H:%M:%S"), "rows": [], "complete": False,
           "resolution": res_name, "size": list(size), "scale": scale,
           "texel_mm": float(st["texture_texel_mm"]), "quality": quality or "standard"}
    camera.EXPOSURE_KIND[0] = "texture"
    camera.FRAME_SIZE[0] = size if scale != 1.0 else None
    try:
        continuous.reopen_camera(cap_box, abort=abort, log=log)   # picks up exposure and size
        got = (int(cap_box[0].get(cv2.CAP_PROP_FRAME_WIDTH)),
               int(cap_box[0].get(cv2.CAP_PROP_FRAME_HEIGHT)))
        if got != tuple(size):
            raise RuntimeError("camera gives %d x %d, not the %s asked for (texture_resolution)"
                               % (got[0], got[1], res_name))
        time.sleep(1.0)
        for n, (r, o, sub) in enumerate(rows):
            cur = fabmo.pose()
            if abs(cur["z"] - o["z"]) > 0.001:
                fabmo.goto(z=o["z"])
            if abs(cur["x"] - o["x"]) > 0.001 or abs(cur["y"] - o["y"]) > 0.001:
                fabmo.goto(x=o["x"], y=o["y"])
            name = "row%d" % (r or 0)
            # A camera stall leaves a stretch without photos. Short ones are
            # coloured from the frames either side when the texture is built
            # (_borrowed), so the sweep is good enough; after a long one the
            # camera is reopened and the sweep made again, up to 3 times,
            # and the attempt with the least missing is the one kept.
            # (Before 2026-12-03 any stall repeated the whole sweep and the
            # LAST attempt was kept, even if it was the worst.)
            best = None
            for attempt in range(3):
                sub_dir = name if attempt == 0 else "%s_t%d" % (name, attempt)
                shutil.rmtree(os.path.join(tdir, sub_dir), ignore_errors=True)   # no stale frames

                def row_progress(i, k, n=n):
                    if progress:
                        progress(int((n + i / float(max(k, 1))) * 100 / len(rows)), 100)
                res = continuous.run_photo_sweep(
                    fabmo, cap_box[0], os.path.join(tdir, sub_dir), ax, man["start"], man["end"],
                    speed, int(man["laser_output"]), float(man.get("latency_ms", 0.0)),
                    row_progress, abort, log, min_step_in=KEEP_STEP_IN / scale)
                lost = sum(b_ - a_ for a_, b_ in res["missing"])
                worst = max([b_ - a_ for a_, b_ in res["missing"]] or [0.0])
                if best is None or lost < best[0]:
                    if best is not None:
                        shutil.rmtree(os.path.join(tdir, best[2]), ignore_errors=True)
                    best = (lost, res, sub_dir)
                else:
                    shutil.rmtree(os.path.join(tdir, sub_dir), ignore_errors=True)
                if worst * IN_TO_MM <= MAX_BORROW_MM:
                    if res["missing"]:
                        log("texture: short camera stalls in the photo sweep (%.1f mm in all) - "
                            "coloured from the neighbouring frames" % (lost * IN_TO_MM))
                    break
                log("texture: camera dropped out during the photo sweep (%.1f mm missing)%s"
                    % (lost * IN_TO_MM, " - again" if attempt < 2 else ""))
                continuous.reopen_camera(cap_box, abort=abort, log=log)
            lost, res, sub_dir = best
            out["rows"].append({"row": r, "dir": sub_dir, "origin": o, "fit": res.get("fit"),
                                "frames": res["frames"], "missing": res["missing"]})
        out["complete"] = True
    finally:
        camera.EXPOSURE_KIND[0] = "scan"
        camera.FRAME_SIZE[0] = None
        with open(os.path.join(tdir, "texture.json"), "w") as fh:
            json.dump(out, fh)
        try:
            cur = fabmo.pose()
            if out["complete"] and (abs(cur["x"] - home["x"]) > 0.001 or
                                    abs(cur["y"] - home["y"]) > 0.001):
                fabmo.goto(x=home["x"], y=home["y"])
        finally:
            if cap_box[1] is not None:               # back to the scan exposure
                try:
                    continuous.reopen_camera(cap_box, abort=abort, log=log)
                except Exception as e:
                    log("texture: could not reopen the camera at the scan exposure (%s)" % e)
    # is it really a photo? (the EMEET ignores an exposure written at the wrong moment)
    try:
        f0 = out["rows"][0]["frames"][len(out["rows"][0]["frames"]) // 2][1]
        m = float(cv2.imread(os.path.join(tdir, out["rows"][0]["dir"], f0)).mean())
        out["mean_level"] = round(m, 1)
        log("texture: photo frames have a mean level of %.0f / 255%s"
            % (m, " — VERY DARK: more light or a longer camera_exposure_texture" if m < 25
               else ""))
        with open(os.path.join(tdir, "texture.json"), "w") as fh:
            json.dump(out, fh)
    except Exception:
        pass
    return out


def live_lookup(capdir, tex):
    """For the live preview of a scan whose photo pass was made first:
    (row, position_in) -> path of the photo frame taken nearest that head
    position on that row, or None."""
    table = {}
    s = float(tex.get("scale") or 1.0)
    for tr in tex.get("rows", []):
        fr = sorted(tr["frames"])
        if fr:
            paths = [os.path.join(capdir, TEX_DIR, tr["dir"], f) for _, f in fr]
            if s != 1.0:                 # larger photo mode: continuous._tri_live scales
                paths = [(q, s) for q in paths]
            table[tr["row"]] = (np.array([p for p, _ in fr]), paths)

    def find(row, pos):
        e = table.get(row)
        if e is None:
            return None
        j = int(np.searchsorted(e[0], pos))
        j = min(max(j, 0), len(e[1]) - 1)
        if j > 0 and abs(e[0][j - 1] - pos) < abs(e[0][j] - pos):
            j -= 1
        return e[1][j] if abs(e[0][j] - pos) < 0.02 else None
    return find


# ---------------------------------------------------------------- mapping
def dense_points(capdir, man, shots, P, sid, log=print, progress=None, with_prio=False,
                 with_row=False):
    """Coloured surface points from the photo pass.
    P: (N, 6) scan points [x, y, z, signal, image row, image column] as
    finally kept (levelled), sid: their shot index into `shots`.
    -> (M, 3) float32 xyz, (M, 3) uint8 BGR[, (M,) uint8 priority of the
    pass][, (M,) uint8 photo row each came from]"""
    with open(os.path.join(capdir, TEX_DIR, "texture.json")) as fh:
        tex = json.load(fh)
    ok = np.isfinite(P[:, 4]) & np.isfinite(P[:, 5])
    P, sid = P[ok], sid[ok]
    row_of_shot = np.array([s.get("row") or 0 for s in shots])
    out_xyz, out_bgr, out_prio, out_row = [], [], [], []
    n_frames = sum(len(r["frames"]) for r in tex["rows"])
    done = 0
    for tr in tex["rows"]:
        r = tr["row"] or 0
        # a scan from several directions (sweep._cross_texture) says per row
        # which way it was swept, with which photo size and head heading
        ax = tr.get("axis") or man["axis"]
        scale = float(tr.get("scale") or tex.get("scale") or 1.0)
        if tr.get("heading"):
            import sweep
            ax = (ax, sweep.head_turn(tr["heading"])[0].T[:, 0 if ax == "x" else 1])
        ax_name = ax[0] if isinstance(ax, tuple) else ax
        pos_of_shot = np.array([s["pose"][ax_name] for s in shots], float)
        n_before = len(out_xyz)
        sel = row_of_shot[sid] == r
        if not sel.any() or not tr["frames"]:
            continue
        Pr, sr = P[sel], sid[sel]
        used = np.unique(sr)
        used = used[np.argsort(pos_of_shot[used])]
        S = pos_of_shot[used]                              # sweep positions of the scan lines
        idx = np.full(len(shots), -1)
        idx[used] = np.arange(len(used))
        W = int(Pr[:, 5].max()) + 1
        R = np.full((len(used), W), np.nan, np.float32)    # image row of the line, per column
        XYZ = np.full((len(used), W, 3), np.nan, np.float32)
        li, ci = idx[sr], Pr[:, 5].astype(int)
        R[li, ci] = Pr[:, 4]
        XYZ[li, ci] = Pr[:, :3]
        step = float(np.median(np.diff(S))) if len(S) > 1 else 0.04
        tdir = os.path.join(capdir, TEX_DIR, tr["dir"])
        cols = np.arange(W)
        frames = [(p, f, p) for p, f in sorted(tr["frames"])]
        frames += _borrowed(frames, log, tr["dir"])
        for p, f, p_at in frames:
            done += 1
            if progress and done % 20 == 0:
                progress(done, n_frames)
            j = int(np.searchsorted(S, p))
            i0, i1 = max(0, j - 1), min(len(S) - 1, j)
            if i0 == i1 or S[i1] - S[i0] > MAX_LINE_GAP * step:
                # outside the scanned lines, or across a hole in them: only a
                # frame right on a line is usable
                i = i0 if abs(S[i0] - p) <= abs(S[i1] - p) else i1
                if abs(S[i] - p) > 0.3 * step:
                    continue
                rr, xyz = R[i], XYZ[i]
                good = np.isfinite(rr)
            else:
                w = float((p - S[i0]) / (S[i1] - S[i0]))
                a, b = R[i0], R[i1]
                good = np.isfinite(a) & np.isfinite(b) & (np.abs(a - b) < MAX_ROW_JUMP_PX)
                rr = a * (1 - w) + b * w
                xyz = XYZ[i0] * (1 - w) + XYZ[i1] * w
            if not good.any():
                continue
            if scale != 1.0:
                got = _fine_samples(rr, xyz, good, scale, os.path.join(tdir, f),
                                    (p_at - p) * IN_TO_MM, ax)
                if got is not None:
                    out_xyz.append(got[0])
                    out_bgr.append(got[1])
                continue
            c = cols[good]
            if p_at != p:
                # no photo at this head position: the frame f was taken
                # (p_at - p) further along. Where the spot is in THAT image
                # follows from its pixel here, see _pixel_from
                rw, cw = _pixel_from(rr[good], c, (p_at - p) * IN_TO_MM, ax)
                inside = (rw >= 0) & (rw < camera.HEIGHT - 1.001) & (cw >= 0) & \
                    (cw < camera.WIDTH - 1.001)
                if not inside.any():
                    continue
                rw, cw = rw[inside], cw[inside]
                top = int(np.floor(rw.min()))
                bot = int(np.floor(rw.max())) + 2
                img = jpegband.read(os.path.join(tdir, f), top, bot)
                if img is None or len(img) < bot - top:
                    continue
                col = cv2.remap(img, cw.astype(np.float32).reshape(-1, 1),
                                (rw - top).astype(np.float32).reshape(-1, 1),
                                cv2.INTER_LINEAR).reshape(-1, 3)
                out_xyz.append(xyz[good][inside])
                out_bgr.append(col)
                continue
            rf = np.clip(rr[good], 0, camera.HEIGHT - 1.001)
            r0 = np.floor(rf).astype(int)
            top = int(r0.min())               # decode only the rows the line is on
            img = jpegband.read(os.path.join(tdir, f), top, int(r0.max()) + 2)
            if img is None or len(img) < int(r0.max()) + 2 - top:
                continue
            r0 -= top
            fr = (rf - top - r0)[:, None]
            col = img[r0, c].astype(np.float32) * (1 - fr) + img[r0 + 1, c].astype(np.float32) * fr
            out_xyz.append(xyz[good])
            out_bgr.append(np.clip(col + 0.5, 0, 255).astype(np.uint8))
        out_prio += [int(tr.get("prio") or 0)] * (len(out_xyz) - n_before)
        out_row += [r] * (len(out_xyz) - n_before)
    if not out_xyz:
        raise RuntimeError("the photo pass and the scan lines do not overlap")
    extra = []                           # (before _stack: it empties the lists)
    if with_prio:
        extra.append(np.concatenate([np.full(len(x), q, np.uint8) for x, q in zip(out_xyz, out_prio)]))
    if with_row:
        extra.append(np.concatenate([np.full(len(x), q, np.uint8) for x, q in zip(out_xyz, out_row)]))
    return tuple([_stack(out_xyz, np.float32), _stack(out_bgr, np.uint8)] + extra)
def _fine_samples(rr, xyz, good, s, path, shift_mm, axis):
    """One photo frame of a LARGER camera mode than the scan (s x the
    pixels, same view): a coloured point for every photo column. rr, xyz,
    good: line row, position and validity per SCAN column at this head
    position; they are interpolated between neighbouring scan columns.
    shift_mm: how much further along the frame was taken (borrowed frames).
    -> xyz (M, 3) float32, BGR (M, 3) uint8, or None"""
    W = len(rr)
    if W < 2:
        return None
    u = (np.arange(int(round(W * s))) + 0.5) / s - 0.5        # photo columns, in scan px
    i0 = np.clip(np.floor(u).astype(int), 0, W - 2)
    with np.errstate(invalid="ignore"):
        k = np.flatnonzero(good[i0] & good[i0 + 1] &
                           (np.abs(rr[i0] - rr[i0 + 1]) < FINE_COL_JUMP_PX))
    if not len(k):
        return None
    i0, cw = i0[k], u[k]
    w = np.clip(cw - i0, 0.0, 1.0).astype(np.float32)
    rw = rr[i0] * (1 - w) + rr[i0 + 1] * w
    pts = xyz[i0] * (1 - w)[:, None] + xyz[i0 + 1] * w[:, None]
    if shift_mm:
        rw, cw = _pixel_from(rw, cw, shift_mm, axis)
    pr, pc = camera.photo_pixel(rw, cw, s)
    inside = (pr >= 0) & (pr < camera.HEIGHT * s - 1.001) & (pc >= 0) & \
        (pc < camera.WIDTH * s - 1.001)
    if not inside.any():
        return None
    pr, pc, pts = pr[inside], pc[inside], pts[inside]
    top, bot = int(np.floor(pr.min())), int(np.floor(pr.max())) + 2
    img = jpegband.read(path, top, bot)
    if img is None or len(img) < bot - top or img.shape[1] < int(pc.max()) + 2:
        return None
    col = cv2.remap(img, pc.astype(np.float32).reshape(-1, 1),
                    (pr - top).astype(np.float32).reshape(-1, 1),
                    cv2.INTER_LINEAR).reshape(-1, 3)
    return pts.astype(np.float32), col


def _stack(parts, dtype):
    """np.vstack(parts) without holding everything twice: each part is freed
    as it is copied in (19 M samples on a 6-row scan)."""
    out = np.empty((sum(len(a) for a in parts), parts[0].shape[1]), dtype)
    k0 = 0
    for k in range(len(parts)):
        out[k0:k0 + len(parts[k])] = parts[k]
        k0 += len(parts[k])
        parts[k] = None
    return out


def _borrowed(frames, log=print, name=""):
    """Stand-ins for the photo frames a camera stall left out: head positions
    one frame step apart across each gap, each paired with the nearest frame
    that exists (within MAX_BORROW_MM). frames: [(position_in, file,
    position_in)], sorted. -> [(position_in, file, position_in of the file)]"""
    if len(frames) < 3:
        return []
    p = np.array([f[0] for f in frames])
    d = np.diff(p)
    step = float(np.median(d))
    out = []
    for i in np.nonzero(d > BORROW_GAP_STEPS * step)[0]:
        n = 0
        for q in np.arange(p[i] + step, p[i + 1] - 0.5 * step, step):
            j = i if q - p[i] <= p[i + 1] - q else i + 1
            if abs(p[j] - q) * IN_TO_MM <= MAX_BORROW_MM:
                out.append((float(q), frames[j][1], frames[j][0]))
                n += 1
        log("texture: no photo frames between %.3f and %.3f in (%s, %.1f mm) — %d positions "
            "coloured from the frames either side"
            % (p[i], p[i + 1], name, (p[i + 1] - p[i]) * IN_TO_MM, n))
    return out


_CAL = {}


def _pixel_from(rows, cols, shift_mm, axis):
    """Where the laser-line spots seen at image (rows, cols) appear in a
    frame taken with the head shift_mm further along the sweep axis. The
    pixel fixes the spot in space (it is on the laser sheet), so this is one
    projection through the camera model, exact but for the lens model's
    error over a few millimetres of travel. -> rows, cols (float)"""
    import sweep
    if "cal" not in _CAL:
        _CAL["cal"] = sweep.load_cal()
    cal = _CAL["cal"]
    px = np.c_[cols, rows].reshape(-1, 1, 2).astype(np.float64)
    u = cv2.undistortPoints(px, cal["K"], cal["D"]).reshape(-1, 2)
    r = np.c_[u, np.ones(len(u))]
    X = r * (cal["c"] / (r @ cal["m"]))[:, None]              # camera frame, mm
    if isinstance(axis, tuple):          # head turned: the sweep direction in ITS frame
        X = X - shift_mm * (cal["R_mc"] @ np.asarray(axis[1], float))
    else:
        X = X - shift_mm * cal["R_mc"][:, 0 if axis == "x" else 1]
    uv = cv2.projectPoints(X.reshape(-1, 1, 3), np.zeros(3), np.zeros(3),
                           cal["K"], cal["D"])[0].reshape(-1, 2)
    return uv[:, 1], uv[:, 0]


def _cell_key(xyz, lo, size, width, shift=0.0):
    """Index of the grid cell (size mm, `width` cells per row, from lo) of
    each point, as one 32-bit array."""
    key = np.floor((xyz[:, 1] - np.float32(lo[1])) / np.float32(size) + np.float32(shift)).astype(np.int32)
    key *= width
    key += np.floor((xyz[:, 0] - np.float32(lo[0])) / np.float32(size) + np.float32(shift)).astype(np.int32)
    return key


def _fill_small(img, mask, n=2):
    """Fill empty texels that touch filled ones, n times (gaps between
    samples, not real holes)."""
    k = np.ones((3, 3), np.float32)
    img = img.astype(np.float32)
    m = mask.astype(np.float32)
    for _ in range(n):
        s = cv2.filter2D(img * m[..., None], -1, k, borderType=cv2.BORDER_CONSTANT)
        c = cv2.filter2D(m, -1, k, borderType=cv2.BORDER_CONSTANT)
        new = (m == 0) & (c > 0)
        img[new] = s[new] / c[new][:, None]
        m[new] = 1
    return img, m > 0


def build(capdir, man, shots, P, sid, log=print, progress=None, settings=None):
    """Mosaic, textured mesh and coloured cloud for a scan with a photo
    pass. -> dict for scan.json["texture"]"""
    import scan_settings
    st = settings or scan_settings.load()
    texel = float(st["texture_texel_mm"])
    try:                               # the photo pass says how fine it was made for
        with open(os.path.join(capdir, TEX_DIR, "texture.json")) as fh:
            tj = json.load(fh)
        if not settings and tj.get("texel_mm"):
            texel = float(tj["texel_mm"])
    except (OSError, ValueError):
        tj = {}
    cell = float(st["texture_mesh_cell_mm"])
    t0 = time.time()
    prio = None
    if tj.get("merged"):
        xyz, bgr, prio = dense_points(capdir, man, shots, P, sid, log, progress, with_prio=True)
        rowid = None
    else:
        xyz, bgr, rowid = dense_points(capdir, man, shots, P, sid, log, progress, with_row=True)
    import sweep
    sweep.trim_memory("texture samples read", log)
    lo = np.floor(xyz[:, :2].min(0))
    hi = np.ceil(xyz[:, :2].max(0))
    # ---- overhead mosaic: mean colour of the samples in each texel; where
    # surfaces overlap in plan (walls) the highest one wins
    # (arrays are kept small and dropped as soon as they are done with: 19 M
    # samples of a 6-row scan took this step to 2.9 GB on a 4 GB Pi)
    W, H = int((hi[0] - lo[0]) / texel) + 1, int((hi[1] - lo[1]) / texel) + 1
    key = _cell_key(xyz, lo, texel, W)
    top = np.full(W * H, -np.inf, np.float32)
    np.maximum.at(top, key, xyz[:, 2])
    near = xyz[:, 2] >= top[key] - 1.5              # the samples that count
    del top
    if prio is not None:
        # several directions: a texel is painted by the first direction that
        # sees it (the sharpest photos; mixing directions that agree to a
        # few tenths of a mm would blur it), the others fill what is left
        pmin = np.full(W * H, 255, np.uint8)
        np.minimum.at(pmin, key[near], prio[near])
        near &= prio == pmin[key]
        del pmin
    key = key[near]
    cnt = np.bincount(key, minlength=W * H).astype(np.float32)
    mask = cnt > 0
    img = np.empty((W * H, 3), np.float32)
    for k in range(3):
        img[:, k] = np.bincount(key, bgr[near, k], minlength=W * H) / np.maximum(cnt, 1)
    lbl = None
    if rowid is not None and rowid.max() > 0:
        # which photo row painted each texel, for matching them at their seams
        lbl = np.rint(np.bincount(key, rowid[near], minlength=W * H) /
                      np.maximum(cnt, 1)).astype(np.int16).reshape(H, W)
    del key, near, cnt, rowid
    img = img.reshape(H, W, 3)
    mask = mask.reshape(H, W)
    if prio is None and USE_GAP_FILL[0]:
        # texels the surface has but no colour sample reached: from the photos
        try:
            fill_gaps(capdir, tj, man, shots, P, sid, img, mask, lo, texel, log, lbl=lbl)
        except Exception as e:      # cosmetic: never lose the texture over it
            log("texture: photo gaps not filled (%s)" % e)
    mask = mask.ravel()
    if lbl is not None:
        try:
            rs = float(man.get("row_spacing") or 0) * IN_TO_MM
            blend_seams(img, mask.reshape(H, W), lbl, man.get("axis", "y"), texel, log,
                        min(SEAM_BLEND_MM, 0.5 * rs) if rs > 0 else None)
        except Exception as e:      # cosmetic: never lose the texture over it
            log("texture: seams not blended (%s)" % e)
        del lbl
    img, mask2 = _fill_small(img, mask.reshape(H, W))
    img[~mask2] = 0
    mosaic = np.clip(img + 0.5, 0, 255).astype(np.uint8)
    del img, mask2
    mosaic = np.ascontiguousarray(mosaic[::-1])                          # +Y up
    save_jpg(os.path.join(capdir, "texture.jpg"), mosaic)
    # ---- mesh: height grid from the same dense points
    Wm, Hm = int((hi[0] - lo[0]) / cell) + 2, int((hi[1] - lo[1]) / cell) + 2
    gk = _cell_key(xyz, lo, cell, Wm, 0.5)                                # nearest grid node
    gtop = np.full(Wm * Hm, -np.inf, np.float32)
    np.maximum.at(gtop, gk, xyz[:, 2])
    nearg = xyz[:, 2] >= gtop[gk] - 1.5
    del gtop
    gk = gk[nearg]
    gc = np.bincount(gk, minlength=Wm * Hm)
    gz = np.bincount(gk, xyz[nearg, 2], minlength=Wm * Hm) / np.maximum(gc, 1)
    Z = np.where(gc > 0, gz, np.nan).reshape(Hm, Wm)
    del gk, nearg, gc, gz
    import sweep
    if sweep.FILL_SHADOWS[0]:
        sweep.fill_shadows(Z, cell, man.get("axis", "y"))

    def paint_walls(tri):
        # the model's steep faces, from the photo frames that see them
        import walltex
        with open(os.path.join(capdir, TEX_DIR, "texture.json")) as fh:
            tex = json.load(fh)
        res = walltex.paint(capdir, "model_walls", tex, shots, P, sid, Z.astype(np.float32),
                            lo - cell / 2.0, cell, texel, mosaic, lo, log, tri=tri)
        return None if res is None else res["uv"]

    sweep.trim_memory("mosaic and mesh grid made", log)
    n_tri = write_obj(capdir, Z, lo, cell, (W * texel, H * texel), paint_walls, log)
    del mosaic
    # ---- coloured cloud
    with open(os.path.join(capdir, "cloud_rgb.ply"), "wb") as fh:
        fh.write(("ply\nformat binary_little_endian 1.0\nelement vertex %d\n"
                  "property float x\nproperty float y\nproperty float z\n"
                  "property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n"
                  % len(xyz)).encode())
        for k0 in range(0, len(xyz), 2000000):       # in pieces: the whole file is 280 MB
            rec = np.zeros(len(xyz[k0:k0 + 2000000]), dtype=[("p", "<f4", 3), ("c", "u1", 3)])
            rec["p"] = xyz[k0:k0 + 2000000]
            rec["c"] = bgr[k0:k0 + 2000000, ::-1]
            rec.tofile(fh)
    info = {"texel_mm": texel, "quality": tj.get("quality", "standard"),
            "resolution": tj.get("resolution", "1080p"),
            "origin_mm": lo.tolist(), "width": W, "height": H,
            "mesh_cell_mm": cell, "mesh_triangles": int(n_tri), "samples": int(len(xyz)),
            "covered_pct": round(100.0 * float(mask.mean()), 1),
            "files": ["texture.jpg", "model.obj", "model.mtl", "cloud_rgb.ply"] +
            (["model_walls.jpg"] if os.path.exists(os.path.join(capdir, "model_walls.jpg")) else []),
            "created": time.strftime("%Y-%m-%d %H:%M:%S")}
    log("texture: %d coloured samples -> texture.jpg %d x %d px (%.2f mm/px, %.0f%% covered), "
        "model.obj %d triangles on a %.2f mm grid; %.0f s"
        % (len(xyz), W, H, texel, info["covered_pct"], n_tri, cell, time.time() - t0))
    return info


USE_GAP_FILL = [False]      # on once checked on a real scan (DEWALT logo, 2026-12-09)
GAP_MAX_TEXELS = 3000000    # at most this many gap texels are looked up
GAP_MAX_GAP_MM = 1.0        # the height grid for the gaps bridges this much along the sweep


def fill_gaps(capdir, tj, man, shots, P, sid, img, mask, lo, texel, log=print, lbl=None):
    """Colour for texels the scan has height for but no colour sample: the
    mosaic is painted from the scan points, and between two scan lines a
    photo frame is only used where both lines have a point in that image
    column - on patchy surfaces (glossy print found by the dark pass) whole
    spots stayed black although the surface is there. For each such texel
    the surface point is projected into the photo frame of its row that
    sees it at the image row the scan lines sat on (the band the mosaic is
    made from, so the light and the angle match), through the camera model
    fitted to this scan (walltex.fit_views), and sampled there unless
    something stands in the way. img (H, W, 3) float and mask (H, W) are
    changed in place, and lbl (the photo row of each texel, for blend_seams)
    if given. -> texels filled"""
    import sweep
    import walltex
    H, W = mask.shape
    # the surface at texel size, from the scan points (bridged along the sweep)
    axis = man.get("axis", "y")
    Zg, zlo = sweep.height_grid(P[:, :3], texel, axis, max_gap_mm=GAP_MAX_GAP_MM)
    rr, cc = np.nonzero(~mask)
    x = lo[0] + (cc + 0.5) * texel
    y = lo[1] + (rr + 0.5) * texel
    gi = np.floor((y - zlo[1]) / texel).astype(np.int64)
    gj = np.floor((x - zlo[0]) / texel).astype(np.int64)
    inside = (gi >= 0) & (gi < Zg.shape[0]) & (gj >= 0) & (gj < Zg.shape[1])
    z = np.full(len(rr), np.nan)
    z[inside] = Zg[gi[inside], gj[inside]]
    has = np.isfinite(z)
    rr, cc, x, y, z = rr[has], cc[has], x[has], y[has], z[has]
    if not len(rr):
        return 0
    if len(rr) > GAP_MAX_TEXELS:
        log("texture: %d texels without colour - too many to look up" % len(rr))
        return 0
    cal = sweep.load_cal()
    share = walltex.SHARE.setdefault(capdir, {})
    if "views" not in share:
        share["views"] = walltex.fit_views(shots, P, sid, cal, log)
    views = share["views"]
    Q = np.c_[x, y, z]
    # which row's photos: the row whose camera passed nearest (as the scan's points)
    other = 0 if axis == "y" else 1
    row_of_shot = np.array([s_.get("row") or 0 for s_ in shots])
    trs = [tr for tr in tj.get("rows", []) if (tr["row"] or 0) in views and tr["frames"]]
    if not trs:
        return 0
    cen = []
    for tr in trs:
        r = tr["row"] or 0
        m_ = row_of_shot[sid] == r
        cen.append(np.median(P[m_, other]) if m_.any() else np.inf)
    which = np.argmin(np.abs(Q[:, other][:, None] - np.array(cen)[None, :]), axis=1)
    filled = 0
    Zt = np.where(np.isfinite(Zg), Zg, np.nan)
    for k, tr in enumerate(trs):
        sel = np.nonzero(which == k)[0]
        if not len(sel):
            continue
        r = tr["row"] or 0
        view = views[r]
        m_ = (row_of_shot[sid] == r) & np.isfinite(P[:, 4])
        target = float(np.median(P[m_, 4])) if m_.any() else camera.HEIGHT / 2.0
        fr = sorted(tr["frames"])
        pos = np.array([f_[0] for f_ in fr]) * IN_TO_MM          # head position along the sweep, mm
        base = np.array([tr["origin"]["x"], tr["origin"]["y"], tr["origin"]["z"]], float) * IN_TO_MM
        sw = "xyz".index(tr.get("axis") or tj.get("axis") or axis)

        def rows_at(pp):
            pose = np.repeat(base[None, :], len(sel), 0)
            pose[:, sw] = pp
            out = np.empty(len(sel))
            for i0 in range(0, len(sel), 200000):
                part = slice(i0, i0 + 200000)
                Pc_r, _c, _d = _project_each(Q[sel][part], view, pose[part], cal)
                out[part] = Pc_r
            return out
        # the head position that puts each point on the target image row:
        # two guesses, then secant steps (the row changes smoothly with it)
        p0 = np.full(len(sel), pos[len(pos) // 4])
        p1 = np.full(len(sel), pos[3 * len(pos) // 4])
        f0, f1 = rows_at(p0) - target, rows_at(p1) - target
        for _ in range(4):
            dd = f1 - f0
            ok = np.abs(dd) > 1e-6
            p2 = np.where(ok, p1 - f1 * (p1 - p0) / np.where(ok, dd, 1), p1)
            p0, f0 = p1, f1
            p1, f1 = p2, rows_at(p2) - target
        j = np.clip(np.searchsorted(pos, p1), 0, len(pos) - 1)
        j0 = np.clip(j - 1, 0, len(pos) - 1)
        j = np.where(np.abs(pos[j0] - p1) < np.abs(pos[j] - p1), j0, j)
        near = np.abs(pos[j] - p1) <= 2.0                    # a photo within 2 mm of it
        tdir = os.path.join(capdir, TEX_DIR, tr["dir"])
        for jj in np.unique(j[near]):
            idx = sel[near & (j == jj)]
            pose = base.copy()
            pose[sw] = pos[jj]
            pr, pc, dep = walltex.project(Q[idx], view, pose, cal)
            ok = (pr > 2) & (pr < camera.HEIGHT - 3) & (pc > 2) & (pc < camera.WIDTH - 3) & (dep > 0)
            if not ok.any():
                continue
            idx, pr, pc = idx[ok], pr[ok], pc[ok]
            C = np.repeat(walltex.centre(view, pose)[None, :], len(idx), 0)
            blk = walltex._blocked(Q[idx] + np.array([0, 0, 0.05]), C, Zt, zlo, texel,
                                   max(texel, 0.5))
            idx, pr, pc = idx[~blk], pr[~blk], pc[~blk]
            if not len(idx):
                continue
            im = cv2.imread(os.path.join(tdir, fr[jj][1]))
            if im is None:
                continue
            col = walltex._sample(im, pr.astype(np.float32), pc.astype(np.float32))
            img[rr[idx], cc[idx]] = col
            mask[rr[idx], cc[idx]] = True
            if lbl is not None:
                lbl[rr[idx], cc[idx]] = r
            filled += len(idx)
    log("texture: %d texels the scan points left without colour taken from the photos "
        "(%d had none)" % (filled, len(rr)))
    return filled


def _project_each(Q, view, poses, cal):
    """walltex.project with a head position per point."""
    A, b = view[0], view[1]
    if len(view) > 3:
        Pc = (np.asarray(Q, np.float64) - b - poses @ view[3].T) @ np.linalg.inv(A).T
    else:
        Pc = (np.asarray(Q, np.float64) - b) @ np.linalg.inv(A).T - poses
    corr = cal.get("corr")
    if corr is not None:
        Pc[:, 2] += np.interp(Pc[:, 0], corr[0], corr[1])
    Xc = Pc @ cal["R_mc"].T
    uv = cv2.projectPoints(Xc.reshape(-1, 1, 3), np.zeros(3), np.zeros(3),
                           cal["K"], cal["D"])[0].reshape(-1, 2)
    return uv[:, 1], uv[:, 0], Xc[:, 2]


SEAM_BLEND_MM = 40.0        # a seam's colour correction fades out over this far each side
                            # (at most half the row spacing: the next seam's own band)
SEAM_SAMPLE_PX = (3, 10)    # texels this far from the seam (each side) are compared
SEAM_SMOOTH_MM = 12.0       # ... in windows this long along the seam


def blend_seams(img, mask, lbl, axis, texel, log=print, band_mm=None):
    """Hide the seams between photo rows in the mosaic (in place).

    Neighbouring rows photograph the same surface from different sides, and
    glossy surfaces show more sheen to one of them (a light changed between
    rows does the same): the mosaic then changes tone in a sharp line where
    one row's texels end and the next row's begin. Along each seam the
    colour difference across it is measured (median over a short stretch,
    per channel), and half of it is taken off each side, fading to nothing
    band_mm (default SEAM_BLEND_MM) away. Only the texels near the seam
    change; the difference is additive (sheen adds light, it does not
    scale it). A narrow band leaves a visible crease where the fade ends
    (DEWALT case, 2026-12-09: 20 mm did, 38 mm hid it).

    img (H, W, 3) float, mask (H, W) texels with samples, lbl (H, W) photo
    row of each texel; rows step across the sweep axis, so for a sweep
    along Y the seams run along Y (columns change from one row to the next).
    """
    if axis == "x":                                     # seams run along X: work on the transpose
        it, mt, lt = img.transpose(1, 0, 2), mask.T, lbl.T
        return blend_seams_cols(it, mt, lt, texel, log, band_mm)
    return blend_seams_cols(img, mask, lbl, texel, log, band_mm)


def _running_median(v, ok, half):
    """Median of v[ok] within +-half of each index (NaN where none)."""
    n = len(v)
    out = np.full(v.shape, np.nan, np.float32)
    idx = np.flatnonzero(ok)
    if not len(idx):
        return out
    for i in range(n):
        a, b = np.searchsorted(idx, i - half), np.searchsorted(idx, i + half, "right")
        if b - a >= 3:
            out[i] = np.median(v[idx[a:b]], axis=0)
    return out


def blend_seams_cols(img, mask, lbl, texel, log=print, band_mm=None):
    H, W = lbl.shape
    rows = np.unique(lbl[mask])
    band_mm = SEAM_BLEND_MM if band_mm is None else band_mm
    band = max(2, int(round(band_mm / texel)))
    s0, s1 = SEAM_SAMPLE_PX
    half = max(3, int(round(SEAM_SMOOTH_MM / texel / 2)))
    done = []
    for a, b in zip(rows[:-1], rows[1:]):
        A, B = (lbl == a) & mask, (lbl == b) & mask
        # where the seam is on each line: the split that best separates the
        # two rows (a few of a neighbour's points are kept anywhere in a row,
        # sweep.rescue_from_neighbours, so "where the label changes" is not it)
        ca = np.cumsum(A, 1, dtype=np.int32)
        cb = np.cumsum(B, 1, dtype=np.int32)
        na, nb = ca[:, -1:], cb[:, -1:]
        ab = ca + (nb - cb)                     # a left of the split, b right
        ba = cb + (na - ca)
        la_all = ab.max(1) >= ba.max(1)
        sx = np.where(la_all, ab.argmax(1), ba.argmax(1))
        okline = (na[:, 0] >= s1) & (nb[:, 0] >= s1)
        pos = np.where(okline, sx + 0.5, np.nan)
        hy = np.flatnonzero(okline)
        if len(hy) >= 3:                        # one seam: no line-to-line jumps
            pos[hy] = _running_median(pos[:, None], okline, half)[hy, 0]
        # which row is on the left: the same for the whole seam
        left_is_a = np.full(H, la_all[hy].mean() >= 0.5 if len(hy) else True)
        diff = np.full((H, 3), np.nan, np.float32)
        for y in hy:
            x = int(pos[y])
            la = left_is_a[y]
            L0, L1 = max(0, x - s1 + 1), max(0, x - s0 + 2)
            R0, R1 = min(W, x + s0), min(W, x + s1 + 1)
            Lm = (A if la else B)[y, L0:L1]
            Rm = (B if la else A)[y, R0:R1]
            if Lm.sum() >= 2 and Rm.sum() >= 2:
                diff[y] = img[y, R0:R1][Rm].mean(0) - img[y, L0:L1][Lm].mean(0)
        have = np.isfinite(pos)
        if have.sum() < 3:
            continue
        ok = np.isfinite(diff[:, 0])
        d = _running_median(diff, ok, half)
        # lines with no measurement nearby: the nearest one's
        yy = np.arange(H)
        good = np.isfinite(d[:, 0])
        if not good.any():
            continue
        for k in range(3):
            d[:, k] = np.interp(yy, yy[good], d[good, k])
        hy = np.flatnonzero(have)
        p = np.interp(yy, hy, pos[hy])
        la = left_is_a[np.clip(np.searchsorted(hy, yy), 0, len(hy) - 1)]
        # the seam's extent along its length: only lines it crosses, plus the band
        y0, y1 = max(0, hy[0] - band), min(H, hy[-1] + band + 1)
        xs = np.arange(W)
        for y in range(y0, y1):
            dist = xs - p[y]
            w = np.where(np.abs(dist) < band, 0.5 * (1 + np.cos(np.pi * np.abs(dist) / band)), 0.0)
            left = dist < 0
            own_left = A[y] if la[y] else B[y]
            own_right = B[y] if la[y] else A[y]
            sel_l = left & own_left & (w > 0)
            sel_r = ~left & own_right & (w > 0)
            img[y, sel_l] += (0.5 * d[y])[None, :] * w[sel_l, None]
            img[y, sel_r] -= (0.5 * d[y])[None, :] * w[sel_r, None]
        np.clip(img, 0, 255, out=img)
        done.append("%d|%d %s" % (a, b, "/".join("%+.0f" % v for v in np.median(d[have], 0)[::-1])))
    if done:
        log("texture: seams between photo rows blended over %.0f mm (RGB step %s)"
            % (band_mm, ", ".join(done)))


def save_jpg(path, bgr, quality=95):
    """Write a texture image as JPEG with full-resolution colour (4:4:4).
    OpenCV's writer halves the colour channels (4:2:0), whose 16 px blocks
    showed as a regular pattern in flat-coloured areas of the texture: 6.7 x
    the background at that period on a test image, 2.0 x written this way
    (the source measures 1.4 x). File about 1.75 x the size."""
    try:
        from PIL import Image
        Image.fromarray(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)).save(
            path, "JPEG", quality=quality, subsampling=0)
    except ImportError:
        cv2.imwrite(path, bgr, [cv2.IMWRITE_JPEG_QUALITY, quality])


WALL_RISE, WALL_MIN_MM, WALL_CLIMB = 1.5, 0.4, 16     # as in the app's viewer.js


def _wall_tops(Z, thr):
    """For every grid node, the node its colour comes from when it is a
    corner of a wall face: the highest of its 8 neighbours if that one is
    more than thr above it, followed uphill to the edge the wall hangs from
    (a wall can span several cells). -> flat index array, (H*W,)"""
    H, W = Z.shape
    z = np.where(np.isfinite(Z), Z, -np.inf).astype(np.float32)
    pad = np.pad(z, 1, constant_values=-np.inf)
    best = z + np.float32(thr)
    up = np.arange(H * W, dtype=np.int64).reshape(H, W)
    rr, cc = np.mgrid[0:H, 0:W]
    # straight neighbours first: among equally high ones the first found wins
    for dr, dc in ((0, 1), (0, -1), (1, 0), (-1, 0), (1, 1), (1, -1), (-1, 1), (-1, -1)):
        nb = pad[1 + dr:1 + dr + H, 1 + dc:1 + dc + W]
        m = nb > best
        best = np.where(m, nb, best)
        up[m] = ((rr + dr) * W + (cc + dc))[m]
    up = up.ravel()
    for _ in range(WALL_CLIMB):
        nxt = up[up]
        if (nxt == up).all():
            break
        up = nxt
    return up


def _wall_uv(tri, Z, thr):
    """Texture nodes for triangles (n, 3) of flat grid indices. A face that
    rises more than thr is a wall: the overhead photo has no picture of it,
    and stretched between its corners it blends the surface on top into
    whatever lies at its foot. Things mostly sit on top of one another, so
    a wall belongs to the thing above it: each of its corners takes the
    colour at the top edge above it. Other faces keep their own corners.
    -> (n, 3) flat grid indices to take the texture coordinate from"""
    W = Z.shape[1]
    z = Z.ravel()[tri]
    zmax = z.max(1)
    wall = zmax - z.min(1) > thr
    out = tri.copy()
    if not wall.any():
        return out
    t, zt = tri[wall], z[wall]
    high = zt >= (zmax[wall] - thr)[:, None]
    r, c = t // W, t % W
    src = t.copy()
    for j in range(3):                       # a low corner: the nearest high one is above it
        d = (r - r[:, j:j + 1]) ** 2 + (c - c[:, j:j + 1]) ** 2
        d = np.where(high, d, 1 << 30)
        near = t[np.arange(len(t)), d.argmin(1)]
        src[:, j] = np.where(high[:, j], t[:, j], near)
    out[wall] = _wall_tops(Z, thr)[src]
    return out


def write_obj(capdir, Z, lo, cell, tex_size_mm, paint=None, log=print):
    """Textured mesh of the height grid Z (NaN = no data: no faces there).
    Vertices in mm; texture coordinates = plan position in texture.jpg,
    except on walls. paint(wall triangles (n, 3) of flat node indices) ->
    their texture coordinates (n, 3, 2) in model_walls.jpg, or None: then,
    and without paint, walls carry the colour of their top edge (_wall_uv)."""
    Hm, Wm = Z.shape
    ok = np.isfinite(Z)
    vid = np.full(Z.shape, 0, np.int64)
    vid[ok] = np.arange(1, int(ok.sum()) + 1)
    ys, xs = np.nonzero(ok)
    X = lo[0] + xs * cell
    Y = lo[1] + ys * cell
    U = (X - lo[0]) / tex_size_mm[0]
    V = (Y - lo[1]) / tex_size_mm[1]
    flat = np.arange(Hm * Wm, dtype=np.int64).reshape(Hm, Wm)
    a, b, c, d = flat[:-1, :-1], flat[:-1, 1:], flat[1:, 1:], flat[1:, :-1]
    q = ok[:-1, :-1] & ok[:-1, 1:] & ok[1:, 1:] & ok[1:, :-1]
    # faces across cliffs are kept: they are the vertical walls of the model
    a, b, c, d = a[q], b[q], c[q], d[q]
    tri = np.vstack([np.c_[a, b, c], np.c_[a, c, d]])
    thr = max(WALL_RISE * cell, WALL_MIN_MM)
    z = Z.ravel()[tri]
    wall = z.max(1) - z.min(1) > thr
    wuv = None
    if paint is not None and wall.any():
        try:
            wuv = paint(tri[wall])
        except Exception as e:
            log("walls: the model's walls were not painted (%s)" % e)
    if wuv is None and os.path.exists(os.path.join(capdir, "model_walls.jpg")):
        os.remove(os.path.join(capdir, "model_walls.jpg"))   # of an earlier processing
    vid = vid.ravel()
    n_vt = int(ok.sum())
    f = np.empty((len(tri), 6), np.int64)
    f[:, 0::2] = vid[tri]
    if wuv is None:
        f[:, 1::2] = vid[_wall_uv(tri, Z, thr)]
    else:
        f[:, 1::2] = vid[tri]
        f[wall, 1::2] = n_vt + 1 + np.arange(3 * int(wall.sum())).reshape(-1, 3)
    with open(os.path.join(capdir, "model.mtl"), "w") as fh:
        fh.write("newmtl scan\nKa 1 1 1\nKd 1 1 1\nKs 0 0 0\nillum 1\nmap_Kd texture.jpg\n")
        if wuv is not None:
            fh.write("\nnewmtl walls\nKa 1 1 1\nKd 1 1 1\nKs 0 0 0\nillum 1\n"
                     "map_Kd model_walls.jpg\n")
    with open(os.path.join(capdir, "model.obj"), "w") as fh:
        fh.write("# 3D Scanner textured surface, mm, z = 0 at the table\n"
                 "mtllib model.mtl\n")
        np.savetxt(fh, np.c_[X, Y, Z[ok]], fmt="v %.3f %.3f %.3f")
        np.savetxt(fh, np.c_[U, V], fmt="vt %.5f %.5f")
        if wuv is None:
            fh.write("usemtl scan\n")
            np.savetxt(fh, f, fmt="f %d/%d %d/%d %d/%d")
        else:
            np.savetxt(fh, wuv.reshape(-1, 2), fmt="vt %.5f %.5f")
            fh.write("usemtl scan\n")
            np.savetxt(fh, f[~wall], fmt="f %d/%d %d/%d %d/%d")
            fh.write("usemtl walls\n")
            np.savetxt(fh, f[wall], fmt="f %d/%d %d/%d %d/%d")
    return len(tri)


# --------------------------------------------------------------------- CLI
if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("capture", "build"):
        raise SystemExit(__doc__)
    sys.path.insert(0, HERE)
    import sweep
    capdir = os.path.join(HERE, "data", "scans", sys.argv[2])
    if sys.argv[1] == "capture":
        import continuous
        import fabmo_client as fabmo
        box = [continuous.open_raw(), continuous.open_raw]
        try:
            capture(fabmo, box, capdir)
        finally:
            box[0].release()
    sweep.process_dir(capdir)
