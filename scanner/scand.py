"""scand — scanner daemon: HTTP/JSON API over the scan building blocks.

Owns the camera, the laser output, and machine motion (via the engine's
POST /code), and runs long operations on a worker thread so the
dashboard app can poll progress and abort. Serves mosaics / overlays /
scan sessions out of data/ as plain files.

Run:  python3 scand.py [--port 3150]

API (all JSON; CORS open so the dashboard app can call cross-port):
  GET  /status            daemon + machine state, progress, last results
  GET  /settings          current settings        POST /settings  {changes}
  POST /reference         survey empty table -> reference mosaic
  POST /locate            survey + diff -> part bbox
  POST /scan              {bbox_in?, session?, dry_run?} -> orbit scan
  POST /sweep             {axis, start, end, step, session?} -> line sweep
                          (offsets in inches from the current position),
                          then triangulated (sweep.process_dir)
  POST /process           {session} -> re-triangulate a sweep session
  GET  /plan              last generated orbit plan
  POST /focus             -> find the head height where the laser line is sharpest
                          (focus.py): up to the Z switch, down in steps to where
                          the head was, then to the best height; GET /focus.jpg,
                          /status "last_focus". Scans and the moving calibration
                          steps first check the height against the Z switch
                          (zref.py; /status "z_ref", setting z_probe)
  POST /linecheck         laser on and the line measured on every frame until /abort or
                          3 minutes (brightness, clipping, width: linecheck.py);
                          GET /linecheck -> {running, reading, limits}, GET /linecheck.jpg
  POST /abort             stop the running operation
  POST /confirm           acknowledge a manual-pan prompt ("turn the head to N deg");
                          on a hand-indexed head (use_pan false) line sweeps ask
                          before each heading, /status has pan.heading
  GET  /sessions          list captured scan sessions (+ sweep stats)
  GET  /artifact/<path>   files under data/ (reference/, locate/, scans/); a scan
                          kept on the USB stick is served from there
  GET  /frame/locate?session=&x=&y=[&z=]   the camera frame that measured that point
                          of the cloud (mm): index, file, pixel, ... (frames.py)
  GET  /frame/info?session=&i=              the same for frame number i (prev / next)
  GET  /frame/image?session=&i=[&overlay=0][&mx=&my=][&gain=]   the frame as a JPEG,
                          the laser line the processing finds drawn in green
  POST /storage/use       {mount} -> make that USB stick the one scans go to
  POST /storage/move      {session | all: true, to: usb|pi} -> move scans to the
                          stick or back (a job: progress in MB, can be aborted)
  POST /storage/delete    {session} -> delete a scan for good, camera frames and all,
                          from wherever it is kept (a job; cannot be undone)
  GET  /storage/size?session=<name>   {session, bytes}: the room the scan takes
  POST /sweep/size        (a /sweep request) -> {low, high, reserve, free} in bytes: the
                          room that scan will need (space.py). /sweep refuses a scan
                          that cannot fit; any scan is stopped when only `reserve`
                          is left
  POST /storage/eject     flush and unmount the scans stick
                          (storage.py: a finished scan is moved to the stick by
                          itself, usb_auto_move; /status has "storage",
                          /sessions has "where": pi|usb)
  GET  /export/stl?session=<name>[&crop=part|all][&base=2]
                          closed STL solid of a sweep's height surface (mm)
  POST /retouch           {session, op: stroke, stroke: {tool: heal|clone|smooth|fill,
                          size_mm, softness, strength, pts, off}} | {session, op: undo|clear}
                          -> brush strokes kept in retouch.json; surface.bin and
                          texture.jpg are then served retouched, and the STL, OBJ,
                          section and cut-a-copy use them (retouch.py)
  POST /section           {session, plane: {kind: z|x|y, value} | {kind: points, points}
                          | {kind: parallel, axis, point}, units: mm|in}
                          -> section.dxf beside the scan (artifact), lines for the
                          viewer ("overlay"); the saved edits apply (section.py)
  POST /edit              {session, rotate_deg?, pitch_deg?, below_mm?} (null removes)
                          -> the operator's edits of the model, edits.json:
                          reorientation and the "discard below" plane; the
                          viewer and the STL export apply them, /sessions
                          has "edits"
  POST /calibrate/align   -> laser on and a live readout of how level its line is
                          in the picture ("laser_align" in /status, picture at
                          /calibrate/preview.jpg) until /abort; no motion
  POST /calibrate/lens    {square_mm, views?} -> photos of the checkerboard as it
                          is moved about, then camera.json (no machine motion)
  POST /calibrate/mount   -> machine grid over the board lying flat, then mount.json
  POST /calibrate/laser   -> laser off/on pairs stepping down in Z, then laser.json
                          (the three steps of calibrate.py; /status has
                          "calibration" and "last_calibration")
  GET  /calibrate/preview.jpg   what the camera sees now, the board marked if found
  GET  /app/...           the dashboard app's files (open
                          http://<host>:3150/app/ directly while developing)
"""

import argparse
import errno
import json

import numpy as np
import os
import re
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

import calibrate
import camera
import camera_services
import fabmo_client as fabmo
import orbit
import scan_settings
import space
import storage
import sweep
import table_map
import viewcache
import vision
import sight
import cutcheck
from scan_settings import DATA_DIR

STATE_LOCK = threading.Lock()
STATE = {
    "state": "idle",          # idle | busy | error
    "op": None,               # reference | locate | scan
    "phase": "",
    "progress": {"done": 0, "total": 0},
    "message": "",
    "error": None,
    "waiting_confirm": None,  # message string when paused for manual pan
    "last_locate": None,
    "last_scan": None,
    "last_sweep": None,
    "last_calibration": None,   # result of the last guided calibration step
    "z_ref": None,              # the last check of the head height (zref.probe)
    "last_focus": None,         # result of the last focus search (focus.search)
    "laser_align": None,        # the live laser alignment reading while that runs
}
ABORT = threading.Event()
LIVE = {"session": None, "live": None}     # the sweep being captured (sweep.Live)
CONFIRM = threading.Event()
LAST_PLAN = {"plan": None}


def set_state(**kw):
    with STATE_LOCK:
        STATE.update(kw)


def get_state():
    with STATE_LOCK:
        return dict(STATE)


# ---------------------------------------------------------------- camera

_cap_lock = threading.Lock()
_cap = [None]


def camgrab(flush=4):
    with _cap_lock:
        camera_services.touch()
        if _cap[0] is None:
            camera_services.acquire()       # the dashboard's camera servers let go of it
            _cap[0] = camera.open_camera()
            time.sleep(0.5)
        try:
            return camera.grab(_cap[0], flush=flush)
        except RuntimeError:
            # stream hiccup: reopen once
            try:
                _cap[0].release()
            except Exception:
                pass
            _cap[0] = camera.open_camera()
            time.sleep(0.5)
            return camera.grab(_cap[0], flush=flush)


# ------------------------------------------------- camera for other apps

class CameraBusy(Exception):
    pass


def service_frame(q):
    """One fresh frame for another app (vision.py): (picture, info). Never
    moves the machine or touches the laser. Raises CameraBusy while a job
    owns the camera."""
    st = get_state()
    if st["state"] == "busy":
        raise CameraBusy("camera in use by %s" % st["op"])

    def where():
        try:
            m = fabmo.status()
            return {"state": m["state"], "x": m["posx"], "y": m["posy"], "z": m["posz"],
                    "unit": m.get("unit")}
        except Exception as e:
            return {"state": "unreachable", "error": str(e)}

    # a sweep leaves the camera at the short laser exposure; pictures of a
    # print want the long one the checkerboard steps use
    if camera.EXPOSURE_KIND[0] != "calib":
        camera.set_exposure("calib")
    before = where()
    frame = camgrab(flush=int(q.get("flush") or 4))
    after = where()
    corrected = False
    if q.get("undistort", "1") != "0":
        frame, corrected = vision.undistort(frame)
    h, w = frame.shape[:2]
    # a picture taken on the move is blurred and its position is a guess
    still = (before.get("state") == "idle" and after.get("state") == "idle" and
             all(before.get(a) == after.get(a) for a in "xyz"))
    return frame, {"width": w, "height": h, "undistorted": corrected,
                   "machine": after, "still": still, "time": time.time()}


class NoSight(Exception):
    pass


def _sight_of(q):
    name = q.get("head") or "bit"
    if name not in sight.HEADS:
        raise ValueError("no head called %r (bit or laser)" % name)
    entry = sight.head(name)
    if entry is None:
        raise NoSight("where the camera looks relative to the %s has not been found yet" % name)
    return name, entry


def camera_aim(q):
    """Where the head goes for the picture's centre to be on x, y. No motion."""
    name, entry = _sight_of(q)
    m = fabmo.status()
    out = sight.aim(entry, float(q["x"]), float(q["y"]),
                    {"z": m["posz"], "unit": m.get("unit")}, float(q.get("surface_z") or 0))
    return dict(out, head=name, z=m["posz"])


