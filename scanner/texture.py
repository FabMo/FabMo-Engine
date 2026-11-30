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
            plan=None):
    """Photo pass over a continuous scan (single sweep or rows): a finished
    one (read from its manifest), or one about to be made (`plan`, see
    plan_rows). cap_box = [camera, open_fn]; the camera is reopened at the
    texture exposure and again at the scan exposure afterwards. Writes
    <capdir>/texture/texture.json and returns it."""
    import camera
    import continuous
    import scan_settings
    st = settings or scan_settings.load()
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
    tdir = os.path.join(capdir, TEX_DIR)
    os.makedirs(tdir, exist_ok=True)
    home = fabmo.pose()
    out = {"exposure": int(st["camera_exposure_texture"]), "speed_ips": speed, "axis": ax,
           "created": time.strftime("%Y-%m-%d %H:%M:%S"), "rows": [], "complete": False}
    camera.EXPOSURE_KIND[0] = "texture"
    try:
        continuous.reopen_camera(cap_box, abort=abort, log=log)   # picks up the exposure
        time.sleep(1.0)
        for n, (r, o, sub) in enumerate(rows):
            cur = fabmo.pose()
            if abs(cur["z"] - o["z"]) > 0.001:
                fabmo.goto(z=o["z"])
            if abs(cur["x"] - o["x"]) > 0.001 or abs(cur["y"] - o["y"]) > 0.001:
                fabmo.goto(x=o["x"], y=o["y"])
            name = "row%d" % (r or 0)
            res = None
            for attempt in range(3):                 # a drop-out: reopen and sweep it again
                shutil.rmtree(os.path.join(tdir, name), ignore_errors=True)   # no stale frames

                def row_progress(i, k, n=n):
                    if progress:
                        progress(int((n + i / float(max(k, 1))) * 100 / len(rows)), 100)
                res = continuous.run_photo_sweep(
                    fabmo, cap_box[0], os.path.join(tdir, name), ax, man["start"], man["end"],
                    speed, int(man["laser_output"]), float(man.get("latency_ms", 0.0)),
                    row_progress, abort, log)
                if not res["missing"]:
                    break
                log("texture: camera dropped out during the photo sweep — again")
                continuous.reopen_camera(cap_box, abort=abort, log=log)
            out["rows"].append({"row": r, "dir": name, "origin": o, "fit": res.get("fit"),
                                "frames": res["frames"], "missing": res["missing"]})
        out["complete"] = True
    finally:
        camera.EXPOSURE_KIND[0] = "scan"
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
    for tr in tex.get("rows", []):
        fr = sorted(tr["frames"])
        if fr:
            table[tr["row"]] = (np.array([p for p, _ in fr]),
                                [os.path.join(capdir, TEX_DIR, tr["dir"], f) for _, f in fr])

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
def dense_points(capdir, man, shots, P, sid, log=print, progress=None):
    """Coloured surface points from the photo pass.
    P: (N, 6) scan points [x, y, z, signal, image row, image column] as
    finally kept (levelled), sid: their shot index into `shots`.
    -> (M, 3) float32 xyz, (M, 3) uint8 BGR"""
    with open(os.path.join(capdir, TEX_DIR, "texture.json")) as fh:
        tex = json.load(fh)
    ax = man["axis"]
    ok = np.isfinite(P[:, 4]) & np.isfinite(P[:, 5])
    P, sid = P[ok], sid[ok]
    row_of_shot = np.array([s.get("row") or 0 for s in shots])
    pos_of_shot = np.array([s["pose"][ax] for s in shots], float)
    out_xyz, out_bgr = [], []
    n_frames = sum(len(r["frames"]) for r in tex["rows"])
    done = 0
    for tr in tex["rows"]:
        r = tr["row"] or 0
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
        for p, f in tr["frames"]:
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
            c = cols[good]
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
    if not out_xyz:
        raise RuntimeError("the photo pass and the scan lines do not overlap")
    return np.vstack(out_xyz), np.vstack(out_bgr)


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
    cell = float(st["texture_mesh_cell_mm"])
    t0 = time.time()
    xyz, bgr = dense_points(capdir, man, shots, P, sid, log, progress)
    lo = np.floor(xyz[:, :2].min(0))
    hi = np.ceil(xyz[:, :2].max(0))
    # ---- overhead mosaic: mean colour of the samples in each texel; where
    # surfaces overlap in plan (walls) the highest one wins
    W, H = int((hi[0] - lo[0]) / texel) + 1, int((hi[1] - lo[1]) / texel) + 1
    ij = np.floor((xyz[:, :2] - lo) / texel).astype(np.int64)
    key = ij[:, 1] * W + ij[:, 0]
    top = np.full(W * H, -np.inf, np.float32)
    np.maximum.at(top, key, xyz[:, 2])
    near = xyz[:, 2] >= top[key] - 1.5
    cnt = np.bincount(key[near], minlength=W * H).astype(np.float32)
    img = np.stack([np.bincount(key[near], bgr[near, k].astype(np.float32), minlength=W * H)
                    for k in range(3)], -1)
    mask = cnt > 0
    img[mask] /= cnt[mask][:, None]
    img, mask2 = _fill_small(img.reshape(H, W, 3), mask.reshape(H, W))
    img[~mask2] = 0
    mosaic = np.clip(img + 0.5, 0, 255).astype(np.uint8)
    cv2.imwrite(os.path.join(capdir, "texture.jpg"), mosaic[::-1],        # +Y up
                [cv2.IMWRITE_JPEG_QUALITY, 92])
    # ---- mesh: height grid from the same dense points
    Wm, Hm = int((hi[0] - lo[0]) / cell) + 2, int((hi[1] - lo[1]) / cell) + 2
    gi = np.floor((xyz[:, :2] - lo) / cell + 0.5).astype(np.int64)        # nearest grid node
    gk = gi[:, 1] * Wm + gi[:, 0]
    gtop = np.full(Wm * Hm, -np.inf, np.float32)
    np.maximum.at(gtop, gk, xyz[:, 2])
    nearg = xyz[:, 2] >= gtop[gk] - 1.5
    gc = np.bincount(gk[nearg], minlength=Wm * Hm)
    gz = np.bincount(gk[nearg], xyz[nearg, 2], minlength=Wm * Hm) / np.maximum(gc, 1)
    Z = np.where(gc > 0, gz, np.nan).reshape(Hm, Wm)
    import sweep
    if sweep.FILL_SHADOWS[0]:
        sweep.fill_shadows(Z, cell, man.get("axis", "y"))
    n_tri = write_obj(capdir, Z, lo, cell, (W * texel, H * texel))
    # ---- coloured cloud
    with open(os.path.join(capdir, "cloud_rgb.ply"), "wb") as fh:
        fh.write(("ply\nformat binary_little_endian 1.0\nelement vertex %d\n"
                  "property float x\nproperty float y\nproperty float z\n"
                  "property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n"
                  % len(xyz)).encode())
        rec = np.zeros(len(xyz), dtype=[("p", "<f4", 3), ("c", "u1", 3)])
        rec["p"] = xyz
        rec["c"] = bgr[:, ::-1]
        fh.write(rec.tobytes())
    info = {"texel_mm": texel, "origin_mm": lo.tolist(), "width": W, "height": H,
            "mesh_cell_mm": cell, "mesh_triangles": int(n_tri), "samples": int(len(xyz)),
            "covered_pct": round(100.0 * float(mask.mean()), 1),
            "files": ["texture.jpg", "model.obj", "model.mtl", "cloud_rgb.ply"],
            "created": time.strftime("%Y-%m-%d %H:%M:%S")}
    log("texture: %d coloured samples -> texture.jpg %d x %d px (%.2f mm/px, %.0f%% covered), "
        "model.obj %d triangles on a %.2f mm grid; %.0f s"
        % (len(xyz), W, H, texel, info["covered_pct"], n_tri, cell, time.time() - t0))
    return info


