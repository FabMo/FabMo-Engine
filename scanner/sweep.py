"""Straight-line laser sweep + triangulation into machine coordinates.

Capture (moves ONE axis in steps from the start pose, laser off/on pair at
every stop; laser always switched off and the head returned to the start
position at the end):
  python3 sweep.py capture <name> --axis y --start -0.5 --end 5.5 --step 0.1
    offsets are relative to the current position, inches
    -> captures/<name>/ off_NNN.jpg, on_NNN.jpg, manifest.json
       (same shot format as orbit.py / laser_plane.py manifests)

Triangulate:
  python3 sweep.py process captures/<name>
    -> points.npy (N x 4: x y z signal), points.bin (float32 x y z, for the
       viewer), cloud.ply, surface.bin (float32 height grid), heightmap.png,
       scan.json (stats + grid geometry). All mm, machine axes, Z levelled
       to the table.

scand.py drives the same code through run_capture() / process_dir().

Geometry. The laser sheet is a fixed plane in the camera frame (laser.json:
m . X = c). A stripe pixel's ray r gives X_cam = r * c / (m . r). The
camera moves rigidly with the gantry (pan/B fixed), so with R_mc the
machine->camera rotation (mount.json) a point in machine axes is

    P = R_mc^T X_cam + 25.4 * (pose - pose_0)          [mm]

i.e. relative to the camera centre at the first shot. Absolute machine
coordinates would need the camera-to-tool offset, which isn't calibrated;
heights are reported relative to the table (lowest large flat level).
"""

import argparse
import json
import os
import sys
import time

import cv2
import numpy as np

import stripe

HERE = os.path.dirname(os.path.abspath(__file__))
IN_TO_MM = 25.4
AXES = ("x", "y", "z")
SURFACE_CELL_MM = 1.0

# Detail of the processing of a continuous (or cross) scan, kept in the
# manifest ("detail") so a re-process stays as it was:
#   standard  a laser line every continuous_line_step_in (~1 mm); surface on a
#             1 mm grid, the highest point of each cell, gaps to 4 mm bridged
#   fine      a line every 0.01 in (0.25 mm) from the same frames; surface on
#             a 0.25 mm grid, the median of each cell, gaps to 0.75 mm bridged
# The cloud has a point every ~0.11 mm along the line either way; standard
# puts ~9 of them in a surface cell and keeps one, which is what loses holes
# and edges the cloud shows (circuit board scan, 2026-11-29). Fine costs ~4x
# the points and processing time and a 16x larger surface. Stop-and-go scans
# have their lines fixed by the step and are always standard.
DETAIL = {
    "standard": {"line_step_in": None, "cell_mm": SURFACE_CELL_MM, "agg": None,
                 "max_gap_mm": 4.0},
    # standard, and the frames between the lines are averaged into them
    # instead of being skipped: the wobble the surface's texture puts into
    # the line (0.2-0.3 mm of height on the plywood table, unrelated from
    # 0.25 mm of travel on) drops about 2.5-fold, for no more points or
    # memory. Every frame is decoded, so the time is that of best detail.
    "averaged": {"line_step_in": None, "cell_mm": SURFACE_CELL_MM, "agg": None,
                 "max_gap_mm": 4.0, "average": True, "enrich_averaged": True},
    "fine": {"line_step_in": 0.01, "cell_mm": 0.25, "agg": "median", "max_gap_mm": 0.75},
    # fine, and the frames between the lines are averaged into them instead
    # of being skipped (continuous.average_stripes): lower noise the slower
    # the sweep and the more repeat sweeps, for more processing time. The
    # surface (not the points) is also smoothed, edges kept (smooth_surface).
    # Circuit board at 0.2 in/s, table line-to-line noise: fine 0.135 mm,
    # averaged 0.085, averaged + smoothed surface 0.026 (2026-11-29).
    "best": {"line_step_in": 0.01, "cell_mm": 0.25, "agg": "median", "max_gap_mm": 0.75,
             "average": True, "smooth": True},
}


class Aborted(Exception):
    pass


# ---------------------------------------------------------------- capture
def run_capture(fabmo, grab, outdir, axis, start, end, step, laser_out,
                progress=None, abort=None, log=print):
    """Step `axis` from origin+start to origin+end (inches, relative to the
    current position), grabbing a laser off/on pair at each stop.

    grab()      -> BGR frame (must return a fresh frame)
    progress(done, total), abort: threading.Event-like (checked per stop)
    Always switches the laser off and returns the axis to its start
    position, also on abort/error; the manifest is written either way.
    Returns the manifest dict.
    """
    ax = axis.lower()
    if ax not in ("x", "y"):
        raise ValueError("axis must be x or y")
    if step <= 0 or end <= start:
        raise ValueError("need step > 0 and end > start")
    n = int(round((end - start) / step)) + 1
    if n > 2000:
        raise ValueError("%d stops is too many" % n)
    offs = start + step * np.arange(n)
    os.makedirs(outdir, exist_ok=True)

    origin = fabmo.pose()
    log("origin %s; %d stops along %s from %+.3f to %+.3f in; laser out%d"
        % (origin, n, ax, offs[0], offs[-1], laser_out))
    man = {"kind": "sweep", "units": "inches", "origin": origin, "axis": ax,
           "start": start, "end": end, "step": step, "laser_output": laser_out,
           "created": time.strftime("%Y-%m-%d %H:%M:%S"), "complete": False,
           "shots": []}
    t0 = time.time()
    try:
        fabmo.set_output(laser_out, 0)
        for i, o in enumerate(offs):
            if abort is not None and abort.is_set():
                raise Aborted()
            fabmo.goto(**{ax: origin[ax] + float(o)})
            time.sleep(0.3)
            pose = fabmo.pose()
            off = grab()
            fabmo.set_output(laser_out, 1)
            time.sleep(0.2)
            on = grab()
            fabmo.set_output(laser_out, 0)
            rec = {"pose": pose, "img_off": "off_%03d.jpg" % i, "img_on": "on_%03d.jpg" % i}
            cv2.imwrite(os.path.join(outdir, rec["img_off"]), off)
            cv2.imwrite(os.path.join(outdir, rec["img_on"]), on)
            man["shots"].append(rec)
            if progress:
                progress(i + 1, n)
            if i % 10 == 0 or i == n - 1:
                log("  [%d/%d] %s=%.4f  %.0fs" % (i + 1, n, ax, pose[ax], time.time() - t0))
        man["complete"] = True
    finally:
        try:
            fabmo.set_output(laser_out, 0)
        finally:
            try:
                fabmo.goto(**{ax: origin[ax]})
            finally:
                man["duration_s"] = round(time.time() - t0, 1)
                with open(os.path.join(outdir, "manifest.json"), "w") as fh:
                    json.dump(man, fh, indent=2)
    log("wrote %s/manifest.json (%d shots); laser off, %s back to %.4f"
        % (outdir, len(man["shots"]), ax, origin[ax]))
    return man


class Live:
    """Triangulates shots on a worker thread as they arrive (and writes
    their images), so a viewer can show the scan building up.

    Heights are provisional: relative to z_ref, the median height of the
    first shots' points (normally the bare table in front of the part).
    The final process_dir() re-levels to a fitted table plane.
    """

    def __init__(self, outdir, total, signal=None, pan=None, colour="red"):
        import queue
        import threading
        self.pan = pan           # pan.Pan for multi-heading scans (else reference heading)
        self.pose0 = None
        self.outdir = outdir
        self.total = total
        self.signal = signal or stripe.default_signal(colour)
        self.cal = dict(load_cal(), colour=colour)
        self.q = queue.Queue()
        self.lock = threading.Lock()
        self.shots = []          # per-shot float32 (N, 3), provisional heights
        self.raw = {}            # img_off name -> (N, 4) triangulated, for process_dir
        self.z_ref = None
        self._raw = []           # raw z of early shots, for z_ref
        self.p0 = None
        self.errors = 0
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def add(self, idx, pose, off, on, rec, on2=None):
        self.q.put((idx, pose, off, on, rec, on2))

    def _run(self):
        while True:
            item = self.q.get()
            if item is None:
                return
            idx, pose, off, on, rec, on2 = item
            hd = dict(on2=on2, ratio2=rec.get("exposure_ratio2"))
            try:
                cv2.imwrite(os.path.join(self.outdir, rec["img_off"]), off)
                cv2.imwrite(os.path.join(self.outdir, rec["img_on"]), on)
                if on2 is not None:
                    cv2.imwrite(os.path.join(self.outdir, rec["img_on2"]), on2)
                if self.p0 is None:
                    self.p0 = np.array([pose[a] for a in AXES])
                    self.pose0 = dict(pose)
                if self.pan is not None:
                    R, dp = self.pan.shot_transform(pose, self.pose0)
                    P4 = triangulate_shot(off, on, self.cal, dp, self.signal, R_cm=R, **hd)
                else:
                    dp = (np.array([pose[a] for a in AXES]) - self.p0) * IN_TO_MM
                    P4 = triangulate_shot(off, on, self.cal, dp, self.signal, **hd)
                self.raw[rec["img_off"]] = (tuple(self.p0), P4)
                P = P4[:, :3]
                if self.z_ref is None:
                    if len(P):
                        self._raw.append(P[:, 2])
                    if len(self._raw) >= 3 or idx >= 5:
                        allz = np.concatenate(self._raw) if self._raw else np.zeros(1)
                        self.z_ref = float(np.median(allz))
                        with self.lock:        # re-reference what's already in
                            for s in self.shots:
                                s[:, 2] -= self.z_ref
                if self.z_ref is not None:
                    P = P.copy()
                    P[:, 2] -= self.z_ref
                with self.lock:
                    self.shots.append(P.astype(np.float32))
            except Exception:
                self.errors += 1
                with self.lock:
                    self.shots.append(np.zeros((0, 3), np.float32))

    def finish(self, timeout=None):
        """Wait for the queue to drain — the worker also WRITES the shot
        images, so process_dir must not start before this returns."""
        self.q.put(None)
        self.thread.join(timeout=timeout)

    def snapshot(self, from_shot=0):
        """(points float32 (N,3) for shots >= from_shot, shots_done)."""
        with self.lock:
            done = len(self.shots)
            if self.z_ref is None:          # don't hand out unreferenced heights yet
                return np.zeros((0, 3), np.float32), 0
            parts = self.shots[from_shot:done]
        P = np.vstack(parts) if parts else np.zeros((0, 3), np.float32)
        return P, done

    def info(self):
        with self.lock:
            done = len(self.shots) if self.z_ref is not None else 0
            n = sum(len(s) for s in self.shots[:done])
        return {"shots_done": done, "total": self.total, "n_points": n}


def plan_stops(origin, axis, start, end, step, rows=1, row_spacing=0.0, row_start=0.0):
    """Stops for a (multi-row) sweep, machine inches, absolute.

    Each row steps `axis` from origin+start to origin+end; rows are offset
    along the OTHER axis (along the laser line) by row_start + k*row_spacing
    from the origin. Every row runs in the same direction (consistent
    approach — no backlash difference between rows).
    -> list of {"x", "y", "row"}
    """
    ax = axis.lower()
    if ax not in ("x", "y"):
        raise ValueError("axis must be x or y")
    if step <= 0 or end <= start:
        raise ValueError("need step > 0 and end > start")
    rows = int(rows)
    if rows < 1 or rows > 20:
        raise ValueError("rows must be 1..20")
    if rows > 1 and row_spacing <= 0:
        raise ValueError("row spacing must be > 0 for more than one row")
    other = "x" if ax == "y" else "y"
    n = int(round((end - start) / step)) + 1
    stops = []
    for r in range(rows):
        o = round(origin[other] + row_start + r * row_spacing, 4)
        for i in range(n):
            stops.append({ax: round(origin[ax] + start + step * i, 4), other: o, "row": r})
    if len(stops) > 3000:
        raise ValueError("%d stops is too many" % len(stops))
    return stops


def plan_headings(origin, headings, length, step, pan_model, table_below_cam_mm,
                  b_limit=95.0, ref_heading=0.0):
    """Stops for a multi-heading scan, machine inches/deg, absolute.

    Every heading's sweep walks the laser line across the SAME target: the
    point where the line meets the table at the start pose, with the head
    at ref_heading (0 on a motorised B axis; on a hand-indexed head, the
    detent it is in when the scan starts). At heading B the head moves
    along the line's normal d(B), from -length/2 to +length/2 (inches)
    about the position that puts the line on the target. Headings run in
    increasing B (each reached moving +B), except that ref_heading, if it
    is one of them, comes first (hand-indexed: no turn before the scan).
    -> list of {"x", "y", "b", "row": heading index}
    """
    with open(os.path.join(HERE, "laser.json")) as fh:
        las = json.load(fh)
    m, c = las["plane_normal_cam"], float(las["plane_offset_mm"])
    hs = sorted(set(float(h) for h in headings))
    hs.sort(key=lambda h: abs(h - ref_heading) > 0.01)      # stable: ref first
    if not hs or any(abs(h) > b_limit for h in hs):
        raise ValueError("headings must be within +-%.0f deg" % b_limit)
    if step <= 0 or length <= 0:
        raise ValueError("need positive length and step")
    n = int(round(length / step)) + 1
    target = pan_model.line_centre(ref_heading, m, c, table_below_cam_mm)   # mm, gantry-relative
    stops = []
    for k, b in enumerate(hs):
        d = pan_model.sweep_dir(b, m)
        base = (target - pan_model.line_centre(b, m, c, table_below_cam_mm)) / IN_TO_MM
        for i in range(n):
            s_ = -length / 2.0 + step * i
            stops.append({"x": round(origin["x"] + base[0] + s_ * d[0], 4),
                          "y": round(origin["y"] + base[1] + s_ * d[1], 4),
                          "b": b, "row": k})
    if len(stops) > 3000:
        raise ValueError("%d stops is too many" % len(stops))
    return stops