def camera_placed(q):
    """A fresh picture with where it is (sight.place), the machine's grid
    drawn in (grid=0 leaves it out) and, with dots=1, the round dark marks in
    it as points on the table. The picture comes as base64 in the JSON so
    that it and its placement are of the same frame."""
    import base64
    name, entry = _sight_of(q)
    frame, info = service_frame(q)
    m = info["machine"]
    if "x" not in m:
        raise RuntimeError("the machine's position could not be read")
    shown_w = int(q.get("max") or 1280)
    k = min(1.0, shown_w / float(info["width"]))
    pl = sight.place(entry, m, (info["width"], info["height"]), float(q.get("surface_z") or 0), k)
    out = {"head": name, "placement": pl, "frame": info,
           "sight": {"when": entry.get("when"), "rms_mm": entry.get("rms_mm")}}
    full = sight.place(entry, m, (info["width"], info["height"]), float(q.get("surface_z") or 0), 1.0)
    if q.get("dots") == "1":
        dia = float(q.get("dia") or 0)
        found = vision.find_dots(frame, dia / full["per_pixel"] if dia > 0 else None)
        out["dots"] = [dict(zip("xy", sight.to_machine(full, d["x"], d["y"])),
                            diameter=d["diaPx"] * full["per_pixel"],
                            px=d["x"] * k, py=d["y"] * k) for d in found["dots"][:20]]
        frame = vision.mark(frame, found["dots"][:20])
    if k < 1.0:
        import cv2
        frame = cv2.resize(frame, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
    if q.get("grid", "1") != "0":
        frame, out["grid_step"] = sight.draw_grid(frame, pl)
    data, _ = vision.jpeg(frame, None, int(q.get("q") or 82))
    out["jpeg_base64"] = base64.b64encode(data).decode()
    return out


def camera_sight_solve(body):
    """POST /camera/sight: work the sight of a head out from views of one
    mark (sight.solve) and keep it. No motion, no camera."""
    name = body.get("head") or "bit"
    cal = vision.lens()
    size = body.get("size") or []
    focal = None
    if cal is not None and len(size) == 2:
        K = vision.matrix_for((int(size[0]), int(size[1])))
        focal = float((K[0, 0] + K[1, 1]) / 2) if K is not None else None
    entry = sight.solve(body.get("views") or [], body.get("mark") or {}, body.get("unit"),
                        float(body.get("z_above") or 0), size, focal)
    if body.get("keep", True):
        sight.save(name, entry)
    return dict(entry, head=name, kept=bool(body.get("keep", True)))


def camera_info():
    cal = vision.lens()
    st = get_state()
    info = {"busy": st["state"] == "busy", "op": st["op"], "open": _cap[0] is not None,
            "lens_calibrated": cal is not None, "exposure": camera.EXPOSURE_KIND[0]}
    if cal is not None:
        K = cal["K"]
        info.update(width=cal["size"][0], height=cal["size"][1], rms_px=cal["rms_px"],
                    fx=K[0, 0], fy=K[1, 1], cx=K[0, 2], cy=K[1, 2])
    return info


# ---------------------------------------------------------------- jobs

def progress_cb(done, total):
    set_state(progress={"done": done, "total": total})


def wait_confirm(message):
    CONFIRM.clear()
    set_state(waiting_confirm=message)
    while not CONFIRM.wait(timeout=0.25):
        if ABORT.is_set():
            set_state(waiting_confirm=None)
            raise orbit.Aborted()
    set_state(waiting_confirm=None)


def z_check(back=True):
    """Check the head height against the Z switch before a job that depends
    on it (zref.py): up to the switch, back to where the head was. -> the
    reading, also kept as STATE["z_ref"], or None (setting z_probe off, or a
    machine without a Z switch). back=False leaves the head just under the
    switch; the reading then has "start_z", where it was."""
    import zref
    if not scan_settings.load().get("z_probe", True):
        return None
    sw = zref.switch()
    if sw is None:
        return None
    z0 = fabmo.status()["posz"]
    prev = get_state()["phase"]
    try:
        ref = zref.probe(fabmo, _note, abort=ABORT.is_set, back=back, sw=sw)
    except RuntimeError:
        if ABORT.is_set():
            raise orbit.Aborted()
        raise
    ref["start_z"] = round(z0, 5)
    set_state(z_ref=ref, phase=prev)
    return ref


def _stamp_zref(path, ref, key="z_ref", value=None):
    """Write the height reading into a JSON file made by a job (a scan's
    manifest, a calibration file)."""
    if ref is None:
        return
    try:
        with open(path) as fh:
            d = json.load(fh)
        d[key] = ref if value is None else value
        with open(path, "w") as fh:
            json.dump(d, fh, indent=2 if key != "z_ref" else None)
    except (IOError, ValueError):
        pass


def job_reference(_body):
    s = scan_settings.load()
    set_state(phase="surveying table (empty)", progress={"done": 0, "total": 0})
    mosaic, _ = table_map.capture_mosaic(fabmo, camgrab, s, progress_cb, ABORT)
    set_state(phase="saving reference")
    table_map.save_reference(mosaic)
    return {"message": "reference captured"}


def job_locate(_body):
    s = scan_settings.load()
    if not table_map.have_reference():
        raise RuntimeError("no reference mosaic — capture one with the table empty")
    set_state(phase="surveying table", progress={"done": 0, "total": 0})
    mosaic, _ = table_map.capture_mosaic(fabmo, camgrab, s, progress_cb, ABORT)
    set_state(phase="finding part")
    result = table_map.find_part(mosaic, s)
    set_state(last_locate=result)
    return result


def job_scan(body):
    s = scan_settings.load()
    bbox = body.get("bbox_in")
    if bbox is None:
        last = get_state()["last_locate"]
        if not (last and last.get("found")):
            raise RuntimeError("no bbox given and no located part — run locate first")
        bbox = last["bbox_in"]
    if len(bbox) != 4 or bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
        raise RuntimeError("bad bbox_in %r" % (bbox,))
    scan_plan = orbit.plan(bbox, s)
    LAST_PLAN["plan"] = scan_plan
    session = body.get("session") or time.strftime("scan_%Y%m%d_%H%M%S")
    session = re.sub(r"[^A-Za-z0-9_.-]", "_", session)
    set_state(phase="scanning (%d passes, %d frames)" % (
        scan_plan["n_passes"], scan_plan["n_frames"]))
    runner = orbit.OrbitRunner(fabmo, camgrab, s, progress_cb, ABORT, wait_confirm)
    result = runner.run(scan_plan, session)
    set_state(last_scan=result)
    return result


def _session_name(body, prefix):
    session = body.get("session") or time.strftime(prefix + "_%Y%m%d_%H%M%S")
    return re.sub(r"[^A-Za-z0-9_.-]", "_", session)


def _norm_heading(h):
    """Heading in (-180, 180]."""
    h = (float(h) + 180.0) % 360.0 - 180.0
    return 180.0 if h == -180.0 else h


def turn_head(heading):
    """Hand-indexed head: ask the operator to turn it to `heading`, wait for
    Done (or abort), and remember where it now is."""
    cur = float(scan_settings.load()["pan_heading_deg"])
    prev = get_state()["phase"]
    set_state(phase="waiting — turn the camera head to %+g°" % heading)
    wait_confirm("Turn the camera head from %+g° to %+g° (machine is stopped, laser off). "
                 "Then press Done — the machine starts moving again right away, so stand "
                 "clear first." % (cur, heading))
    scan_settings.update({"pan_heading_deg": heading})
    set_state(phase=prev)


def rotary_size(body):
    """Disk a rotary scan needs, bytes (low, high). Measured 2026-12-28, a
    370 deg turn at 6 deg/s: laser turn 0.18 GB, long-exposure turn 0.24
    (with its kept points), photo turn 0.27, kept points and results about
    0.2 a position."""
    n = max(1, int(body.get("stations") or 1))
    per = 0.18 + (0.24 if body.get("dark", True) else 0) + (0.27 if body.get("texture") else 0) + 0.2
    return {"low": int(n * per * 0.9e9), "high": int(n * per * 1.4e9)}


def rotary_rebuild(session, outdir):
    """Model, texture and downloads of a rotary scan made again from its
    recorded turns (their points are kept, so this takes about a minute)."""
    import rotary
    root = os.path.join(outdir, "rotary")
    if not os.path.isdir(root):
        raise RuntimeError("%s has no recorded turns with it, so it cannot be processed again"
                           % session)
    set_state(phase="rotary scan: building the model", progress={"done": 0, "total": 0})

    def log(m):
        print(m)
        set_state(phase="rotary scan: building the model (%s)" % str(m).replace("rotary: ", "")[:70])
    stats = rotary.build(root, log=log)
    rotary.publish(root, dst=outdir, log=print)
    with open(os.path.join(outdir, "scan.json")) as fh:
        view = json.load(fh)
    seams = stats.get("seams") or []
    return {"session": session, "stats": view,
            "message": "rotary scan %s: %.0f mm long, %.0f%% of the surface covered%s" % (
                session, view["rotary"]["length_mm"], 100 * stats["covered"],
                (", positions meet to %.2f mm" % max(abs(x["median_mm"]) for x in seams))
                if seams else "")}


def rotary_focus(outdir=None):
    """Raise the head until the part on the indexer is at the camera's sharp
    distance (rotary.py, focus): up to the Z switch, down in steps to where
    the head was put - never lower - and to the best height, where it stays
    for the scan and for later scans of parts of this size."""
    import focus
    import laser_align
    import rotary
    s = scan_settings.load()
    zr = z_check(back=False)
    if zr is None:
        raise RuntimeError("finding the focus needs the Z switch check (setting z_probe, and a "
                           "machine with a Z switch)")
    band = float(s.get("focus_band") or 0.3)
    out = laser_align.laser_output()
    grab = lambda: camgrab(flush=2)
    try:
        r = focus.search(fabmo, grab, out, sweep.laser_colour(), _note, progress_cb, _check_abort,
                         band=band, ref=zr, extra=rotary.focus_photo_hook(fabmo, grab, out, band))
    finally:
        camera.set_exposure("scan", settle=0.3)
    z, why = rotary.focus_choice(r)
    if abs(z - r["z"]) > 1e-4:
        # a height the search itself stopped at: between where the head was put and the top
        z = min(max(z, float(zr["start_z"])), float(zr["rest_z"]))
        fabmo.goto(z=min(float(zr["rest_z"]), z + focus.APPROACH_IN))
        fabmo.goto(z=z)
    r = dict(r, z=round(z, 4), photo_text=why,
             text="Scanning at Z %.3f: %s. Laser line: %s" % (z, why, r["text"]))
    set_state(last_focus=r)
    if outdir:
        os.makedirs(outdir, exist_ok=True)
        with open(os.path.join(outdir, "focus.json"), "w") as fh:
            json.dump(r, fh)
    return r


def job_rotary(body):
    """The part turns on the indexer under a parked head (rotary.py): at each
    position along the part a laser turn, optionally a long-exposure turn
    and a photo turn; then the model is built and listed like any scan."""
    import rotary
    s = scan_settings.load()
    if not os.path.exists(rotary.CAL):
        raise RuntimeError("the indexer's axis has not been measured yet: put a straight round bar "
                           "in the chuck and run  python3 rotary.py bar <name> --diameter <mm>")
    _, _, cal = rotary.load_axis()
    try:
        n = int(body.get("stations") or 1)
        step = float(body.get("y_step") or 2.0)
        speed = float(body.get("speed") or 6.0)
    except (TypeError, ValueError):
        raise RuntimeError("positions, spacing and speed must be numbers")
    if not (1 <= n <= 8 and 0.5 <= step <= 4.0 and 0 < speed <= rotary.MAX_DPS):
        raise RuntimeError("1 to 8 positions, 0.5 to 4 in apart, at up to %g deg/s" % rotary.MAX_DPS)
    dark = bool(body.get("dark", True))
    tex = bool(body.get("texture"))
    session = _session_name(body, "rotary")
    outdir = storage.find(session)
    if os.path.exists(outdir):
        raise RuntimeError("session %s already exists" % session)
    need = rotary_size(body)["low"]
    if need + space.RESERVE > space.free_bytes():
        raise RuntimeError("not enough room for this scan: it needs at least %s and %s is free"
                           % (space.gb(need), space.gb(space.free_bytes())))
    # the laser line must lie along the part: the head at the quarter turn
    # the axis was measured with (re-seating the head there costs accuracy)
    heading = float(cal.get("heading", -90.0))
    if abs(float(s["pan_heading_deg"]) - heading) > 0.01:
        turn_head(heading)
    root = os.path.join(outdir, "rotary")
    found = rotary_focus(root) if body.get("focus") else None

    def note(text, done, total):
        set_state(phase=text, progress={"done": done, "total": total})
    with _cap_lock, space.Guard(ABORT):
        if _cap[0] is not None:
            _cap[0].release()
            _cap[0] = None
        rotary.run_stations(fabmo, root, n, step, dark, tex, 370.0, speed, s, heading,
                            abort=ABORT, note=note)
    result = rotary_rebuild(session, outdir)
    if found:
        result["message"] += ". Focus: " + found["photo_text"]
    set_state(last_sweep={"session": session, "stats": result["stats"]})
    return result


def job_sweep(body):
    if body.get("mount") == "rotary":
        return job_rotary(body)
    s = scan_settings.load()
    try:
        axis = str(body.get("axis", "y")).lower()
        start, end, step = (float(body[k]) for k in ("start", "end", "step"))
        rows = int(body.get("rows", 1) or 1)
        row_spacing = float(body.get("row_spacing", 0) or 0)
        row_start = float(body.get("row_start", 0) or 0)
        headings = [float(h) for h in (body.get("headings") or [0])]
        length = float(body.get("length", 0) or 0)
    except (KeyError, TypeError, ValueError):
        raise RuntimeError("sweep needs numeric start, end, step (rows, row_spacing optional)")
    session = _session_name(body, "sweep")
    outdir = storage.find(session)
    if os.path.exists(outdir):
        raise RuntimeError("session %s already exists" % session)
    mode = str(body.get("mode", "stops"))
    manual = not s["use_pan"]               # head turned by hand between detents
    head_at = float(s["pan_heading_deg"]) if manual else 0.0
    multi = len(headings) > 1 or any(abs(h) > 0.05 for h in headings)
    if manual:
        idx = float(s["pan_index_deg"])
        headings = sorted(set(_norm_heading(h) for h in headings))
        if any(abs(h / idx - round(h / idx)) > 1e-6 for h in headings):
            raise RuntimeError("the head indexes in %g° steps — headings must be multiples "
                               "of that" % idx)
        if not multi and abs(head_at) > 0.01:
            turn_head(0.0)                  # plain sweeps are made at the reference detent
            head_at = 0.0
    # the head's real height, the same reference the calibration was made to
    zr = z_check()
    if mode == "continuous":
        return job_continuous(dict(body, _z_ref=zr), s, axis, start, end, session, outdir,
                              rows, row_spacing, row_start)
    if multi:
        import pan as panmod
        if not panmod.Pan.available():
            raise RuntimeError("no pan.json — run the pan calibration (pan_calib.py) first")
        if rows > 1:
            raise RuntimeError("multi-heading scans use one sweep per heading (rows = 1)")
        if length <= 0:
            raise RuntimeError("multi-heading scans need a sweep length (inches)")
        pan_model = panmod.Pan()
        n = (int(round(length / step)) + 1) * len(headings)
    else:
        n = (int(round((end - start) / step)) + 1) * max(1, rows) if step > 0 else 0
    # Calibration is only valid at the calibrated resolution. If the video
    # app's camera server holds /dev/video0, camera.open_camera() falls back
    # to its MJPEG stream, which may be a different size — refuse that.
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "camera.json")) as fh:
        want_w, want_h = json.load(fh)["image_size"]
    frame = camgrab()
    if (frame.shape[1], frame.shape[0]) != (want_w, want_h):
        with _cap_lock:                     # let a later attempt reopen the device
            try:
                _cap[0].release()
            except Exception:
                pass
            _cap[0] = None
        raise RuntimeError(
            "camera gives %dx%d, calibration is %dx%d — something else probably "
            "holds the camera (the dashboard's camera servers are stopped automatically)"
            % (frame.shape[1], frame.shape[0], want_w, want_h))
    set_state(phase=("scanning %d headings (%d stops)" % (len(headings), n)) if multi else
              "sweeping %s (%d stops%s)" % (axis.upper(), n, ", %d rows" % rows if rows > 1 else ""),
              progress={"done": 0, "total": n})

    def on_live(live):
        LIVE.update(session=session, live=live)

    with _cap_lock, space.Guard(ABORT):              # the sweep owns the camera until it's done
        if _cap[0] is None:
            _cap[0] = camera.open_camera()
            time.sleep(0.5)
        if multi:
            def targets(origin):
                h = float(s["table_below_cam_mm"]) + \
                    (origin["z"] - float(s["table_ref_z_in"])) * 25.4
                if manual:
                    return sweep.plan_headings(origin, headings, length, step, pan_model, h,
                                               b_limit=180.0, ref_heading=head_at)
                return sweep.plan_headings(origin, headings, length, step, pan_model, h)
            man = sweep.run_capture_job(
                fabmo, _cap[0], outdir, "y", 0, 1, step, int(s["laser_output"]),
                progress_cb, ABORT, on_live=on_live, targets=targets, pan_model=pan_model,
                manual_pan=turn_head if manual else None, head_heading=head_at,
                extra_manifest={"kind": "multi", "headings": sorted(headings),
                                "length": length, "rows": 1, "axis": "multi"})
        else:
            man = sweep.run_capture_job(fabmo, _cap[0], outdir, axis, start, end, step,
                                        int(s["laser_output"]), progress_cb, ABORT,
                                        on_live=on_live, rows=rows, row_spacing=row_spacing,
                                        row_start=row_start)
            if manual:
                # no B motor: the reported B is meaningless, the detent is known
                man["manual_pan"] = True
                for sh in man["shots"]:
                    sh["pose"]["b"] = head_at
                with open(os.path.join(outdir, "manifest.json"), "w") as fh:
                    json.dump(man, fh, indent=2)
    _stamp_zref(os.path.join(outdir, "manifest.json"), zr)
    if not man["complete"]:
        return {"message": "sweep stopped early", "session": session}
    set_state(phase="triangulating", progress={"done": 0, "total": len(man["shots"])})
    live = LIVE["live"]
    stats = sweep.process_dir(outdir, progress=progress_cb,
                              precomputed=live.raw if live is not None else None)
    result = {"session": session, "stats": stats}
    set_state(last_sweep=result)
    top = stats.get("top")
    msg = "sweep %s: %d points" % (session, stats["n_points"])
    if top:
        msg += ", top %.2f mm above table" % top["height_mm"]
    result["message"] = msg
    return result


