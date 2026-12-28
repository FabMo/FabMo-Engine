"""Guided calibration for the dashboard app (scand's /calibrate/* jobs).

The same three calibrations the command-line scripts make, as functions the
daemon can run with progress, abort and a picture for the app:

  lens    camera.json   capture_calib.py + calibrate_intrinsics.py
  mount   mount.json    capture_grid.py + hand_eye.py
  laser   laser.json    laser_plane.py capture + fitboard

All of it works on the printed checkerboard that ships with the scanner
(10 x 7 squares = 9 x 6 inner corners). A file that is replaced is first
copied into calib_backups/, and the photos of an earlier lens run are kept
under calib_before_<time>/ - nothing made by hand at the command line is
lost by pressing a button.

NOT in here yet (see the README, "Calibrating a head-mounted camera"):
refine_calib.py's joint refinement of lens + mount from the machine grid,
which the canted head needed for an accurate focal length.
"""

import argparse
import glob
import json
import os
import shutil
import time

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
PATTERN = (9, 6)            # inner corners of the shipped checkerboard
DETECT_SCALE = 0.5
IN_TO_MM = 25.4
VIEWS_DIR = os.path.join(HERE, "calib")
HANDEYE_DIR = os.path.join(HERE, "captures", "cal_handeye")
LASER_NAME = "cal_laser"
BACKUP_DIR = os.path.join(HERE, "calib_backups")

LENS_VIEWS = 20
LENS_IDLE_TIMEOUT_S = 180   # give up when no new board position has been seen for this long
GRID = {"nx": 3, "ny": 3, "step": 0.3, "zs": [0.0, -0.3, -0.6]}   # inches (README, head-mounted camera)
LASER_ZS = "0,-0.15,-0.3,-0.45,-0.6"

PREVIEW = {"jpg": None, "t": 0.0}   # the picture the running step last looked at


# ---------------------------------------------------------------- helpers

def _path(name):
    return os.path.join(HERE, name)


def _read(name):
    try:
        with open(_path(name)) as fh:
            return json.load(fh)
    except (IOError, ValueError):
        return None


def _backup(name):
    """Keep the file a step is about to replace."""
    src = _path(name)
    if os.path.isfile(src):
        os.makedirs(BACKUP_DIR, exist_ok=True)
        shutil.copy2(src, os.path.join(
            BACKUP_DIR, "%s.%s" % (name, time.strftime("%Y%m%d_%H%M%S"))))


def _object_points(square_mm):
    objp = np.zeros((PATTERN[0] * PATTERN[1], 3), np.float32)
    objp[:, :2] = np.mgrid[0:PATTERN[0], 0:PATTERN[1]].T.reshape(-1, 2) * square_mm
    return objp


def _find_fast(gray):
    """Board corners on a half-size copy (full-size searches that fail can
    take seconds to minutes on a Pi); full-resolution pixels, or None."""
    found, corners = cv2.findChessboardCorners(
        cv2.resize(gray, None, fx=DETECT_SCALE, fy=DETECT_SCALE), PATTERN,
        cv2.CALIB_CB_ADAPTIVE_THRESH | cv2.CALIB_CB_FAST_CHECK)
    return corners / DETECT_SCALE if found else None


_CRIT = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.001)


def _find_exact(gray):
    found, corners = cv2.findChessboardCorners(gray, PATTERN, cv2.CALIB_CB_ADAPTIVE_THRESH)
    if not found:
        return None
    return cv2.cornerSubPix(gray, corners, (11, 11), (-1, -1), _CRIT)


def jpeg(frame, corners=None, width=480):
    """A small JPEG of a camera frame for the app, the found board drawn in."""
    k = width / float(frame.shape[1])
    small = cv2.resize(frame, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
    if corners is not None:
        cv2.drawChessboardCorners(small, PATTERN, (corners * k).astype(np.float32), True)
    ok, buf = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, 70])
    return buf.tobytes() if ok else None


def set_preview(frame, corners=None):
    PREVIEW["jpg"] = jpeg(frame, corners)
    PREVIEW["t"] = time.time()