def run_capture_job(fabmo, cap, outdir, axis, start, end, step, laser_out,
                    progress=None, abort=None, log=print, live=None,
                    dwell_off=0.8, dwell_on=0.6, on_live=None,
                    rows=1, row_spacing=0.0, row_start=0.0, targets=None,
                    extra_manifest=None, pan_model=None, colour=None,
                    manual_pan=None, head_heading=0.0):
    """Like run_capture(), but the whole sweep runs as ONE gcode program
    (moves, dwells, laser on/off), so the machine stays 'running' for the
    whole scan — the dashboard's job bar stays up and its Stop/Pause work
    on the scan. Frames are taken inside the dwells: the daemon follows
    the program through the status report (position + laser output, 100 ms
    report interval) and checks after each grab that the machine was still
    in the same window.

    rows / row_spacing / row_start: several parallel sweeps offset along the
    other axis (inches) — see plan_stops(); all rows run in the same job and
    land in one manifest (poses carry X and Y, so they merge directly).
    cap: an open cv2.VideoCapture (drained by camera.LatestFrame here).
    On error/abort/Stop the job is stopped and the laser switched off; the
    head is NOT moved back (it stays where it stopped).
    on_live(live): called once with the Live object (for the daemon).

    colour: laser colour for the live preview and the manifest (default:
    the laser_color setting).

    manual_pan: set on a hand-indexed head (no B motor). A callable
    manual_pan(heading_deg) that returns once the operator has turned the
    head to that detent (raise Aborted to give up). The program is then
    split at every change of heading: the machine goes idle with the laser
    off, manual_pan() is awaited, and the next piece starts. B is neither
    commanded nor checked; shots record the detent as pose["b"].
    head_heading: the detent the head is in at the start.
    """
    import camera

    ax = axis.lower()
    s0 = fabmo.status()
    if s0["state"] != "idle":
        raise RuntimeError("machine is %s (must be idle)" % s0["state"])
    origin = fabmo.pose()
    if targets is None:
        targets = plan_stops(origin, ax, start, end, step, rows, row_spacing, row_start)
    elif callable(targets):
        targets = targets(origin)
    n = len(targets)
    fabmo.check_envelope([(t["x"], t["y"]) for t in targets])
    os.makedirs(outdir, exist_ok=True)
    out = "out%d" % laser_out
    if colour is None:
        colour = laser_colour()
    manual = manual_pan is not None
    # second, short exposure inside each laser-on window (see scan_settings)
    import scan_settings
    _st = scan_settings.load()
    exp1 = int(_st.get("camera_exposure_scan") or 0)
    exp2 = int(_st.get("camera_exposure_scan2") or 0)
    cam_dev = camera.find_device()
    hdr = bool(exp1 and 0 < exp2 < exp1 and cam_dev)
    if hdr:
        dwell_on += 0.6       # switch + ~0.3 s for the new exposure to show
        dwell_off += 0.2      # ... and for the long one to be back
    head = [0, ["G90", "M100 ({%s:0})" % out], None]
    segs = [head]        # [first stop, program lines, detent to turn to by hand first]
    lines = head[1]
    cur_b = float(head_heading) if manual else (origin.get("b") or 0.0)
    import pan as panmod
    for k, t in enumerate(targets):
        if "b" in t and abs(t["b"] - cur_b) > 0.01:
            if manual:
                if k == 0:
                    head[2] = t["b"]
                else:                    # machine idles here while the head is turned
                    lines.append("M100 ({%s:0})" % out)
                    lines = ["G90", "M100 ({%s:0})" % out]
                    segs.append([k, lines, t["b"]])
                lines.append("G0 X%.4f Y%.4f" % (t["x"], t["y"]))
            else:
                # new heading: final approach in +B (same as the calibration)
                for bb in panmod.approach_moves(cur_b, t["b"], fabmo.B_LIMIT)[:-1]:
                    lines.append("G0 B%.4f" % bb)
                lines.append("G0 X%.4f Y%.4f B%.4f" % (t["x"], t["y"], t["b"]))
            cur_b = t["b"]
        else:
            lines.append("G0 X%.4f Y%.4f" % (t["x"], t["y"]))
        lines += ["G4 P%.2f" % dwell_off,
                  "M100 ({%s:1})" % out, "G4 P%.2f" % dwell_on, "M100 ({%s:0})" % out]
    if any("b" in t for t in targets) and not manual:
        b_home = 0.0 if abs(origin.get("b") or 0) < 1 else origin["b"]
        for bb in panmod.approach_moves(cur_b, b_home, fabmo.B_LIMIT)[:-1]:
            lines.append("G0 B%.4f" % bb)
        lines.append("G0 X%.4f Y%.4f B%.4f" % (origin["x"], origin["y"], b_home))
    else:
        lines.append("G0 X%.4f Y%.4f" % (origin["x"], origin["y"]))
    lines.append("M100 ({%s:0})" % out)

    log("origin %s; %d stops (%d row%s) along %s from %+.3f to %+.3f in; %s laser out%d; "
        "%d job%s (%d lines)%s" % (origin, n, rows, "" if rows == 1 else "s", ax, start,
                                   end, colour, laser_out, len(segs),
                                   "" if len(segs) == 1 else "s",
                                   sum(len(sg[1]) for sg in segs),
                                   "; head turned by hand" if manual else ""))
    man = {"kind": "sweep", "mode": "job", "units": "inches", "origin": origin,
           "axis": ax, "start": start, "end": end, "step": step,
           "rows": rows, "row_spacing": row_spacing, "row_start": row_start,
           "laser_output": laser_out, "laser_color": colour,
           "dwell_off": dwell_off, "dwell_on": dwell_on,
           "exposure": exp1, "exposure2": exp2 if hdr else 0,
           "created": time.strftime("%Y-%m-%d %H:%M:%S"), "complete": False,
           "shots": []}
    if manual:
        man["manual_pan"] = True
    if extra_manifest:
        man.update(extra_manifest)
    if live is None:
        live = Live(outdir, n, pan=pan_model, colour=colour)
    if on_live:
        on_live(live)

    TOL = 0.003
    t0 = time.time()
    t_job = [t0]             # start of the program piece now running
    started = False
    stopped_by = None

    def at(s, t):
        return (abs(s["posx"] - t["x"]) <= TOL and abs(s["posy"] - t["y"]) <= TOL and
                (manual or "b" not in t or abs((s.get("posb") or 0) - t["b"]) <= 0.15))

    def where(s):
        return "X%.4f Y%.4f B%.2f" % (s["posx"], s["posy"], s.get("posb") or 0)

    def wait_for(cond, what, timeout):
        """Poll status until cond(s); raise if the job ends or abort."""
        deadline = time.time() + timeout
        while True:
            s = fabmo.status()
            if cond(s):
                return s
            if s["state"] in ("idle", "stopped", "dead") and time.time() - t_job[0] > 1.0:
                raise _JobEnded(s["state"])
            if abort is not None and abort.is_set():
                raise Aborted()
            if s["state"] == "paused":               # paused from the dashboard:
                deadline = time.time() + timeout      # don't time out meanwhile
            if time.time() > deadline:
                raise RuntimeError("timed out waiting for %s" % what)
            time.sleep(0.03)

    try:
        with camera.LatestFrame(cap) as lf:
            missed = []

            def miss(k, window, why):
                missed.append({"stop": k, "window": window, "why": why})
                log("  stop %d: missed (%s: %s) — skipped" % (k, window, why))
                if len(missed) > max(2, n // 10):
                    raise RuntimeError("missed %d frame windows — timing too tight "
                                       "(see scand log)" % len(missed))

            # A single slow /status reply (~1 s) can hide a whole 0.6 s laser
            # window; the machine keeps going regardless. So never wait for a
            # stop the machine has already passed: look a few stops ahead,
            # resync to where it actually is, and record the skipped ones
            # (2026-11-08: waiting for a passed stop aborted a sweep).
            LOOK = 10
            i, i_first, i_end, seg_k = 0, 0, 0, -1
            while i < n:
                if i >= i_end:
                    # next piece of the program (the only one, unless the head
                    # is turned by hand between headings)
                    if seg_k >= 0:
                        fabmo.wait_idle(timeout=60.0)
                    seg_k += 1
                    i_first, seg_lines, turn_to = segs[seg_k]
                    i = i_first
                    i_end = segs[seg_k + 1][0] if seg_k + 1 < len(segs) else n
                    if turn_to is not None:
                        log("  waiting for the head to be turned to %+g deg" % turn_to)
                        manual_pan(turn_to)
                        st = fabmo.status()["state"]
                        if st != "idle":
                            raise RuntimeError("machine is %s after the head was turned "
                                               "(must be idle)" % st)
                    fabmo.start_gcode("\n".join(seg_lines) + "\n")
                    started = True
                    t_job[0] = time.time()
                # the first stop is waited for exactly: before the job moves,
                # the head sits at its start position, which can coincide with
                # a later stop (start -0.5 in: stop 5 = the start position)
                ahead = (range(i, min(i_end, i + LOOK)) if i > i_first
                         else range(i_first, i_first + 1))
                ta = time.time()
                s = wait_for(lambda s: s.get(out) == 0 and any(at(s, targets[j]) for j in ahead),
                             "stop %d (X%.4f Y%.4f)" % (i, targets[i]["x"], targets[i]["y"]), 30.0)
                j = next(j for j in ahead if at(s, targets[j]))
                for k in range(i, j):
                    miss(k, "passed", "machine already at stop %d" % j)
                i = j
                t = targets[i]
                # --- laser-off window at stop i
                tb = time.time()
                time.sleep(0.4 if hdr else 0.2)     # settle + camera latency
                off = lf.read()
                tc = time.time()
                s = fabmo.status()
                td = time.time()
                if not (at(s, t) and s.get(out) == 0):
                    miss(i, "off", "%s out %s; verify %.2fs after detect"
                         % (where(s), s.get(out), td - tb))
                    i += 1
                    continue
                pose = {"x": s["posx"], "y": s["posy"], "z": s["posz"],
                        "a": s.get("posa"),
                        "b": t.get("b", float(head_heading)) if manual else s.get("posb")}
                # --- laser-on window: wait for it, or for the head to leave
                try:
                    s = wait_for(lambda s: (at(s, t) and s.get(out) == 1) or not at(s, t),
                                 "laser on at stop %d" % i, 5.0)
                except RuntimeError as e:
                    miss(i, "on-wait", str(e))
                    i += 1
                    continue
                if not (at(s, t) and s.get(out) == 1):
                    miss(i, "on-wait", "head left the stop before laser-on was seen (%s)"
                         % where(s))
                    i += 1
                    continue
                te = time.time()
                time.sleep(0.15)
                on = lf.read()
                on2 = None
                if hdr:
                    camera.write_exposure(cam_dev, exp2)
                    time.sleep(0.4)
                    on2 = lf.read()
                    camera.write_exposure(cam_dev, exp1)
                s = fabmo.status()
                tf = time.time()
                if not (at(s, t) and s.get(out) == 1):
                    miss(i, "on", "%s out %s; verify %.2fs after detect"
                         % (where(s), s.get(out), tf - te))
                    i += 1
                    continue
                rec = {"pose": pose, "row": t["row"],
                       "img_off": "off_%03d.jpg" % i, "img_on": "on_%03d.jpg" % i,
                       "timing": {"off_detect_to_verify": round(td - tb, 3),
                                  "off_grab": round(tc - tb, 3),
                                  "on_detect_to_verify": round(tf - te, 3),
                                  "stop_cycle": round(tf - ta, 3)}}
                if on2 is not None:
                    rec["img_on2"] = "on2_%03d.jpg" % i
                    rec["exposure_ratio2"] = round(exp2 / float(exp1), 4)
                man["shots"].append(rec)
                live.add(i, pose, off, on, rec, on2)
                if progress:
                    progress(i + 1, n)
                if i % 10 == 0 or i == n - 1:
                    log("  [%d/%d] row %d X%.4f Y%.4f B%.2f  %.0fs" % (
                        i + 1, n, t["row"], pose["x"], pose["y"], pose.get("b") or 0,
                        time.time() - t0))
                i += 1
            fabmo.wait_idle(timeout=60.0)             # program returns to origin
            man["complete"] = True
            man["missed"] = missed
    except _JobEnded as e:
        stopped_by = "machine went %s (stopped from the dashboard?)" % e.state
        log("sweep: " + stopped_by)
        raise Aborted()
    finally:
        try:
            if started and not man["complete"]:
                # A /quit during a running gcode job can leave the engine
                # reporting 'running' after motion has ended (seen 2026-11-08,
                # quit sent during a G4 dwell); a second quit clears it —
                # the same as pressing Stop again in the dashboard.
                for attempt in range(3):
                    if fabmo.status()["state"] == "idle":
                        break
                    fabmo.quit()
                    try:
                        fabmo.wait_idle(timeout=5.0)
                        break
                    except RuntimeError:
                        log("sweep: engine still not idle after stop #%d" % (attempt + 1))
                fabmo.wait_idle(timeout=10.0)
        finally:
            try:
                fabmo.set_output(laser_out, 0)
            finally:
                if hdr:
                    camera.write_exposure(cam_dev, exp1)
                live.finish()
                man["duration_s"] = round(time.time() - t0, 1)
                if stopped_by:
                    man["stopped"] = stopped_by
                with open(os.path.join(outdir, "manifest.json"), "w") as fh:
                    json.dump(man, fh, indent=2)
    log("wrote %s/manifest.json (%d shots, %.0f s)"
        % (outdir, len(man["shots"]), man["duration_s"]))
    return man


class _JobEnded(Exception):
    def __init__(self, state):
        Exception.__init__(self, state)
        self.state = state


def capture(args):
    import camera
    import fabmo_client as fabmo
    import scan_settings

    camera.EXPOSURE_KIND[0] = "scan"
    cap = camera.open_camera()
    time.sleep(1.0)
    outdir = os.path.join("captures", args.name)
    laser = int(scan_settings.load()["laser_output"])
    log = lambda s: print(s, flush=True)
    if args.mode == "job":
        run_capture_job(fabmo, cap, outdir, args.axis, args.start, args.end,
                        args.step, laser, log=log)
    else:
        run_capture(fabmo, lambda: camera.grab(cap, flush=8), outdir, args.axis,
                    args.start, args.end, args.step, laser, log=log)


# ------------------------------------------------------------ triangulate
# The mounting position the calibration is being loaded for. None: the head
# over the table (mount.json). A dict {"view_axis", "view_sign",
# "camera_above"}: the head on its side - set by _process_dir for the length
# of a side scan's processing (the triangulation workers are forked from it,
# so they load the same).
SIDE = [None]


def side_mount_rotation(m_cam, view_axis="x", view_sign=-1.0, camera_above=True):
    """Machine -> camera rotation of the head fitted on its side, ASSUMED from
    how the mount is made rather than measured: the laser sheet is level
    (parallel to the machine's XY plane) and the camera faces squarely along
    view_sign * view_axis. The lens and laser calibrations do not change
    with the mounting position, and the laser calibration (the sheet's normal
    m_cam in the camera's frame, pointing from the camera toward the sheet)
    already holds how the camera is tilted to the sheet; the two assumptions
    fix the rest.

    camera_above: the camera sits above the laser, looking down on the
    subject (sheet below the camera) - the laser calibration cannot tell.

    What an error in the assumption does (per degree): the model is skewed,
    not turned - features shift by ~1.7% of their depth (pitch), and rows of
    a multi-row scan step by ~1.7% of the row spacing at their seams, in
    depth (yaw; taken out by row_tilt) or in height (roll). mount_side.json,
    if a measured one exists, is used instead (load_cal)."""
    m = np.asarray(m_cam, float)
    m = m / np.linalg.norm(m)
    o = np.array([0.0, 0.0, 1.0])                        # optical axis, camera frame
    perp = o - (o @ m) * m
    if np.linalg.norm(perp) < 0.05:
        raise RuntimeError("the laser calibration has the camera looking along the laser "
                           "sheet's normal: no viewing direction to go by")
    a = np.stack([m, perp / np.linalg.norm(perp)], 1)
    a = np.c_[a, np.cross(a[:, 0], a[:, 1])]            # camera-frame basis, as columns
    n = np.array([0.0, 0.0, -1.0 if camera_above else 1.0])     # camera -> sheet, machine frame
    v = np.zeros(3)
    v[AXES.index(view_axis)] = 1.0 if view_sign > 0 else -1.0
    b = np.stack([n, v], 1)
    b = np.c_[b, np.cross(b[:, 0], b[:, 1])]            # the same directions in the machine frame
    return (b @ a.T).T                                   # (camera -> machine)^T


def load_cal():
    def rd(name):
        with open(os.path.join(HERE, name)) as fh:
            return json.load(fh)
    cam, las = rd("camera.json"), rd("laser.json")
    m, c = np.array(las["plane_normal_cam"]), float(las["plane_offset_mm"])
    side = SIDE[0]
    if side is None:
        R_mc = np.array(rd("mount.json")["R_machine_to_camera"])
    elif os.path.exists(os.path.join(HERE, "mount_side.json")):
        R_mc = np.array(rd("mount_side.json")["R_machine_to_camera"])   # measured on its side
    else:
        R_mc = side_mount_rotation(m if c >= 0 else -m, side.get("view_axis", "x"),
                                   side.get("view_sign", -1.0), side.get("camera_above", True))
    cal = {"K": np.array(cam["camera_matrix"]), "D": np.array(cam["dist_coeffs"]),
           "R_mc": R_mc, "m": m, "c": c}
    # (line_corr.json was measured on the table: not applied to a side scan)
    if side is None and USE_LINE_CORR[0] and os.path.exists(os.path.join(HERE, "line_corr.json")):
        lc = rd("line_corr.json")
        cal["corr"] = (np.array(lc["u_mm"], float), np.array(lc["dz_mm"], float))
    return cal


# line_corr.json (table_corr.py): height error along the laser line, measured
# on the bare table — a tilt of about 1 deg plus a bow that the flat-sheet
# model in laser.json leaves behind. Single sweeps hide the tilt by levelling
# to the table; side-by-side rows showed it as ~1 mm steps at the seams
# (2026-11-29). table_corr.py turns this off to measure the raw error.
USE_LINE_CORR = [True]
USE_SELFCAL = [True]        # row_selfcal_* on multi-row scans (off: no row correction)
USE_SEEN_THROUGH = [True]   # drop_seen_through (reflection check) on / off


LINE_END_MARGIN_MM = 2.0


def line_keep(Pc, cal):
    """Which of the points Pc (as for line_correct) lie on the part of the
    laser line the height correction was measured for. Beyond its ends the
    correction is only its last value, while the error goes on growing: the
    table read 0.7 mm high over the last 15 mm at the X- end (2026-12-09).
    -> boolean mask, or None (no correction: nothing to go by)"""
    corr = cal.get("corr")
    if corr is None or not len(Pc):
        return None
    return (Pc[:, 0] >= corr[0][0] + LINE_END_MARGIN_MM) & (Pc[:, 0] <= corr[0][-1] - LINE_END_MARGIN_MM)


def line_correct(Pc, cal):
    """Pc: (N, 3) points in machine axes relative to the camera (reference
    heading). Subtracts the calibrated height error at each point's position
    along the laser line (machine X), in place."""
    corr = cal.get("corr")
    if corr is not None and len(Pc):
        Pc[:, 2] -= np.interp(Pc[:, 0], corr[0], corr[1])
    return Pc


def laser_colour():
    """The laser_color setting ("red" / "blue")."""
    import scan_settings
    return scan_settings.load()["laser_color"]


def _stripe_points(off, on, signal, colour):
    pts = stripe.extract(off, on, orientation="horizontal", signal=signal,
                         min_signal=6.0, snr=3.5, colour=colour)
    pts = stripe.clean(pts, orientation="horizontal")
    # colour test rejects auto-exposure clutter, so the brightness cut can be
    # low enough to keep dim line on dark parts (black plastic)
    pts = stripe.drop_off_colour_runs(pts, off, on, orientation="horizontal", colour=colour)
    # scattered light on white parts, before the run test so that what it
    # leaves behind in short pieces goes too
    pts = stripe.drop_glow(pts, off, on, orientation="horizontal", colour=colour)
    return stripe.drop_weak_runs(pts, orientation="horizontal", rel_signal=0.1,
                                 ref_cap=150.0)


def triangulate_shot(off, on, cal, dpose_mm, signal=None, R_cm=None, colour=None,
                     on2=None, ratio2=None):
    """-> (N, 4) [x, y, z, signal], mm, machine axes.
    colour: laser colour (default cal["colour"], else red).
    on2, ratio2: second laser-on frame at a shorter exposure and its exposure
    ratio to the main one (< 1); used where the main frame's line is clipped
    (stripe.merge_exposures). Its laser-off reference is the main off frame
    scaled by the ratio.
    R_cm: camera -> machine rotation of this shot (default: the reference
    heading's, mount.json); dpose_mm is then the full offset (pan.Pan
    .shot_transform gives both for a turned head)."""
    # low detection thresholds: the colour + run filters below remove what
    # they let through, and dim line on glossy black plastic needs them
    # (min 12 / snr 5 lost the far side of a black block's top, 2026-11-08)
    colour = colour or cal.get("colour") or "red"
    signal = signal or stripe.default_signal(colour)
    pts = _stripe_points(off, on, signal, colour)
    if on2 is not None:
        off2 = cv2.convertScaleAbs(off, alpha=float(ratio2 or 0.0))
        pts2 = _stripe_points(off2, on2, signal, colour)
        if len(pts2):
            pts2 = pts2.copy()
            pts2[:, 2] /= max(float(ratio2 or 1.0), 1e-3)     # comparable signal scale
        pts, _n = stripe.merge_exposures(pts, pts2, on, colour)
    if len(pts) == 0:
        return np.zeros((0, 4))
    u = cv2.undistortPoints(pts[:, [1, 0]].reshape(-1, 1, 2).astype(np.float64),
                            cal["K"], cal["D"]).reshape(-1, 2)
    r = np.c_[u, np.ones(len(u))]                       # camera rays
    X = r * (cal["c"] / (r @ cal["m"]))[:, None]        # on the laser sheet, camera frame
    if R_cm is None:
        Pc = X @ cal["R_mc"]
        k = line_keep(Pc, cal)
        if k is not None:
            Pc, pts = Pc[k], pts[k]
        P = line_correct(Pc, cal) + dpose_mm                # R_mc^T X, machine axes, mm
    else:
        P = X @ R_cm.T + dpose_mm
    return np.c_[P, pts[:, 2]]


THIN_ABOVE_MM = 1.5        # height_grid: a cell's top points count over its median from here
RESCUE_CELL_MM = 0.5
RESCUE_ABOVE_MM = 1.5


def rescue_from_neighbours(P, keep, cell=RESCUE_CELL_MM, above=RESCUE_ABOVE_MM):
    """Points of an overlap that the nearest-row rule drops (keep False) but
    that add something: there is no kept point in their cell or the eight
    around it, or they are more than `above` mm higher than the highest kept
    point there. -> boolean mask over P"""
    lo = np.floor(P[:, :2].min(0) / cell)
    ij = (np.floor(P[:, :2] / cell) - lo).astype(np.int64)
    W, H = int(ij[:, 0].max()) + 1, int(ij[:, 1].max()) + 1
    top = np.full((H, W), -np.inf, np.float32)
    np.maximum.at(top, (ij[keep, 1], ij[keep, 0]), P[keep, 2])
    pad = np.pad(top, 1, constant_values=-np.inf)
    nb = np.full_like(top, -np.inf)
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            np.maximum(nb, pad[dy:dy + H, dx:dx + W], out=nb)
    ref = nb[ij[:, 1], ij[:, 0]]                    # highest kept point around each point
    return (~keep) & (P[:, 2] > ref + above)        # -inf where nothing is kept: always true


SEEN_TOL_MM = 2.0          # drop_seen_through: a sight line must pass this far under a point
SEEN_MIN_HITS = 4          # ... from this many places behind it


def camera_centres(shots, p0):
    """Camera centre of each shot, in the frame the points are in (mm,
    relative to the first shot) — where every sight line of that shot starts."""
    C = (np.array([[s["pose"][a] for a in AXES] for s in shots], float) - p0) * IN_TO_MM
    for k, s in enumerate(shots):
        b = float(s["pose"].get("b") or 0.0)
        if abs(b) > 0.01:
            C[k] += head_turn(b)[1]
    return C


def drop_seen_through(P, C, step_mm, tol=SEEN_TOL_MM, min_hits=SEEN_MIN_HITS, log=print):
    """Keep-mask: False for points that cannot be solid, because the camera
    saw the surface BEHIND them through the place they claim to be.

    A glint or a mirror image of the laser line (glossy relay cases, 2026-11-29:
    two resistors in front of them came out 36 mm tall) is brighter than the
    real line in its columns, gets picked, and triangulates to a point
    floating in the air. Nothing in one frame gives it away, but the scan as
    a whole does: every measured point proves the straight line from its
    camera to it was empty. So for the highest point Q of each cell, walk
    away from the camera along Q's own line of sight: a surface point found
    d behind it was seen along a line that passes Q's place at a known
    height. If that is well under Q (tol), from several places (min_hits),
    Q is not there. A real tall thing never fails this — what is behind it
    is in its shadow and was not measured at all.

    Guard: the cell behind counts only if its 8 neighbours were measured
    too and are as low (a thin pin has measured board right beside its
    shadow). C: camera centre of each point's shot (camera_centres()[sid])."""
    xyz = P[:, :3]
    ok = np.isfinite(C).all(1)
    if ok.sum() < 100:
        return np.ones(len(P), bool)
    cell = max(0.25, 1.5 * step_mm)
    lo = xyz[:, :2].min(0) - cell
    ij = np.floor((xyz[:, :2] - lo) / cell).astype(np.int64)
    nx, ny = (ij.max(0) + 2).tolist()
    flat = ij[:, 0] * ny + ij[:, 1]
    order = np.argsort(xyz[:, 2], kind="stable")
    top = np.full(nx * ny, -1, np.int64)
    top[flat[order]] = order                           # highest point of each cell
    cells = np.flatnonzero(top >= 0)
    H = np.full(nx * ny, np.inf, np.float32)
    H[cells] = xyz[top[cells], 2]
    Hg = cv2.dilate(H.reshape(nx, ny), np.ones((3, 3), np.uint8)).ravel().astype(np.float64)
    Hg[~np.isfinite(Hg)] = np.nan                      # a neighbour not measured: no evidence
    q = top[cells]
    D = C[q] - xyz[q]
    L = np.hypot(D[:, 0], D[:, 1])
    g = np.isfinite(L) & (L > 1.0)
    cells, q, D, L = cells[g], q[g], D[g], L[g]
    Q = xyz[q]
    away = -D[:, :2] / L[:, None]                      # level direction, from the camera
    Cz = Q[:, 2] + D[:, 2]
    zfloor = np.nanpercentile(Hg, 0.5) if np.isfinite(Hg).any() else Q[:, 2].min()
    # how far behind Q a sight line passing tol under it can end
    reach = (Q[:, 2] - tol - zfloor) * L / np.maximum(Cz - zfloor, 1.0)
    hits = np.zeros(len(Q), np.int32)
    ceil = np.full(len(Q), np.inf)
    act = np.flatnonzero(reach > cell)
    k = 1
    while len(act):
        d = k * cell
        act = act[reach[act] >= d]
        if not len(act):
            break
        b = Q[act, :2] + away[act] * d
        i = np.floor((b[:, 0] - lo[0]) / cell).astype(np.int64)
        j = np.floor((b[:, 1] - lo[1]) / cell).astype(np.int64)
        ins = (i >= 0) & (i < nx) & (j >= 0) & (j < ny)
        zb = np.full(len(act), np.nan)
        zb[ins] = Hg[i[ins] * ny + j[ins]]
        zray = zb + (Cz[act] - zb) * d / (L[act] + d)  # that sight line's height where Q stands
        with np.errstate(invalid="ignore"):
            bad = zray < Q[act, 2] - tol
        hits[act[bad]] += 1
        ceil[act[bad]] = np.minimum(ceil[act[bad]], zray[bad])
        k += 1
    flagged = hits >= min_hits
    cut = np.full(nx * ny, np.inf)
    cut[cells[flagged]] = ceil[flagged] + tol
    return ~(xyz[:, 2] > cut[flat])


def row_tilt(P, prow, other, centres, cell=2.0, min_cells=500):
    """Height error per mm along the laser line, from where neighbouring
    rows overlap: for the cells (cell mm) two adjacent rows both cover,
    median(z_row - z_next) / (distance between the rows). The surface
    itself cancels, whatever its shape. -> (slope or None, cells used)"""
    lo = np.floor(P[:, :2].min(0) / cell)
    ix = (np.floor(P[:, 0] / cell) - lo[0]).astype(np.int32)
    W = int(ix.max()) + 1
    key = (np.floor(P[:, 1] / cell) - lo[1]).astype(np.int32) * W + ix
    del ix
    n = int(key.max()) + 1
    num, den = 0.0, 0
    for r in range(len(centres) - 1):
        D = centres[r + 1] - centres[r]
        if not np.isfinite(D) or abs(D) < 1.0:
            continue
        zs = []
        for q in (r, r + 1):
            m = prow == q
            cnt = np.bincount(key[m], minlength=n)
            zs.append(np.where(cnt >= 2, np.bincount(key[m], P[m, 2], minlength=n)
                               / np.maximum(cnt, 1), np.nan))
        d = zs[0] - zs[1]
        d = d[np.isfinite(d)]
        if len(d) < min_cells:
            continue
        med = np.median(d)
        d = d[np.abs(d - med) < 1.5]            # walls and edges: cells that mix levels
        if len(d) < min_cells:
            continue
        # z_err = slope * u, and the same cell is at u in one row, u + D in... the other way:
        # row r sees it at u_r = x - centre_r, row r+1 at u_r - D  ->  z_r - z_next = slope * D
        num += float(np.median(d)) / D * len(d)
        den += len(d)
    return (num / den, den) if den else (None, 0)


# Per-scan self-calibration from the overlap of neighbouring rows
# (row_selfcal). A head seated a little differently from its calibration
# makes each row's heights tilt along the laser line by an amount that
# depends on the height (a slightly rotated camera), and turns the laser
# line a little in plan, which shifts the rows against each other along the
# sweep. DEWALT case, 2026-12-09: rows 2.45 mm apart on the table but 1.31 mm
# on the top 62 mm up, and 0.75 mm apart along the sweep.
SELFCAL_CELL_MM = 2.0          # overlap cells for the height fit
SELFCAL_MIN_CELLS = 500
SELFCAL_MIN_SPREAD_MM = 15.0   # heights this far apart needed to fit the height dependence
SELFCAL_MAX_CELL_SD = 0.5      # a cell whose points spread more is on an edge: not used
SELFCAL_SHIFT_CELL_MM = 0.25   # grid for matching the rows along the sweep
SELFCAL_MAX_SHIFT_MM = 3.0
SELFCAL_WARN_DEG = 0.5         # fitted corrections above this: say the head may need recalibrating


def _row_grid(P, m, key, n):
    cnt = np.bincount(key[m], minlength=n)
    s1 = np.bincount(key[m], P[m, 2], minlength=n)
    s2 = np.bincount(key[m], P[m, 2].astype(np.float64) ** 2, minlength=n)
    mean = np.where(cnt >= 2, s1 / np.maximum(cnt, 1), np.nan)
    sd = np.sqrt(np.maximum(s2 / np.maximum(cnt, 1) - np.where(cnt >= 2, mean, 0) ** 2, 0))
    return mean, np.where(cnt >= 2, sd, np.nan)


def row_selfcal_heights(P, prow, other, centres, cell=SELFCAL_CELL_MM,
                        min_cells=SELFCAL_MIN_CELLS):
    """Height error along the laser line, from where neighbouring rows
    overlap: error = (b0 + b1 * (z - zref)) * u, u = position along the line
    from the row's centre. Two rows see a cell at u differing by the row
    spacing D, so for the cells both cover z_r - z_next = (b0 + b1 z) * D,
    whatever the surface's shape: a straight-line fit over the cells' heights.
    With too little height range in the overlap only b0 (b1 = 0).
    -> dict or None"""
    sw = 1 - other
    lo = np.floor(P[:, :2].min(0) / cell)
    ix = (np.floor(P[:, 0] / cell) - lo[0]).astype(np.int64)
    W = int(ix.max()) + 1
    key = (np.floor(P[:, 1] / cell) - lo[1]).astype(np.int64) * W + ix
    del ix
    n = int(key.max()) + 1
    Y, Zc, Dd = [], [], []
    for r in range(len(centres) - 1):
        D = centres[r + 1] - centres[r]
        if not np.isfinite(D) or abs(D) < 1.0:
            continue
        (za, sa), (zb, sb) = [_row_grid(P, prow == q, key, n) for q in (r, r + 1)]
        ok = np.isfinite(za) & np.isfinite(zb) & (sa < SELFCAL_MAX_CELL_SD) & (sb < SELFCAL_MAX_CELL_SD)
        Y.append((za[ok] - zb[ok]) / D)
        Zc.append(0.5 * (za[ok] + zb[ok]))
        Dd.append(np.full(ok.sum(), D))
    if not Y:
        return None
    y, z, D = np.concatenate(Y), np.concatenate(Zc), np.concatenate(Dd)
    if len(y) < min_cells:
        return None
    zref = float(np.median(z))
    lo_z, hi_z = np.percentile(z, [5, 95])
    two = hi_z - lo_z >= SELFCAL_MIN_SPREAD_MM and \
        (z < lo_z + 0.25 * (hi_z - lo_z)).sum() >= min_cells // 5 and \
        (z > hi_z - 0.25 * (hi_z - lo_z)).sum() >= min_cells // 5
    keep = np.ones(len(y), bool)
    b0, b1 = float(np.median(y)), 0.0
    for _ in range(4):                     # robust: walls and edges that slipped through
        if two:
            A = np.c_[np.ones(keep.sum()), z[keep] - zref]
            b0, b1 = [float(v) for v in np.linalg.lstsq(A, y[keep], rcond=None)[0]]
        else:
            b0 = float(np.median(y[keep]))
        res = (y - b0 - b1 * (z - zref)) * D           # mm between the rows
        mad = float(np.median(np.abs(res[keep]))) * 1.4826
        keep = np.abs(res) < max(0.3, 3 * mad)
    res = res[keep]
    return {"b0": b0, "b1": b1, "zref": zref, "cells": int(keep.sum()),
            "z_range_mm": round(float(hi_z - lo_z), 1) if two else 0.0,
            "residual_mm": round(float(np.sqrt(np.mean(res ** 2))), 3)}


def row_selfcal_shift(P, prow, other, centres, cell=SELFCAL_SHIFT_CELL_MM,
                      max_shift=SELFCAL_MAX_SHIFT_MM):
    """How far each row is shifted along the sweep against the previous one,
    in their overlap: the shift that best lines up the edges that cross the
    sweep (height gradient along it) in the two rows' height maps. A laser
    line turned a little in plan (angle g) puts a point at u along the line
    g * u further along the sweep, so neighbouring rows differ by -g * D.
    cell: the grid, mm - not finer than the laser lines are apart along the
    sweep, or most cells are empty and no edge is found at all (a 7-row scan
    at standard detail, a line a millimetre, went uncorrected on a 0.25 mm
    grid and showed each row's edge of a thin template 0.8 mm from the last:
    2026-12-10).
    -> dict {"g": rad, "shifts_mm": [...], "edge_cells": n} or None"""
    sw = 1 - other
    # One shift for all the rows (they are the same distance apart and the
    # line is turned the same in each): the pairs' differences are pooled
    # before the best shift is looked for. Pair by pair, a pair with no edge
    # of the part in its overlap answered from the table's noise, and two of
    # six such answers of opposite sign turned the correction round
    # (2026-12-10).
    K = max(3, int(max_shift / cell))
    pool = [[] for _ in range(2 * K + 1)]
    Ds, ncells = [], 0
    for r in range(len(centres) - 1):
        D = centres[r + 1] - centres[r]
        if not np.isfinite(D) or abs(D) < 1.0:
            continue
        ma, mb = prow == r, prow == r + 1
        if ma.sum() < 100 or mb.sum() < 100:
            continue
        # the overlap across the rows: where both have points
        a0, a1 = np.percentile(P[ma, other], [1, 99])
        b0_, b1_ = np.percentile(P[mb, other], [1, 99])
        x0, x1 = max(a0, b0_), min(a1, b1_)
        if x1 - x0 < 10:
            continue
        sel = (P[:, other] >= x0) & (P[:, other] <= x1)
        y0, y1 = P[sel, sw].min(), P[sel, sw].max()
        Wx = int((x1 - x0) / cell) + 1
        Hy = int((y1 - y0) / cell) + 1
        if Hy <= 2 * K + 2:
            continue
        grids = []
        for m in (ma & sel, mb & sel):
            ix = ((P[m, other] - x0) / cell).astype(np.int64)
            iy = ((P[m, sw] - y0) / cell).astype(np.int64)
            k = iy * Wx + ix
            cnt = np.bincount(k, minlength=Wx * Hy)
            g = np.where(cnt > 0, np.bincount(k, P[m, 2], minlength=Wx * Hy) / np.maximum(cnt, 1),
                         np.nan).reshape(Hy, Wx)
            grids.append(np.gradient(g, axis=0))              # along the sweep
        ga, gb = grids
        # an edge: a height step well over the table's own roughness
        fin = np.isfinite(ga)
        if fin.sum() < 300:
            continue
        noise = 1.4826 * float(np.median(np.abs(ga[fin] - np.median(ga[fin]))))
        edge = np.abs(ga) > max(0.3, 4.0 * noise)             # mm per cell
        n_e = int(edge.sum())
        if n_e < 100:
            continue
        for j, k in enumerate(range(-K, K + 1)):
            # gb moved k cells along the sweep against ga
            if k >= 0:
                A_, B_, E_ = ga[k:], gb[:Hy - k], edge[k:]
            else:
                A_, B_, E_ = ga[:Hy + k], gb[-k:], edge[:Hy + k]
            e = np.abs(A_ - B_)
            pool[j].append(e[E_ & np.isfinite(e)])
        Ds.append(D)
        ncells += n_e
    if not Ds:
        return None
    errs = np.array([float(np.mean(np.concatenate(q))) if sum(len(v) for v in q) >= 300 else np.nan
                     for q in pool])
    if not np.isfinite(errs).all():
        return None
    i = int(np.argmin(errs))
    # a clear best, not at the end of the search
    if i == 0 or i == 2 * K or not (errs[i] < 0.93 * np.median(errs)):
        return None
    den = errs[i - 1] - 2 * errs[i] + errs[i + 1]
    frac = 0.5 * (errs[i - 1] - errs[i + 1]) / den if den > 0 else 0.0
    # gb[j] matched ga[j + k]: row r+1 shows a feature k cells EARLIER
    # along the sweep than row r -> its content is s_mm further along
    s_mm = -(i - K + frac) * cell
    # (y_b - y_a) = g * (u_b - u_a) = -g * D  ->  g = -s / D
    g = -float(s_mm / np.mean(Ds))
    return {"g": g, "shifts_mm": [round(float(s_mm), 3)], "edge_cells": ncells}


def plane_z(Q, iters=4):
    """Robust fit z = a x + b y + c. Returns ((a, b, c), rms of inliers)."""
    A = np.c_[Q[:, 0], Q[:, 1], np.ones(len(Q))]
    keep = np.ones(len(Q), bool)
    for _ in range(iters):
        co = np.linalg.lstsq(A[keep], Q[keep, 2], rcond=None)[0]
        r = Q[:, 2] - A @ co
        keep = np.abs(r) < 3 * max(r[keep].std(), 0.05)
    return co, float(r[keep].std())


def _neighbourhood_counts(key3, dims):
    """For integer voxel coords key3 (N,3, >= 1, < dims-1), number of points
    in each point's 3x3x3 voxel neighbourhood (itself included)."""
    key = (key3[:, 0] * dims[1] + key3[:, 1]) * dims[2] + key3[:, 2]
    uk, cnt = np.unique(key, return_counts=True)
    total = np.zeros(len(key), np.int64)
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for dz in (-1, 0, 1):
                k = key + (dx * dims[1] + dy) * dims[2] + dz
                i = np.searchsorted(uk, k)
                i[i >= len(uk)] = 0
                total += np.where(uk[i] == k, cnt[i], 0)
    return total


def drop_unsupported(P, shot, step_mm, min_support=3, vz=2.0):
    """Keep points that OTHER shots confirm: at least min_support points
    from different shots in the 3x3x3 voxel neighbourhood (XY voxel sized
    to the sweep step, Z voxel vz mm). A real surface is crossed by
    neighbouring stripes; a reflection or speck shows up in one shot only
    (e.g. a glint off a chip on the table triangulated 105 mm up)."""
    vxy = max(2.0, 1.2 * step_mm)
    v = np.floor(P[:, :3] / np.array([vxy, vxy, vz])).astype(np.int64)
    v -= v.min(0) - 1
    dims = v.max(0) + 2
    all_n = _neighbourhood_counts(v, dims)
    # same-shot counts: separate the shots along X by a gap > 1 voxel
    vs = v.copy()
    vs[:, 0] += shot.astype(np.int64) * (dims[0] + 2)
    dims_s = dims.copy()
    dims_s[0] = vs[:, 0].max() + 2
    same_n = _neighbourhood_counts(vs, dims_s)
    return (all_n - same_n) >= min_support


def write_ply(path, P):
    """Binary little-endian PLY (ASCII took ~4 s for a million points)."""
    with open(path, "wb") as fh:
        fh.write(("ply\nformat binary_little_endian 1.0\nelement vertex %d\n"
                  "property float x\nproperty float y\nproperty float z\nend_header\n"
                  % len(P)).encode())
        fh.write(np.ascontiguousarray(P[:, :3], dtype="<f4").tobytes())


def _fill_runs(line, max_gap):
    """Linearly interpolate NaN runs of length <= max_gap that have valid
    values on both sides (in place)."""
    ok = ~np.isnan(line)
    idx = np.nonzero(ok)[0]
    if len(idx) < 2:
        return
    gaps = np.diff(idx)
    for k in np.nonzero((gaps > 1) & (gaps <= max_gap + 1))[0]:
        a, b = idx[k], idx[k + 1]
        line[a + 1:b] = np.interp(np.arange(a + 1, b), [a, b], [line[a], line[b]])


def height_grid(P, cell, sweep_axis="y", max_gap_mm=4.0, agg="max", src=None):
    """Max-height grid: (H, W) float32 (rows = Y, cols = X) with NaN holes,
    and its origin (mm). Gaps between successive stripes are bridged by
    linear interpolation along the sweep direction (up to max_gap_mm);
    larger holes (occlusion shadows) stay NaN."""
    lo = np.floor(P[:, :2].min(0) / cell) * cell
    ij = np.floor((P[:, :2] - lo) / cell).astype(int)
    W, H = ij.max(0) + 1
    grid = np.full((H, W), np.nan, np.float32)
    if agg == "median":
        # several headings see each cell, aligned to ~0.2-0.3 mm: the
        # median of the cell's points (max would pick the highest view)
        key = ij[:, 1] * W + ij[:, 0]
        order = np.lexsort((P[:, 2], key))
        k, z = key[order], P[order, 2]
        starts = np.r_[0, np.nonzero(np.diff(k))[0] + 1]
        counts = np.diff(np.r_[starts, len(k)])
        val = z[starts + counts // 2]
        # A thin upright thing (a header pin) puts a few points high above
        # the many of the surface around it in the same cell; the median
        # would hide it. Seen from above the top is what is there: where the
        # two highest points agree and stand clear of the median, use them.
        # src (the direction each point was scanned from): the two must be
        # from different directions. Without that, two neighbouring points
        # of ONE stray laser line agree with each other - 97% of the 9,444
        # cells this fired in on the first four-direction scan, which stood
        # as paper-thin spikes along the laser line.
        top = z[starts + counts - 1]
        if src is None:
            second = z[starts + np.maximum(counts - 2, 0)]
        else:
            s_ = np.asarray(src)[order]
            cid = np.repeat(np.arange(len(starts)), counts)
            best = np.full((len(starts), int(s_.max()) + 1), -np.inf, np.float32)
            np.maximum.at(best, (cid, s_), z)
            best.sort(axis=1)
            second = best[:, -2] if best.shape[1] > 1 else np.full(len(starts), -np.inf)
        tall = (counts >= 3) & (top - val > THIN_ABOVE_MM) & (top - second < 0.75)
        val = np.where(tall, 0.5 * (top + second), val)
        grid.ravel()[k[starts]] = val
    else:
        order = np.argsort(P[:, 2])                   # last write wins -> max
        grid[ij[order, 1], ij[order, 0]] = P[order, 2]
    gap = int(round(max_gap_mm / cell))
    if sweep_axis in ("y", "both"):
        for col in range(W):
            _fill_runs(grid[:, col], gap)
    if sweep_axis in ("x", "both"):
        for row in range(H):
            _fill_runs(grid[row, :], gap)
    # isolated single-cell holes across the stripe direction
    for row in range(H):
        _fill_runs(grid[row, :], 1)
    return grid, lo


FILL_SHADOWS = [True]
SHADOW_REACH = 0.7         # a shadow is at most this long per mm of drop (camera ~30 deg off vertical)
SHADOW_MARGIN_MM = 1.5


def _fill_shadow_runs(line, cell):
    """One grid line: NaN runs with a measured cell on both sides, no longer
    than the shadow a step of that height can cast, take the LOWER side's
    height (in place). -> cells filled"""
    ok = np.isfinite(line)
    idx = np.nonzero(ok)[0]
    if len(idx) < 2:
        return 0
    gaps = np.diff(idx)
    n = 0
    for k in np.nonzero(gaps > 1)[0]:
        a, b = idx[k], idx[k + 1]
        za, zb = float(line[a]), float(line[b])
        if (b - a - 1) * cell <= SHADOW_REACH * abs(za - zb) + SHADOW_MARGIN_MM:
            line[a + 1:b] = min(za, zb)
            n += b - a - 1
    return n


def fill_shadows(grid, cell, sweep_axis="y"):
    """Close the holes beside tall things with a vertical face (in place).

    Beside a drop the camera cannot see the foot of the wall: the cells in
    the wall's shadow have no data and the model had a slot there. What is
    in a shadow is not known, but it is bounded: lower than the sight line
    that grazed the top edge, and the simplest surface that fits is the
    lower level carried up to the edge, i.e. a vertical wall where the
    drop was seen. Only holes short enough to BE the shadow of the step
    across them are filled (SHADOW_REACH per mm of drop); other holes
    (drop-outs, unscanned areas) stay holes. Along the sweep first (the
    camera looks that way), then across it (lines seen from the side).
    -> cells filled"""
    H, W = grid.shape
    n = 0
    order = ("x", "y") if sweep_axis == "x" else ("y", "x")
    for ax in order:
        if ax == "y":
            for col in np.nonzero(np.isnan(grid).any(0))[0]:
                n += _fill_shadow_runs(grid[:, col], cell)
        else:
            for row in np.nonzero(np.isnan(grid).any(1))[0]:
                n += _fill_shadow_runs(grid[row, :], cell)
    return n


def _nan_blur(a, sigma):
    """Gaussian mean of the measured cells only (NaN where none are near)."""
    ok = np.isfinite(a).astype(np.float32)
    num = cv2.GaussianBlur(np.where(ok > 0, a, 0).astype(np.float32), (0, 0), sigma)
    den = cv2.GaussianBlur(ok, (0, 0), sigma)
    return np.where(den > 1e-3, num / np.maximum(den, 1e-3), np.nan)


def local_tilt(grid, cell):
    """Slope of the surface around each cell, (d/dx, d/dy) in mm per mm, for
    smooth_surface: the two-cell height differences, median-filtered (5 x 5,
    twice), so that a step - a line of large differences one or two cells
    wide - does not count as slope, while a hillside does."""
    out = []
    for ax in (1, 0):
        d = np.full(grid.shape, np.nan, np.float32)
        if ax == 1:
            d[:, 1:-1] = (grid[:, 2:] - grid[:, :-2]) / (2 * cell)
        else:
            d[1:-1, :] = (grid[2:, :] - grid[:-2, :]) / (2 * cell)
        d = np.where(np.isfinite(d), d, _nan_blur(d, 1.5))      # beside holes: from near by
        d = np.nan_to_num(d, nan=0.0).astype(np.float32)
        out.append(cv2.medianBlur(cv2.medianBlur(d, 5), 5))
    return out


def smooth_surface(grid, cell, sigma_mm=0.4, sigma_z=0.12, iters=2, slope=True):
    """Edge-preserving smoothing of a height grid (bilateral filter that
    skips empty cells): each cell becomes the mean of its neighbours within
    ~2 sigma_mm, weighted by distance and by how close their height is to
    its own (sigma_z, mm). Ripples of a few hundredths of a millimetre are
    flattened; a step much taller than sigma_z is left standing because the
    cells across it get no weight. Empty cells stay empty. Cosmetic: it
    changes the surface (viewer, STL), not the measured points.

    slope: a neighbour's height is compared with the cell's own height
    carried to it along the local slope (local_tilt), not with the height
    itself. Without that, on anything that is not level the neighbours up
    and down the slope lose their weight: the filter kept only the cells
    along the contour, flattened little patches and sharpened the jumps
    between them - skin came out as a stair-stepped plaid and knuckle
    creases as ledges (hand scan, 2026-12-18; roughness on the hand 0.14 mm
    -> 0.08, unsmoothed 0.16). Steps stay: a 1.3 mm embossed-letter edge is
    0.1-0.15 mm rounder at its corners than without slope, cliffs unchanged."""
    r = max(1, int(np.ceil(2.0 * sigma_mm / cell)))
    g = grid.astype(np.float32).copy()
    H, W = g.shape
    for _ in range(iters):
        if slope:
            tx, ty = local_tilt(g, cell)
        pad = np.pad(g, r, constant_values=np.nan)
        num = np.zeros_like(g)
        den = np.zeros_like(g)
        for dy in range(-r, r + 1):
            for dx in range(-r, r + 1):
                w_s = np.exp(-(dx * dx + dy * dy) * cell * cell / (2 * sigma_mm ** 2))
                if w_s < 0.02:
                    continue
                nb = pad[r + dy:r + dy + H, r + dx:r + dx + W]
                if slope:
                    nb = nb - (tx * (dx * cell) + ty * (dy * cell))
                with np.errstate(invalid="ignore"):
                    w = w_s * np.exp(-((nb - g) ** 2) / (2 * sigma_z ** 2))
                ok = np.isfinite(w)
                num[ok] += (w * nb)[ok]
                den[ok] += w[ok]
        out = np.where(den > 0, num / np.maximum(den, 1e-9), np.nan)
        g = np.where(np.isfinite(g), out, np.nan).astype(np.float32)
    return g


HALF_DIFF_FILE = "half_diff.f32"     # continuous.triangulate_frames(halves=): [x, y, dz] float32
HALF_MIN_COVER = 0.5                 # of the surface's cells must have a half difference


def half_difference_grid(path, lo, cell, shape, sweep_axis="y", max_gap_mm=0.75, chunk=2000000):
    """The half differences written during triangulation (one draw of the
    points' noise each), averaged into the cells of the surface grid: (H, W)
    float32, NaN where no point with a difference fell. grid + this and
    grid - this are the two half grids surface_features.analyse takes. Gaps
    between lines are bridged like the surface's own. Read in chunks: the
    file is as long as the cloud."""
    H, W = shape
    num = np.zeros(H * W, np.float64)
    cnt = np.zeros(H * W, np.int32)
    rec = np.memmap(path, "<f4", "r").reshape(-1, 3)
    for k0 in range(0, len(rec), chunk):
        r = np.asarray(rec[k0:k0 + chunk])
        ij = np.floor((r[:, :2] - lo) / cell).astype(np.int64)
        ok = (ij[:, 0] >= 0) & (ij[:, 0] < W) & (ij[:, 1] >= 0) & (ij[:, 1] < H) & np.isfinite(r[:, 2])
        key = ij[ok, 1] * W + ij[ok, 0]
        num += np.bincount(key, weights=r[ok, 2], minlength=H * W)
        cnt += np.bincount(key, minlength=H * W).astype(np.int32)
    del rec
    D = np.where(cnt > 0, num / np.maximum(cnt, 1), np.nan).astype(np.float32).reshape(H, W)
    gap = int(round(max_gap_mm / cell))
    if sweep_axis in ("y", "both"):
        for col in range(W):
            _fill_runs(D[:, col], gap)
    if sweep_axis in ("x", "both"):
        for row in range(H):
            _fill_runs(D[row, :], gap)
    return D


def _adaptive_surface(capdir, grid, lo, dcfg, grid_axis, mode, stats, log=print):
    """What the surface is made of, from the scan's own measured noise
    (surface_features): maps and numbers into the scan's folder, and - mode
    "on" - the surface smoothed accordingly (else None: the usual smoothing
    follows)."""
    import surface_features
    path = os.path.join(capdir, HALF_DIFF_FILE)
    if not os.path.exists(path) or os.path.getsize(path) < 12:
        log("surface: no half differences were recorded; usual smoothing")
        return None
    cell = dcfg["cell_mm"]
    D = half_difference_grid(path, lo, cell, grid.shape, grid_axis, dcfg["max_gap_mm"])
    have = np.isfinite(grid)
    cover = float((np.isfinite(D) & have).sum()) / max(int(have.sum()), 1)
    if cover < HALF_MIN_COVER:
        log("surface: half differences cover only %.0f%% of the surface; usual smoothing" % (100 * cover))
        stats["features"] = {"cover": round(cover, 3)}
        return None
    a = np.where(np.isfinite(D), grid + D, grid)
    b = np.where(np.isfinite(D), grid - D, grid)
    b = np.where(np.isfinite(D), b, np.nan)             # one half only where nothing was measured twice
    out, found = surface_features.adaptive_smooth(a, b, cell)
    s = surface_features.summary(found)
    s["cover"] = round(cover, 3)
    s["maps"] = surface_features.write_maps(found, capdir)
    stats["features"] = s
    log("surface: noise %.3f mm; %s" % (s["noise_mm"], ", ".join(
        "%s %.0f%%" % (k, 100 * v) for k, v in s["share"].items())))
    return out if mode == "on" else None


STRONG_SIGMA_MM = 1.0      # smooth_surface_strong: reach ...
STRONG_SIGMA_Z = 0.5       # ... and the height difference it still smooths across


def smooth_surface_strong(grid, cell, sigma_mm=STRONG_SIGMA_MM, sigma_z=STRONG_SIGMA_Z, iters=2):
    """smooth_surface with a longer reach and a higher step limit (the
    surface_smooth_strong setting): flat areas come out flat — bare-board
    roughness on a circuit board fell to a third — and part outlines stay,
    but real relief lower than about sigma_z goes too (solder pads, print).
    OpenCV's bilateral filter: the Python loop above would take minutes at
    this reach. Empty cells stay empty and count for nothing: they are set
    far below everything, where the height weight is zero."""
    ok = np.isfinite(grid)
    if not ok.any():
        return grid
    g = np.where(ok, grid, np.nanmin(grid) - 20.0 * sigma_z - 5.0).astype(np.float32)
    d = 2 * int(np.ceil(2.0 * sigma_mm / cell)) + 1
    for _ in range(iters):
        g = cv2.bilateralFilter(g, d, sigma_z, sigma_mm / cell)
    return np.where(ok, g, np.nan).astype(np.float32)


def register_headings(P, hsid, shots, heading_of_shot, log=print):
    """Align every heading's points to the reference heading (B closest to
    0, whose pose is mount.json's) by surface registration; returns the
    merged points and a per-heading report."""
    import register
    bs = {}
    for s, h in zip(shots, heading_of_shot):
        bs.setdefault(int(h), s["pose"].get("b") or 0.0)
    ref_h = min(bs, key=lambda h: abs(bs[h]))
    out = [P[hsid == ref_h]]
    report = [{"heading": ref_h, "b": bs[ref_h], "reference": True,
               "n_points": int((hsid == ref_h).sum())}]
    for h in sorted(bs):
        if h == ref_h:
            continue
        Q = P[hsid == h]
        if len(Q) < 500:
            log("heading B%+.0f: only %d points, skipped" % (bs[h], len(Q)))
            continue
        try:
            R, t, info = register.align(out[0][:, :3], Q[:, :3])
        except RuntimeError as e:
            log("heading B%+.0f: not aligned (%s) — kept at the pan-model pose" % (bs[h], e))
            out.append(Q)
            report.append({"heading": h, "b": bs[h], "aligned": False, "error": str(e)})
            continue
        Q = Q.copy()
        Q[:, :3] = Q[:, :3] @ R.T + t
        out.append(Q)
        log("heading B%+.0f -> aligned: rms %.2f -> %.2f mm over %d pts, turn %.2f deg "
            "(yaw %+.2f), shift %s mm" % (bs[h], info["rms_before"], info["rms_after"],
                                          info["n_used"], info["rot_deg"], info["yaw_deg"],
                                          info["shift_mm"]))
        report.append(dict(info, heading=h, b=bs[h], aligned=True, n_points=len(Q)))
    return np.vstack(out), report


def _tri_pair(args):
    """Pool worker: one laser off/on pair -> (index, (N, 4))."""
    i, off_path, on_path, dp, signal, colour = args[:6]
    on2_path, ratio2 = args[6:8] if len(args) > 6 else (None, None)
    if "cal" not in _POOL_CAL:
        _POOL_CAL["cal"] = load_cal()
        cv2.setNumThreads(1)
    off, on = cv2.imread(off_path), cv2.imread(on_path)
    if off is None or on is None:
        return i, np.zeros((0, 4))
    on2 = cv2.imread(on2_path) if on2_path else None
    return i, triangulate_shot(off, on, _POOL_CAL["cal"], dp, signal, colour=colour,
                               on2=on2, ratio2=ratio2)


_POOL_CAL = {}


_TEX_STASH = {}      # capdir -> (shots, shot index of each point), for texture.build


def side_frame(R_mc):
    """The model frame of a scan made with the head on its side (an object
    beside the machine): the frame in which everything after triangulation -
    the filters, the surface grid, the viewer, the exports - can treat it
    like a scan from above.
      model Z   toward the camera (depth; a table scan's height)
      model Y   machine Z, up (the sweep; a table scan's sweep axis)
      model X   to the camera's right (the row axis, either way round)
    Which way the camera looks is read from the mount calibration (R_mc,
    machine -> camera): the horizontal machine axis nearest its optical
    axis. -> (S, axis, sign): model = S @ machine; the camera looks along
    sign * axis."""
    d = np.asarray(R_mc, float).T @ np.array([0.0, 0.0, 1.0])     # optical axis, machine frame
    k = 0 if abs(d[0]) >= abs(d[1]) else 1
    if abs(d[k]) <= abs(d[2]):
        raise RuntimeError("the calibration in use is for the head looking down at the table, "
                           "not sideways: calibrate the camera position and the laser line "
                           "with the head fitted on its side")
    sign = 1.0 if d[k] > 0 else -1.0
    zm = np.zeros(3)
    zm[k] = -sign
    ym = np.array([0.0, 0.0, 1.0])
    return np.array([np.cross(ym, zm), ym, zm]), AXES[k], sign


def to_model_frame(P, shots, p0, S):
    """Points (first three columns, mm) and shot poses (inches; "b" and
    "row" kept) from machine axes into the model frame S. -> (shots, p0);
    P is changed in place."""
    P[:, :3] = P[:, :3] @ S.T.astype(P.dtype)
    out = []
    for sh in shots:
        v = S @ np.array([sh["pose"][a] for a in AXES], float)
        out.append(dict(sh, pose=dict(sh["pose"], x=float(v[0]), y=float(v[1]), z=float(v[2]))))
    return out, S @ np.asarray(p0, float)


def _gather_points(capdir, man, signal=None, log=print, progress=None, precomputed=None,
                   patch_precomputed=None, level=True):
    """All stripe points of one capture (manifest already loaded), in mm,
    machine axes, relative to its first shot; rows split, unsupported
    points dropped, headings registered. -> (P, registration, multi,
    n_shots, signal, colour)"""
    # captures from before the blue laser (Nov 2026) carry no colour: red
    colour = man.get("laser_color") or "red"
    cal = dict(load_cal(), colour=colour)
    auto_signal = stripe.default_signal(colour)      # what the live preview used
    signal = signal or auto_signal
    shots = man["shots"]
    if not shots:
        raise RuntimeError("no shots in %s" % capdir)
    p0 = np.array([shots[0]["pose"][a] for a in AXES])
    multi = man.get("kind") == "multi"
    pan_model = None
    if multi:
        import pan as panmod
        pan_model = panmod.Pan()
    allP, shot_ids = [], []
    reused = 0
    if man.get("kind") == "continuous":
        # laser-on frames only (continuous.py); decimate to ~line_step_in
        import continuous
        sp = np.array([s["pose"][man["axis"]] for s in shots])
        frame_step = float(np.median(np.abs(np.diff(sp)))) if len(sp) > 1 else 0.01
        want = float(man.get("line_step_in", 0.02))
        # never coarser than asked: with rounding, three merged sweeps came
        # out at 0.2515 mm lines on a 0.25 mm grid (empty rows of cells)
        every = max(1, int(want / max(frame_step, 1e-6) + 0.2))
        import texture
        import scan_settings
        st_ = scan_settings.load()
        enrich = {"step_mm": st_["edge_enrich_step_mm"], "run_mm": st_["edge_enrich_run_mm"]} \
            if st_["edge_enrich"] and man.get("mount") != "side" and not man.get("_dither") and \
            (not man.get("_average") or man.get("_enrich_averaged")) else None
        Ps, used = continuous.triangulate_frames(capdir, shots, every, progress,
                                                 colour=colour, head=head_turn,
                                                 pix=texture.has_texture(capdir),
                                                 average=bool(man.get("_average")),
                                                 enrich=enrich, log=log,
                                                 halves=man.get("_halves"),
                                                 dither=bool(man.get("_dither")))
        if continuous.ENRICHED[0]:
            man["edge_enriched"] = continuous.ENRICHED[0]
        else:
            man.pop("edge_enriched", None)
        allP = Ps
        shot_ids = [np.full(len(P_), i, np.int32) for P_, i in zip(Ps, used)]
        man["step"] = frame_step * every          # for the neighbour-support filter
        log("continuous: %d frames, every %d used (line step %.4f in); image rows %s"
            % (len(shots), every, frame_step * every, continuous.BAND[0]))
        man["row_band"] = continuous.BAND[0]
        shots_iter = []
    else:
        shots_iter = shots
    for i, s in enumerate(shots_iter):
        pre = (precomputed or {}).get(s["img_off"])
        if pre is not None and signal == auto_signal and np.allclose(pre[0], p0):
            allP.append(pre[1])
            reused += 1
        else:
            off = cv2.imread(os.path.join(capdir, s["img_off"]))
            on = cv2.imread(os.path.join(capdir, s["img_on"]))
            on2 = cv2.imread(os.path.join(capdir, s["img_on2"])) if s.get("img_on2") else None
            hd = dict(on2=on2, ratio2=s.get("exposure_ratio2"))
            if multi:
                R, dp = pan_model.shot_transform(s["pose"], shots[0]["pose"])
                allP.append(triangulate_shot(off, on, cal, dp, signal, R_cm=R, **hd))
            else:
                dp = (np.array([s["pose"][a] for a in AXES]) - p0) * IN_TO_MM
                allP.append(triangulate_shot(off, on, cal, dp, signal, **hd))
        shot_ids.append(np.full(len(allP[-1]), i))
        if progress:
            progress(i + 1, len(shots))
    if reused:
        log("reused %d of %d shots triangulated during the scan" % (reused, len(shots)))
    # gap-fill patches (gaps.py): stop-and-go shots at absolute machine poses,
    # placed relative to this scan's first shot like its own shots
    next_id = max((int(x.max()) for x in shot_ids if len(x)), default=-1) + 1
    for pdir in man.get("patches", []):
        pd = os.path.join(capdir, pdir)
        try:
            with open(os.path.join(pd, "manifest.json")) as fh:
                pm = json.load(fh)
        except (IOError, ValueError):
            log("patch %s: no manifest, skipped" % pdir)
            continue
        n_before = len(allP)
        pre = (patch_precomputed or {}).get(pdir) or {}
        todo, reused_p = [], 0
        for ps in pm.get("shots", []):
            r = pre.get(ps["img_off"])
            if r is not None and signal == auto_signal:
                # live preview of the patch capture: points relative to the
                # patch's first shot -> shift to this scan's first shot
                P4 = r[1].copy()
                P4[:, :3] += (np.array(r[0]) - p0) * IN_TO_MM
                allP.append(P4)
                shot_ids.append(np.full(len(P4), next_id))
                next_id += 1
                reused_p += 1
            else:
                dp = (np.array([ps["pose"][a] for a in AXES]) - p0) * IN_TO_MM
                todo.append((len(todo), os.path.join(pd, ps["img_off"]),
                             os.path.join(pd, ps["img_on"]), dp, signal, colour,
                             os.path.join(pd, ps["img_on2"]) if ps.get("img_on2") else None,
                             ps.get("exposure_ratio2")))
        if todo:
            from multiprocessing import Pool
            with Pool(4) as pool:
                res = dict(pool.imap_unordered(_tri_pair, todo, chunksize=2))
            for k in range(len(todo)):
                allP.append(res[k])
                shot_ids.append(np.full(len(res[k]), next_id))
                next_id += 1
        log("patch %s: %d shots merged (%d reused from the capture)"
            % (pdir, len(allP) - n_before, reused_p))
    wide = max((a.shape[1] for a in allP), default=4)
    if wide > 4:                                    # texture: points carry their source pixel
        allP = [a if a.shape[1] == wide else
                np.c_[a, np.full((len(a), wide - a.shape[1]), np.nan)] for a in allP]
    # Stacked piece by piece, each piece freed as it goes in: np.vstack holds
    # everything twice, and a 6-row, 22 in scan (25 M points) ran a 4 GB Pi
    # out of memory here (2026-11-30).
    Ps = None
    n_all = sum(len(a) for a in allP)
    P = np.empty((n_all, wide), np.result_type(*{a.dtype for a in allP}) if allP else np.float64)
    sid = np.empty(n_all, np.result_type(*{a.dtype for a in shot_ids}) if shot_ids else np.int64)
    k0 = 0
    for k in range(len(allP)):
        n_k = len(allP[k])
        P[k0:k0 + n_k] = allP[k]
        sid[k0:k0 + n_k] = shot_ids[k]
        allP[k] = shot_ids[k] = None
        k0 += n_k
    del allP, shot_ids
    # Head on its side (object beside the machine): from here on the scan is
    # handled in its model frame, where it looks like a scan from above with
    # the sweep along Y and the rows along X (side_frame).
    sweep_ax = man.get("axis", "y")
    if man.get("mount") == "side":
        S, view_ax, view_sign = side_frame(cal["R_mc"])
        shots, p0 = to_model_frame(P, shots, p0, S)
        sweep_ax = "y"
        man["_model_axes"] = S.tolist()
        man["_view"] = {"axis": view_ax, "sign": view_sign}
        log("side scan: camera looks along %s%s; depth toward the camera is the model's height"
            % ("+" if view_sign > 0 else "-", view_ax.upper()))
    rows_n = int(man.get("rows", 1) or 1)
    n_seen = 0
    if USE_SEEN_THROUGH[0] and len(P) and not multi:
        # Reflections (drop_seen_through), one camera track at a time and
        # BEFORE the rows are trimmed to their own strips: a neighbouring row
        # saw the surface from somewhere else, so its points say nothing
        # about this row's sight lines (3-row scan, 2026-11-30: 11,544 points
        # dropped at the seams when rows were mixed), and a trimmed row has
        # no surface left behind the stray points it contributes at the
        # seams (streaks beside the resistors survived).
        C = np.full((int(sid.max()) + 1, 3), np.nan)       # patch shots: unknown
        n_c = min(len(C), len(shots))
        C[:n_c] = camera_centres(shots, p0)[:n_c]
        grp = np.zeros(len(P), np.int64)
        if rows_n > 1:
            row_of = np.array([s.get("row", 0) for s in shots] + [-1])
            grp = row_of[np.minimum(sid, len(shots))]
        keep = np.ones(len(P), bool)
        step_seen = abs(float(man.get("step", 0.1))) * IN_TO_MM
        for g_ in np.unique(grp):
            m_ = grp == g_
            keep[m_] = drop_seen_through(P[m_], C[sid[m_]], step_seen, log=log)
        n_seen = int((~keep).sum())
        if n_seen:
            man["seen_through_dropped"] = n_seen
            log("%d points dropped as reflections: the camera saw the surface behind "
                "them through where they would be" % n_seen)
            P, sid = P[keep], sid[keep]
    if rows_n > 1 and len(P):
        # Multi-row: rows overlap along the laser line. Keep each point only
        # if it is nearest to its OWN row's stripe centre, so overlaps are
        # split down the middle instead of stacking two slightly different
        # surfaces (calibration residuals make overlapping rows disagree by
        # up to ~1 mm at the frame edges).
        other = 0 if sweep_ax == "y" else 1                    # row offset axis: 0 = X, 1 = Y
        row_of_shot = np.array([s.get("row", 0) for s in shots])
        cam = np.array([(s["pose"][AXES[other]] - p0[other]) * IN_TO_MM for s in shots])
        prow = row_of_shot[sid]
        c0 = np.median(P[:, other] - cam[sid])        # stripe centre vs camera position
        centres = np.array([np.median(cam[row_of_shot == r]) if (row_of_shot == r).any()
                            else np.nan for r in range(rows_n)]) + c0
        # Neighbouring rows see the same surface at different places along
        # the laser line, so a height error that grows along the line shows
        # up as a constant step between them. Measure it and take it out
        # (line_corr.json does this for the reference detent; the head
        # seats a little differently at each detent).
        # The head seats a little differently each time: fit what that does
        # from the rows' overlap and take it out (row_selfcal_*), heights
        # first, then the shift along the sweep (it is measured on heights).
        u_ = P[:, other] - np.float32(0)
        u_ -= centres[prow].astype(np.float32)
        Dm = float(np.nanmedian(np.diff(centres)))
        hc = row_selfcal_heights(P, prow, other, centres) if USE_SELFCAL[0] else None
        if hc is not None:
            P[:, 2] -= ((hc["b0"] + hc["b1"] * (P[:, 2] - hc["zref"])) * u_).astype(np.float32)
            man["row_selfcal"] = dict(hc)
            log("multi-row: rows disagreed by %.2f mm per row at the median height%s "
                "(%.3f deg along the line, from %d shared cells, %.2f mm rms left) — corrected"
                % (hc["b0"] * Dm,
                   ", %+.2f mm per row per 10 mm higher" % (hc["b1"] * Dm * 10) if hc["b1"] else "",
                   np.degrees(np.arctan(hc["b0"])), hc["cells"], hc["residual_mm"]))
        elif USE_SELFCAL[0]:
            tilt, n_cells = row_tilt(P, prow, other, centres)       # the simple fit
            if tilt is not None:
                P[:, 2] -= tilt * u_
                man["row_selfcal"] = {"b0": tilt, "b1": 0.0, "zref": 0.0, "cells": n_cells}
                log("multi-row: rows disagreed by %.2f mm per row (%.3f deg along the line, "
                    "from %d shared cells) — corrected"
                    % (tilt * Dm, np.degrees(np.arctan(tilt)), n_cells))
        line_mm = abs(float(man.get("step") or 0.0)) * IN_TO_MM      # laser lines along the sweep
        sh = row_selfcal_shift(P, prow, other, centres,
                               cell=max(SELFCAL_SHIFT_CELL_MM, 1.1 * line_mm)) \
            if USE_SELFCAL[0] else None
        if USE_SELFCAL[0] and (sh is None or not sh["g"]):
            man.setdefault("row_selfcal", {})["shift_unknown"] = True
            log("multi-row: the shift of the rows along the sweep could not be measured "
                "(no edges crossing the sweep in the overlaps) — not corrected")
        if sh is not None and sh["g"]:
            P[:, 1 - other] -= (sh["g"] * u_).astype(np.float32)
            man.setdefault("row_selfcal", {})["g"] = sh["g"]
            man["row_selfcal"]["shifts_mm"] = sh["shifts_mm"]
            man["row_selfcal"].pop("shift_unknown", None)
            log("multi-row: each row shifted %s mm along the sweep against the one before (laser "
                "line turned %.2f deg in plan, from %d edge cells) — corrected"
                % ("/".join("%+.2f" % v for v in sh["shifts_mm"]), np.degrees(sh["g"]),
                   sh["edge_cells"]))
        del u_
        best = np.full(len(P), np.inf, np.float32)      # nearest row, one row at a time:
        near = np.zeros(len(P), np.int16)               # an (N, rows) table is 1 GB at 25 M
        d = m_ = None
        for r_, c_ in enumerate(centres):
            if np.isfinite(c_):
                d = np.abs(P[:, other] - np.float32(c_))
                m_ = d < best
                best[m_] = d[m_]
                near[m_] = r_
        keep = near == prow
        del best, near, d, m_
        # ... except what only the OTHER row saw. A row looks at thin upright
        # things under its own line centre almost end-on (a header pin is a
        # few pixels of line there) while its neighbour sees them from the
        # side: the edge header of a circuit board vanished from a 3-row scan
        # that way (2026-11-29). So a neighbour's point is also kept where the
        # nearest row has nothing within ~0.75 mm, or stands well above
        # everything the nearest row has there.
        extra = rescue_from_neighbours(P, keep)
        log("multi-row: %d rows, kept %d of %d points nearest their own row, plus %d that "
            "only a neighbouring row saw" % (rows_n, keep.sum(), len(P), extra.sum()))
        keep |= extra
        P, sid = P[keep], sid[keep]
    n_raw = len(P)
    step_mm = abs(float(man.get("step", 0.1))) * IN_TO_MM
    registration = None
    if multi:
        heading_of_shot = np.array([s.get("row", 0) for s in shots])
        hsid = heading_of_shot[sid]
        keep = np.zeros(len(P), bool)
        for h in np.unique(hsid):                 # neighbour support within a heading
            m_ = hsid == h
            keep[np.nonzero(m_)[0][drop_unsupported(P[m_], sid[m_], step_mm)]] = True
        P, sid, hsid = P[keep], sid[keep], hsid[keep]
        log("%d shots -> %d points (%d unsupported dropped)" % (len(shots), len(P), n_raw - len(P)))
        P, registration = register_headings(P, hsid, shots, heading_of_shot, log)
    else:
        keep = drop_unsupported(P, sid, step_mm)
        P, sid = P[keep], sid[keep]
        log("%d shots -> %d points (%d unsupported by neighbouring shots dropped)"
            % (len(shots), len(P), n_raw - len(P)))
    if P.shape[1] > 4:
        _TEX_STASH[capdir] = (shots, sid)
    return P, registration, multi, len(shots), signal, colour


def head_turn(b):
    """Hand-turned head at heading b (deg, + = clockwise from above):
    (M, c) with machine point = M @ (point at the reference heading) + c,
    both relative to the gantry. From pan.json's pivot axis and offset
    (the measured detent table there is from an older mount and is not
    used); good to a few mm / degrees, which the registration of the two
    passes takes out."""
    import pan as panmod
    # the detents sit within 0.2 deg of their nominal angle (pan7), and
    # pan.json's turn table cannot be interpolated across +-180
    ang = np.radians(-float(b))                  # + heading = clockwise = -Z turn
    if panmod.Pan.available():
        p = panmod.Pan()
        M = panmod.rot(p.axis, ang)
        return M, M @ p.v - p.v
    M = panmod.rot([0, 0, 1.0], ang)
    return M, np.zeros(3)


CROSS_COARSE_OK_MM = 3.0     # coarse placement worse than this: try the other turn direction
CROSS_FINE_OK_MM = 1.5       # fine alignment worse than this is not trusted


def _cross_points(capdir, man, signal=None, log=print, progress=None):
    """Cross scan (continuous.run_cross): rows swept along Y at the
    reference heading, then rows along X with the head turned. Each pass is
    processed like a row scan; the turned pass is then placed on the first
    (register.coarse_align: turn about vertical + shift), refined
    (register.align) and merged.

    Which way the head was really turned is checked, not assumed: if the
    pass does not fit at the heading it was asked for, the opposite one is
    tried and the better fit kept (first cross scan, 2026-11-29: asked for
    +90, the frames fit -90 to 2 mm and +90 not at all). The heading found
    is written back to the manifest ("heading_found")."""
    import register
    out, report, n_shots, p_first = [], [], 0, None
    signal_ = colour = None
    last_stash = [None]
    tex_parts = []           # per pass kept: (pass index, pass entry, heading, stash or None)

    def gather(ps, heading):
        pdir = os.path.join(capdir, ps["dir"])
        with open(os.path.join(pdir, "manifest.json")) as fh:
            pm = json.load(fh)
        pm["line_step_in"] = man.get("line_step_in", pm.get("line_step_in", 0.04))
        pm["_average"] = bool(man.get("_average"))
        for s in pm["shots"]:
            s["pose"]["b"] = float(heading)
        if not pm["shots"]:
            return None, pm, 0, None, None
        Q, _, _, n, sig, col = _gather_points(pdir, pm, signal, log, progress)
        last_stash[0] = _TEX_STASH.pop(pdir, None)       # (shots, shot of each point)
        return Q, pm, n, sig, col

    for k, ps in enumerate(man["passes"]):
        asked = float(ps.get("heading") or 0.0)
        heading = float(ps.get("heading_found", asked))
        log("pass %s (sweeps along %s, head at %+g deg):" % (ps["dir"], ps["axis"].upper(), heading))
        Q, pm, n, sig, col = gather(ps, heading)
        if Q is None:
            log("pass %s: no frames, skipped" % ps["dir"])
            continue
        stash = last_stash[0]
        signal_, colour = sig, col
        n_shots += n
        trim_memory("pass %s gathered" % ps["dir"], log)
        p0 = np.array([pm["shots"][0]["pose"][a] for a in AXES])
        if p_first is None:
            p_first = p0
        Q[:, :3] += (p0 - p_first) * IN_TO_MM          # both passes in the first one's frame
        entry = {"heading": k, "b": heading, "n_points": int(len(Q))}
        if not out:
            entry["reference"] = True
            out.append(Q)
            report.append(entry)
            tex_parts.append((k, ps, heading, stash))
            continue
        ref = out[0][:, :3]
        try:
            R, t, ci = register.coarse_align(ref, Q[:, :3])
            if ci["rms"] > CROSS_COARSE_OK_MM and 0.01 < abs(heading) < 179.0:
                log("pass %s does not fit at %+g deg (%.1f mm) — trying %+g deg"
                    % (ps["dir"], heading, ci["rms"], -heading))
                Q2 = gather(ps, -heading)[0]
                Q2[:, :3] += (p0 - p_first) * IN_TO_MM
                R2, t2, ci2 = register.coarse_align(ref, Q2[:, :3])
                if ci2["rms"] < ci["rms"]:
                    Q, R, t, ci, heading = Q2, R2, t2, ci2, -heading
                    stash = last_stash[0]
                    log("pass %s: the head was at %+g deg, not %+g (fits to %.1f mm)"
                        % (ps["dir"], heading, asked, ci["rms"]))
            entry.update(b=heading, coarse_rms_mm=round(ci["rms"], 3),
                         coarse_yaw_deg=ci["yaw_deg"], coarse_shift_mm=ci["shift_mm"])
            if abs(heading - asked) > 0.01:
                entry["asked_b"] = asked
            Q[:, :3] = Q[:, :3] @ R.T + t
            log("pass %s placed on the first: turn %+.0f deg, shift %s mm, %.2f mm rms"
                % (ps["dir"], ci["yaw_deg"], ci["shift_mm"], ci["rms"]))
            if ci["rms"] > CROSS_COARSE_OK_MM:
                raise RuntimeError("the passes do not fit each other (%.1f mm at best)" % ci["rms"])
            R, t, info = register.align(ref, Q[:, :3])
            if info["rms_after"] > min(info["rms_before"], CROSS_FINE_OK_MM):
                log("pass %s: fine alignment not trusted (%.2f -> %.2f mm), keeping the "
                    "coarse placement" % (ps["dir"], info["rms_before"], info["rms_after"]))
                entry.update(aligned=True, fine=False, rms_before=info["rms_before"],
                             rms_after=info["rms_before"])
            else:
                Q[:, :3] = Q[:, :3] @ R.T + t
                entry.update(info, aligned=True, fine=True)
                log("pass %s -> aligned to the first: rms %.2f -> %.2f mm over %d pts, turn "
                    "%.2f deg (yaw %+.2f), shift %s mm"
                    % (ps["dir"], info["rms_before"], info["rms_after"], info["n_used"],
                       info["rot_deg"], info["yaw_deg"], info["shift_mm"]))
        except RuntimeError as e:
            entry.update(aligned=False, error=str(e))
            log("pass %s: NOT aligned (%s)" % (ps["dir"], e))
        if ps.get("heading_found") != heading:
            ps["heading_found"] = heading
            with open(os.path.join(capdir, "manifest.json"), "w") as fh:
                json.dump(man, fh)
        out.append(Q)
        report.append(entry)
        tex_parts.append((k, ps, heading, stash))
    if not out:
        raise RuntimeError("no frames in %s" % capdir)
    _cross_crop(out, tex_parts, log)
    _cross_texture(capdir, out, tex_parts, log)
    del tex_parts
    P = stack_rows(out)
    trim_memory("directions merged", log)
    return P, report, n_shots, signal_, colour


# Off unless the setting cross_trim is on: the overhang can hold real part.
# The first four-direction scan's part (14.5 in) was longer than its sweep
# (10.5 in); the trim cut its ends off, which the X passes had measured.
CROSS_CROP = [None]          # None = as the setting says; True / False to force


def _cross_crop(out, tex_parts, log=print):
    """Trim the passes of a scan from several directions to the rectangle
    they all sweep. The laser line is much wider than the row spacing
    (~8 in on the table), so every pass hangs over the scanned area along
    its line: the Y passes in X, the X passes in Y - a plus-shaped outline
    whose arms were seen from two directions only, by the ends of the line
    (first four-direction scan, 2026-12-03). A sweep ends sharply, so the
    rectangle is read from the data: in X where the X passes' points end,
    in Y where the Y passes' do. `out` (points per pass) and the passes'
    shot indices in tex_parts are changed in place."""
    on = CROSS_CROP[0]
    if on is None:
        import scan_settings
        on = bool(scan_settings.load().get("cross_trim"))
    if not on:
        return
    lim = {}
    for Q, (k, ps, heading, stash) in zip(out, tex_parts):
        a = 0 if ps["axis"] == "x" else 1
        lo, hi = np.percentile(Q[::7, a], [0.2, 99.8])
        cur = lim.get(a)
        lim[a] = (lo, hi) if cur is None else (max(cur[0], lo), min(cur[1], hi))
    if len(lim) < 2:                    # all passes swept the same way: nothing hangs over
        return
    dropped = total = 0
    for i, Q in enumerate(out):
        keep = (Q[:, 0] >= lim[0][0]) & (Q[:, 0] <= lim[0][1]) & \
               (Q[:, 1] >= lim[1][0]) & (Q[:, 1] <= lim[1][1])
        total += len(Q)
        dropped += int(len(Q) - keep.sum())
        if not keep.all():
            out[i] = Q[keep]
            k, ps, heading, stash = tex_parts[i]
            if stash is not None:
                tex_parts[i] = (k, ps, heading, (stash[0], np.asarray(stash[1])[keep]))
    log("directions trimmed to the area they all swept: %.0f x %.0f mm (%.1f%% of the points "
        "were outside it)" % (lim[0][1] - lim[0][0], lim[1][1] - lim[1][0],
                              100.0 * dropped / max(total, 1)))


WALL_HOOK = [None]           # stands in for walltex.build (tests of the wall step alone)
CROSS_ROW_BASE = 100         # a pass's rows are numbered pass index x this + row


def _cross_texture(capdir, out, tex_parts, log=print):
    """Photo passes of a cross scan: every pass folder has its own (made at
    its own heading, the first maybe in 4K). One texture.json for the whole
    scan is written to <capdir>/texture/, listing all their rows - numbered
    pass x CROSS_ROW_BASE + row, each with its sweep axis, heading, photo
    size and "prio" (the pass index: the first pass paints the overhead
    texture, the others only where it has nothing). The points' image
    row/column columns are padded for passes without photos (`out` is
    changed in place), and the shots are stashed for texture.build."""
    import texture
    tdir = os.path.join(capdir, texture.TEX_DIR)
    if not any(Q.shape[1] > 4 for Q in out):
        if os.path.isfile(os.path.join(tdir, "texture.json")):
            os.remove(os.path.join(tdir, "texture.json"))
        return
    shots, sids, rows, first = [], [], [], None
    for i, (k, ps, heading, stash) in enumerate(tex_parts):
        Q = out[i]
        if Q.shape[1] <= 4 or stash is None:
            out[i] = np.c_[Q[:, :4], np.full((len(Q), 2), np.nan, Q.dtype)]
            sids.append(np.zeros(len(Q), np.int32))
            continue
        with open(os.path.join(capdir, ps["dir"], texture.TEX_DIR, "texture.json")) as fh:
            ptex = json.load(fh)
        first = first or ptex
        base = len(shots)
        for s in stash[0]:
            shots.append(dict(s, row=k * CROSS_ROW_BASE + (s.get("row") or 0)))
        sids.append((np.asarray(stash[1]) + base).astype(np.int32))
        for tr in ptex["rows"]:
            rows.append(dict(tr, row=k * CROSS_ROW_BASE + (tr["row"] or 0),
                             dir=os.path.join("..", ps["dir"], texture.TEX_DIR, tr["dir"]),
                             axis=ptex["axis"], scale=float(ptex.get("scale") or 1.0),
                             heading=float(heading), prio=k))
    os.makedirs(tdir, exist_ok=True)
    merged = {k: first.get(k) for k in ("exposure", "created", "texel_mm", "quality",
                                         "resolution") if k in first}
    merged.update(axis=first["axis"], merged=True, complete=True, rows=rows)
    with open(os.path.join(tdir, "texture.json"), "w") as fh:
        json.dump(merged, fh)
    _TEX_STASH[capdir] = (shots, np.concatenate(sids))
    log("texture: photo passes of %d directions (%d sweeps)"
        % (len(set(r["prio"] for r in rows)), len(rows)))


# Memory a continuous scan needs to process: MEM_BASE_MB + MEM_MB_PER_MPOINT
# per million line points found (before the rows are trimmed). Measured on the
# Pi 4 (2026-11-30); see memory_needed_mb.
MEM_BASE_MB = 400.0
MEM_MB_PER_MPOINT = 80.0
MEM_POINTS_PER_LINE = 1850.0     # line points per processed frame (1920 px wide image)
MEM_HEADROOM = 0.9               # of the memory that is free when processing starts


def memory_needed_mb(man, detail):
    """Rough peak memory for processing continuous scan `man` at `detail`."""
    sp = np.array([s["pose"][man.get("axis", "y")] for s in man["shots"]], float)
    if len(sp) < 2:
        return MEM_BASE_MB
    frame_step = max(float(np.median(np.abs(np.diff(sp)))), 1e-6)
    want = float(man.get("line_step_in") or 0.02)
    if DETAIL[detail]["line_step_in"]:
        want = min(want, DETAIL[detail]["line_step_in"])
    lines = len(sp) / max(1, int(want / frame_step + 0.2))
    return MEM_BASE_MB + MEM_MB_PER_MPOINT * lines * MEM_POINTS_PER_LINE / 1e6


def memory_available_mb():
    try:
        with open("/proc/meminfo") as fh:
            for line in fh:
                if line.startswith("MemAvailable:"):
                    return float(line.split()[1]) / 1024.0
    except (IOError, ValueError):
        pass
    return float("inf")


def memory_left_mb():
    """(memory available, swap free, swap total) in MB; inf / 0 / 0 if unknown."""
    v = {}
    try:
        with open("/proc/meminfo") as fh:
            for line in fh:
                k = line.split(":")[0]
                if k in ("MemAvailable", "SwapFree", "SwapTotal"):
                    v[k] = float(line.split()[1]) / 1024.0
    except (IOError, ValueError, IndexError):
        pass
    return (v.get("MemAvailable", float("inf")), v.get("SwapFree", 0.0),
            v.get("SwapTotal", 0.0))


# Running out of memory does not fail cleanly on the Pi: it swaps to the SD
# card until nothing responds (2026-12-04: the machine answered ping only and
# had to be power-cycled; systemd's MemoryMax is not enforced there). So
# processing watches the memory itself and stops while the computer still works.
MEM_FLOOR_MB = 150.0         # stop below this once the swap is also half used...
MEM_FLOOR_HARD_MB = 60.0     # ...or below this whatever the swap
MEM_GUARD_GRACE_S = 15.0     # then this long to unwind before the process is ended


MEM_LOG = [False]            # True: log what each trim_memory() gave back


def _rss_mb():
    try:
        with open("/proc/self/status") as fh:
            for line in fh:
                if line.startswith("VmRSS"):
                    return int(line.split()[1]) / 1024.0
    except (IOError, ValueError):
        pass
    return 0.0


def trim_memory(label="", log=print):
    """Hand freed memory back to the system. The scan lines arrive as tens of
    thousands of small arrays; once they are stacked and freed the C heap
    keeps their pages (they are scattered between live blocks), so the
    program's footprint stays far above what it is using. malloc_trim
    releases them."""
    import gc
    before = _rss_mb() if MEM_LOG[0] else 0.0
    gc.collect()
    try:
        import ctypes
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (OSError, AttributeError):
        pass
    if MEM_LOG[0]:
        log("memory: %s: %.0f -> %.0f MB" % (label, before, _rss_mb()))


def stack_rows(parts):
    """np.vstack(parts) without holding everything twice: each part is freed
    as it is copied in. `parts` (a list) is emptied."""
    out = np.empty((sum(len(a) for a in parts),) + parts[0].shape[1:], parts[0].dtype)
    k0 = 0
    for k in range(len(parts)):
        out[k0:k0 + len(parts[k])] = parts[k]
        k0 += len(parts[k])
        parts[k] = None
    return out


def memory_is_short():
    avail, swap_free, swap_total = memory_left_mb()
    if avail < MEM_FLOOR_HARD_MB:
        return True
    return avail < MEM_FLOOR_MB and swap_free <= 0.5 * swap_total


class _LowMemory(BaseException):
    """Raised inside the processing thread by MemoryGuard (BaseException so
    that no `except Exception` on the way out swallows it)."""


class MemoryGuard(object):
    """with MemoryGuard(log): ...  — stops the enclosed work with a
    RuntimeError when the computer is about to run out of memory. If the work
    cannot be interrupted (a long call into numpy/OpenCV, or waiting on worker
    processes) and memory stays short, the whole process is ended instead:
    losing the job is better than losing the machine."""

    def __init__(self, log=print, poll_s=0.5):
        self.log, self.poll_s = log, poll_s
        self.tripped = False

    def __enter__(self):
        import threading
        self._tid = threading.get_ident()
        self._stop = threading.Event()
        self._th = threading.Thread(target=self._watch, daemon=True)
        self._th.start()
        return self

    def _watch(self):
        import ctypes
        while not self._stop.wait(self.poll_s):
            if not memory_is_short():
                continue
            self.tripped = True
            ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(self._tid),
                                                       ctypes.py_object(_LowMemory))
            if self._stop.wait(MEM_GUARD_GRACE_S):
                return
            while not self._stop.wait(self.poll_s):
                if memory_is_short():
                    try:
                        self.log("out of memory and processing could not be stopped: "
                                 "ending the scanner program to keep the computer running")
                        sys.stdout.flush()
                    except Exception:
                        pass
                    os._exit(75)

    def __exit__(self, etype, exc, tb):
        self._stop.set()
        self._th.join()
        if etype is not None and issubclass(etype, _LowMemory):
            raise RuntimeError("stopped: this computer was about to run out of memory. "
                               "The frames are kept; close other programs and process the "
                               "scan again, or use a lower detail") from None
        return False


def process_dir(capdir, signal=None, log=print, progress=None, precomputed=None,
                patch_precomputed=None, detail=None):
    """_process_dir under a MemoryGuard (see there), with the calibration of
    the mounting position the scan was made in (SIDE)."""
    try:
        with open(os.path.join(capdir, "manifest.json")) as fh:
            m = json.load(fh)
    except (IOError, ValueError):
        m = {}
    SIDE[0] = None
    if m.get("mount") == "side":
        SIDE[0] = {"view_axis": m.get("view_axis", "x"), "view_sign": m.get("view_sign", -1.0),
                   "camera_above": m.get("camera_above", True)}
    try:
        with MemoryGuard(log):
            return _process_dir(capdir, signal, log, progress, precomputed,
                                patch_precomputed, detail)
    finally:
        SIDE[0] = None


def _process_dir(capdir, signal=None, log=print, progress=None, precomputed=None,
                 patch_precomputed=None, detail=None):
    """Triangulate a sweep capture directory. Returns the stats dict (also
    written to scan.json).

    precomputed: Live.raw from the capture — shots already triangulated
    during the scan are reused instead of being recomputed.
    detail: "standard" / "fine" (see DETAIL) — written to the manifest;
    None keeps what the manifest says."""
    mpath = os.path.join(capdir, "manifest.json")
    with open(mpath) as fh:
        man = json.load(fh)
    if detail is not None and detail != man.get("detail"):
        if detail not in DETAIL:
            raise ValueError("detail must be one of %s" % ", ".join(DETAIL))
        man["detail"] = detail
        with open(mpath, "w") as fh:
            json.dump(man, fh)
    detail = man.get("detail") or "standard"
    if man.get("kind") not in ("continuous", "cross"):
        detail = "standard"
    # Too big for this computer? A 6-row, 22 in scan at Best ran the 4 GB Pi
    # out of memory and froze it (2026-11-30). Fall back to Standard (a
    # quarter of the points) or refuse, rather than start.
    too_large_for = None
    if man.get("kind") == "continuous" and man.get("shots"):
        avail = MEM_HEADROOM * memory_available_mb()
        need = memory_needed_mb(man, detail)
        if need > avail and detail != "standard" and memory_needed_mb(man, "standard") <= avail:
            log("this scan needs about %.1f GB to process at %s detail and %.1f GB is free: "
                "processing it at standard detail instead" % (need / 1024, detail, avail / 1024))
            too_large_for, detail = detail, "standard"
        elif need > avail:
            raise RuntimeError("this scan is too large to process here: it needs about %.1f GB "
                               "of memory and %.1f GB is free. The frames are kept; process it "
                               "on a larger computer or scan a smaller area"
                               % (need / 1024, avail / 1024))
    dcfg = DETAIL[detail]
    if dcfg["line_step_in"]:                 # in memory only: the manifest keeps its own
        man = dict(man, line_step_in=min(float(man.get("line_step_in") or 1.0),
                                         dcfg["line_step_in"]))
    man = dict(man, _average=bool(dcfg.get("average")),
               _enrich_averaged=bool(dcfg.get("enrich_averaged")))
    import scan_settings
    adaptive = str(scan_settings.load().get("surface_adaptive") or "off")
    half_path = os.path.join(capdir, HALF_DIFF_FILE)
    if os.path.exists(half_path):
        os.remove(half_path)                 # of an earlier processing
    # the measured noise of the points, for surface_features: only where the
    # frames are averaged, and not for scans whose points are moved about
    # after triangulation (two directions, objects beside the machine)
    # each line's points spread over the travel of its frames (trial setting)
    if scan_settings.load().get("frame_dither") and dcfg.get("average") \
            and man.get("kind") != "cross":
        man = dict(man, _dither=True)
    if adaptive in ("maps", "on") and dcfg.get("smooth") and dcfg.get("average") \
            and man.get("kind") != "cross" and man.get("mount") != "side":
        man = dict(man, _halves=half_path)
    if man.get("kind") == "cross":
        P, registration, n_shots, signal, colour = _cross_points(capdir, man, signal, log,
                                                                 progress)
        multi = True                    # two viewing directions: median surface
    else:
        P, registration, multi, n_shots, signal, colour = _gather_points(
            capdir, man, signal, log, progress, precomputed, patch_precomputed)
    if len(P) < 100:
        raise RuntimeError("only %d stripe points found" % len(P))

    side = man.get("mount") == "side"
    grid_axis = "y" if side else man.get("axis", "y")       # the sweep, in the frame P is in
    z = P[:, 2]
    if side:
        # No table behind an object beside the machine, and nothing to level
        # to: the machine's own axes are the reference. Depth is counted
        # from the farthest thing seen (a wall or backdrop, if there is one).
        P[:, 2] -= np.percentile(z, 0.5)
        table = None
    else:
        # Flat levels = histogram peaks holding >= 5% of the points. The table
        # is the LOWEST such level (a large part's top can outnumber the table).
        hist, edges = np.histogram(z, bins=np.arange(z.min(), z.max() + 1.0, 1.0))
        big = np.nonzero(hist >= 0.05 * len(z))[0]
        zt = edges[big[0] if len(big) else np.argmax(hist)] + 0.5
        zt = np.median(z[np.abs(z - zt) < 2.0])
        tab_co, tab_rms = plane_z(P[np.abs(z - zt) < 2.0])
        P[:, 2] -= P[:, 0] * tab_co[0] + P[:, 1] * tab_co[1] + tab_co[2]   # level to the table
        table = {"rms_mm": round(tab_rms, 3),
                 "tilt_x_deg": round(float(np.degrees(np.arctan(tab_co[0]))), 3),
                 "tilt_y_deg": round(float(np.degrees(np.arctan(tab_co[1]))), 3)}
    stats = {
        "n_shots": n_shots, "n_points": int(len(P)), "signal": signal,
        "laser_color": colour,
        "table": table,
        "registration": registration,
        "bounds_mm": {"min": np.round(P[:, :3].min(0), 2).tolist(),
                      "max": np.round(P[:, :3].max(0), 2).tolist()},
        "top": None,
    }
    sc = man.get("row_selfcal")
    if sc:
        # the head's seating as the rows' overlap showed it (row_selfcal_*)
        dm = float(man.get("row_spacing") or 0) * IN_TO_MM
        tilt_deg = float(np.degrees(np.arctan(sc.get("b0", 0.0))))
        turn_deg = float(np.degrees(sc.get("g", 0.0)))
        stats["selfcal"] = {
            "tilt_deg": round(tilt_deg, 3),
            "tilt_per_100mm_deg": round(float(np.degrees(np.arctan(sc.get("b1", 0.0) * 100))), 3),
            "turn_deg": round(turn_deg, 3),
            "step_mm": round(sc.get("b0", 0.0) * dm, 2) if dm else None,
            "shifts_mm": sc.get("shifts_mm"),
            "shift_unknown": bool(sc.get("shift_unknown")),
            "residual_mm": sc.get("residual_mm"),
            "recalibrate": bool(abs(tilt_deg) > SELFCAL_WARN_DEG or abs(turn_deg) > SELFCAL_WARN_DEG)}
        if stats["selfcal"]["recalibrate"]:
            log("the head seems seated differently from its calibration (%.2f deg along the "
                "line, %.2f deg in plan): corrected from the rows' overlap; recalibrate if "
                "this stays" % (tilt_deg, turn_deg))
    if side:
        # model X/Y/Z in machine axes (rows of the matrix): how to get back
        stats["mount"] = "side"
        stats["view"] = man.get("_view")
        stats["model_axes"] = man.get("_model_axes")
        log("side scan: not levelled; depth 0 is the farthest surface seen")
    else:
        log("table: plane rms %.3f mm, tilt %.2f deg in X, %.2f deg in Y (levelled out)"
            % (tab_rms, table["tilt_x_deg"], table["tilt_y_deg"]))

    # top: the most populated level clearly above the table
    hi = P[P[:, 2] > 5.0]
    if len(hi) > 100:
        zh = hi[:, 2]
        hh, he = np.histogram(zh, bins=np.arange(zh.min(), zh.max() + 1.0, 1.0))
        top = he[np.argmax(hh)] + 0.5
        top = np.median(zh[np.abs(zh - top) < 2.0])
        topP = hi[np.abs(zh - top) < 2.0]
        co, rms = plane_z(topP)
        topP = topP[np.abs(topP[:, 2] - (topP[:, :2] @ co[:2] + co[2])) < 3 * rms]
        h = float(np.median(topP[:, 2]))
        ext = {}
        for lab, k in (("x", 0), ("y", 1)):
            lo, hi_ = np.percentile(topP[:, k], [0.5, 99.5])
            ext[lab] = [round(float(lo), 2), round(float(hi_), 2)]
        stats["top"] = {"height_mm": round(h, 3), "n_points": int(len(topP)),
                        "rms_mm": round(rms, 3),
                        "tilt_x_deg": round(float(np.degrees(np.arctan(co[0]))), 3),
                        "tilt_y_deg": round(float(np.degrees(np.arctan(co[1]))), 3),
                        "extent_mm": ext}
        log("top:   %d pts, height %.2f mm (%.4f in), plane rms %.3f mm, tilt %.2f / %.2f deg"
            % (len(topP), h, h / IN_TO_MM, rms, stats["top"]["tilt_x_deg"],
               stats["top"]["tilt_y_deg"]))
        for lab in ("x", "y"):
            lo, hi_ = ext[lab]
            log("  top extent %s: %.1f .. %.1f mm  -> %.1f mm (%.3f in)"
                % (lab.upper(), lo, hi_, hi_ - lo, (hi_ - lo) / IN_TO_MM))

    hi = zh = topP = z = None
    trim_memory("before texture", log)
    # texture: the photo pass sampled at the pixels the points were measured at
    wall_in = None
    if P.shape[1] > 4:
        import texture
        shots_t, sid_t = _TEX_STASH.pop(capdir)
        try:
            stats["texture"] = texture.build(capdir, man, shots_t, P, sid_t, log, progress)
            wall_in = (shots_t, sid_t, P[:, 4:6].astype(np.float32))
        except Exception as e:
            log("texture: not built (%s)" % e)
            stats["texture"] = {"error": str(e)}
        P = np.ascontiguousarray(P[:, :4])
        trim_memory("texture built", log)

    # outputs
    np.save(os.path.join(capdir, "points.npy"), P)
    P[:, :3].astype("<f4").tofile(os.path.join(capdir, "points.bin"))
    write_ply(os.path.join(capdir, "cloud.ply"), P)
    src = None                      # which direction each point is from (they are stored in that order)
    if multi and registration and sum(r.get("n_points", 0) for r in registration) == len(P):
        src = np.repeat(np.arange(len(registration)), [r["n_points"] for r in registration])
    grid, lo = height_grid(P, dcfg["cell_mm"], "both" if multi else grid_axis,
                           max_gap_mm=dcfg["max_gap_mm"], src=src,
                           agg=dcfg["agg"] or ("median" if multi else "max"))
    if FILL_SHADOWS[0]:
        n_fill = fill_shadows(grid, dcfg["cell_mm"], grid_axis)
        stats["shadow_cells_filled"] = int(n_fill)
        log("surface: %d cells in the shadow of drop-offs closed with vertical faces "
            "(%.0f mm2)" % (n_fill, n_fill * dcfg["cell_mm"] ** 2))
    if dcfg.get("smooth"):
        strong = bool(scan_settings.load().get("surface_smooth_strong"))
        smoothed = None
        if man.get("_halves"):
            try:
                smoothed = _adaptive_surface(capdir, grid, lo, dcfg, grid_axis, adaptive, stats, log)
            except Exception as e:
                log("surface: features not worked out (%s)" % e)
                stats["features"] = {"error": str(e)}
            if os.path.exists(half_path):
                os.remove(half_path)
        if smoothed is not None:
            grid = smoothed
            stats["smooth"] = "adaptive"
        else:
            grid = (smooth_surface_strong if strong else smooth_surface)(grid, dcfg["cell_mm"])
            stats["smooth"] = "strong" if strong else "standard"
    if scan_settings.load().get("edge_subcell"):
        # edges that cross the grid at an angle, placed between its cells
        try:
            import edge_place
            grid, placed = edge_place.straighten(grid, dcfg["cell_mm"])
            stats["edges_placed"] = placed
            log("surface: %d cells of edge placed between the grid's cells (of %d found)"
                % (placed["placed"], placed["edge_cells"]))
        except Exception as e:
            log("surface: edges not placed (%s)" % e)
            stats["edges_placed"] = {"error": str(e)}
    stats["detail"] = detail
    if man.get("edge_enriched"):
        stats["edge_enriched"] = man["edge_enriched"]
    if too_large_for:
        stats["too_large_for"] = too_large_for
    grid.astype("<f4").tofile(os.path.join(capdir, "surface.bin"))
    stats["surface"] = {"cell_mm": dcfg["cell_mm"], "origin_mm": lo.tolist(),
                        "width": int(grid.shape[1]), "height": int(grid.shape[0])}
    for f in ("walls.jpg", "walls.bin"):             # of an earlier processing
        if os.path.exists(os.path.join(capdir, f)):
            os.remove(os.path.join(capdir, f))
    if wall_in is not None:
        # steep faces: painted from the photo frames that look at them
        trim_memory("before walls", log)
        try:
            import texture
            import walltex
            with open(os.path.join(capdir, texture.TEX_DIR, "texture.json")) as fh:
                tex = json.load(fh)
            tx = stats["texture"]
            walls = (WALL_HOOK[0] or walltex.build)(
                capdir, tex, wall_in[0], P, wall_in[1],
                grid.astype(np.float32), lo, dcfg["cell_mm"], tx["texel_mm"],
                cv2.imread(os.path.join(capdir, "texture.jpg")), tx["origin_mm"], log, progress,
                rc=wall_in[2])
            if walls:
                tx["walls"] = walls
        except Exception as e:
            log("walls: not painted (%s)" % e)
        wall_in = None
    if "walltex" in sys.modules:
        sys.modules["walltex"].SHARE.pop(capdir, None)
    v = np.nan_to_num((grid - np.nanmin(grid)) /
                      max(float(np.nanmax(grid) - np.nanmin(grid)), 1e-6) * 255)
    img = cv2.applyColorMap(v.astype(np.uint8), cv2.COLORMAP_JET)
    img[np.isnan(grid)] = 0
    cv2.imwrite(os.path.join(capdir, "heightmap.png"), cv2.flip(img, 0))   # +Y up
    # holes with the same surface all round: dark or shiny print that returned
    # no light at the scan exposure (gaps.dark_holes) - the app then offers
    # the dark-surfaces pass (continuous.run_dark_pass)
    try:
        import gaps
        lstep = IN_TO_MM * float(man.get("step") or man.get("line_step_in") or 0.01)
        dh = gaps.dark_holes(P[:, :3], lstep)
        dh["pass_done"] = bool(man.get("dark_pass"))
        dh["can_add"] = (man.get("kind") == "continuous" and man.get("mount") != "side"
                         and not man.get("dark_pass"))
        stats["dark_holes"] = dh
        if dh["blobs"]:
            log("dark surfaces: %d holes, %.0f mm2 (%.1f%% of the surface) with the same height "
                "all round%s" % (dh["blobs"], dh["area_mm2"], 100 * dh["fraction"],
                                 " (dark or shiny) - suggest the dark-surfaces pass" if dh["suggest"] else ""))
    except Exception as e:
        log("dark surfaces: not checked (%s)" % e)
    stats["processed"] = time.strftime("%Y-%m-%d %H:%M:%S")
    with open(os.path.join(capdir, "scan.json"), "w") as fh:
        json.dump(stats, fh, indent=2)
    log("wrote points.bin, surface.bin, cloud.ply, heightmap.png, scan.json in %s" % capdir)
    import viewcache                # the app's compact copies of them
    viewcache.warm(capdir, log=log)
    return stats


def orientation_matrix(rotate_deg, pitch_deg):
    """The model's reorientation (the app's Rotate / Pitch controls): turn
    about the vertical (Z) first, then tilt about machine X. The viewer does
    the same (THREE Euler XYZ with y = 0)."""
    a, b = np.radians(float(rotate_deg or 0)), np.radians(float(pitch_deg or 0))
    Rz = np.array([[np.cos(a), -np.sin(a), 0], [np.sin(a), np.cos(a), 0], [0, 0, 1]])
    Rx = np.array([[1, 0, 0], [0, np.cos(b), -np.sin(b)], [0, np.sin(b), np.cos(b)]])
    return Rx @ Rz


def orientation_pivot(bounds_mm):
    """What the model turns about: the middle of the scan in plan, at table
    level (the same point the viewer uses, from scan.json's bounds)."""
    lo, hi = bounds_mm["min"], bounds_mm["max"]
    return np.array([(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, 0.0])


def reorient_grid(g, cell, ox, oy, R, pivot):
    """A height grid (NaN = no data; cell centres at ox + c*cell, oy + r*cell)
    turned by R about pivot and gridded again as seen from above: the highest
    point landing in each cell. A tilted surface is stretched where it was
    steep, so single-cell pinholes between landed points are closed from
    their neighbours; larger openings stay empty.
    -> (grid, ox, oy)"""
    import cv2
    rr, cc = np.nonzero(np.isfinite(g))
    P = np.stack([ox + cc * cell, oy + rr * cell, g[rr, cc]], 1)
    Q = (P - pivot) @ R.T + pivot
    lo = Q[:, :2].min(0)
    ci = np.round((Q[:, 0] - lo[0]) / cell).astype(int)
    ri = np.round((Q[:, 1] - lo[1]) / cell).astype(int)
    out = np.full((ri.max() + 1, ci.max() + 1), -np.inf)
    np.maximum.at(out, (ri, ci), Q[:, 2])
    for _ in range(2):
        hole = ~np.isfinite(out)
        if not hole.any():
            break
        near = cv2.dilate(np.where(hole, -1e9, out).astype(np.float32), np.ones((3, 3), np.uint8))
        fill = hole & (near > -1e8)
        out[fill] = near[fill]
    out[~np.isfinite(out)] = np.nan
    return out, float(lo[0]), float(lo[1])


def surface_stl(capdir, crop="part", base_mm=2.0, margin_mm=5.0, part_min_mm=3.0, floor_mm=None,
                orient=None):
    """Binary STL (bytes) of the scan's height surface as a closed solid:
    the surface on top, vertical walls around the edge, and a flat bottom
    base_mm below the table (z = 0 is the table). mm, machine X/Y axes.

    crop="part": only the area where the surface rises more than
    part_min_mm above the table, plus margin_mm; "all": the whole grid.
    Cells with no data (laser shadows, gaps) are filled at table level so
    the solid is watertight.

    floor_mm (the scan's "discard below" plane, trim.json): everything under
    that height is left out - the surface is flattened to the plane there,
    the part is whatever rises part_min_mm above the PLANE, and the bottom
    is base_mm below the plane instead of below the table.

    orient ({"rotate_deg", "pitch_deg"}, the scan's saved reorientation):
    the surface is turned first (reorient_grid) and everything else - the
    plane, the crop, the base - applies to the turned model.
    """
    with open(os.path.join(capdir, "scan.json")) as fh:
        scan = json.load(fh)
    meta = dict(scan["surface"])
    H, W, cell = meta["height"], meta["width"], meta["cell_mm"]
    import retouch                      # the operator's brush strokes, if any
    g = retouch.surface(capdir)[0].astype(np.float32)
    if orient and (orient.get("rotate_deg") or orient.get("pitch_deg")):
        g0x, g0y = meta["origin_mm"][0] + cell / 2, meta["origin_mm"][1] + cell / 2
        bounds = scan.get("bounds_mm") or {
            "min": [g0x, g0y, 0], "max": [g0x + (W - 1) * cell, g0y + (H - 1) * cell, 0]}
        g, nx, ny = reorient_grid(g.astype(np.float64), cell, g0x, g0y,
                                  orientation_matrix(orient.get("rotate_deg"), orient.get("pitch_deg")),
                                  orientation_pivot(bounds))
        H, W = g.shape
        meta["origin_mm"] = [nx - cell / 2, ny - cell / 2]
    g = np.where(np.isfinite(g), g, 0.0).astype(np.float64)
    floor = 0.0
    if floor_mm is not None:
        floor = float(floor_mm)
        g = np.maximum(g, floor)
    r0, r1, c0, c1 = 0, H, 0, W
    if crop == "part":
        rr, cc = np.nonzero(g > floor + part_min_mm)
        if len(rr):
            m = int(np.ceil(margin_mm / cell))
            r0, r1 = max(0, rr.min() - m), min(H, rr.max() + m + 1)
            c0, c1 = max(0, cc.min() - m), min(W, cc.max() + m + 1)
    g = g[r0:r1, c0:c1]
    H, W = g.shape
    if H < 2 or W < 2:
        raise RuntimeError("surface too small to export")
    ox = meta["origin_mm"][0] + (c0 + 0.5) * cell
    oy = meta["origin_mm"][1] + (r0 + 0.5) * cell
    zb = (floor if floor_mm is not None else min(0.0, float(g.min()))) - base_mm

    xs = ox + cell * np.arange(W)
    ys = oy + cell * np.arange(H)
    X, Y = np.meshgrid(xs, ys)                         # (H, W), rows = Y
    top = np.stack([X, Y, g], -1).reshape(-1, 3)
    idx = np.arange(H * W).reshape(H, W)
    a, b = idx[:-1, :-1].ravel(), idx[:-1, 1:].ravel()
    d, e = idx[1:, :-1].ravel(), idx[1:, 1:].ravel()
    tris = [np.stack([top[a], top[b], top[e]], 1),      # normals +Z
            np.stack([top[a], top[e], top[d]], 1)]

    # boundary loop, counter-clockwise seen from above
    loop = np.r_[idx[0, :], idx[1:, -1], idx[-1, -2::-1], idx[-2:0:-1, 0]]
    p, q = top[loop], top[np.roll(loop, -1)]
    pb, qb = p.copy(), q.copy()
    pb[:, 2] = zb
    qb[:, 2] = zb
    tris += [np.stack([p, pb, qb], 1), np.stack([p, qb, q], 1)]   # walls, outward
    ctr = np.array([xs.mean(), ys.mean(), zb])
    tris.append(np.stack([np.broadcast_to(ctr, pb.shape), qb, pb], 1))  # bottom, -Z

    T = np.concatenate(tris).astype(np.float32)        # (N, 3 vertices, 3)
    n = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    rec = np.zeros(len(T), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")])
    rec["n"], rec["v"] = n, T
    header = ("scanner surface %s crop=%s base=%.1fmm" % (
        os.path.basename(os.path.normpath(capdir)), crop, base_mm)).encode()[:80].ljust(80, b" ")
    return header + np.uint32(len(T)).tobytes() + rec.tobytes()


def process(args):
    process_dir(args.capdir, args.signal)


def stl(args):
    data = surface_stl(args.capdir, "all" if args.all else "part", args.base)
    out = args.out or os.path.join(args.capdir, "surface.stl")
    with open(out, "wb") as fh:
        fh.write(data)
    print("wrote %s (%d triangles)" % (out, (len(data) - 84) // 50))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("capture")
    c.add_argument("name")
    c.add_argument("--axis", default="y")
    c.add_argument("--start", type=float, default=-0.5)
    c.add_argument("--end", type=float, default=5.5)
    c.add_argument("--step", type=float, default=0.1)
    c.add_argument("--mode", default="job", choices=("job", "steps"),
                   help="job: one gcode program for the whole sweep (default); "
                        "steps: one /code call per move/output (older)")
    c.set_defaults(fn=capture)
    p = sub.add_parser("process")
    p.add_argument("capdir")
    p.add_argument("--signal", default=None, choices=("r", "rg"),
                   help="stripe signal (see stripe.extract); default by laser colour")
    p.set_defaults(fn=process)
    t = sub.add_parser("stl", help="export the surface as a closed STL solid")
    t.add_argument("capdir")
    t.add_argument("--all", action="store_true", help="whole scan, not just the part")
    t.add_argument("--base", type=float, default=2.0, help="base thickness below table, mm")
    t.add_argument("--out")
    t.set_defaults(fn=stl)
    a = ap.parse_args()
    a.fn(a)