def job_continuous(body, s, axis, start, end, session, outdir, rows=1, row_spacing=0.0,
                   row_start=0.0):
    import continuous
    speed = float(body.get("speed") or s["continuous_speed_ips"])
    two_pass = bool(body["two_pass"] if "two_pass" in body else s["continuous_two_pass"])
    dark_pass = bool(body["dark_pass"] if "dark_pass" in body else s["continuous_dark_pass"])
    if rows > 1 and row_spacing <= 0:
        raise RuntimeError("more than one row needs a row spacing")
    # Head fitted on its side, object beside the machine: sweeps up Z, rows
    # stepped along the axis across the camera's view (continuous.py, axis
    # "z"); processed in the scan's model frame (sweep.side_frame).
    side = body.get("mount") == "side" or axis == "z"
    side_extra = None
    if side:
        view = str(body.get("view_axis") or s["side_view"]).lower()
        if view not in ("x", "y"):
            raise RuntimeError("the camera's viewing axis must be X or Y")
        row_axis = "y" if view == "x" else "x"
        # The head's orientation on its side is assumed from the mount (laser
        # sheet level, camera square along the viewing axis:
        # sweep.side_mount_rotation), so only the lens and the laser line need
        # to have been calibrated - in either mounting position.
        cal = calibrate.status()
        if not (cal["camera"] and cal["laser"]):
            raise RuntimeError("calibrate the camera lens and the laser line first")
        view_sign = -1.0 if float(s.get("side_view_sign", -1)) < 0 else 1.0
        camera_above = bool(s.get("side_camera_above", True))
        sweep.SIDE[0] = {"view_axis": view, "view_sign": view_sign, "camera_above": camera_above}
        try:
            sweep.load_cal()                    # the laser calibration must give a direction
        finally:
            sweep.SIDE[0] = None
        axis = "z"
        # never lower than where the head was put: the run-in is taken from
        # the scan's height instead of from below it
        start, end = start + continuous.RUN_IN, end + continuous.RUN_IN
        side_extra = {"mount": "side", "view_axis": view, "view_sign": view_sign,
                      "camera_above": camera_above, "row_axis": row_axis}
        body = dict(body, cross=False, texture=False, repeats=1)
    cross = bool(body.get("cross"))
    cross_heading = float(body.get("cross_heading") or 90.0)
    # the further directions of a scan from several sides: [90] = Y then X,
    # [90, 180, -90] = all four (each a quarter turn clockwise from the last)
    cross_headings = [float(h) for h in (body.get("cross_headings") or [cross_heading])]
    if cross:
        if s["use_pan"]:
            raise RuntimeError("cross scans are for the hand-turned head")
        idx = float(s["pan_index_deg"])
        for h in cross_headings:
            if abs(h / idx - round(h / idx)) > 1e-6:
                raise RuntimeError("the head indexes in %g° steps" % idx)
    set_state(phase="%s %s at %.2f in/s%s%s"
              % ("scan from %d directions" % (len(cross_headings) + 1) if cross
                 else "side scan, sweeping" if side else "continuous sweep",
                 "(Y, X…)" if cross else axis.upper(), speed,
                 " (two passes)" if two_pass else "",
                 ", %d rows" % rows if rows > 1 else ""),
              progress={"done": 0, "total": 100})
    with _cap_lock, space.Guard(ABORT):              # raw-JPEG capture needs its own handle
        if _cap[0] is not None:
            _cap[0].release()
            _cap[0] = None
        # [camera, how to reopen it]: a drop-out of the camera mid-sweep (long
        # USB cable) is repaired by reopening it and sweeping the stretches
        # without frames again
        box = [continuous.open_raw(), continuous.open_raw]
        try:
            def on_live(live):
                LIVE.update(session=session, live=live)
            live_photo = None
            if body.get("texture") and not cross:
                # photo pass FIRST: the scan's live preview is then painted
                # with it, and the texture is built with the scan
                import texture
                set_state(phase="photo pass for the texture (laser off)",
                          progress={"done": 0, "total": 100})
                plan = texture.plan_rows(fabmo.pose(), axis, start, end, rows, row_spacing,
                                         row_start, int(s["laser_output"]),
                                         float(s["continuous_latency_ms"]))
                tex = texture.capture(fabmo, box, outdir, progress_cb, ABORT, plan=plan,
                                      quality=body.get("texture_quality") or None)
                if not tex["complete"]:
                    return {"message": "photo pass stopped early", "session": session}
                lookup = texture.live_lookup(outdir, tex)
                live_photo = lookup
                set_state(phase="continuous sweep %s at %.2f in/s%s"
                          % (axis.upper(), speed, ", %d rows" % rows if rows > 1 else ""),
                          progress={"done": 0, "total": 100})
            if side:
                # no live preview yet: it is drawn for a camera above the table
                man = continuous.run_continuous_rows(
                    fabmo, box, outdir, "z", start, end, speed, int(s["laser_output"]),
                    rows, row_spacing, row_start, float(s["continuous_latency_ms"]),
                    progress_cb, ABORT, two_pass=two_pass, row_axis=row_axis,
                    extra=side_extra)
            elif cross:
                man = continuous.run_cross(
                    fabmo, box, outdir, start, end, speed, int(s["laser_output"]), rows,
                    row_spacing, turn_head, cross_heading, float(s["continuous_latency_ms"]),
                    progress_cb, ABORT, on_live=on_live, two_pass=two_pass,
                    headings=cross_headings, row_start=row_start,
                    texture_quality=(body.get("texture_quality") or "standard")
                    if body.get("texture") else None,
                    on_phase=lambda t: set_state(phase=t, progress={"done": 0, "total": 100}))
            elif rows > 1 or row_start:
                man = continuous.run_continuous_rows(
                    fabmo, box, outdir, axis, start, end, speed, int(s["laser_output"]),
                    rows, row_spacing, row_start, float(s["continuous_latency_ms"]),
                    progress_cb, ABORT, on_live=on_live, two_pass=two_pass,
                    live_photo=live_photo)
            else:
                man = continuous.run_continuous(
                    fabmo, box[0], outdir, axis, start, end, speed, int(s["laser_output"]),
                    float(s["continuous_latency_ms"]), progress_cb, ABORT, on_live=on_live,
                    two_pass=two_pass,
                    live_photo=None if live_photo is None
                    else (lambda p: live_photo(None, p)))
                if man["complete"] and man["missing"]:
                    set_state(phase="camera dropped out — sweeping the missing part again",
                              progress={"done": 0, "total": 100})
                    continuous.fill_missing(fabmo, box, outdir, man, progress=progress_cb,
                                            abort=ABORT, on_live=on_live)
            if man["complete"] and dark_pass and not (cross or side):
                set_state(phase="second sweep for dark surfaces (longer exposure)",
                          progress={"done": 0, "total": 100})
                continuous.run_dark_pass(fabmo, box, outdir, man, speed, int(s["laser_output"]),
                                         float(s["continuous_latency_ms"]), progress_cb, ABORT)
            repeats = int(body.get("repeats") or 1)
            if man["complete"] and repeats > 1 and not cross:
                set_state(phase="sweeping again (%d sweeps in all)" % repeats,
                          progress={"done": 0, "total": 100})
                continuous.repeat_sweeps(fabmo, box, outdir, man, repeats, progress=progress_cb,
                                         abort=ABORT, on_live=on_live)
        finally:
            box[0].release()
    if not man["complete"]:
        return {"message": "sweep stopped early", "session": session}
    man["line_step_in"] = float(body.get("line_step") or s["continuous_line_step_in"])
    if body.get("_z_ref"):
        man["z_ref"] = body["_z_ref"]
    with open(os.path.join(outdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    detail = body.get("detail") if body.get("detail") in sweep.DETAIL else None
    set_state(phase="triangulating" + (" (%s)" % detail if detail else ""),
              progress={"done": 0, "total": 0})
    stats = sweep.process_dir(outdir, progress=progress_cb, detail=detail)
    note = ""
    if stats.get("too_large_for"):
        note += "; too large for %s detail on this computer, processed at standard" % \
            stats["too_large_for"]
    if man.get("rescans"):
        note += "; camera dropped out, %d stretch%s swept again" % (
            len(man["rescans"]), "" if len(man["rescans"]) == 1 else "es")
    if continuous.missing_text(man):
        note += ". WARNING: %s%s" % (continuous.missing_text(man),
                                     "" if cross else " — use Fill gaps")
    tx = stats.get("texture")
    if tx:
        note += ("; texture NOT built (%s)" % tx["error"]) if "error" in tx \
            else "; texture %d x %d px" % (tx["width"], tx["height"])
    for r in stats.get("registration") or []:
        if r.get("aligned") is False:
            note += ". WARNING: the direction at %+g° could not be aligned to the first (%s)" \
                % (r.get("b") or 0, r["error"])
        elif r.get("aligned"):
            note += "; %+g° aligned to %.2f mm" % (r.get("b") or 0, r["rms_after"])
            if "asked_b" in r:
                note += " (the head was at %+g°, not %+g°)" % (r["b"], r["asked_b"])
    note += dark_note(stats)
    result = {"session": session, "stats": stats,
              "message": "continuous sweep %s: %d points%s%s" % (
                  session, stats["n_points"],
                  ", top %.2f mm above table" % stats["top"]["height_mm"] if stats.get("top") else "",
                  note)}
    set_state(last_sweep=result)
    return result


def _fill_missing_frames(session, capdir, man):
    """Fill gaps, first kind: stretches of a continuous scan the camera gave
    no frames for (drop-out). Swept again in continuous mode, any rows."""
    import continuous
    n = len(man["missing"])
    set_state(phase="sweeping %d stretch%s without camera frames again"
              % (n, "" if n == 1 else "es"), progress={"done": 0, "total": 100})
    with _cap_lock, space.Guard(ABORT):
        if _cap[0] is not None:
            _cap[0].release()
            _cap[0] = None
        box = [continuous.open_raw(), continuous.open_raw]
        try:
            done = continuous.fill_missing(fabmo, box, capdir, man, progress=progress_cb,
                                           abort=ABORT)
        finally:
            box[0].release()
    set_state(phase="re-processing " + session, progress={"done": 0, "total": 0})
    stats = sweep.process_dir(capdir, progress=progress_cb)
    left = continuous.missing_text(man)
    result = {"session": session, "stats": stats,
              "message": "%s: %d stretch%s swept again, %d points%s"
                         % (session, done, "" if done == 1 else "es", stats["n_points"],
                            ". WARNING: still " + left if left else "; no frames missing now")}
    set_state(last_sweep=result)
    return result


def job_fillgaps(body):
    """Rescan the sweep positions where a finished single-axis scan has
    holes on the part (gaps.py), stop-and-go, and merge into the scan."""
    import gaps
    s = scan_settings.load()
    session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
    capdir = storage.find(session)
    if not session or not os.path.isfile(os.path.join(capdir, "scan.json")):
        raise RuntimeError("no processed scan %r" % session)
    with open(os.path.join(capdir, "manifest.json")) as fh:
        man = json.load(fh)
    if man.get("kind") == "cross":
        raise RuntimeError("Fill gaps does not work on cross scans yet")
    if man.get("kind") == "continuous":
        import continuous
        if continuous.update_missing(man):
            return _fill_missing_frames(session, capdir, man)
    if man.get("kind") == "multi" or int(man.get("rows", 1) or 1) > 1:
        raise RuntimeError("no stretches without camera frames in this scan; filling holes "
                           "on the part works on single-heading, single-row scans only")
    set_state(phase="finding gaps in " + session, progress={"done": 0, "total": 0})
    g, _, _ = gaps._grid(capdir)
    holes_before = int(gaps.hole_mask(g).sum())
    ranges, _ = gaps.find_gap_ranges(capdir)
    if not ranges:
        return {"message": "%s: no gaps worth rescanning (%d small holes)" % (session, holes_before)}
    step = float(body.get("step") or 0.04)
    stops, info = gaps.patch_targets(capdir, ranges, step)
    # the patch must be shot at the scan's own height and heading
    cur = fabmo.pose()
    ref = man["shots"][0]["pose"]
    if not s["use_pan"]:                    # hand-indexed head: go by the tracked detent
        head_at = float(s["pan_heading_deg"])
        want = float(ref.get("b") or 0) if man.get("manual_pan") else 0.0
        if abs(head_at - want) > 0.01:
            turn_head(want)
    elif abs((cur.get("b") or 0) - (ref.get("b") or 0)) > 0.2:
        raise RuntimeError("B is %.2f, the scan was made at B %.2f — turn back first"
                           % (cur.get("b") or 0, ref.get("b") or 0))
    if abs(cur["z"] - ref["z"]) > 0.001:
        fabmo.goto(z=ref["z"])
    n_p = len([p for p in man.get("patches", [])])
    pdir = "patch_%d" % (n_p + 1)
    set_state(phase="rescanning %d gap ranges (%d stops)" % (len(ranges), len(stops)),
              progress={"done": 0, "total": len(stops)})
    patch_live = {}
    with _cap_lock, space.Guard(ABORT):
        if _cap[0] is None:
            _cap[0] = camera.open_camera()
            time.sleep(0.5)
        sweep.run_capture_job(fabmo, _cap[0], os.path.join(capdir, pdir), "y", 0, 1, step,
                              int(s["laser_output"]), progress_cb, ABORT,
                              targets=lambda origin: stops,
                              on_live=lambda lv: patch_live.update(live=lv),
                              extra_manifest={"kind": "patch", "ranges_mm": ranges,
                                              "for_session": session})
    man.setdefault("patches", []).append(pdir)
    with open(os.path.join(capdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    set_state(phase="re-processing " + session, progress={"done": 0, "total": 0})
    lv = patch_live.get("live")
    stats = sweep.process_dir(capdir, progress=progress_cb,
                              patch_precomputed={pdir: lv.raw} if lv is not None else None)
    g2, _, _ = gaps._grid(capdir)
    holes_after = int(gaps.hole_mask(g2).sum())
    stats["gapfill"] = {"holes_before": holes_before, "holes_after": holes_after,
                        "ranges_mm": ranges, "stops": len(stops)}
    with open(os.path.join(capdir, "scan.json"), "w") as fh:
        json.dump(stats, fh, indent=2)
    result = {"session": session, "stats": stats,
              "message": "%s: rescanned %d gap ranges (%d stops) — fillable holes %d -> %d "
                         "(the rest are likely laser shadows: need another heading)"
                         % (session, len(ranges), len(stops), holes_before, holes_after)}
    set_state(last_sweep=result)
    return result


def job_darkpass(body):
    """Add the dark-surfaces pass to a finished continuous scan: the same
    rows swept again at camera_exposure_dark (continuous.run_dark_pass),
    then the scan processed again. The part must not have moved since."""
    import continuous
    s = scan_settings.load()
    session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
    capdir = storage.find(session)
    if not session or not os.path.isfile(os.path.join(capdir, "manifest.json")):
        raise RuntimeError("no such scan %r" % session)
    with open(os.path.join(capdir, "manifest.json")) as fh:
        man = json.load(fh)
    if man.get("kind") != "continuous" or man.get("mount") == "side":
        raise RuntimeError("the dark-surfaces pass is for continuous scans from above "
                           "(not scans from several directions or beside the machine)")
    if man.get("dark_pass"):
        raise RuntimeError("%s already has a dark-surfaces pass" % session)
    before = None
    try:
        with open(os.path.join(capdir, "scan.json")) as fh:
            st0 = json.load(fh)
        before = (st0.get("dark_holes") or {}).get("area_mm2")
        detail = st0.get("detail")
    except (IOError, ValueError):
        detail = man.get("detail")
    if not s["use_pan"] and abs(float(s["pan_heading_deg"])) > 0.01:
        turn_head(0.0)                      # the scan was made with the head at 0
    origin = man["origin"]
    if abs(fabmo.pose()["z"] - origin["z"]) > 0.001:
        fabmo.goto(z=origin["z"])
    set_state(phase="second sweep for dark surfaces (longer exposure)",
              progress={"done": 0, "total": 100})
    with _cap_lock, space.Guard(ABORT):
        if _cap[0] is not None:
            _cap[0].release()
            _cap[0] = None
        box = [continuous.open_raw(), continuous.open_raw]
        try:
            continuous.run_dark_pass(fabmo, box, capdir, man,
                                     float(man.get("speed_ips") or s["continuous_speed_ips"]),
                                     int(s["laser_output"]),
                                     float(man.get("latency_ms", s["continuous_latency_ms"])),
                                     progress_cb, ABORT)
        finally:
            box[0].release()
        cur = fabmo.pose()
        if abs(cur["x"] - origin["x"]) > 0.001 or abs(cur["y"] - origin["y"]) > 0.001:
            fabmo.goto(x=origin["x"], y=origin["y"])
    with open(os.path.join(capdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    set_state(phase="re-processing " + session, progress={"done": 0, "total": 0})
    stats = sweep.process_dir(capdir, progress=progress_cb,
                              detail=detail if detail in sweep.DETAIL else None)
    after = (stats.get("dark_holes") or {}).get("area_mm2")
    dp = man["dark_pass"]
    result = {"session": session, "stats": stats,
              "message": "%s: dark-surfaces pass added (exposure %d, %d of %d frames paired)%s"
                         % (session, dp["exposure"], dp["paired"], dp["shots"],
                            "; dark holes %.0f -> %.0f mm²" % (before, after)
                            if before is not None and after is not None else "")}
    set_state(last_sweep=result)
    return result


def dark_note(stats):
    """The sentence a result gets when the scan looks like it needs the
    dark-surfaces pass (gaps.dark_holes)."""
    dh = (stats or {}).get("dark_holes") or {}
    if not dh.get("suggest") or dh.get("pass_done"):
        return ""
    return ("; %.0f mm² of the surface returned no laser light (dark or shiny?) — "
            "%s" % (dh["area_mm2"], "add a Dark pass from the scan list (the part must not move)"
                    if dh.get("can_add") else "a dark-surfaces pass may help"))


def job_texture(body):
    """Photo pass (laser off, texture exposure) over a finished continuous
    scan, then re-process: texture.jpg, model.obj, cloud_rgb.ply."""
    import continuous
    import texture
    session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
    capdir = storage.find(session)
    if not session or not os.path.isfile(os.path.join(capdir, "scan.json")):
        raise RuntimeError("no processed scan %r" % session)
    with open(os.path.join(capdir, "manifest.json")) as fh:
        man = json.load(fh)
    if man.get("kind") != "continuous":
        raise RuntimeError("texture works on continuous scans (single sweep or rows)")
    s = scan_settings.load()
    if not s["use_pan"] and abs(float(s["pan_heading_deg"])) > 0.01:
        turn_head(0.0)                      # the scan was made at the reference detent
    set_state(phase="photo pass for the texture of " + session,
              progress={"done": 0, "total": 100})
    with _cap_lock, space.Guard(ABORT):
        if _cap[0] is not None:
            _cap[0].release()
            _cap[0] = None
        box = [continuous.open_raw(), continuous.open_raw]
        try:
            tex = texture.capture(fabmo, box, capdir, progress_cb, ABORT,
                                  quality=body.get("texture_quality") or None)
        finally:
            box[0].release()
    if not tex["complete"]:
        return {"message": "photo pass stopped early", "session": session}
    set_state(phase="mapping the texture onto " + session, progress={"done": 0, "total": 0})
    stats = sweep.process_dir(capdir, progress=progress_cb)
    t = stats.get("texture") or {}
    result = {"session": session, "stats": stats,
              "message": ("%s: texture NOT built (%s)" % (session, t["error"])) if "error" in t
              else "%s: texture %d x %d px at %.2f mm/px, mesh of %d triangles%s"
                   % (session, t["width"], t["height"], t["texel_mm"], t["mesh_triangles"],
                      " — photo frames are very dark (%s / 255)" % tex["mean_level"]
                      if tex.get("mean_level", 255) < 25 else "")}
    set_state(last_sweep=result)
    return result


def job_process(body):
    session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
    outdir = storage.find(session)
    if not session or not os.path.isfile(os.path.join(outdir, "manifest.json")):
        raise RuntimeError("no such session %r" % session)
    with open(os.path.join(outdir, "manifest.json")) as fh:
        if json.load(fh).get("kind") == "rotary":
            return rotary_rebuild(session, outdir)
    detail = body.get("detail")
    if detail is not None and detail not in sweep.DETAIL:
        raise RuntimeError("detail must be standard or fine")
    set_state(phase="triangulating " + session + (" (%s)" % detail if detail else ""),
              progress={"done": 0, "total": 0})
    stats = sweep.process_dir(outdir, progress=progress_cb, detail=detail)
    result = {"session": session, "stats": stats,
              "message": "re-processed %s%s: %d points%s" % (
                  session, " at %s detail" % stats["detail"] if stats.get("detail") else "",
                  stats["n_points"],
                  (" (too large for %s detail on this computer)" % stats["too_large_for"]
                   if stats.get("too_large_for") else "") + dark_note(stats))}
    set_state(last_sweep=result)
    return result


# Scanning an object beside the machine (mount "side": Z sweeps, rows across
# the view; job_continuous, continuous.py axis "z", sweep.side_frame). Written
# 2026-12-05 and tested on synthetic data only - no side mount existed yet.
# False makes the app hold the mode back and /sweep refuse it.
SIDE_SCAN_READY = True


# ---- model edits kept beside a scan ----

EDIT_KEYS = ("below_mm", "rotate_deg", "pitch_deg")


def read_edits(capdir):
    """The operator's edits of a scan's model, {} if none:
      rotate_deg, pitch_deg   reorientation (sweep.orientation_matrix)
      below_mm                "discard below" plane, mm above the table,
                              in the reoriented model
    Kept in edits.json beside the scan, not in scan.json: processing the
    scan again rewrites that file, and the edits are the operator's. Nothing
    is changed in the scan itself - the viewer and the STL export apply them."""
    try:
        with open(os.path.join(capdir, "edits.json")) as fh:
            e = json.load(fh)
        return {k: float(e[k]) for k in EDIT_KEYS if e.get(k) is not None}
    except (IOError, ValueError, TypeError, AttributeError):
        return {}


# ---- the scan list ----

_ENTRY_FILES = ("manifest.json", "scan.json", "edits.json", "copy.json", "retouch.json")
_ENTRY_CACHE = {}           # session -> (stamp of its files, entry)
_ENTRY_LOCK = threading.Lock()


def _entry_stamp(capdir):
    out = []
    for f in _ENTRY_FILES:
        try:
            st = os.stat(os.path.join(capdir, f))
            out.append((st.st_mtime_ns, st.st_size))
        except OSError:
            out.append(None)
    return tuple(out)


def session_entry(name):
    """One scan's line in /sessions. Remembered until one of its files
    changes: a manifest can be close to 1 MB (one record a frame), and
    reading every scan's on each refresh of the list took about a second."""
    capdir = storage.find(name)
    stamp = _entry_stamp(capdir)
    stamp = (capdir,) + tuple(stamp)        # moved to or from the stick: read again
    with _ENTRY_LOCK:
        hit = _ENTRY_CACHE.get(name)
    if hit and hit[0] == stamp:
        return dict(hit[1])
    man = os.path.join(capdir, "manifest.json")
    entry = {"session": name, "where": storage.where(name)}
    try:
        with open(man) as fh:
            m = json.load(fh)
        entry.update(complete=m.get("complete"),
                     kind=m.get("kind", "orbit" if "plan" in m else "sweep"),
                     created=m.get("created"),
                     frames=len(m.get("shots", [])) * 2)
    except (IOError, ValueError):
        entry["complete"] = None
    edits = read_edits(capdir)
    if edits:
        entry["edits"] = edits
    try:
        with open(os.path.join(capdir, "retouch.json")) as fh:
            entry["retouch"] = len(json.load(fh).get("strokes", []))
    except (IOError, ValueError, AttributeError):
        pass
    try:
        with open(os.path.join(capdir, "copy.json")) as fh:
            entry["copy"] = json.load(fh)
    except (IOError, ValueError):
        pass
    stats = os.path.join(capdir, "scan.json")
    if os.path.isfile(stats):
        try:
            with open(stats) as fh:
                entry["stats"] = json.load(fh)
        except ValueError:
            pass
        if not entry.get("created"):
            try:
                entry["created"] = time.strftime(
                    "%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(man)))
            except OSError:
                pass
    with _ENTRY_LOCK:
        _ENTRY_CACHE[name] = (stamp, entry)
    return dict(entry)


# ---- guided calibration (calibrate.py) ----

def _check_abort():
    if ABORT.is_set():
        raise orbit.Aborted()


def _note(text):
    set_state(phase=text)


def _cal_done(step, result, message):
    result = dict(result, step=step, message=message)
    set_state(last_calibration=result)
    return result


def job_cal_lens(body):
    square = float(body.get("square_mm") or 0)
    if not square > 0:
        raise RuntimeError("the size of the checkerboard's squares is needed")
    views = int(body.get("views") or calibrate.LENS_VIEWS)
    calibrate.lens_collect(lambda: camgrab(flush=2), views, _check_abort, _note, progress_cb)
    r = calibrate.lens_fit(square, _check_abort, _note, progress_cb)
    return _cal_done("lens", r, "Camera lens calibrated: error %.2f px from %d photos%s" % (
        r["rms_px"], r["n_frames"], ". WARNING: " + r["warning"] if r.get("warning") else ""))


def _cal_height(name, zr, r):
    """Keep the height a calibration was made at with its file."""
    if zr is not None:
        _stamp_zref(os.path.join(os.path.dirname(os.path.abspath(__file__)), name), zr,
                    "z_below_switch_in", zr["below_in"])
        r["z_below_switch_in"] = zr["below_in"]
    return r


def job_cal_mount(body):
    zr = z_check()
    calibrate.mount_capture(fabmo, camgrab, _check_abort, _note, progress_cb, body.get("grid"))
    r = _cal_height("mount.json", zr, calibrate.mount_fit(_check_abort, _note, progress_cb))
    return _cal_done("mount", r, "Camera position calibrated: machine and camera agree to "
                     "%.2f mm (%d of %d photos used)" % (
                         r["residual_mean_mm"], r["n_frames"], r["n_shots"]))


def job_laser_align(_body):
    """Live laser alignment readout (calibrate.laser_align): no motion, laser
    on until stopped. /status carries the reading as "laser_align"."""
    s = scan_settings.load()
    try:
        return calibrate.laser_align(
            fabmo, lambda: camgrab(flush=2), int(s["laser_output"]), s["laser_color"],
            _check_abort, _note, lambda r: set_state(laser_align=r))
    finally:
        set_state(laser_align=None)


def job_cal_laser(_body):
    zr = z_check()
    with _cap_lock:                 # laser_plane opens the camera itself
        if _cap[0] is not None:
            try:
                _cap[0].release()
            except Exception:
                pass
            _cap[0] = None
    r = _cal_height("laser.json", zr, calibrate.laser_run(_note))
    return _cal_done("laser", r, "Laser line calibrated" + (
        ": laser sheet flat to %.2f mm" % r["plane_rms_mm"] if r.get("plane_rms_mm") is not None
        else ""))


def _mb_progress(done, total):
    set_state(progress={"done": done, "total": total, "unit": "MB"})


def _move(session, to):
    try:
        return storage.move(session, to, progress=_mb_progress, abort=ABORT)
    except storage.Aborted:
        raise orbit.Aborted()


LINECHECK_S = 180.0        # the laser goes off again by itself after this long


def job_linecheck(_body):
    """Laser on, and every frame measured (linecheck.update) until Stop or
    LINECHECK_S: for setting the laser's brightness and focus. No motion."""
    import laser_align
    import linecheck
    out = laser_align.laser_output()
    colour = sweep.laser_colour()
    t0 = time.time()
    fabmo.set_output(out, 1)
    try:
        while not ABORT.is_set() and time.time() - t0 < LINECHECK_S:
            m = linecheck.update(camgrab(flush=2), colour)
            set_state(phase="laser line check: %s" % m["text"],
                      progress={"done": int(time.time() - t0), "total": int(LINECHECK_S)})
    finally:
        fabmo.set_output(out, 0)
    last = linecheck.LAST["m"] or {}
    return {"message": "laser line check ended, laser off%s"
                       % ("; last reading: %s" % last["text"] if last.get("text") else "")}


def job_focus(body):
    """Find the head height at which the laser line is sharpest on what lies
    under the middle of it (focus.py): up to the Z switch, down in steps to
    where the head was put - never lower - and to the best height."""
    import focus
    import laser_align
    s = scan_settings.load()
    down_to = body.get("down_to")
    down_to = None if down_to is None else float(down_to)
    zr = z_check(back=down_to is not None)
    if zr is None:
        raise RuntimeError("finding the focus needs the Z switch check (setting z_probe, and a "
                           "machine with a Z switch)")
    band = float(body.get("band") or s.get("focus_band") or 0.3)
    r = focus.search(fabmo, lambda: camgrab(flush=2), laser_align.laser_output(),
                     sweep.laser_colour(), _note, progress_cb, _check_abort, band=band, ref=zr,
                     down_to=down_to)
    set_state(last_focus=r, z_ref=dict(zr, z=r["z"], below_in=r["below_in"]))
    return {"message": r["text"], "focus": r}


def job_move(body):
    """{session | all: true, to: "usb" | "pi"}: move scans between the
    scanner's own storage and the USB stick (storage.move)."""
    to = "pi" if body.get("to") == "pi" else "usb"
    place = "the USB stick" if to == "usb" else "the scanner"
    if body.get("all"):
        todo = sorted(n for n, w in storage.names().items() if w != to)
    else:
        todo = [re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))]
    moved, nbytes, failed = 0, 0, []
    for i, name in enumerate(todo):
        set_state(phase="moving %s to %s%s" % (
            name, place, " (%d of %d)" % (i + 1, len(todo)) if len(todo) > 1 else ""),
            progress={"done": 0, "total": 0})
        try:
            r = _move(name, to)
        except (RuntimeError, OSError) as e:
            if len(todo) == 1:
                raise RuntimeError(str(e))
            failed.append("%s (%s)" % (name, e))
            if isinstance(e, OSError):
                break                       # the stick went away, or is full
            continue
        moved += 1 if r["moved"] else 0
        nbytes += r["bytes"]
    msg = "%d scan%s moved to %s (%.1f GB)" % (moved, "" if moved == 1 else "s", place,
                                              nbytes / 1e9)
    if failed:
        msg += ". NOT moved: " + "; ".join(failed)
    return {"message": msg, "moved": moved}


def job_delete(body):
    """{session}: delete a scan and everything kept with it (storage.delete)."""
    name = str(body.get("session", ""))
    set_state(phase="deleting %s" % name)
    try:
        r = storage.delete(name)
    finally:
        with _ENTRY_LOCK:
            _ENTRY_CACHE.pop(name, None)
    n = r["bytes"]
    return {"message": "%s deleted from %s (%s freed)" % (
        name, "the USB stick" if r["where"] == "usb" else "the scanner",
        "%.0f MB" % (n / 1e6) if n < 1e8 else "%.1f GB" % (n / 1e9))}


def _missing_frames(capdir):
    try:
        with open(os.path.join(capdir, "manifest.json")) as fh:
            return bool(json.load(fh).get("missing"))
    except (IOError, ValueError):
        return False


def auto_move(result):
    """A job has finished a scan: move it to the scans stick, if one is in.
    Only whole, processed scans go - one that still wants Fill gaps stays
    here, where the frames for it are captured. Never fails the job."""
    session = result.get("session")
    if not session or not result.get("stats") or not scan_settings.load()["usb_auto_move"]:
        return
    if storage.where(session) != "pi" or not storage.usb_dir():
        return
    if _missing_frames(storage.find(session)):
        result["message"] = result.get("message", "") + \
            ". Kept on the scanner (not moved to the USB stick) until its gaps are filled"
        return
    set_state(phase="moving the scan to the USB stick", progress={"done": 0, "total": 0})
    try:
        r = _move(session, "usb")
        result["message"] = result.get("message", "") + \
            ". Moved to the USB stick (%.1f GB)" % (r["bytes"] / 1e9)
    except orbit.Aborted:
        result["message"] = result.get("message", "") + \
            ". Move to the USB stick stopped: the scan is on the scanner"
    except (RuntimeError, OSError) as e:
        result["message"] = result.get("message", "") + \
            ". NOT moved to the USB stick (%s): the scan is on the scanner" % e


# jobs that capture more frames into a finished scan: never onto the stick
CAPTURE_INTO = {"fillgaps", "darkpass", "texture"}


def bring_back(op, body):
    if op not in CAPTURE_INTO:
        return
    session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
    if session and os.path.isdir(storage.find(session)) and storage.where(session) == "usb":
        set_state(phase="bringing %s back from the USB stick" % session,
                  progress={"done": 0, "total": 0})
        _move(session, "pi")


JOBS = {"reference": job_reference, "locate": job_locate, "scan": job_scan,
        "sweep": job_sweep, "process": job_process, "fillgaps": job_fillgaps,
        "darkpass": job_darkpass, "move": job_move, "delete": job_delete, "linecheck": job_linecheck,
        "texture": job_texture, "cal_lens": job_cal_lens, "cal_mount": job_cal_mount,
        "cal_laser": job_cal_laser, "focus": job_focus, "laser_align": job_laser_align}
# jobs that never move the machine may start while it is busy elsewhere
NO_MOTION = {"process", "cal_lens", "move", "delete"}
COPY_LOCK = threading.Lock()


def run_job(op, body):
    try:
        # laser jobs run at the scan exposure, chessboard/photo jobs at the long one
        bring_back(op, body)
        if op not in ("process", "move", "delete"):
            camera_services.acquire()       # stop the dashboard's camera servers
            camera.set_exposure("scan" if op in ("sweep", "fillgaps", "darkpass", "linecheck", "focus",
                                                 "laser_align")
                                else "calib")
        result = JOBS[op](body)
        if op not in ("move", "delete"):
            auto_move(result)
        set_state(state="idle", op=None, phase="", message=result.get("message", "done"),
                  error=None)
    except (orbit.Aborted, table_map.Aborted, sweep.Aborted):
        set_state(state="idle", op=None, phase="", message="aborted", error=None)
    except space.LowSpace as e:
        print("%s: %s" % (op, e))
        set_state(state="idle", op=None, phase="", message="", error=str(e),
                  waiting_confirm=None)
    except Exception as e:
        traceback.print_exc()
        full = isinstance(e, OSError) and e.errno == errno.ENOSPC
        set_state(state="idle", op=None, phase="", message="", error=(
            "the scanner's card is full. Delete scans to make room; a scan whose capture had "
            "finished can then be processed with Re-process") if full else str(e))
    finally:
        camera_services.touch()             # the camera goes back IDLE_S from now


def start_job(op, body):
    with STATE_LOCK:
        if STATE["state"] == "busy":
            return False, "busy with %s" % STATE["op"]
    if op not in NO_MOTION:
        try:
            mstate = fabmo.status()["state"]
        except Exception as e:
            return False, "engine unreachable: %s" % e
        if mstate != "idle":
            return False, "machine is %s (must be idle)" % mstate
    ABORT.clear()
    set_state(state="busy", op=op, phase="starting", message="", error=None,
              progress={"done": 0, "total": 0})
    threading.Thread(target=run_job, args=(op, body), daemon=True).start()
    return True, None


# ---------------------------------------------------------------- HTTP

MIME = {".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json",
        ".ply": "application/octet-stream", ".bin": "application/octet-stream",
        ".html": "text/html; charset=utf-8", ".js": "application/javascript",
        ".css": "text/css", ".svg": "image/svg+xml", ".dxf": "application/dxf"}
APP_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "scanner.fma")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # quiet; errors surface via API

    def _send(self, code, payload, ctype="application/json", extra=None):
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        if extra:
            self.send_header("Access-Control-Expose-Headers", ", ".join(extra))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def _not_modified(self, extra):
        self.send_response(304)
        for k, v in extra.items():
            self.send_header(k, v)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()

    def _json_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n))
        except ValueError:
            return {}

    def do_OPTIONS(self):
        self._send(200, {})

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/status":
            st = get_state()
            try:
                m = fabmo.status()
                st["machine"] = {"state": m["state"], "x": m["posx"],
                                 "y": m["posy"], "z": m["posz"]}
                if st.get("z_ref"):
                    # right while the Z zero is the one the check was made with
                    st["machine"]["z_below_switch"] = round(st["z_ref"]["switch_z"] - m["posz"], 4)
            except Exception as e:
                st["machine"] = {"state": "unreachable", "error": str(e)}
            st["have_reference"] = table_map.have_reference()
            ss = scan_settings.load()
            st["pan"] = {"manual": not ss["use_pan"], "heading": ss["pan_heading_deg"],
                         "index_deg": ss["pan_index_deg"]}
            st["laser_color"] = ss["laser_color"]
            if LIVE["live"] is not None:
                st["live"] = dict(LIVE["live"].info(), session=LIVE["session"])
            st["have_mount_cal"] = os.path.exists(
                os.path.join(os.path.dirname(os.path.abspath(__file__)), "mount.json"))
            # the three calibrations every scan needs (sweep.load_cal), and how good
            st["calibration"] = calibrate.status()
            # what this daemon can do, for the app to offer or hold back
            st["capabilities"] = {"side_scan": SIDE_SCAN_READY,
                                  "rotary": os.path.exists(os.path.join(
                                      os.path.dirname(os.path.abspath(__file__)), "rotary.json"))}
            st["storage"] = storage.summary(ss["usb_auto_move"])
            return self._send(200, st)
        if path == "/calibrate/preview.jpg":
            st = get_state()
            if st["state"] == "busy":
                # a calibration step shows what it last looked at; any other job owns the camera
                if ((st["op"] or "").startswith("cal_") or st["op"] == "laser_align") \
                        and calibrate.PREVIEW["jpg"] \
                        and time.time() - calibrate.PREVIEW["t"] < 15:
                    return self._send(200, calibrate.PREVIEW["jpg"], "image/jpeg")
                return self._send(409, {"error": "camera in use by %s" % st["op"]})
            try:
                frame = camgrab(flush=2)
                import cv2
                corners = calibrate._find_fast(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY))
                return self._send(200, calibrate.jpeg(frame, corners), "image/jpeg")
            except Exception as e:
                return self._send(503, {"error": "no picture from the camera: %s" % e})
        if path == "/linecheck":
            import linecheck
            fresh = time.time() - linecheck.LAST["t"] < 5
            return self._send(200, {"running": get_state()["op"] == "linecheck",
                                    "reading": linecheck.LAST["m"] if fresh else None,
                                    "limits": {"dim_below": linecheck.DIM_BELOW,
                                               "good_from": linecheck.GOOD_FROM,
                                               "clip": linecheck.CLIP}})
        if path == "/linecheck.jpg":
            import linecheck
            if linecheck.LAST["jpg"] and time.time() - linecheck.LAST["t"] < 5:
                return self._send(200, linecheck.LAST["jpg"], "image/jpeg")
            return self._send(404, {"error": "no line check picture right now"})
        if path == "/focus.jpg":
            import focus
            if focus.LAST["jpg"] and time.time() - focus.LAST["t"] < 10:
                return self._send(200, focus.LAST["jpg"], "image/jpeg")
            return self._send(404, {"error": "no focus picture right now"})
        if path.startswith("/camera/"):
            q = dict(kv.split("=", 1) for kv in self.path.split("?", 1)[1].split("&")
                     if "=" in kv) if "?" in self.path else {}
            if path == "/camera/info":
                return self._send(200, camera_info())
            if path == "/camera/sight":
                return self._send(200, dict(sight.load(), lens_calibrated=vision.lens() is not None))
            if path in ("/camera/aim", "/camera/placed"):
                try:
                    return self._send(200, camera_aim(q) if path == "/camera/aim" else camera_placed(q))
                except CameraBusy as e:
                    return self._send(409, {"error": str(e)})
                except NoSight as e:
                    return self._send(412, {"error": str(e), "no_sight": True})
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
                except Exception as e:
                    return self._send(503, {"error": "no picture from the camera: %s" % e})
            if path not in ("/camera/frame.jpg", "/camera/dot"):
                return self._send(404, {"error": "unknown endpoint"})
            try:
                frame, info = service_frame(q)
                dots = None
                if path == "/camera/dot" or q.get("dots") == "1":
                    dots = vision.find_dots(frame, float(q.get("dia_px") or 0) or None)
                if path == "/camera/dot":
                    first = dots["dots"][0] if dots["dots"] else {}
                    if q.get("all") != "1":
                        del dots["dots"]
                    return self._send(200, dict(dots, **dict(first, frame=info)))
                if dots is not None:
                    frame = vision.mark(frame, dots["dots"])
                data, k = vision.jpeg(frame, int(q.get("max") or 0) or None,
                                      int(q.get("q") or 90))
                m = info["machine"]
                head = {"X-Frame-Width": str(info["width"]), "X-Frame-Height": str(info["height"]),
                        "X-Frame-Scale": "%.6f" % k,
                        "X-Undistorted": "1" if info["undistorted"] else "0",
                        "X-Still": "1" if info["still"] else "0",
                        "X-Machine-State": str(m.get("state")), "Cache-Control": "no-store"}
                if "x" in m:
                    head["X-Machine-Position"] = "%s,%s,%s" % (m["x"], m["y"], m["z"])
                return self._send(200, data, "image/jpeg", head)
            except CameraBusy as e:
                return self._send(409, {"error": str(e)})
            except Exception as e:
                return self._send(503, {"error": "no picture from the camera: %s" % e})
        if path == "/settings":
            return self._send(200, scan_settings.load())
        if path == "/export/stl":
            q = dict(kv.split("=", 1) for kv in self.path.split("?", 1)[-1].split("&")
                     if "=" in kv) if "?" in self.path else {}
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", q.get("session", ""))
            crop = "all" if q.get("crop") == "all" else "part"
            try:
                base = min(50.0, max(0.5, float(q.get("base", 2.0))))
            except ValueError:
                base = 2.0
            capdir = storage.find(session)
            if session and os.path.isfile(os.path.join(capdir, "radius.bin")) and \
                    os.path.isfile(os.path.join(capdir, "model.stl")):
                with open(os.path.join(capdir, "model.stl"), "rb") as fh:    # a rotary scan's solid
                    return self._send(200, fh.read(), "model/stl", extra={
                        "Content-Disposition": 'attachment; filename="%s.stl"' % session})
            if not session or not os.path.isfile(os.path.join(capdir, "surface.bin")):
                return self._send(404, {"error": "no processed scan %r" % session})
            try:
                ed = read_edits(capdir)
                data = sweep.surface_stl(capdir, crop, base, floor_mm=ed.get("below_mm"), orient=ed)
            except Exception as e:
                return self._send(500, {"error": str(e)})
            fname = "%s%s.stl" % (session, "" if crop == "part" else "_all")
            return self._send(200, data, "model/stl", extra={
                "Content-Disposition": 'attachment; filename="%s"' % fname})
        if path == "/export/obj":
            # textured mesh as one zip: model.obj + model.mtl + texture.jpg
            import io
            import zipfile
            q = dict(kv.split("=", 1) for kv in self.path.split("?", 1)[-1].split("&")
                     if "=" in kv) if "?" in self.path else {}
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", q.get("session", ""))
            capdir = storage.find(session)
            names = ("model.obj", "model.mtl", "texture.jpg")
            if not session or not all(os.path.isfile(os.path.join(capdir, n)) for n in names):
                return self._send(404, {"error": "no textured model for %r" % session})
            src = capdir
            extra_names = ("model_walls.jpg",)              # the walls' own texture, if made
            import retouch
            if retouch.load(capdir):
                # retouched: the mesh and photo with the strokes applied (walls
                # then take the colour of their top edge)
                src, extra_names = retouch.obj_files(capdir), ()
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=3) as z:
                for n in names + extra_names:
                    if os.path.isfile(os.path.join(src, n)):
                        z.write(os.path.join(src, n), n)
            return self._send(200, buf.getvalue(), "application/zip", extra={
                "Content-Disposition": 'attachment; filename="%s_textured.zip"' % session})
        if path == "/copy/file":
            q = dict(kv.split("=", 1) for kv in self.path.split("?", 1)[-1].split("&")
                     if "=" in kv) if "?" in self.path else {}
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", q.get("session", ""))
            full = os.path.join(storage.find(session), "copy.sbp")
            if not session or not os.path.isfile(full):
                return self._send(404, {"error": "no cut file for %r — generate it first" % session})
            with open(full, "rb") as fh:
                data = fh.read()
            return self._send(200, data, "text/plain; charset=utf-8", extra={
                "Content-Disposition": 'attachment; filename="%s_copy.sbp"' % session})
        if path.startswith("/frame/"):
            # from a point of the cloud to the camera frame it was measured in (frames.py)
            import frames
            q = dict(kv.split("=", 1) for kv in self.path.split("?", 1)[-1].split("&")
                     if "=" in kv) if "?" in self.path else {}
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", q.get("session", ""))
            capdir = storage.find(session)
            if not session or not os.path.isfile(os.path.join(capdir, "manifest.json")):
                return self._send(404, {"error": "no such scan %r" % session})
            try:
                if path == "/frame/locate":
                    return self._send(200, frames.locate(capdir, float(q["x"]), float(q["y"]),
                                                         float(q["z"]) if "z" in q else None))
                if path == "/frame/info":
                    return self._send(200, frames.info(capdir, int(q["i"])))
                if path == "/frame/image":
                    mark = (float(q["mx"]), float(q["my"])) if "mx" in q and "my" in q else None
                    data, n = frames.image(capdir, int(q["i"]), q.get("overlay", "1") != "0", mark,
                                           float(q.get("gain", 1) or 1))
                    return self._send(200, data, "image/jpeg",
                                      extra={"X-Line-Points": str(n), "Cache-Control": "no-store"})
                return self._send(404, {"error": "unknown endpoint"})
            except (KeyError, ValueError) as e:
                return self._send(400, {"error": str(e) if isinstance(e, ValueError)
                                        else "missing %s" % e})
            except Exception as e:
                traceback.print_exc()
                return self._send(500, {"error": str(e)})
        if path == "/live/points":
            # binary float32 x,y,z (mm, provisional heights) for shots >= from;
            # X-Shots-Done tells the client where to continue
            live = LIVE["live"]
            try:
                frm = int(dict(kv.split("=", 1) for kv in self.path.split("?", 1)[1]
                               .split("&") if "=" in kv).get("from", 0)) \
                    if "?" in self.path else 0
            except ValueError:
                frm = 0
            if live is None:
                return self._send(404, {"error": "no live sweep"})
            # with a photo pass made first (LiveCont.photo): the points'
            # colours follow the coordinates, one RGB byte triple per point
            # (X-Rgb: 1; the client splits at X-Points * 12 bytes)
            if hasattr(live, "snapshot_rgb"):
                P, C, done = live.snapshot_rgb(frm)
            else:
                (P, done), C = live.snapshot(frm), None
            data = P.astype("<f4").tobytes()
            extra = {"X-Shots-Done": str(done), "X-Live-Session": LIVE["session"] or "",
                     "X-Points": str(len(P)), "X-Rgb": "1" if C is not None else "0"}
            if C is not None:
                data += np.ascontiguousarray(C[:len(P)], dtype=np.uint8).tobytes()
            return self._send(200, data, "application/octet-stream", extra=extra)
        if path == "/storage/size":
            q = parse_qs(self.path.partition("?")[2])
            name = (q.get("session") or [""])[0]
            if name not in storage.names():
                return self._send(404, {"error": "no such scan %r" % name})
            return self._send(200, {"session": name, "bytes": storage.size(name)})
        if path == "/plan":
            return self._send(200, LAST_PLAN["plan"] or {})
        if path == "/sessions":
            out = []
            for name in sorted(storage.names(), reverse=True):
                out.append(session_entry(name))
            return self._send(200, out)
        if path in ("/app", "/app/"):
            path = "/app/index.html"
        if path.startswith("/app/"):
            rel = os.path.normpath(path[len("/app/"):])
            full = os.path.join(APP_DIR, rel)
            if rel.startswith("..") or os.path.isabs(rel) or not os.path.isfile(full):
                return self._send(404, {"error": "not found"})
            with open(full, "rb") as fh:
                data = fh.read()
            return self._send(200, data, MIME.get(os.path.splitext(full)[1].lower(),
                                                  "application/octet-stream"))
        if path.startswith("/artifact/"):
            rel = os.path.normpath(path[len("/artifact/"):])
            if rel.startswith("..") or os.path.isabs(rel):
                return self._send(400, {"error": "bad path"})
            full = os.path.join(DATA_DIR, rel)
            parts = rel.split(os.sep)
            if parts[0] == "scans" and len(parts) > 2 and not os.path.isfile(full):
                # a scan kept on the USB stick (storage.py)
                full = os.path.join(storage.find(parts[1]), *parts[2:])
            if not os.path.isfile(full):
                return self._send(404, {"error": "not found"})
            ext = os.path.splitext(full)[1].lower()
            m = re.search(r"[?&]max=(\d+)", self.path)
            q16 = re.search(r"[?&]q=16\b", self.path) is not None
            gz = "gzip" in (self.headers.get("Accept-Encoding") or "")
            # The browser keeps what it has downloaded and asks again with
            # If-None-Match: a scan opened before is not downloaded again
            # unless its file changed (re-processing, a dark pass)
            st = os.stat(full)
            etag = '"%x-%x-%s%s%s"' % (st.st_mtime_ns, st.st_size, m.group(1) if m else "",
                                       "q" if q16 else "", "z" if gz else "")
            cache = {"ETag": etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding"}
            if self.headers.get("If-None-Match") == etag:
                return self._not_modified(cache)
            name = os.path.basename(full)
            if name in ("surface.bin", "texture.jpg") and rel.startswith("scans" + os.sep) \
                    and rel.count(os.sep) == 2:
                # a retouched scan: its brush strokes applied (retouch.py)
                import retouch
                rt = retouch.current(os.path.dirname(full), name)
                if rt != full:
                    full = rt
                    st = os.stat(full)
                    etag = '"%x-%x-%s%s%s"' % (st.st_mtime_ns, st.st_size, "rt", "q" if q16 else "",
                                               "z" if gz else "")
                    cache["ETag"] = etag
                    if self.headers.get("If-None-Match") == etag:
                        return self._not_modified(cache)
            if m and name == "points.bin":
                # the viewer's copy of the cloud: every k-th point, so that a
                # 15 M point scan is not a 186 MB download (it took minutes
                # over the network, and the browser then holds it all)
                if q16 and gz:
                    # ...and a quarter of that again (viewcache.quantized_points)
                    cpath, meta = viewcache.quantized_points(full, int(m.group(1)))
                    with open(cpath, "rb") as fh:
                        data = fh.read()
                    cache.update({"Content-Encoding": "gzip",
                                  "X-Q-Origin": ",".join("%.6f" % v for v in meta["origin"]),
                                  "X-Q-Step": "%.9g" % meta["step"]})
                    return self._send(200, data, "application/octet-stream", cache)
                pts = np.memmap(full, "<f4", "r").reshape(-1, 3)
                k = max(1, -(-len(pts) // max(1, int(m.group(1)))))
                return self._send(200, np.ascontiguousarray(pts[::k]).tobytes(),
                                  "application/octet-stream", cache)
            if gz and ext == ".bin":
                with open(viewcache.gz_copy(full), "rb") as fh:
                    data = fh.read()
                cache["Content-Encoding"] = "gzip"
                return self._send(200, data, "application/octet-stream", cache)
            with open(full, "rb") as fh:
                data = fh.read()
            return self._send(200, data, MIME.get(ext, "application/octet-stream"), cache)
        return self._send(404, {"error": "unknown endpoint"})

    def do_POST(self):
        path = self.path.split("?")[0]
        body = self._json_body()
        if path == "/settings":
            return self._send(200, scan_settings.update(body))
        if path == "/camera/sight":
            try:
                return self._send(200, camera_sight_solve(body))
            except (ValueError, KeyError, TypeError, IndexError) as e:
                return self._send(400, {"error": str(e)})
        if path == "/abort":
            ABORT.set()
            return self._send(200, {"aborting": get_state()["state"] == "busy"})
        if path == "/confirm":
            CONFIRM.set()
            return self._send(200, {})
        if path == "/storage/use":
            try:
                return self._send(200, storage.use_drive(str(body.get("mount", ""))))
            except (RuntimeError, OSError) as e:
                return self._send(400, {"error": str(e)})
        if path == "/storage/eject":
            if get_state()["state"] == "busy":
                return self._send(409, {"error": "busy with %s — wait for it to finish"
                                                 % get_state()["op"]})
            try:
                return self._send(200, storage.eject())
            except (RuntimeError, OSError) as e:
                return self._send(400, {"error": str(e)})
        if path in ("/storage/move", "/storage/delete"):
            op = path.rsplit("/", 1)[1]
            if op == "delete" and str(body.get("session", "")) not in storage.names():
                return self._send(404, {"error": "no such scan %r" % body.get("session")})
            ok, err = start_job(op, body)
            if ok:
                return self._send(202, {"started": op})
            return self._send(409, {"error": err})
        if path == "/scan" and body.get("dry_run"):
            try:
                s = scan_settings.load()
                bbox = body.get("bbox_in")
                if bbox is None:
                    last = get_state()["last_locate"]
                    if not (last and last.get("found")):
                        raise RuntimeError("no bbox for dry run — run locate first")
                    bbox = last["bbox_in"]
                p = orbit.plan(bbox, s)
                LAST_PLAN["plan"] = p
                return self._send(200, p)
            except Exception as e:
                return self._send(400, {"error": str(e)})
        if path == "/copy":
            # cut file for a copy of a scanned part (carve.py). Only writes a
            # file next to the scan: nothing is sent to the machine.
            import carve
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
            capdir = storage.find(session)
            if not session or not os.path.isfile(os.path.join(capdir, "points.npy")):
                return self._send(404, {"error": "no processed scan %r" % session})
            if not COPY_LOCK.acquire(blocking=False):
                return self._send(409, {"error": "already generating a cut file"})
            try:
                return self._send(200, carve.make_copy(capdir, body.get("params") or {}))
            except Exception as e:
                traceback.print_exc()
                return self._send(400, {"error": str(e)})
            finally:
                COPY_LOCK.release()
        if path == "/section":
            # cross-section vectors where a plane cuts the scan (section.py):
            # writes section.dxf beside the scan, returns the lines for the viewer
            import section
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
            capdir = storage.find(session)
            if not session or not os.path.isfile(os.path.join(capdir, "surface.bin")):
                return self._send(404, {"error": "no processed scan %r" % session})
            units = "in" if body.get("units") == "in" else "mm"
            try:
                info = section.make_section(capdir, body.get("plane") or {}, read_edits(capdir),
                                            units=units)
                info["file"] = "scans/%s/section.dxf" % session
                return self._send(200, info)
            except (ValueError, KeyError, TypeError, RuntimeError) as e:
                return self._send(400, {"error": str(e)})
            except Exception as e:
                traceback.print_exc()
                return self._send(500, {"error": str(e)})
        if path == "/retouch":
            # brush strokes on the scan's surface and photo (retouch.py):
            # {session, op: "stroke", stroke} | {session, op: "undo" | "clear"}
            import retouch
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
            capdir = storage.find(session)
            if not session or not os.path.isfile(os.path.join(capdir, "surface.bin")):
                return self._send(404, {"error": "no processed scan %r" % session})
            try:
                op = body.get("op")
                if op == "stroke":
                    return self._send(200, retouch.add_stroke(capdir, body.get("stroke") or {}))
                if op in ("undo", "clear"):
                    return self._send(200, retouch.undo(capdir, clear=op == "clear"))
                return self._send(400, {"error": "op must be stroke, undo or clear"})
            except ValueError as e:
                return self._send(400, {"error": str(e)})
            except Exception as e:
                traceback.print_exc()
                return self._send(500, {"error": str(e)})
        if path == "/cutcheck":
            # {session, path: [[x, y], ...], bit_dia, depth, units?: "in"|"mm",
            #  tolerance_mm?: {depth, width, position}}: measure the cut along
            # `path` in a processed scan and compare with the toolpath (cutcheck.py)
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
            capdir = storage.find(session)
            if not session or not os.path.isfile(os.path.join(capdir, "surface.bin")):
                return self._send(404, {"error": "no processed scan %r" % session})
            try:
                r = cutcheck.check_scan(capdir, body.get("path") or [], body.get("bit_dia") or 0,
                                        body.get("depth") or 0, body.get("units") or "in",
                                        tol=body.get("tolerance_mm"))
            except (ValueError, TypeError, IndexError) as e:
                return self._send(400, {"error": str(e)})
            return self._send(200, dict(r, session=session))
        if path == "/edit":
            # {session, below_mm?, rotate_deg?, pitch_deg?}: each key given is
            # set, or removed when null; keys not given are left as they are
            session = re.sub(r"[^A-Za-z0-9_.-]", "_", str(body.get("session", "")))
            capdir = storage.find(session)
            if not session or not os.path.isfile(os.path.join(capdir, "scan.json")):
                return self._send(404, {"error": "no processed scan %r" % session})
            edits = read_edits(capdir)
            for k in EDIT_KEYS:
                if k not in body:
                    continue
                if body[k] is None:
                    edits.pop(k, None)
                    continue
                try:
                    v = float(body[k])
                    if not np.isfinite(v):
                        raise ValueError
                except (TypeError, ValueError):
                    return self._send(400, {"error": "%s must be a number" % k})
                edits[k] = round(v, 3)
            for k in ("rotate_deg", "pitch_deg"):      # no turn at all is no edit
                if not edits.get(k):
                    edits.pop(k, None)
            f = os.path.join(capdir, "edits.json")
            if edits:
                with open(f, "w") as fh:
                    json.dump(dict(edits, saved=time.strftime("%Y-%m-%d %H:%M:%S")), fh)
            elif os.path.exists(f):
                os.remove(f)
            return self._send(200, {"session": session, "edits": edits})
        if path == "/calibrate/align":
            ok, err = start_job("laser_align", body)
            if ok:
                return self._send(202, {"started": "laser_align"})
            return self._send(409, {"error": err})
        if path in ("/calibrate/lens", "/calibrate/mount", "/calibrate/laser"):
            step = path.rsplit("/", 1)[1]
            cal = calibrate.status()
            if step != "lens" and not cal["camera"]:
                return self._send(409, {"error": "calibrate the camera lens first"})
            if step == "laser" and not cal["mount"]:
                return self._send(409, {"error": "calibrate the camera position first"})
            ok, err = start_job("cal_" + step, body)
            if ok:
                return self._send(202, {"started": "cal_" + step})
            return self._send(409, {"error": err})
        if path == "/sweep" and not SIDE_SCAN_READY and (
                body.get("mount") == "side" or str(body.get("axis", "")).lower() == "z"):
            return self._send(409, {"error": "scanning an object beside the machine (a sweep "
                                             "along Z) is not available yet"})
        if path == "/sweep/size":
            try:
                e = rotary_size(body) if body.get("mount") == "rotary" else \
                    space.estimate(body, scan_settings.load())
            except (KeyError, TypeError, ValueError) as err:
                return self._send(400, {"error": "no estimate: %s" % err})
            return self._send(200, dict(e or {"low": 0, "high": 0}, reserve=space.RESERVE,
                                        free=space.free_bytes()))
        if path == "/sweep":
            no = space.check(body, scan_settings.load())
            if no:
                return self._send(409, {"error": no})
        if path in ("/reference", "/locate", "/scan", "/sweep", "/process", "/fillgaps", "/darkpass",
                    "/texture", "/linecheck", "/focus"):
            ok, err = start_job(path[1:], body)
            if ok:
                return self._send(202, {"started": path[1:]})
            return self._send(409, {"error": err})
        return self._send(404, {"error": "unknown endpoint"})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=3150)
    args = ap.parse_args()
    os.makedirs(DATA_DIR, exist_ok=True)
    scan_settings.save(scan_settings.load())  # materialize defaults
    threading.Thread(target=storage.finish_deletes, daemon=True).start()
    # Camera servers stopped for a scan are started again once the scanner
    # has left the camera alone for a while (and at start, if a previous run
    # died before giving them back).
    camera_services.recover()

    def give_back_camera():
        with _cap_lock:
            if get_state()["state"] == "busy":
                return
            if _cap[0] is not None:
                try:
                    _cap[0].release()
                except Exception:
                    pass
                _cap[0] = None
            camera_services.restore()
    camera_services.start_watcher(lambda: get_state()["state"] != "busy", give_back_camera)
    # The default backlog of 5 is less than the connections a browser opens at
    # once when the app loads: the surplus were dropped and retried by the
    # browser 1, 3, 7, 15 s later (a status reply "taking" 15 s).
    ThreadingHTTPServer.request_queue_size = 64
    srv = ThreadingHTTPServer(("0.0.0.0", args.port), Handler)
    print("scand listening on :%d  (data in %s)" % (args.port, DATA_DIR))
    srv.serve_forever()


if __name__ == "__main__":
    main()