# ----------------------------------------------------------------- status

def _when(name):
    try:
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(_path(name))))
    except OSError:
        return None


def _grade(value, good, ok):
    if value is None:
        return None
    return "good" if value <= good else "ok" if value <= ok else "poor"


def status():
    """What /status reports as "calibration": the three flags and `ready`
    (all the app needs to decide whether a scan can run), plus for each step
    a one-line result, a grade and whether a step it depends on has been
    redone since (advice only - `ready` does not look at it)."""
    cam, mount, las = _read("camera.json"), _read("mount.json"), _read("laser.json")
    out = {"camera": cam is not None, "mount": mount is not None, "laser": las is not None}
    out["ready"] = all(out.values())
    # an object beside the machine: the head's orientation is assumed from the
    # mount, so the camera-position step is not needed for it
    out["ready_side"] = out["camera"] and out["laser"]

    def newer(a, b):
        try:
            return os.path.getmtime(_path(a)) > os.path.getmtime(_path(b)) + 1
        except OSError:
            return False

    detail = {}
    rms = (cam or {}).get("rms_reproj_error_px")
    detail["camera"] = {
        "done": cam is not None, "when": _when("camera.json"), "stale": False,
        "grade": _grade(rms, 0.5, 1.0),
        "summary": "" if rms is None else "error %.2f px from %s photos" % (
            rms, (cam or {}).get("n_frames", "?"))}
    res = (mount or {}).get("residual_mean_mm")
    detail["mount"] = {
        "done": mount is not None, "when": _when("mount.json"),
        "stale": mount is not None and newer("camera.json", "mount.json"),
        "grade": _grade(res, 0.3, 0.6),
        "summary": "" if res is None else "machine and camera agree to %.2f mm (worst %.2f mm)" % (
            res, (mount or {}).get("residual_max_mm", res))}
    prms = (las or {}).get("plane_rms_mm")
    detail["laser"] = {
        "done": las is not None, "when": _when("laser.json"),
        "stale": las is not None and (newer("camera.json", "laser.json") or
                                      newer("mount.json", "laser.json")),
        "grade": _grade(prms, 0.15, 0.3),
        "summary": "" if prms is None else "laser sheet flat to %.2f mm" % prms}
    out["detail"] = detail
    out["square_mm"] = (cam or {}).get("square_size_mm")
    return out


# ------------------------------------------------------------- 1. lens