def write_obj(capdir, Z, lo, cell, tex_size_mm):
    """Textured mesh of the height grid Z (NaN = no data: no faces there).
    Vertices in mm; texture coordinates = plan position in texture.jpg."""
    Hm, Wm = Z.shape
    ok = np.isfinite(Z)
    vid = np.full(Z.shape, 0, np.int64)
    vid[ok] = np.arange(1, int(ok.sum()) + 1)
    ys, xs = np.nonzero(ok)
    X = lo[0] + xs * cell
    Y = lo[1] + ys * cell
    U = (X - lo[0]) / tex_size_mm[0]
    V = (Y - lo[1]) / tex_size_mm[1]
    a, b, c, d = vid[:-1, :-1], vid[:-1, 1:], vid[1:, 1:], vid[1:, :-1]
    q = (a > 0) & (b > 0) & (c > 0) & (d > 0)
    # faces across cliffs are kept: they are the vertical walls of the model
    # (their texture is the texel at the edge, stretched down the wall)
    a, b, c, d = a[q], b[q], c[q], d[q]
    with open(os.path.join(capdir, "model.mtl"), "w") as fh:
        fh.write("newmtl scan\nKa 1 1 1\nKd 1 1 1\nKs 0 0 0\nillum 1\nmap_Kd texture.jpg\n")
    with open(os.path.join(capdir, "model.obj"), "w") as fh:
        fh.write("# 3D Scanner textured surface, mm, z = 0 at the table\n"
                 "mtllib model.mtl\nusemtl scan\n")
        np.savetxt(fh, np.c_[X, Y, Z[ok]], fmt="v %.3f %.3f %.3f")
        np.savetxt(fh, np.c_[U, V], fmt="vt %.5f %.5f")
        f1 = np.c_[a, a, b, b, c, c]
        f2 = np.c_[a, a, c, c, d, d]
        np.savetxt(fh, np.vstack([f1, f2]), fmt="f %d/%d %d/%d %d/%d")
    return 2 * len(a)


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