def lens_collect(grab, n, check_abort, note, progress):
    """Collect n photos of the board in different places. Move-then-HOLD:
    a frame is kept only when the board is still (same corners in two polls
    running - no motion blur) and somewhere new since the last kept one."""
    if glob.glob(os.path.join(VIEWS_DIR, "calib_*.jpg")):
        os.rename(VIEWS_DIR, _path("calib_before_" + time.strftime("%Y%m%d_%H%M%S")))
    os.makedirs(VIEWS_DIR, exist_ok=True)

    def disp(a, b):
        return np.linalg.norm((a - b).reshape(-1, 2), axis=1).mean()

    good, prev, accepted, last_new = 0, None, None, time.time()
    progress(0, n)
    note("Put the checkerboard in the camera's view")
    while good < n:
        check_abort()
        frame = grab()
        corners = _find_fast(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY))
        set_preview(frame, corners)
        if time.time() - last_new > LENS_IDLE_TIMEOUT_S:
            raise RuntimeError("No new checkerboard position seen for %d minutes - stopped with "
                               "%d of %d photos" % (LENS_IDLE_TIMEOUT_S // 60, good, n))
        if corners is None:
            note("%d of %d - no checkerboard in view (all of it must be visible)" % (good, n))
            prev = None
            time.sleep(0.4)
            continue
        # 3 px tolerates a hand's tremor; real motion blur moves corners far more
        still = prev is not None and disp(corners, prev) < 3.0
        fresh = accepted is None or disp(corners, accepted) > 20.0
        prev = corners
        if still and fresh:
            good += 1
            cv2.imwrite(os.path.join(VIEWS_DIR, "calib_%02d.jpg" % good), frame)
            accepted, last_new = corners, time.time()
            progress(good, n)
            note("%d of %d - photo taken, move the board to a new position" % (good, n))
        elif still:
            note("%d of %d - same position as the last photo, move the board" % (good, n))
        else:
            note("%d of %d - hold the board still" % (good, n))
        time.sleep(0.4)


def lens_fit(square_mm, check_abort, note, progress):
    """Camera matrix + distortion from the collected photos -> camera.json."""
    files = sorted(glob.glob(os.path.join(VIEWS_DIR, "calib_*.jpg")))
    if not files:
        raise RuntimeError("no checkerboard photos to work from")
    objp = _object_points(square_mm)
    obj_points, img_points, size = [], [], None
    for i, f in enumerate(files):
        check_abort()
        note("Measuring photo %d of %d" % (i + 1, len(files)))
        progress(i, len(files))
        gray = cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2GRAY)
        size = gray.shape[::-1]
        corners = _find_exact(gray)
        if corners is not None:
            obj_points.append(objp)
            img_points.append(corners)
    if len(obj_points) < 8:
        raise RuntimeError("the checkerboard could be measured in only %d of the %d photos "
                           "(8 needed) - take them again" % (len(obj_points), len(files)))
    note("Working out the lens calibration")
    # two passes: calibrate, drop outlier views (bowed board, leftover blur), again
    _, _, _, _, _, _, _, pve = cv2.calibrateCameraExtended(obj_points, img_points, size, None, None)
    pve = pve.ravel()
    thresh = max(0.6, 2.0 * float(np.median(pve)))
    keep = [i for i in range(len(pve)) if pve[i] <= thresh]
    if 8 <= len(keep) < len(pve):
        obj_points = [obj_points[i] for i in keep]
        img_points = [img_points[i] for i in keep]
    rms, K, dist, _, _ = cv2.calibrateCamera(obj_points, img_points, size, None, None)
    out = {"image_size": list(size), "camera_matrix": K.tolist(),
           "dist_coeffs": dist.ravel().tolist(), "rms_reproj_error_px": float(rms),
           "square_size_mm": float(square_mm), "n_frames": len(obj_points)}
    _backup("camera.json")
    with open(_path("camera.json"), "w") as fh:
        json.dump(out, fh, indent=2)
    r = {"rms_px": float(rms), "n_frames": len(obj_points), "grade": _grade(rms, 0.5, 1.0)}
    aspect = float(K[0, 0] / K[1, 1])
    if abs(aspect - 1.0) > 0.01:
        # the camera's pixels are square: a fit this far from it had too little
        # to go on (photos all at one tilt, or too few of them kept)
        r.update(grade="poor", warning="the photos did not pin the lens down (it came out %.1f%% "
                 "out of square): take them again with the board tilted different ways and "
                 "reaching every corner of the picture" % (100 * abs(aspect - 1.0)))
    return r


# ------------------------------------------------------------ 2. mount

def mount_capture(fabmo, grab, check_abort, note, progress, grid=None):
    """Stop-and-shoot grid over the board lying flat: nx x ny positions,
    repeated at each Z offset (down from the start). Moves are relative to
    where the head is; it is returned there, Z first, whatever happens."""
    g = dict(GRID, **(grid or {}))
    nx, ny, step, zs = int(g["nx"]), int(g["ny"]), float(g["step"]), [float(z) for z in g["zs"]]
    if any(z > 0 for z in zs):
        raise RuntimeError("Z offsets must be 0 or below the starting height")
    cam = _read("camera.json")
    if cam is None:
        raise RuntimeError("calibrate the camera lens first")
    frame = grab()
    if [frame.shape[1], frame.shape[0]] != list(cam["image_size"]):
        raise RuntimeError("the camera is giving %dx%d pictures but the lens was calibrated at "
                           "%dx%d" % (frame.shape[1], frame.shape[0], *cam["image_size"]))
    corners = _find_fast(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY))
    set_preview(frame, corners)
    if corners is None:
        raise RuntimeError("the whole checkerboard must be in view before starting - "
                           "nothing was moved")
    origin = fabmo.pose()
    fabmo.check_envelope([(origin["x"] + ix * step, origin["y"] + iy * step)
                          for ix in (0, nx - 1) for iy in (0, ny - 1)])
    if os.path.isdir(HANDEYE_DIR):
        shutil.rmtree(HANDEYE_DIR)           # only ever this step's own captures
    os.makedirs(HANDEYE_DIR)
    shots, total, n = [], nx * ny * len(zs), 0
    progress(0, total)
    try:
        for zo in zs:
            check_abort()
            fabmo.goto(z=origin["z"] + zo)
            for iy in range(ny):
                # serpentine, so the machine does not recross the grid
                for ix in (range(nx) if iy % 2 == 0 else range(nx - 1, -1, -1)):
                    check_abort()
                    note("Photo %d of %d" % (n + 1, total))
                    fabmo.goto(x=origin["x"] + ix * step, y=origin["y"] + iy * step)
                    time.sleep(0.4)          # vibration settle
                    pose = fabmo.pose()      # the pose actually reached
                    frame = grab()
                    set_preview(frame)
                    fname = "img_%03d.jpg" % n
                    cv2.imwrite(os.path.join(HANDEYE_DIR, fname), frame)
                    shots.append({"file": fname, "pose": pose})
                    n += 1
                    progress(n, total)
    finally:
        note("Returning to the start")
        fabmo.goto(z=origin["z"])            # up first, then back in XY
        fabmo.goto(x=origin["x"], y=origin["y"])
        with open(os.path.join(HANDEYE_DIR, "manifest.json"), "w") as fh:
            json.dump({"units": "inches", "origin": origin, "shots": shots}, fh, indent=2)


def mount_fit(check_abort, note, progress):
    """Machine-to-camera rotation from the grid capture -> mount.json, and
    how well the camera's own view of its moves agrees with the machine."""
    with open(os.path.join(HANDEYE_DIR, "manifest.json")) as fh:
        manifest = json.load(fh)
    cal = _read("camera.json")
    K, dist = np.array(cal["camera_matrix"]), np.array(cal["dist_coeffs"])
    objp = _object_points(cal["square_size_mm"])
    cam_pos, mach_pos, rots = [], [], []
    shots = manifest["shots"]
    for i, shot in enumerate(shots):
        check_abort()
        note("Measuring photo %d of %d" % (i + 1, len(shots)))
        progress(i, len(shots))
        gray = cv2.cvtColor(cv2.imread(os.path.join(HANDEYE_DIR, shot["file"])), cv2.COLOR_BGR2GRAY)
        corners = _find_exact(gray)
        if corners is None:
            continue
        ok, rvec, tvec = cv2.solvePnP(objp, corners, K, dist)
        if not ok:
            continue
        R, _ = cv2.Rodrigues(rvec)
        cam_pos.append((-R.T @ tvec).ravel())          # camera centre in the board's frame
        rots.append(R)
        p = shot["pose"]
        mach_pos.append([p["x"] * IN_TO_MM, p["y"] * IN_TO_MM, p["z"] * IN_TO_MM])
    if len(cam_pos) < 4:
        raise RuntimeError("the checkerboard was fully in view in only %d of the %d photos "
                           "(4 needed) - centre it under the camera and run this step again"
                           % (len(cam_pos), len(shots)))
    cam_pos, mach_pos = np.array(cam_pos), np.array(mach_pos)
    # Kabsch: the rotation taking machine moves to moves seen in the board's frame
    cm, mm_ = cam_pos - cam_pos.mean(0), mach_pos - mach_pos.mean(0)
    # the camera must see its moves as long as the machine made them: a few per
    # cent out is the lens calibration, much more is the wrong square size
    scale = float(np.sqrt((mm_ ** 2).sum() / max(1e-9, (cm ** 2).sum())))
    if abs(scale - 1.0) > 0.08:
        raise RuntimeError("the checkerboard's squares look like %.2f mm, not the %.2f mm the "
                           "camera lens step was given - is this a different board? Run step 1 "
                           "with this board and its square size (nothing was changed)"
                           % (cal["square_size_mm"] * scale, cal["square_size_mm"]))
    U, _, Vt = np.linalg.svd(cm.T @ mm_)
    R_mb = U @ np.diag([1, 1, np.sign(np.linalg.det(U @ Vt))]) @ Vt
    err = np.linalg.norm(cm - (R_mb @ mm_.T).T, axis=1)
    # machine->camera rotation per photo is R_i R_mb; average them
    stack = np.array([R @ R_mb for R in rots])
    U, _, Vt = np.linalg.svd(stack.mean(0))
    R_mc = U @ Vt
    spread = max(float(np.degrees(np.arccos(np.clip((np.trace(Rm.T @ R_mc) - 1) / 2, -1, 1))))
                 for Rm in stack)
    _backup("mount.json")
    with open(_path("mount.json"), "w") as fh:
        json.dump({"R_machine_to_camera": R_mc.tolist(), "residual_mean_mm": float(err.mean()),
                   "residual_max_mm": float(err.max()), "n_frames": len(cam_pos),
                   "orientation_spread_deg": spread}, fh, indent=2)
    return {"residual_mean_mm": float(err.mean()), "residual_max_mm": float(err.max()),
            "n_frames": len(cam_pos), "n_shots": len(shots), "spread_deg": spread,
            "grade": _grade(float(err.mean()), 0.3, 0.6)}


# ------------------------------------------------ laser alignment (live)

ALIGN_MAX_S = 600           # the laser is switched off again after this long, whatever happens
ALIGN_GOOD_DEG, ALIGN_OK_DEG = 0.1, 0.3


def stripe_line(on, off, colour="red", step=4, thr=10.0):
    """The laser line in one laser-on frame against a laser-off frame of the
    same scene: the line's row in every step-th column (sub-pixel centroid of
    the laser colour's rise around its peak, as laser_align.py), and a
    straight line through them. -> dict, or None when there is no line.
      angle_deg   tilt of the line from the image's horizontal; positive =
                  its right end is LOWER in the picture
      rise_px     the same as a height difference across the full width
      row         where the line is at mid-width (row / image height: row_frac)
      rms_px      how far the line strays from straight
      coverage    fraction of the width the line is seen across
      signal      median brightness of the line over the scene (0..255)
      clipped     fraction of the line's columns that are saturated"""
    ch = 0 if colour == "blue" else 2                    # BGR
    d = cv2.GaussianBlur(on[:, ::step, ch].astype(np.float32) -
                         off[:, ::step, ch].astype(np.float32), (1, 5), 0)
    h, n = d.shape
    peak = d.argmax(0)
    pk = d[peak, np.arange(n)]
    k = np.arange(-12, 13)
    rows = np.clip(peak[None, :] + k[:, None], 0, h - 1)            # (25, n) window round the peak
    seg = d[rows, np.arange(n)[None, :]]
    w = np.clip(seg - 0.3 * pk[None, :], 0, None)
    cen = (w * rows).sum(0) / np.maximum(w.sum(0), 1e-6)
    ok = pk > thr
    if ok.sum() < max(20, 0.1 * n):
        return None
    x = np.arange(n) * step
    a, b = np.polyfit(x[ok], cen[ok], 1)
    res = cen[ok] - (a * x[ok] + b)
    keep = np.abs(res - np.median(res)) < max(3.0, 3 * np.std(res))  # off a block's edge, a reflection
    if keep.sum() >= 20:
        a, b = np.polyfit(x[ok][keep], cen[ok][keep], 1)
        res = (cen[ok] - (a * x[ok] + b))[keep]
    width = on.shape[1]
    raw = on[peak, np.arange(n) * step, ch]
    return {"angle_deg": float(np.degrees(np.arctan(a))), "rise_px": float(a * width),
            "row": float(a * width / 2 + b), "row_frac": float((a * width / 2 + b) / h),
            "rms_px": float(np.sqrt((res ** 2).mean())), "coverage": float(ok.mean()),
            "signal": float(np.median(pk[ok])), "clipped": float((raw[ok] >= 250).mean()),
            "_line": (float(a), float(b))}


def laser_align(fabmo, grab, laser_out, colour, check_abort, note, report):
    """Live readout for setting the laser up on the head: with the laser on,
    how far its line is from level in the camera's picture (it must run
    straight across, square to the way the camera is canted), where it sits
    and how bright it is. No motion. Runs until stopped (or ALIGN_MAX_S); the
    laser is switched off at the end."""
    note("Taking a picture with the laser off")
    fabmo.set_output(laser_out, 0)
    time.sleep(0.7)
    off = grab()
    t0 = time.time()
    try:
        fabmo.set_output(laser_out, 1)
        time.sleep(0.7)
        while time.time() - t0 < ALIGN_MAX_S:
            check_abort()
            on = grab()
            r = stripe_line(on, off, colour)
            k = 480.0 / on.shape[1]
            small = cv2.resize(on, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
            hh, ww = small.shape[:2]
            cv2.line(small, (0, hh // 2), (ww, hh // 2), (90, 90, 90), 1)       # level, for the eye
            if r is None:
                note("No laser line found - is the laser on and in the picture?")
                report(None)
            else:
                a, b = r.pop("_line")
                good = abs(r["angle_deg"]) <= ALIGN_GOOD_DEG
                col = (80, 220, 80) if good else (0, 200, 255) if abs(r["angle_deg"]) <= ALIGN_OK_DEG \
                    else (60, 60, 255)
                y0, y1 = b * k, (a * on.shape[1] + b) * k
                cv2.line(small, (0, int(round(y0))), (ww, int(round(y1))), col, 2)
                # the same slope ten times over, so a small tilt can be seen
                mid = (y0 + y1) / 2
                cv2.line(small, (0, int(round(mid - (y1 - y0) * 5))),
                         (ww, int(round(mid + (y1 - y0) * 5))), col, 1)
                r["grade"] = "good" if good else "ok" if abs(r["angle_deg"]) <= ALIGN_OK_DEG else "poor"
                note("Laser on - adjust until the line is level")
                report(r)
            ok, buf = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, 70])
            if ok:
                PREVIEW["jpg"], PREVIEW["t"] = buf.tobytes(), time.time()
            time.sleep(0.15)
    finally:
        report(None)
        fabmo.set_output(laser_out, 0)
    return {"message": "Laser alignment stopped after %d minutes; laser off" % (ALIGN_MAX_S // 60)}


# ------------------------------------------------------------ 3. laser

def laser_run(note):
    """laser_plane.py's own capture (laser off/on pairs while stepping down
    in Z, laser forced off and Z restored at the end) and board fit ->
    laser.json. It opens the camera itself: the caller must have released
    the daemon's. No abort inside the capture (5 short stops)."""
    import laser_plane
    if _read("camera.json") is None or _read("mount.json") is None:
        raise RuntimeError("calibrate the camera lens and the camera position first")
    cwd = os.getcwd()
    os.chdir(HERE)                  # laser_plane.py works on paths relative to the scanner folder
    try:
        note("Stepping down with the laser line on the checkerboard")
        try:
            laser_plane.capture(argparse.Namespace(name=LASER_NAME, zs=LASER_ZS, brightness=90))
            note("Working out where the laser sheet is")
            _backup("laser.json")
            laser_plane.fit_board(argparse.Namespace(
                capdir=os.path.join("captures", LASER_NAME), square=None, no_write=False,
                signal=None))
        except SystemExit as e:     # the script's way of reporting a problem
            raise RuntimeError(str(e) or "laser calibration failed")
    finally:
        os.chdir(cwd)
    las = _read("laser.json") or {}
    return {"plane_rms_mm": las.get("plane_rms_mm"), "n_shots": las.get("n_shots"),
            "grade": _grade(las.get("plane_rms_mm"), 0.15, 0.3)}
