"""Continuous laser-on sweep: the head moves at constant feed with the laser
on while the camera records every frame (option A, 2026-11-08).

Stop-and-go sweeps spend ~1.7 s per line (dwell laser off, dwell on);
here an 8.5 in sweep at 0.3 in/s takes ~30 s with a line every ~0.01 in
(30 fps). There is no laser-off reference: the stripe is found in each
laser-on frame alone (stripe.extract_on_only).

Two-pass option (2026-11-24): the same sweep is made twice in one job,
first with the laser off, then with it on. Every frame of both passes gets
a position from its own pass's fit (same direction and speed, so the
latency constant is the same in both and cancels), and each laser-on frame
is processed against the laser-off frames taken at the same place — the
two nearest, blended by position — with the off/on method of the
stop-and-go sweeps (sweep._stripe_points).

Timing. Frames carry the camera's buffer timestamp (CLOCK_MONOTONIC, ~16 ms
before the frame reaches us). Machine position comes from /status, polled
on a thread; reports arrive every ~100 ms with some delay. Over the
constant-feed part of the move position is linear in time, so a straight
line fitted to (arrival time, position) gives the position at any frame
time; one constant, latency_ms (settings: continuous_latency_ms), absorbs
what's left (status delay vs frame exposure). Calibrate it by scanning a
sharp edge in both directions (latency error shows up as a shift of
2 * speed * error between the two).

Capture writes the raw JPEG of every frame (no decoding during the scan);
processing (process_continuous) decodes and triangulates them afterwards
on all cores.
"""

import json
import os
import threading
import warnings
import time

import cv2
import numpy as np

import jpegband
import stripe

IN_TO_MM = 25.4
AXES = ("x", "y", "z")
RUN_IN = 0.3          # inches before/after the scan range (reach constant feed)


class _StatusLog(threading.Thread):
    def __init__(self, fabmo, period=0.02):
        threading.Thread.__init__(self, daemon=True)
        self.fabmo, self.period = fabmo, period
        self.stop = threading.Event()
        self.rows = []                 # (t_arrival_monotonic, x, y, z, out9?, state)
        self.last = None
        self.out_key = None

    def run(self):
        while not self.stop.is_set():
            try:
                s = self.fabmo.status()
                t = time.monotonic()
                self.last = s
                self.rows.append((t, s["posx"], s["posy"], s["posz"],
                                  s.get(self.out_key) if self.out_key else None, s["state"]))
            except Exception:
                pass
            time.sleep(self.period)


class _FrameLog(threading.Thread):
    """Grabs every frame as raw JPEG to disk with its buffer timestamp."""

    def __init__(self, cap, outdir):
        threading.Thread.__init__(self, daemon=True)
        self.cap, self.outdir = cap, outdir
        self.stop = threading.Event()
        self.record = threading.Event()
        self.frames = []               # (t_frame_monotonic_s, file), laser on
        self.frames_off = []           # same, laser-off pass (two-pass sweeps)
        self.tag = "on"                # which pass is being recorded
        self.n = 0
        self.bad = 0                   # damaged frames skipped
        self.error = None              # a frame could not be written (disk full?)

    def run(self):
        while not self.stop.is_set():
            if not self.cap.grab():
                time.sleep(0.005)
                continue
            tag = self.tag
            if not self.record.is_set():
                continue
            ts = self.cap.get(cv2.CAP_PROP_POS_MSEC) / 1000.0
            ok, buf = self.cap.retrieve()
            if not ok or buf is None:
                continue
            data = buf.tobytes()
            if data[-2:] != b"\xff\xd9":
                # damaged in transit (no end-of-image marker; about 1 frame in
                # 800 over the long USB cable). It would decode with its lower
                # part missing, which is where the laser line is.
                self.bad += 1
                continue
            off = tag == "off"
            f = ("o_%05d.jpg" % len(self.frames_off)) if off else ("f_%05d.jpg" % self.n)
            try:
                with open(os.path.join(self.outdir, f), "wb") as fh:
                    fh.write(data)
            except OSError as e:
                self.error = e         # the sweep's loop stops the machine
                return
            if off:
                self.frames_off.append((ts, f))
            else:
                self.frames.append((ts, f))
                self.n += 1


def open_raw(dev=None, fps=None):
    """Camera in raw-MJPEG mode (retrieve() returns the JPEG bytes). fps:
    60 for laser frames; 30 for the texture photo pass - its 30 ms exposure
    does not fit 60 fps: the camera then gives ~34 fps with a colour shift
    (red 10% down under this shop's light, 2026-12-03)."""
    import camera
    if fps is None:
        # a frame of more than ~15 ms exposure does not fit 60 fps (exposure
        # units are 100 us): the texture photos, and the dark-surface pass
        fps = 30 if camera.EXPOSURE_KIND[0] == "texture" or camera.exposure_value() > 150 else 60
    dev = dev or camera.find_device()
    camera.lock_controls(dev)
    for _ in range(4):
        cap = cv2.VideoCapture(dev, cv2.CAP_V4L2)
        if cap.isOpened():
            break
        cap.release()
        time.sleep(1.0)
    if not cap.isOpened():
        raise RuntimeError("could not open %s (camera busy?)" % dev)
    cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, camera.frame_size()[0])
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, camera.frame_size()[1])
    cap.set(cv2.CAP_PROP_FPS, fps)
    cap.set(cv2.CAP_PROP_CONVERT_RGB, 0)
    camera.apply_exposure(dev, cap)         # only takes effect once streaming
    return cap


def run_continuous(fabmo, cap, outdir, axis, start, end, speed_ips, laser_out,
                   latency_ms=0.0, progress=None, abort=None, log=print, reverse=False,
                   on_live=None, colour=None, two_pass=False, live_photo=None,
                   live_shift=None, live_head=None, extra=None):
    """Laser-on constant-feed sweep of `axis` from origin+start to
    origin+end (inches). Returns the manifest. Laser off and the job
    stopped on error/abort; the head returns to the start only on success.
    two_pass: first make the same sweep with the laser off (reference
    frames), then the laser-on one.
    axis "z": the head on its side scanning an object beside the machine
    (laser sheet level). The run-in is taken BELOW start as on the other
    axes, so a caller that must not go under the starting height passes
    start >= RUN_IN. extra: more keys for the manifest (mount, view_axis)."""
    ax = axis.lower()
    if ax not in AXES:
        raise ValueError("axis must be x, y or z")
    if end <= start or speed_ips <= 0 or speed_ips > 2.0:
        raise ValueError("need end > start and 0 < speed <= 2 in/s")
    s0 = fabmo.status()
    if s0["state"] != "idle":
        raise RuntimeError("machine is %s (must be idle)" % s0["state"])
    origin = fabmo.pose()
    a0 = origin[ax] + start - RUN_IN
    a1 = origin[ax] + end + RUN_IN
    pts = [(origin["x"], origin["y"])]
    if ax != "z":
        pts += [(a0, origin["y"]) if ax == "x" else (origin["x"], a0),
                (a1, origin["y"]) if ax == "x" else (origin["x"], a1)]
    fabmo.check_envelope(pts)
    if ax == "z":
        fabmo.check_axis("z", [a0, a1])
    os.makedirs(outdir, exist_ok=True)
    out = "out%d" % laser_out
    if colour is None:
        import sweep
        colour = sweep.laser_colour()
    A = ax.upper()
    b0, b1 = (a1, a0) if reverse else (a0, a1)       # reverse: sweep end -> start
    feed = "G1 F%.2f %s%.4f" % (speed_ips * 60.0, A, b1)
    prog = "\n".join([
        "G90", "M100 ({%s:0})" % out,
        "G0 %s%.4f" % (A, b0)] + ([
        "G4 P0.8", feed,                           # laser-off pass, same start and feed
        "G0 %s%.4f" % (A, b0)] if two_pass else []) + [
        "M100 ({%s:1})" % out, "G4 P0.8",          # laser on; camera exposure settles
        "G1 F%.2f %s%.4f" % (speed_ips * 60.0, A, b1),
        "M100 ({%s:0})" % out,
        ("G0 Z%.4f" % origin["z"]) if ax == "z" else
        "G0 X%.4f Y%.4f" % (origin["x"], origin["y"]),
    ]) + "\n"
    dur = (a1 - a0) / speed_ips * (2 if two_pass else 1)
    log("continuous: %sorigin %s; %s %+.3f..%+.3f in at %.2f in/s (~%.0f s), laser out%d"
        % ("two-pass, " if two_pass else "", origin, A, start, end, speed_ips, dur, laser_out))
    man = {"kind": "continuous", "units": "inches", "origin": origin, "axis": ax,
           "reverse": bool(reverse), "two_pass": bool(two_pass),
           "start": start, "end": end, "speed_ips": speed_ips, "laser_output": laser_out,
           "laser_color": colour, "latency_ms": latency_ms, "created": time.strftime("%Y-%m-%d %H:%M:%S"),
           "complete": False, "shots": []}
    man.update(extra or {})
    st = _StatusLog(fabmo)
    st.out_key = out
    fr = _FrameLog(cap, outdir)
    st.start()
    fr.start()
    live = None
    if on_live is not None:
        live = LiveCont(outdir, fr.frames, st.rows, ax, origin[ax] + start,
                        origin[ax] + start, origin[ax] + end, latency_ms,
                        est_lines=(end - start) / speed_ips * 6.5, colour=colour,
                        photo=live_photo, head=live_head)
        if live_shift is not None:      # this sweep's place in a scan of several
            live.shift = np.asarray(live_shift, np.float32)
        live.start()
        on_live(live)
    t0 = time.time()
    started = False
    try:
        time.sleep(0.5)
        fabmo.start_gcode(prog)
        started = True
        # record while the laser is on and the head is in the sweep
        # The laser-off pass is followed by position (reach the start, leave
        # it, reach the end); the laser-on pass by the laser output, as before.
        phase = "off: to start" if two_pass else "to start"
        dirn = 1.0 if b1 > b0 else -1.0
        far = 0.0                          # furthest reached in the laser-off pass
        off_win = [None, None]             # monotonic times of the laser-off pass
        man["off_window"] = off_win
        while True:
            if abort is not None and abort.is_set():
                raise _Abort()
            if fr.error is not None:    # sweeping on would record nothing
                raise fr.error
            s = st.last
            if s is not None:
                p = s["pos" + ax]
                on = s.get(out) == 1
                frac = max(0.0, min(1.0, abs(p - b0) / (a1 - a0)))
                if phase == "off: to start":
                    if abs(p - b0) < 0.01:
                        phase = "off: at start"
                elif phase == "off: at start":
                    if (p - b0) * dirn > 0.01:
                        fr.tag = "off"
                        off_win[0] = time.monotonic()
                        fr.record.set()
                        phase = "off: sweeping"
                elif phase == "off: sweeping":
                    far = max(far, (p - b0) * dirn)
                    # at the end, or already on the way back (the head sits
                    # within 0.01 in of the end for only a few reports)
                    if (b1 - p) * dirn < 0.01 or far - (p - b0) * dirn > 0.05:
                        fr.record.clear()
                        off_win[1] = time.monotonic()
                        fr.tag = "on"
                        phase = "to start"
                    elif progress:
                        progress(int(frac * 50), 100)
                else:
                    if on and not fr.record.is_set():
                        fr.record.set()
                        phase = "sweeping"
                    if fr.record.is_set() and not on and time.time() - t0 > 2:
                        break                               # laser off: sweep done
                if s["state"] in ("idle", "stopped", "dead") and time.time() - t0 > 2:
                    if phase == "sweeping":
                        break
                    raise RuntimeError("job ended before the sweep (%s)" % s["state"])
                if progress and phase == "sweeping":
                    progress(int(50 + frac * 50) if two_pass else int(frac * 100), 100)
            if time.time() - t0 > dur + 60:
                raise RuntimeError("sweep took too long")
            time.sleep(0.03)
        fr.record.clear()
        fabmo.wait_idle(timeout=60.0)
        man["complete"] = True
    except _Abort:
        log("continuous: aborted")
        raise
    finally:
        if live is not None:
            live.finish()
        fr.record.clear()
        fr.stop.set()
        st.stop.set()
        fr.join(timeout=2)
        st.join(timeout=2)
        try:
            if started and not man["complete"]:
                for _ in range(3):
                    if fabmo.status()["state"] == "idle":
                        break
                    fabmo.quit()
                    try:
                        fabmo.wait_idle(timeout=5.0)
                        break
                    except RuntimeError:
                        pass
        finally:
            try:
                fabmo.set_output(laser_out, 0)
            finally:
                man["status_log"] = [list(r[:5]) for r in st.rows]
                man["frames"] = [list(f) for f in fr.frames]
                if two_pass:
                    man["frames_off"] = [list(f) for f in fr.frames_off]
                man["duration_s"] = round(time.time() - t0, 1)
                _assign_poses(man, ax, a0, a1, latency_ms, log)
                with open(os.path.join(outdir, "manifest.json"), "w") as fh:
                    json.dump(man, fh)
    log("continuous: %d frames recorded%s, %d in range; %.0f s"
        % (len(man["frames"]),
           " (+ %d laser-off)" % len(man["frames_off"]) if two_pass else "",
           len(man["shots"]), man["duration_s"]))
    if fr.bad:
        log("continuous: %d damaged frames skipped" % fr.bad)
    man["bad_frames"] = fr.bad
    # The motion finished, but did the camera? A USB drop-out mid-sweep leaves
    # a short or empty frame list and nothing else goes wrong (PRS, 2026-11-29:
    # a 3-row scan "succeeded" with one third of a row). The stretches without
    # frames are listed in man["missing"]; fill_missing() sweeps them again.
    man["missing"] = missing_ranges([s["pose"][ax] for s in man["shots"]],
                                    origin[ax] + start, origin[ax] + end) \
        if man["complete"] else []
    if man["missing"]:
        log("continuous: no camera frames for %s %s in"
            % (A, ", ".join("%.2f..%.2f" % (a, b) for a, b in man["missing"])))
    with open(os.path.join(outdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    return man


def run_photo_sweep(fabmo, cap, outdir, axis, start, end, speed_ips, laser_out,
                    latency_ms=0.0, progress=None, abort=None, log=print, min_step_in=0.004):
    """One constant-feed sweep with the LASER OFF, recording frames for the
    texture (texture.py): same motion as run_continuous over origin+start ..
    origin+end, head back at the origin afterwards. Frames are kept at most
    every min_step_in. -> {"frames": [[position_in, file], ...], "fit": ...,
    "missing": [[a, b], ...], "complete": bool}"""
    ax = axis.lower()
    s0 = fabmo.status()
    if s0["state"] != "idle":
        raise RuntimeError("machine is %s (must be idle)" % s0["state"])
    origin = fabmo.pose()
    a0, a1 = origin[ax] + start - RUN_IN, origin[ax] + end + RUN_IN
    fabmo.check_envelope([(origin["x"], origin["y"]),
                          (a0, origin["y"]) if ax == "x" else (origin["x"], a0),
                          (a1, origin["y"]) if ax == "x" else (origin["x"], a1)])
    os.makedirs(outdir, exist_ok=True)
    out, A = "out%d" % laser_out, ax.upper()
    prog = "\n".join(["G90", "M100 ({%s:0})" % out, "G0 %s%.4f" % (A, a0), "G4 P0.8",
                      "G1 F%.2f %s%.4f" % (speed_ips * 60.0, A, a1),
                      "G0 X%.4f Y%.4f" % (origin["x"], origin["y"])]) + "\n"
    dur = (a1 - a0) / speed_ips
    st = _StatusLog(fabmo)
    st.out_key = out
    fr = _FrameLog(cap, outdir)
    fr.tag = "off"
    st.start()
    fr.start()
    res = {"origin": origin, "axis": ax, "start": start, "end": end, "speed_ips": speed_ips,
           "complete": False, "frames": [], "missing": [[origin[ax] + start, origin[ax] + end]]}
    t0, win, phase, far, started = time.time(), [None, None], "to start", 0.0, False
    try:
        time.sleep(0.5)
        fabmo.start_gcode(prog)
        started = True
        while True:
            if abort is not None and abort.is_set():
                raise _Abort()
            if fr.error is not None:    # sweeping on would record nothing
                raise fr.error
            s = st.last
            if s is not None:
                p = s["pos" + ax]
                if phase == "to start":
                    if abs(p - a0) < 0.01:
                        phase = "at start"
                elif phase == "at start":
                    if p - a0 > 0.01:
                        win[0] = time.monotonic()
                        fr.record.set()
                        phase = "sweeping"
                elif phase == "sweeping":
                    far = max(far, p - a0)
                    if a1 - p < 0.01 or far - (p - a0) > 0.05:
                        fr.record.clear()
                        win[1] = time.monotonic()
                        phase = "back"
                    elif progress:
                        progress(int(max(0.0, min(1.0, (p - a0) / (a1 - a0))) * 100), 100)
                if s["state"] in ("idle", "stopped", "dead") and time.time() - t0 > 2:
                    if phase == "back":
                        break
                    raise RuntimeError("job ended before the photo sweep (%s)" % s["state"])
            if time.time() - t0 > dur + 60:
                raise RuntimeError("photo sweep took too long")
            time.sleep(0.03)
        fabmo.wait_idle(timeout=60.0)
        res["complete"] = True
    finally:
        fr.record.clear()
        fr.stop.set()
        st.stop.set()
        fr.join(timeout=2)
        st.join(timeout=2)
        if started and not res["complete"]:
            try:
                for _ in range(3):
                    if fabmo.status()["state"] == "idle":
                        break
                    fabmo.quit()
                    try:
                        fabmo.wait_idle(timeout=5.0)
                        break
                    except RuntimeError:
                        pass
            except Exception:
                pass
    k = {"x": 1, "y": 2}[ax]
    lo, hi = origin[ax] + start - RUN_IN * 0.5, origin[ax] + end + RUN_IN * 0.5
    fit = _fit_rows([r for r in st.rows if win[0] <= r[0] <= win[1]], k, lo, hi)
    if isinstance(fit, str):
        raise RuntimeError("photo sweep: " + fit)
    v, c, rms, n = fit
    res["fit"] = {"speed_ips": v, "rms_in": rms, "n": n}
    lat = latency_ms / 1000.0
    last = None
    for ts, f in fr.frames_off:
        p = v * (ts + lat) + c
        keep = origin[ax] + start <= p <= origin[ax] + end and \
            (last is None or p - last >= min_step_in)
        if keep:
            res["frames"].append([float(p), f])
            last = p
        else:
            try:
                os.remove(os.path.join(outdir, f))
            except OSError:
                pass
    res["missing"] = missing_ranges([p for p, _ in res["frames"]],
                                    origin[ax] + start, origin[ax] + end)
    res["bad_frames"] = fr.bad
    log("photo sweep: %s %+.3f..%+.3f in at %.2f in/s, %d frames kept (every %.3f in)%s"
        % (A, start, end, speed_ips, len(res["frames"]),
           (end - start) / max(1, len(res["frames"])),
           ", MISSING %s" % res["missing"] if res["missing"] else ""))
    return res


GAP_MIN_IN = 0.03      # a stretch of sweep without frames counts as missing from here
RESCAN_MIN_IN = 1.0    # shortest re-sweep (the position fit needs a few seconds of reports)
RESCAN_PAD_IN = 0.1


def missing_ranges(positions, lo, hi):
    """Stretches of [lo, hi] (sweep axis, inches) with no frame: gaps
    between neighbouring frame positions well above the normal spacing,
    and whatever is uncovered at either end. -> [[a, b], ...]"""
    p = np.sort(np.asarray(positions, float))
    if len(p) < 2:
        return [[float(lo), float(hi)]]
    thr = max(GAP_MIN_IN, 4.0 * float(np.median(np.diff(p))))
    out = []
    if p[0] - lo > thr:
        out.append([float(lo), float(p[0])])
    for i in np.nonzero(np.diff(p) > thr)[0]:
        out.append([float(p[i]), float(p[i + 1])])
    if hi - p[-1] > thr:
        out.append([float(p[-1]), float(hi)])
    return out


def _row_items(man):
    """(row or None, row origin pose, sub-directory) for each row of a
    continuous manifest (single sweeps are one row in the scan folder)."""
    if "row_origins" in man:
        return [(r, o, "row%d" % r) for r, o in enumerate(man["row_origins"])]
    if int(man.get("rows", 1) or 1) > 1:        # row scans from before row_origins
        ax = man["axis"]
        out = []
        for r in range(int(man["rows"])):
            o = dict(next(s["pose"] for s in man["shots"] if s.get("row") == r))
            o[ax] = man["origin"][ax]
            out.append((r, o, "row%d" % r))
        return out
    return [(None, man["origin"], "")]


def update_missing(man):
    """Recompute man["missing"] from the shots now in the manifest:
    [{"row": r or None, "lo": .., "hi": ..}, ...] in gantry inches."""
    ax = man["axis"]
    out = []
    for r, o, _ in _row_items(man):
        pos = [s["pose"][ax] for s in man["shots"] if r is None or s.get("row") == r]
        for a, b in missing_ranges(pos, o[ax] + man["start"], o[ax] + man["end"]):
            out.append({"row": r, "lo": a, "hi": b})
    man["missing"] = out
    return out


def reopen_camera(cap_box, wait_s=30.0, abort=None, log=print):
    """cap_box: [cap, open_fn]. Close the handle (dead after a USB drop-out
    even though the camera itself is back within a second) and open the
    camera again, waiting for it to reappear."""
    try:
        cap_box[0].release()
    except Exception:
        pass
    t0, err = time.time(), None
    while time.time() - t0 < wait_s:
        if abort is not None and abort.is_set():
            raise _Abort()
        try:
            cap = cap_box[1]()
            for _ in range(40):                     # frames really arriving?
                if cap.grab():
                    cap_box[0] = cap
                    log("continuous: camera reopened after %.1f s" % (time.time() - t0))
                    return cap
                time.sleep(0.05)
            cap.release()
            err = "camera opens but gives no frames"
        except Exception as e:                      # not back yet
            err = str(e)
        time.sleep(1.0)
    raise RuntimeError("camera did not come back within %d s (%s)" % (wait_s, err))


def fill_missing(fabmo, cap_box, capdir, man, speed_ips=None, laser_out=None, latency_ms=None,
                 max_tries=2, progress=None, abort=None, log=print, on_live=None,
                 live_head=None, live_base=None):
    """Sweep again the stretches a continuous scan has no frames for
    (man["missing"], see update_missing) and add those frames to the scan.
    Works on single sweeps and on rows; the manifest in capdir is rewritten.
    Each stretch is widened to at least RESCAN_MIN_IN. The camera is reopened
    first: what causes these gaps is the camera dropping off USB.
    -> number of stretches swept again (man["missing"] holds what is left)."""
    ax = man["axis"]
    speed_ips = speed_ips or man["speed_ips"]
    laser_out = man["laser_output"] if laser_out is None else laser_out
    latency_ms = man.get("latency_ms", 0.0) if latency_ms is None else latency_ms
    rows = {r: (o, sub) for r, o, sub in _row_items(man)}
    done = 0
    home = fabmo.pose()                 # the head is put back here afterwards
    for attempt in range(max_tries):
        todo = update_missing(man)
        if not todo:
            break
        log("continuous: sweeping %d missing stretch%s again (try %d)"
            % (len(todo), "" if len(todo) == 1 else "es", attempt + 1))
        reopen_camera(cap_box, abort=abort, log=log)
        n0 = len(man.setdefault("rescans", []))
        for k, m in enumerate(todo):
            if abort is not None and abort.is_set():
                raise _Abort()
            o, sub = rows[m["row"]]
            lo, hi = o[ax] + man["start"], o[ax] + man["end"]
            a, b = m["lo"] - RESCAN_PAD_IN, m["hi"] + RESCAN_PAD_IN
            if b - a < RESCAN_MIN_IN:
                mid = (a + b) / 2
                a, b = mid - RESCAN_MIN_IN / 2, mid + RESCAN_MIN_IN / 2
            if a < lo:
                a, b = lo, min(hi, b + (lo - a))
            if b > hi:
                a, b = max(lo, a - (b - hi)), hi
            cur = fabmo.pose()
            if abs(cur["z"] - o["z"]) > 0.001:
                fabmo.goto(z=o["z"])
            if abs(cur["x"] - o["x"]) > 0.001 or abs(cur["y"] - o["y"]) > 0.001:
                fabmo.goto(x=o["x"], y=o["y"])
            name = os.path.join(sub, "rescan_%d" % (n0 + k + 1))

            def sub_progress(i, n, k=k):
                if progress:
                    progress(int((k + i / float(max(n, 1))) * 100 / len(todo)), 100)
            sm = run_continuous(fabmo, cap_box[0], os.path.join(capdir, name), ax,
                                a - o[ax], b - o[ax], speed_ips, laser_out, latency_ms,
                                sub_progress, abort, log, on_live=on_live,
                                colour=man.get("laser_color"), two_pass=bool(man.get("two_pass")),
                                live_shift=_axis_mm(ax, a - lo) + _axis_mm(
                                    "y" if ax == "x" else "x",
                                    o["y" if ax == "x" else "x"]
                                    - man["origin"]["y" if ax == "x" else "x"]) + (
                                    0 if live_base is None else np.asarray(live_base, np.float32)),
                                live_head=live_head)
            for s in sm["shots"]:
                if m["row"] is not None:
                    s["row"] = m["row"]
                for key in ("img_on", "off_a", "off_b"):
                    if s.get(key):
                        s[key] = name + "/" + s[key]
            man["shots"] += sm["shots"]
            man["rescans"].append({"row": m["row"], "lo": round(a, 4), "hi": round(b, 4),
                                   "dir": name, "frames": len(sm["shots"])})
            done += 1
            if sm["missing"]:                       # camera went again: reopen before the next
                reopen_camera(cap_box, abort=abort, log=log)
        # keep the shots of a row together and in sweep order
        man["shots"].sort(key=lambda s: (s.get("row") or 0, s["pose"][ax]))
        update_missing(man)
        with open(os.path.join(capdir, "manifest.json"), "w") as fh:
            json.dump(man, fh)
    left = update_missing(man)
    with open(os.path.join(capdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    if done:
        cur = fabmo.pose()
        if abs(cur["x"] - home["x"]) > 0.001 or abs(cur["y"] - home["y"]) > 0.001:
            fabmo.goto(x=home["x"], y=home["y"])
    if left:
        log("continuous: still no frames for %d stretch%s after %d tries"
            % (len(left), "" if len(left) == 1 else "es", max_tries))
    return done


def repeat_sweeps(fabmo, cap_box, capdir, man, repeats, speed_ips=None, laser_out=None,
                  latency_ms=None, progress=None, abort=None, log=print, on_live=None):
    """Sweep a finished continuous scan (single sweep or rows) again, in the
    same direction, until every row has been swept `repeats` times, and add
    the frames to the scan (repeat_<k>/ folders, manifest "repeats"). The
    extra frames only pay off with frame averaging ("best" detail): each
    processed line then averages the frames of all the sweeps near it.
    The head ends where it was. -> the manifest"""
    ax = man["axis"]
    speed_ips = speed_ips or man["speed_ips"]
    laser_out = man["laser_output"] if laser_out is None else laser_out
    latency_ms = man.get("latency_ms", 0.0) if latency_ms is None else latency_ms
    have = int(man.get("repeats", 1) or 1)
    rows = _row_items(man)
    home = fabmo.pose()
    todo = [(k, r, o, sub) for k in range(have + 1, int(repeats) + 1) for r, o, sub in rows]
    for n, (k, r, o, sub) in enumerate(todo):
        if abort is not None and abort.is_set():
            raise _Abort()
        cur = fabmo.pose()
        if abs(cur["z"] - o["z"]) > 0.001:
            fabmo.goto(z=o["z"])
        if abs(cur["x"] - o["x"]) > 0.001 or abs(cur["y"] - o["y"]) > 0.001:
            fabmo.goto(x=o["x"], y=o["y"])
        name = os.path.join(sub, "repeat_%d" % k)

        def sub_progress(i, m, n=n):
            if progress:
                progress(int((n + i / float(max(m, 1))) * 100 / len(todo)), 100)
        log("continuous: sweep %d of %d%s" % (k, repeats, "" if r is None else ", row %d" % r))
        sm = run_continuous(fabmo, cap_box[0], os.path.join(capdir, name), ax, man["start"],
                            man["end"], speed_ips, laser_out, latency_ms, sub_progress, abort,
                            log, on_live=on_live, colour=man.get("laser_color"),
                            two_pass=bool(man.get("two_pass")))
        if not sm["complete"]:
            break
        if sm["missing"] and cap_box[1] is not None:
            reopen_camera(cap_box, abort=abort, log=log)   # a drop-out: the first sweep covers it
        for s in sm["shots"]:
            if r is not None:
                s["row"] = r
            for key in ("img_on", "off_a", "off_b"):
                if s.get(key):
                    s[key] = name + "/" + s[key]
        man["shots"] += sm["shots"]
        if r is None or r == rows[-1][0]:
            man["repeats"] = k
    man["shots"].sort(key=lambda s: (s.get("row") or 0, s["pose"][ax]))
    with open(os.path.join(capdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    cur = fabmo.pose()
    if abs(cur["x"] - home["x"]) > 0.001 or abs(cur["y"] - home["y"]) > 0.001:
        fabmo.goto(x=home["x"], y=home["y"])
    return man


def missing_text(man):
    """Short description of what is still missing, or ''."""
    if man.get("kind") == "cross":
        ms = [m for p in man.get("passes", []) for m in p.get("missing") or []]
        A = "X/Y"
    else:
        ms = man.get("missing") or []
        A = man["axis"].upper()
    if not ms:
        return ""
    total = sum((m["hi"] - m["lo"]) if isinstance(m, dict) else (m[1] - m[0]) for m in ms)
    return "%d stretch%s of the sweep (%.1f in of %s) have no camera frames" % (
        len(ms), "" if len(ms) == 1 else "es", total, A)


def run_continuous_rows(fabmo, cap, outdir, axis, start, end, speed_ips, laser_out,
                        rows, row_spacing, row_start=0.0, latency_ms=0.0, progress=None,
                        abort=None, log=print, on_live=None, colour=None, two_pass=False,
                        max_rescans=2, live_photo=None, live_agg=None, live_head=None,
                        live_base=None, row_axis=None, extra=None):
    """Several continuous sweeps side by side: row r is made with the other
    axis at origin + row_start + r * row_spacing (inches). Each row is an
    ordinary run_continuous capture in <outdir>/row<r>; the returned (and
    written) manifest lists all their shots with "row" set, which is what
    sweep.process_dir needs to split the overlaps between rows. The head
    returns to where it started unless the scan was aborted or failed.

    cap: an open camera, or [camera, open_fn]. With an open_fn the camera
    is reopened after a row it dropped out of, and the stretches without
    frames are swept again at the end (fill_missing, up to max_rescans
    tries); the list then holds the handle in use. Without one, the gaps
    are only recorded in the manifest's "missing".

    axis "z" (head on its side, object beside the machine): the rows are
    sweeps up Z, stepped along row_axis ("x" or "y", the axis ACROSS the
    camera's view), which must then be given."""
    ax = axis.lower()
    if ax not in AXES:
        raise ValueError("axis must be x, y or z")
    rows = int(rows)
    if rows < 1 or (rows > 1 and row_spacing <= 0):
        raise ValueError("need rows >= 1 and a row spacing > 0")
    cap_box = cap if isinstance(cap, list) else [cap, None]
    other = (row_axis or ("y" if ax == "x" else "x")).lower()
    if other not in ("x", "y") or other == ax or (ax == "z" and not row_axis):
        raise ValueError("rows of a %s sweep cannot step along %r" % (ax.upper(), row_axis))
    if fabmo.status()["state"] != "idle":
        raise RuntimeError("machine is %s (must be idle)" % fabmo.status()["state"])
    origin = fabmo.pose()
    offs = [row_start + r * row_spacing for r in range(rows)]
    pts = []
    for d in offs:                      # every row checked before anything moves
        for a in (origin[ax] + start - RUN_IN, origin[ax] + end + RUN_IN):
            p = {"x": origin["x"], "y": origin["y"]}
            p[other] += d
            if ax != "z":
                p[ax] = a
            pts.append((p["x"], p["y"]))
    fabmo.check_envelope(pts)
    if ax == "z":
        fabmo.check_axis("z", [origin["z"] + start - RUN_IN, origin["z"] + end + RUN_IN])
    os.makedirs(outdir, exist_ok=True)
    log("continuous: %d rows at %s %s in from the start position"
        % (rows, other.upper(), ", ".join("%+.3f" % d for d in offs)))
    merged, done = None, False
    row_live = None
    if on_live is not None:
        # live_agg: the preview of a scan this is one pass of (run_cross);
        # live_head / live_base: the head's turn and this pass's place in it
        agg = live_agg if live_agg is not None else LiveRows(rows)

        def row_live(lv):               # the app keeps ONE preview for the whole scan
            first = agg.cur is None
            agg.add(lv)
            if first:
                on_live(agg)
    try:
        for r, d in enumerate(offs):
            if abort is not None and abort.is_set():
                raise _Abort()
            fabmo.goto(**{other: origin[other] + d})

            def row_progress(k, n, r=r):
                if progress:
                    progress(int((r + k / float(max(n, 1))) * 100 / rows), 100)
            man = run_continuous(fabmo, cap_box[0], os.path.join(outdir, "row%d" % r), ax,
                                 start, end, speed_ips, laser_out, latency_ms, row_progress,
                                 abort, log, on_live=row_live, colour=colour, two_pass=two_pass,
                                 live_photo=None if live_photo is None
                                 else (lambda p, r=r: live_photo(r, p)),
                                 live_shift=_axis_mm(other, d) + (
                                     0 if live_base is None else np.asarray(live_base, np.float32)),
                                 live_head=live_head, extra=extra)
            if merged is None:
                merged = {k: v for k, v in man.items()
                          if k not in ("status_log", "frames", "frames_off", "shots", "missing")}
                merged.update(origin=origin, shots=[], rows=rows, row_spacing=row_spacing,
                              row_start=row_start, row_axis=other, row_fits=[], row_origins=[],
                              bad_frames=0)
            merged["row_fits"].append(man.get("fit"))
            merged["row_origins"].append(man["origin"])
            merged["bad_frames"] += man.get("bad_frames", 0)
            if not man["complete"]:
                merged["complete"] = False
                break
            for s in man["shots"]:
                s["row"] = r
                for k in ("img_on", "off_a", "off_b"):
                    if s.get(k):
                        s[k] = "row%d/%s" % (r, s[k])
            merged["shots"] += man["shots"]
            if man["missing"] and cap_box[1] is not None and r < rows - 1:
                reopen_camera(cap_box, abort=abort, log=log)   # before the next row
        done = merged is not None and merged["complete"] and len(merged["row_origins"]) == rows
        if done:
            update_missing(merged)
            if merged["missing"] and cap_box[1] is not None:
                fill_missing(fabmo, cap_box, outdir, merged, speed_ips, laser_out, latency_ms,
                             max_rescans, None, abort, log, row_live, live_head=live_head,
                             live_base=live_base)
    finally:
        if merged is not None:
            merged["complete"] = bool(done)
            if not done:
                merged.setdefault("missing", [])
            with open(os.path.join(outdir, "manifest.json"), "w") as fh:
                json.dump(merged, fh)
    if done:
        fabmo.goto(**{"x": origin["x"], "y": origin["y"]})
    return merged


DARK_DIR = "dark"
DARK_PAIR_TOL_IN = 0.004     # a dark frame further than this along the sweep is not a pair


def run_dark_pass(fabmo, cap_box, outdir, man, speed_ips, laser_out, latency_ms=0.0,
                  progress=None, abort=None, log=print):
    """Sweep the same rows again with the laser on at the camera_exposure_dark
    setting (several times the scan exposure) into <outdir>/dark, and pair
    every frame of the scan with the dark-pass frame nearest it along the
    sweep (s["img_on2"]). Processing (_tri, stripe.add_dark_columns) then
    takes the scan frame's line and adds the dark frame's only in image
    columns the scan frame found nothing in: dark paint, black plastic.
    The scan exposure is kept low so that bright surfaces do not clip, and
    at it black print returns no more than noise (2026-12-09).

    man: the scan's manifest (run_continuous or run_continuous_rows), the
    head back at its origin. Updates man in place; returns the dark pass's
    manifest. Not for cross or side scans."""
    import camera
    ax = man["axis"]
    exp_scan, exp_dark = camera.exposure_value("scan"), camera.exposure_value("dark")
    origin = man["origin"]
    ddir = os.path.join(outdir, DARK_DIR)
    log("dark pass: exposure %d (scan %d), same sweep%s"
        % (exp_dark, exp_scan, " of %d rows" % man["rows"] if man.get("rows") else ""))
    camera.EXPOSURE_KIND[0] = "dark"
    try:
        reopen_camera(cap_box, abort=abort, log=log)        # picks up exposure (and 30 fps)
        time.sleep(1.0)
        cur = fabmo.pose()
        if abs(cur["x"] - origin["x"]) > 0.001 or abs(cur["y"] - origin["y"]) > 0.001:
            fabmo.goto(x=origin["x"], y=origin["y"])
        if man.get("rows"):
            dman = run_continuous_rows(
                fabmo, cap_box, ddir, ax, man["start"], man["end"], speed_ips, laser_out,
                man["rows"], man.get("row_spacing", 0.0), man.get("row_start", 0.0),
                latency_ms, progress, abort, log, colour=man.get("laser_color"),
                row_axis=man.get("row_axis"), max_rescans=0)
        else:
            dman = run_continuous(fabmo, cap_box[0], ddir, ax, man["start"], man["end"],
                                  speed_ips, laser_out, latency_ms, progress, abort, log,
                                  colour=man.get("laser_color"))
    finally:
        camera.EXPOSURE_KIND[0] = "scan"
    n = pair_dark(man, dman)
    man["dark_pass"] = {"exposure": exp_dark, "exposure_scan": exp_scan, "dir": DARK_DIR,
                        "complete": bool(dman.get("complete")), "paired": n,
                        "shots": len(man["shots"])}
    log("dark pass: %d of %d scan frames paired with a dark frame%s"
        % (n, len(man["shots"]), "" if dman.get("complete") else " (dark pass incomplete)"))
    return dman


def pair_dark(man, dman, tol=DARK_PAIR_TOL_IN):
    """Give each scan shot the dark-pass frame nearest it along the sweep, in
    the same row (s["img_on2"], path relative to the scan folder). Returns
    how many were paired."""
    ax = man["axis"]
    by_row = {}
    for d in dman.get("shots", []):
        by_row.setdefault(d.get("row"), []).append(d)
    idx = {}
    for r, ds in by_row.items():
        ds.sort(key=lambda d: d["pose"][ax])
        idx[r] = (np.array([d["pose"][ax] for d in ds]), ds)
    n = 0
    for s in man["shots"]:
        s.pop("img_on2", None)
        got = idx.get(s.get("row"))
        if got is None or not len(got[0]):
            continue
        pos, ds = got
        p = s["pose"][ax]
        k = int(np.clip(np.searchsorted(pos, p), 1, len(pos) - 1)) if len(pos) > 1 else 0
        if len(pos) > 1 and abs(pos[k - 1] - p) < abs(pos[k] - p):
            k -= 1
        if abs(pos[k] - p) <= tol:
            s["img_on2"] = DARK_DIR + "/" + ds[k]["img_on"]
            n += 1
    return n


def line_position(capdir, man, n=8):
    """Where the laser line lands relative to the gantry at the reference
    heading: median (x, y, z) in mm of the stripe points of a few frames of
    a finished pass, each taken relative to its own camera position."""
    import sweep
    shots = man["shots"]
    some = [dict(s, pose=dict(shots[0]["pose"])) for s in shots[:: max(1, len(shots) // n)][:n]]
    Ps, _ = triangulate_frames(capdir, some, 1, colour=man.get("laser_color") or "red")
    P = np.vstack([p for p in Ps if len(p)] or [np.zeros((0, 4))])
    if len(P) < 100:
        raise RuntimeError("couldn't find the laser line in the first pass")
    return np.median(P[:, :3], axis=0)


CROSS_MARGIN_IN = 3.0   # room allowed for re-centring a turned pass (pre-check only)
CROSS_DIRS = {0.0: "pass_y", 90.0: "pass_x", 180.0: "pass_y180", -90.0: "pass_xm90"}


def cross_layout(start, end, rows, row_spacing, row_start, heading):
    """The sweeps one pass of a cross scan makes so that EVERY heading covers
    the same rectangle: the one `rows` sweeps along Y from start to end,
    row_spacing apart, first row at X row_start, cover at heading 0 (inches,
    relative to where the scan starts). With the head a quarter turn round
    the sweeps run along X instead: as long as the rectangle is wide
    (rows x spacing) and as many of them as its length needs at the same
    spacing - 3 rows of 10 in, 2 in apart become 5 rows of 6 in. (Sweeping
    the same rows both ways, as before 2026-12-03, made a cross shape with
    only its middle seen from both directions.)
    -> (axis, start, end, rows, row_start)"""
    rows = int(rows)
    if abs(abs(float(heading)) - 90.0) > 1.0:            # 0 / 180: the rows as asked
        return "y", float(start), float(end), rows, float(row_start)
    if rows == 1 or row_spacing <= 0:                    # a single strip: same sweep, turned
        half = (end - start) / 2.0
        return "x", row_start - half, row_start + half, 1, (start + end) / 2.0
    width = rows * row_spacing
    xc = row_start + (rows - 1) / 2.0 * row_spacing
    n = max(1, int(np.ceil((end - start) / row_spacing - 1e-6)))
    return "x", xc - width / 2.0, xc + width / 2.0, n, \
        (start + end) / 2.0 - (n - 1) / 2.0 * row_spacing


def _pass_corners(origin, shift, lay, margin=0.0):
    ax, s0, s1, n, r0 = lay[0], lay[1], lay[2], lay[3], lay[4]
    r1 = r0 + (n - 1) * lay[5]
    out = []
    for a in (s0 - RUN_IN - margin, s1 + RUN_IN + margin):
        for r in (r0 - margin, r1 + margin):
            dx, dy = (a, r) if ax == "x" else (r, a)
            out.append((origin["x"] + shift[0] + dx, origin["y"] + shift[1] + dy))
    return out


def run_cross(fabmo, cap_box, outdir, start, end, speed_ips, laser_out, rows, row_spacing,
              turn_head, heading=90.0, latency_ms=0.0, progress=None, abort=None, log=print,
              on_live=None, colour=None, two_pass=False, headings=None, row_start=None,
              texture_quality=None, on_phase=None):
    """Scan from several directions: continuous rows at heading 0, then for
    each further heading (default: `heading` only; (0, 90, 180, -90) = all
    four sides) the operator turns the camera head (turn_head(h) must block
    until that is done) and the SAME rectangle is swept again - along X at
    the quarter turns, see cross_layout. The turned head looks at a
    different place relative to the gantry, so each pass is re-centred from
    where the first pass saw the laser line (line_position) and the head
    model (sweep.head_turn).

    row_start: X of the first row from the starting position, as in a plain
    row scan (None: rows centred on it). texture_quality ("standard" /
    "high"): every pass is preceded by a laser-off photo pass of its own
    sweeps (texture.capture into the pass folder); the first heading at
    that quality, the others at "standard" - they are for the faces the
    first cannot see, and 4K photos of all four would not fit the disk.

    Each pass is a run_continuous_rows capture in its own folder with its
    own drop-out repair; the manifest written to outdir (kind "cross")
    lists the passes, and sweep.process_dir registers them onto the first.
    The head returns to where it started; it is left TURNED."""
    import sweep
    rows = int(rows)
    hs = [0.0] + [float(h) for h in (headings if headings is not None else [heading])
                  if abs(float(h)) > 0.01]
    for h in hs:
        if h not in CROSS_DIRS:
            raise ValueError("cross scan headings are 0, 90, 180 and -90 (got %g)" % h)
    if len(set(hs)) != len(hs):
        raise ValueError("a heading is listed twice")
    if row_start is None:
        row_start = -(rows - 1) / 2.0 * row_spacing
    if fabmo.status()["state"] != "idle":
        raise RuntimeError("machine is %s (must be idle)" % fabmo.status()["state"])
    origin = fabmo.pose()
    lays = {h: cross_layout(start, end, rows, row_spacing, row_start, h) + (row_spacing,)
            for h in hs}
    # every pass must fit before anything moves; a turned pass's exact place
    # is only known after the first, so allow CROSS_MARGIN_IN around it here
    # and check again, exactly, before the operator is asked to turn the head
    corners = _pass_corners(origin, (0.0, 0.0), lays[0.0])
    try:                         # where the line should be, from the calibration alone
        import walltex
        L0 = walltex._on_sheet([1000.0], [960.0], sweep.load_cal())[0]
    except Exception:
        L0 = None
    for h in hs[1:]:
        if L0 is None:
            corners += _pass_corners(origin, (0.0, 0.0), lays[h], CROSS_MARGIN_IN * (2 if abs(h) > 90 else 1))
        else:                    # (a half turn moves the gantry twice the line's distance)
            M, c = sweep.head_turn(h)
            corners += _pass_corners(origin, (L0[:2] - (M @ L0 + c)[:2]) / IN_TO_MM, lays[h], 1.0)
    fabmo.check_envelope(corners)
    os.makedirs(outdir, exist_ok=True)
    man = {"kind": "cross", "units": "inches", "origin": origin, "axis": "both",
           "start": start, "end": end, "speed_ips": speed_ips, "rows": rows,
           "row_spacing": row_spacing, "row_start": row_start, "headings": hs,
           "laser_output": laser_out, "two_pass": bool(two_pass),
           "texture_quality": texture_quality or None,
           "created": time.strftime("%Y-%m-%d %H:%M:%S"), "complete": False,
           "passes": [], "shots": [], "missing": []}

    def save():
        with open(os.path.join(outdir, "manifest.json"), "w") as fh:
            json.dump(man, fh)

    live_agg = LiveRows(sum(lays[h][3] for h in hs)) if on_live is not None else None

    def one_pass(h, k):
        name = CROSS_DIRS[h]
        axis, s0, s1, n, r0, sp = lays[h]
        # where this pass's lines go in the ONE preview of the whole scan
        # (its frame: the first pass's, from the start of its first sweep)
        live_head = live_base = None
        if h:
            M, c = sweep.head_turn(h)
            here = fabmo.pose()
            live_head = M
            live_base = (np.asarray(c, float)
                         + _axis_mm("x", here["x"] - origin["x"]) + _axis_mm("y", here["y"] - origin["y"])
                         + _axis_mm(axis, s0) - _axis_mm("y", start))
        pdir = os.path.join(outdir, name)
        share = 0.6 if texture_quality else 0.0          # of the pass's progress: photos

        def part(lo, hi):
            def cb(i, m):
                if progress:
                    progress(int((k + lo + (hi - lo) * i / float(max(m, 1))) * 100.0 / len(hs)),
                             100)
            return cb
        live_photo = None
        if texture_quality:
            import texture
            q = texture_quality if k == 0 else "standard"
            if on_phase:
                on_phase("direction %d of %d: photo pass (laser off%s)"
                         % (k + 1, len(hs), ", 4K" if q == "high" else ""))
            plan = texture.plan_rows(fabmo.pose(), axis, s0, s1, n, sp, r0, laser_out,
                                     latency_ms, as_rows=True)
            tex = texture.capture(fabmo, cap_box, pdir, part(0.0, share), abort, log, plan=plan,
                                  quality=q)
            if not tex["complete"]:
                raise RuntimeError("photo pass stopped early")
            live_photo = texture.live_lookup(pdir, tex)
        if on_phase:
            on_phase("direction %d of %d: %d row%s along %s, head at %+g°"
                     % (k + 1, len(hs), n, "" if n == 1 else "s", axis.upper(), h))
        pm = run_continuous_rows(fabmo, cap_box, pdir, axis, s0, s1, speed_ips, laser_out, n,
                                 sp, r0, latency_ms, part(share, 1.0), abort, log,
                                 on_live=on_live, colour=colour, two_pass=two_pass,
                                 live_photo=live_photo, live_agg=live_agg, live_head=live_head,
                                 live_base=live_base)
        man["passes"].append({"dir": name, "axis": axis, "heading": float(h),
                              "start": s0, "end": s1, "rows": n, "row_spacing": sp,
                              "row_start": r0, "frames": len(pm["shots"]),
                              "complete": bool(pm["complete"]),
                              "missing": pm.get("missing") or []})
        man["laser_color"] = pm.get("laser_color")
        save()
        return pm
    try:
        log("cross scan, direction 1 of %d: %d rows along Y" % (len(hs), lays[0.0][3]))
        py = one_pass(0.0, 0)
        if not py["complete"]:
            return man
        L = line_position(os.path.join(outdir, CROSS_DIRS[0.0]), py)
        shifts = {}
        for h in hs[1:]:
            M, c = sweep.head_turn(h)
            Lt = M @ L + c                               # the line with the head turned
            shifts[h] = (L[:2] - Lt[:2]) / IN_TO_MM      # gantry move that puts it back
            log("cross scan: laser line %.0f, %.0f mm from the gantry; turned to %+g deg it is "
                "at %.0f, %.0f -> that pass is made %+.2f, %+.2f in from the start"
                % (L[0], L[1], h, Lt[0], Lt[1], shifts[h][0], shifts[h][1]))
        man["shifts_in"] = {"%g" % h: [round(float(v), 4) for v in shifts[h]] for h in shifts}
        if 90.0 in shifts:
            man["pass_x_shift_in"] = man["shifts_in"]["90"]
        fabmo.check_envelope([p for h in hs[1:] for p in _pass_corners(origin, shifts[h], lays[h])])
        for k, h in enumerate(hs[1:], 1):
            turn_head(h)                                 # blocks until the operator is done
            if abort is not None and abort.is_set():
                raise _Abort()
            fabmo.goto(x=origin["x"] + shifts[h][0], y=origin["y"] + shifts[h][1])
            lay = lays[h]
            log("cross scan, direction %d of %d: %d rows along %s, head at %+g deg"
                % (k + 1, len(hs), lay[3], lay[0].upper(), h))
            pm = one_pass(h, k)
            if not pm["complete"]:
                return man
        man["complete"] = True
    finally:
        save()
    if man["complete"]:
        fabmo.goto(x=origin["x"], y=origin["y"])
    return man


class _Abort(Exception):
    pass


def _axis_mm(axis, inches):
    """(3,) mm vector of a move of `inches` along machine axis x / y / z."""
    v = np.zeros(3, np.float32)
    v[AXES.index(axis)] = inches * IN_TO_MM
    return v


class LiveRows:
    """One live preview for a scan made of several sweeps (rows, re-sweeps of
    missing stretches). Each sweep has its own LiveCont, counting its lines
    from 0; the app asks for "lines from N on" of ONE preview, so with the
    LiveConts handed over one after the other it showed the first row only
    (the next rows never got past the first row's line count). This strings
    them together - each shifted to its place (LiveCont.shift) - behind the
    same snapshot()/snapshot_rgb()/info().

    All sweeps share the FIRST one's height zero: the head's Z is the same
    for all of them, and a row that starts on a part instead of the table
    would otherwise be drawn lower by the part's height (2026-12-15)."""

    def __init__(self, expected=1):
        self.z_ref = None
        self.lock = threading.Lock()
        self.expected = max(1, int(expected))
        self.cur = None
        self.done_P, self.done_C = [], []        # lines of the finished sweeps
        self.total = 1
        self.painted = False

    @staticmethod
    def _lines(live):
        with live.lock:
            if live.z_ref is None:
                return [], []
            P = [s + live.shift for s in live.shots]
            if live.photo is not None:
                C = list(live.colors[:len(P)])
            else:
                C = [np.full((len(s), 3), 90, np.uint8) for s in P]
        return P, C

    def add(self, live):
        with self.lock:
            if self.cur is None:
                self.total = live.total * self.expected
            else:
                P, C = self._lines(self.cur)
                self.done_P += P
                self.done_C += C
                if self.z_ref is None:
                    self.z_ref = self.cur.z_ref
            if self.z_ref is not None:
                live.use_z_ref(self.z_ref)
            self.cur = live
            self.painted = self.painted or live.photo is not None

    def _all(self):
        with self.lock:
            P, C = self._lines(self.cur) if self.cur is not None else ([], [])
            return self.done_P + P, self.done_C + C, self.painted

    def snapshot_rgb(self, from_shot=0):
        P, C, painted = self._all()
        done = len(P)
        parts = P[from_shot:]
        Pn = np.vstack(parts) if parts else np.zeros((0, 3), np.float32)
        Cn = None
        if painted:
            Cn = np.vstack(C[from_shot:]) if parts else np.zeros((0, 3), np.uint8)
        return Pn, Cn, done

    def snapshot(self, from_shot=0):
        P, _, done = self.snapshot_rgb(from_shot)
        return P, done

    def info(self):
        P, _, _ = self._all()
        return {"shots_done": len(P), "total": max(self.total, len(P)),
                "n_points": sum(len(p) for p in P)}


class LiveCont(threading.Thread):
    """Live preview during a continuous sweep: every `period` s take the
    NEWEST recorded frame, place it with a running fit of the laser-on
    position reports, and find its line in a small worker pool (separate
    processes, so the frame and status loggers aren't starved). Offers the
    same snapshot()/info() as sweep.Live, so scand's /live/points and the
    app's live view work unchanged. Heights are provisional (relative to
    the first lines' median, normally table); the final processing
    replaces the preview."""

    def __init__(self, outdir, frames, status_rows, ax, ref_pos, lo, hi, latency_ms,
                 workers=2, period=0.15, min_gap_in=0.015, est_lines=None, colour="red",
                 photo=None, head=None):
        threading.Thread.__init__(self, daemon=True)
        self.colour = colour
        # head turned by hand (scan from several directions): its turn, 3x3
        # (sweep.head_turn). Without it every line of a turned pass was drawn
        # as if the head still looked along Y - all in one plane (2026-12-03)
        self.head = None if head is None else np.asarray(head, np.float64)
        self.photo = photo           # position_in -> photo frame path (photo pass made first)
        self.shift = np.zeros(3, np.float32)   # mm, added by LiveRows (row offset, re-sweep start)
        self.colors = []             # uint8 (N, 3) RGB per shot, when photo is given
        from multiprocessing import Pool
        self.outdir, self.frames, self.rows = outdir, frames, status_rows
        self.ax, self.ref, self.lo, self.hi = ax, ref_pos, lo, hi
        self.lat = latency_ms / 1000.0
        self.period, self.min_gap = period, min_gap_in
        self.pool = Pool(workers)
        self.workers = workers
        self.stop_ev = threading.Event()
        self.lock = threading.Lock()
        self.shots = []              # float32 (N, 3), provisional heights
        self.z_ref = None
        self._early = []
        self.pending = 0
        # ~6.5 preview lines/s with 2 workers on the Pi
        self.total = max(1, int(est_lines or (hi - lo) / 0.03))
        self.last_pos = None
        self.k = 1 + AXES.index(ax)

    def use_z_ref(self, z):
        """Take this height zero instead of the first lines' median."""
        with self.lock:
            old = self.z_ref or 0.0
            for s in self.shots:
                s[:, 2] -= z - old
            self.z_ref = z

    def _fit(self):
        R = [(r[0], r[self.k]) for r in list(self.rows) if len(r) > 4 and r[4] == 1]
        if len(R) < 4:
            return None
        R = np.array(R, float)
        R = R[np.r_[True, np.diff(R[:, 1]) != 0]]
        R = R[(R[:, 1] > self.lo - 0.1) & (R[:, 1] < self.hi + 0.1)]
        if len(R) < 3 or np.ptp(R[:, 0]) < 0.2:
            return None
        A = np.c_[R[:, 0], np.ones(len(R))]
        (v, c), *_ = np.linalg.lstsq(A, R[:, 1], rcond=None)
        return v, c

    def run(self):
        while not self.stop_ev.is_set():
            time.sleep(self.period)
            if self.pending >= self.workers * 2 or not self.frames:
                continue
            fit = self._fit()
            if fit is None:
                continue
            ts, f = self.frames[-1]
            p = fit[0] * (ts + self.lat) + fit[1]
            if not (self.lo <= p <= self.hi):
                continue
            if self.last_pos is not None and abs(p - self.last_pos) < self.min_gap:
                continue
            self.last_pos = p
            dp = np.zeros(3)
            dp[AXES.index(self.ax)] = (p - self.ref) * IN_TO_MM
            self.pending += 1
            ph = self.photo(p) if self.photo is not None else None
            try:
                self.pool.apply_async(_tri_live, (((0, os.path.join(self.outdir, f), self.head, dp,
                                                    None, self.colour, None,
                                                    self.photo is not None), ph),),
                                      callback=self._done, error_callback=self._err)
            except ValueError:            # pool closed
                return

    def _err(self, e):
        self.pending -= 1
        if not getattr(self, "_err_shown", False):      # once: a broken preview is silent otherwise
            self._err_shown = True
            print("live preview: %s: %s" % (type(e).__name__, e))

    def _done(self, res):
        self.pending -= 1
        P = res[1][:, :3].astype(np.float32)
        C = res[2] if len(res) > 2 else None
        with self.lock:
            if self.photo is not None:
                self.colors.append(C if C is not None and len(C) == len(P)
                                   else np.full((len(P), 3), 90, np.uint8))
            if self.z_ref is None:
                if len(P):
                    self._early.append(P[:, 2])
                if len(self._early) >= 3:
                    self.z_ref = float(np.median(np.concatenate(self._early)))
                    for s in self.shots:
                        s[:, 2] -= self.z_ref
            if self.z_ref is not None:
                P = P.copy()
                P[:, 2] -= self.z_ref
            self.shots.append(P)

    def finish(self):
        self.stop_ev.set()
        self.join(timeout=2)
        self.pool.terminate()

    def snapshot(self, from_shot=0):
        with self.lock:
            done = len(self.shots)
            if self.z_ref is None:
                return np.zeros((0, 3), np.float32), 0
            parts = self.shots[from_shot:done]
        P = np.vstack(parts) if parts else np.zeros((0, 3), np.float32)
        return P, done

    def snapshot_rgb(self, from_shot=0):
        """snapshot() plus the points' photo colours (uint8 RGB), or None
        when this sweep has no photo pass."""
        with self.lock:
            done = len(self.shots)
            if self.z_ref is None:
                return np.zeros((0, 3), np.float32), None, 0
            parts = self.shots[from_shot:done]
            cols = self.colors[from_shot:done] if self.photo is not None else None
        P = np.vstack(parts) if parts else np.zeros((0, 3), np.float32)
        C = None
        if cols is not None:
            C = np.vstack(cols) if cols else np.zeros((0, 3), np.uint8)
        return P, C, done

    def info(self):
        with self.lock:
            done = len(self.shots) if self.z_ref is not None else 0
            n = sum(len(s) for s in self.shots[:done])
        return {"shots_done": done, "total": self.total, "n_points": n}


def _fit_rows(rows, k, lo, hi):
    """Straight line through (arrival time, position) of the reports inside
    lo..hi -> (speed, intercept, rms residual, n), or a string saying why not."""
    if len(rows) < 5:
        return "too few position reports (%d)" % len(rows)
    R = np.array([[r[0], r[k]] for r in rows], float)
    # first arrival of each new value only (repeats are stale reports)
    R = R[np.r_[True, np.diff(R[:, 1]) != 0]]
    seg = R[(R[:, 1] > lo) & (R[:, 1] < hi)]
    if len(seg) < 4:
        return "too few position reports in the sweep (%d)" % len(seg)
    A = np.c_[seg[:, 0], np.ones(len(seg))]
    (v, c), *_ = np.linalg.lstsq(A, seg[:, 1], rcond=None)
    res = seg[:, 1] - A @ np.array([v, c])
    return float(v), float(c), float(res.std()), int(len(seg))


def _assign_poses(man, ax, a0, a1, latency_ms, log=print):
    """Fit position(t) over the constant-feed part; give every frame inside
    the scan range a pose. Two-pass sweeps: also place the laser-off frames
    (their own fit) and give every shot its two nearest ones."""
    k = 1 + AXES.index(ax)
    man["fit"] = None
    if not man["frames"]:
        return
    o = man["origin"]
    # stay clear of the acceleration at both ends of the run-in
    lo = o[ax] + man["start"] - RUN_IN * 0.5
    hi = o[ax] + man["end"] + RUN_IN * 0.5
    # Only the constant-feed move: reports taken while the laser was on
    # (the rapids to the start and back home also cross the scan range —
    # fitting them gave 0.27 in/s for a 0.30 in/s move, 2026-11-08).
    fit = _fit_rows([r for r in man["status_log"] if len(r) > 4 and r[4] == 1], k, lo, hi)
    if isinstance(fit, str):
        log("continuous: laser-on pass, " + fit)
        return
    v, c, rms, n = fit
    man["fit"] = {"speed_ips": v, "rms_in": rms, "n": n}
    log("continuous: position fit %.4f in/s (commanded %.2f), residual %.4f in rms over %d reports"
        % (v, man["speed_ips"], rms, n))
    lat = latency_ms / 1000.0
    shots = []
    for ts, f in man["frames"]:
        p = v * (ts + lat) + c
        if o[ax] + man["start"] <= p <= o[ax] + man["end"]:
            pose = dict(o)
            pose[ax] = float(p)
            shots.append({"pose": pose, "img_on": f, "t": ts})
    man["shots"] = shots
    if not man.get("two_pass"):
        return
    # ---- laser-off pass
    man["fit_off"] = None
    w0, w1 = man.get("off_window") or (None, None)
    if w0 is None or w1 is None or not man.get("frames_off"):
        log("continuous: no laser-off pass recorded — processing without it")
        return
    fit = _fit_rows([r for r in man["status_log"] if w0 <= r[0] <= w1], k, lo, hi)
    if isinstance(fit, str):
        log("continuous: laser-off pass, %s — processing without it" % fit)
        return
    v2, c2, rms2, n2 = fit
    man["fit_off"] = {"speed_ips": v2, "rms_in": rms2, "n": n2}
    P = np.array([v2 * (ts + lat) + c2 for ts, _ in man["frames_off"]])
    F = [f for _, f in man["frames_off"]]
    keep = (P > lo) & (P < hi)
    order = np.argsort(P[keep])
    P = P[keep][order]
    F = [F[i] for i in np.flatnonzero(keep)[order]]
    if len(P) < 2 or not shots:
        log("continuous: too few laser-off frames in the sweep (%d)" % len(P))
        man["fit_off"] = None
        return
    gaps = []
    for sh in shots:
        p = sh["pose"][ax]
        j = int(np.searchsorted(P, p))
        ia, ib = max(0, j - 1), min(len(P) - 1, j)
        w = 0.0 if ib == ia else float(np.clip((p - P[ia]) / (P[ib] - P[ia]), 0.0, 1.0))
        sh["off_a"], sh["off_b"], sh["off_w"] = F[ia], F[ib], round(w, 3)
        gaps.append(min(abs(p - P[ia]), abs(p - P[ib])))
    # Where the laser-off pass has no frames (camera drop-out during it) the
    # pairing would reach across the hole: drop those shots, so the stretch
    # shows up as missing and is swept again.
    far = max(GAP_MIN_IN, 4.0 * float(np.median(np.diff(P))))
    keep = [g <= far for g in gaps]
    if not all(keep):
        log("continuous: %d laser-on frames have no laser-off frame nearby — left out"
            % keep.count(False))
        man["shots"] = shots = [s for s, k_ in zip(shots, keep) if k_]
        gaps = [g for g, k_ in zip(gaps, keep) if k_] or [0.0]
    man["off_pair"] = {"n_off": int(len(P)), "frame_step_in": float(np.median(np.diff(P))),
                       "gap_med_in": float(np.median(gaps)), "gap_max_in": float(np.max(gaps))}
    log("continuous: laser-off pass %.4f in/s, residual %.4f in rms over %d reports; %d frames, "
        "nearest one %.4f in from each laser-on frame (median; max %.4f)"
        % (v2, rms2, n2, len(P), np.median(gaps), np.max(gaps)))


# ------------------------------------------------------------- processing
_CAL = {}
BAND = [None]          # row band used by the last triangulate_frames (for logs)


def _off_image(off, r0, r1):
    """Laser-off reference for one frame: the two laser-off frames either
    side of its position, blended by distance (rows r0..r1)."""
    pa, pb, w = off
    a = jpegband.read(pa, r0, r1)
    if a is None:
        return None
    if pb != pa and w > 0.01:
        b = jpegband.read(pb, r0, r1)
        if b is not None:
            a = b if w > 0.99 else cv2.addWeighted(a, 1.0 - w, b, w, 0)
    return a


def _tri(args):
    """Worker: one frame -> (index, (N, 4) points). A 7th element
    (off_a path, off_b path, weight) selects the off/on method. The third
    element is the head's turn (3x3, machine frame) or None."""
    import sweep
    i, path, R_cm, dp, band, colour = args[:6]
    off = args[6] if len(args) > 6 else None
    pix = len(args) > 7 and args[7]         # also return each point's image row, column
    group = args[8] if len(args) > 8 else None      # neighbouring frames to average in
    dark = args[9] if len(args) > 9 else None       # paired dark-surface frame (run_dark_pass)
    halves = args[10] if len(args) > 10 else None   # the centre frame's place in the group + 1
    dither = args[11] if len(args) > 11 else None   # {"axis": column of P, "places": mm per group frame, "at": centre's place}
    hdiff = None                                    # per image column (average_stripes)
    place = None                                    # per image column, mm along the sweep (dithered_stripes)
    if "cal" not in _CAL:
        _CAL["cal"] = sweep.load_cal()
        cv2.setNumThreads(1)          # one process per core instead of oversubscribing
    cal = _CAL["cal"]

    def stripe_of(path, off):
        r0, r1 = band if band else (0, None)
        img = jpegband.read(path, r0, r1)     # only the band is decoded
        if img is None:
            return None
        ref = _off_image(off, r0, r1) if off else None
        if ref is not None:
            pts = sweep._stripe_points(ref, img, stripe.default_signal(colour), colour)
        else:
            pts = stripe.extract_on_only(img, colour=colour)
        if len(pts):
            pts[:, 0] += r0                   # back to full-image rows
        return pts
    pts = stripe_of(path, off)
    if pts is None:
        return (i, np.zeros((0, 6 if pix else 4))) + ((None,) if halves else ())
    if group and dither:
        fr = [stripe_of(p, o) for p, o in group]
        at = dither["at"]
        pts, place, hdiff = dithered_stripes(fr[:at] + [pts] + fr[at:],
                                             dither["places"][:at] + [0.0] + dither["places"][at:],
                                             seed=i, halves=bool(halves), centre=at)
    elif group and halves:
        pts, hdiff = average_stripes(pts, [stripe_of(p, o) for p, o in group], halves=halves)
    elif group:
        pts = average_stripes(pts, [stripe_of(p, o) for p, o in group])
    if dark:
        # columns the scan exposure found nothing in, from the longer one
        r0, r1 = band if band else (0, None)
        img2 = jpegband.read(dark, r0, r1)
        if img2 is not None:
            p2 = stripe.extract_on_only(img2, colour=colour)
            pm = pts.copy()
            if len(pm):
                pm[:, 0] -= r0
            pts, _n = stripe.add_dark_columns(pm, p2, img2, colour)
            if len(pts):
                pts[:, 0] += r0
    if len(pts) == 0:
        return (i, np.zeros((0, 6 if pix else 4))) + ((None,) if halves else ())

    def on_sheet(pts):
        u = cv2.undistortPoints(pts[:, [1, 0]].reshape(-1, 1, 2).astype(np.float64),
                                cal["K"], cal["D"]).reshape(-1, 2)
        r = np.c_[u, np.ones(len(u))]
        X = r * (cal["c"] / (r @ cal["m"]))[:, None]
        return X @ cal["R_mc"]
    Pc = on_sheet(pts)
    k = sweep.line_keep(Pc, cal)                         # not the uncalibrated ends of the line
    if k is not None:
        Pc, pts = Pc[k], pts[k]
    P = sweep.line_correct(Pc, cal)                      # at the reference heading
    if R_cm is not None:                                 # head turned: M from sweep.head_turn
        P = P @ R_cm.T
    P = P + dp
    if place is not None and len(pts):               # each point where its frames were
        c = np.clip(pts[:, 1].astype(int), 0, len(place) - 1)
        P[:, dither["axis"]] += np.nan_to_num(np.where(pts[:, 1] < len(place), place[c], 0.0), nan=0.0)
    out = np.c_[P, pts[:, 2], pts[:, 0], pts[:, 1]] if pix else np.c_[P, pts[:, 2]]
    if not halves:
        return i, out
    # the half difference as a height: the same points with the line moved
    # by it, less the points themselves -> (n, 3) [x, y, dz], float32
    H = None
    if hdiff is not None and len(pts):
        c = np.clip(pts[:, 1].astype(int), 0, len(hdiff) - 1)
        d = np.where(pts[:, 1] < len(hdiff), hdiff[c], np.nan)
        m = np.isfinite(d)
        if m.any():
            moved = pts[m].copy()
            moved[:, 0] += d[m]
            P2 = sweep.line_correct(on_sheet(moved), cal)
            if R_cm is not None:
                P2 = P2 @ R_cm.T
            H = np.c_[P[m, :2], (P2 + dp)[:, 2] - P[m, 2]].astype(np.float32)
    return i, out, H


AVG_AGREE_PX = 1.5     # frames whose line is this close to the centre frame's are averaged


DITHER_RUN = 0.5       # dithered_stripes: about this share of a line's frames go into each point


def dithered_stripes(frames, places, seed=0, halves=False, centre=None):
    """The frames of one line (its own and the ones between it and its
    neighbours, in sweep order; None for a missing one) made into ONE line
    of points that are spread over the travel of those frames instead of
    all sitting at the middle frame's place.

    For every image column a frame is drawn at random; the frames within a
    short run around it (DITHER_RUN of them all) whose line agrees with its
    own (AVG_AGREE_PX) are averaged, and the point belongs where those
    frames were on average. average_stripes puts every column of every
    frame at the middle frame's place: the cloud is then rows of points a
    line step apart, detail along the sweep is blurred by a line step, and
    an edge crossing the sweep at an angle is found at the same travel in
    every column until it jumps a whole line - a stair. Here neighbouring
    columns sample different places, so the edge is found to a frame's
    travel. The price is noise: a run is about half the frames, so a point
    is about 1.4 times noisier than the full average.

    places: where each frame was along the sweep, any unit, relative to
    whatever the caller adds the result to.
    -> (stripe [row, col, signal], place per image column (NaN: no point),
    half difference per image column or None - as average_stripes(halves=),
    from the frames of the run: every other one, counted from the drawn
    frame, which is balanced along the sweep for a whole run)."""
    n = len(frames)
    have = [f for f in frames if f is not None and len(f)]
    if not have:
        return np.zeros((0, 3)), np.zeros(0, np.float32), None
    W = int(max(f[:, 1].max() for f in have)) + 1
    R = np.full((n, W), np.nan, np.float32)
    S = np.full((n, W), np.nan, np.float32)
    for k, f in enumerate(frames):
        if f is not None and len(f):
            c = f[:, 1].astype(int)
            R[k, c] = f[:, 0]
            S[k, c] = f[:, 2]
    present = np.isfinite(R)
    cnt_p = present.sum(0)
    rng = np.random.default_rng(seed)
    pick = np.minimum((rng.random(W) * cnt_p).astype(int), np.maximum(cnt_p - 1, 0))
    r = (np.cumsum(present, axis=0) <= pick[None, :]).sum(0)      # the pick-th frame that has the column
    r = np.minimum(r, n - 1)
    cols_all = np.arange(W)
    ref = R[r, cols_all]
    kk = np.arange(n)[:, None]
    h = max(1, int(round((n * DITHER_RUN - 1) / 2.0)))
    with np.errstate(invalid="ignore", divide="ignore"):
        ok = present & (np.abs(kk - r[None, :]) <= h) & (np.abs(R - ref[None, :]) <= AVG_AGREE_PX)
        cnt = ok.sum(0)
        row = np.where(ok, R, 0).sum(0) / np.maximum(cnt, 1)
        sig = np.where(ok, S, 0).sum(0) / np.maximum(cnt, 1)
        pl = np.asarray(places, np.float32)[:, None]
        place = (np.where(ok, pl, 0).sum(0) / np.maximum(cnt, 1)).astype(np.float32)
        # a column is kept as average_stripes keeps it: the line's own frame
        # (index `centre`) has it, or at least half the frames do
        keep = (cnt > 0) & (cnt_p * 2 >= n)
        if centre is not None:
            keep |= (cnt > 0) & present[centre]
        diff = None
        if halves:
            a = ok & (((kk - r[None, :]) % 2) == 0)
            b = ok & ~a
            na, nb = a.sum(0), b.sum(0)
            diff = (np.where(a, R, 0).sum(0) / na - np.where(b, R, 0).sum(0) / nb) \
                * np.sqrt(na * nb) / (na + nb)
            diff = np.where((na > 0) & (nb > 0), diff, np.nan).astype(np.float32)
    cols = np.nonzero(keep)[0]
    place = np.where(keep, place, np.nan)
    return np.c_[row[cols], cols, sig[cols]].astype(np.float64), place, diff


_SIDES = {}


def _half_sides(n):
    """Which of n frames, in sweep order, go to half A (True) and which to
    half B: as equal in number as possible and, among those, with the two
    halves' mean places as close as possible (3: A B A; 4: A B B A)."""
    if n not in _SIDES:
        if n > 14:
            _SIDES[n] = [(k % 4) in (0, 3) for k in range(n)]
        else:
            import itertools
            best = None
            for a in itertools.combinations(range(n), n // 2):
                rest = [k for k in range(n) if k not in a]
                if not a or not rest:
                    continue
                gap = abs(sum(a) / len(a) - sum(rest) / len(rest))
                if best is None or gap < best[0] - 1e-9:
                    best = (gap, a)
            a = best[1] if best else ()
            _SIDES[n] = [k in a for k in range(n)]
    return _SIDES[n]


def average_stripes(centre, others, halves=False):
    """The line of one frame averaged with its neighbours' (frames between
    this processed line and the next, otherwise unused), column by column.
    A neighbour counts where its line is within AVG_AGREE_PX of the centre
    frame's: on flat or gently sloping surface that is all of them and the
    noise drops; across a step or on a steep wall they disagree and the
    centre frame's own value stands, so nothing is lost or smeared. Columns
    the centre frame missed are filled from the neighbours' median when at
    least half of them have the line there. -> [row, col, signal]

    halves: the centre frame's place among `others` plus one (others must
    then be in sweep order, None kept for a missing frame). Also returns,
    per image column, how far apart two halves of the frames put the line
    (rows; NaN where a half has no frame): -> (stripe, diff). The frames
    are shared out so that both halves sit at the same place along the
    sweep on average (_half_sides), or a slope would show up as a
    difference; with two frames, or six, that cannot be done exactly. diff is scaled to be one draw of the noise of
    the averaged line: (A - B) * sqrt(nA nB) / (nA + nB). It is unrelated to
    the average's own noise, so average + diff and average - diff are two
    independent measurements of the surface with the right noise between
    them (surface_features.analyse)."""
    centre_at = None
    if halves:
        centre_at = int(halves) - 1
        order = [o if o is not None and len(o) else None for o in others]
        order = order[:centre_at] + ["c"] + order[centre_at:]
        order = [o for o in order if o is not None]              # the frames there are
        side = _half_sides(len(order))
        in_a = [s for o, s in zip(order, side) if not isinstance(o, str)]
        centre_a = side[[isinstance(o, str) for o in order].index(True)]
    others = [o for o in others if o is not None and len(o)]
    if not others:
        return (centre, None) if centre_at is not None else centre
    W = int(max([centre[:, 1].max() if len(centre) else 0] +
                [o[:, 1].max() for o in others])) + 1
    n = len(others)
    R = np.full((n, W), np.nan, np.float32)
    S = np.full((n, W), np.nan, np.float32)
    for k, o in enumerate(others):
        c = o[:, 1].astype(int)
        R[k, c] = o[:, 0]
        S[k, c] = o[:, 2]
    rc = np.full(W, np.nan, np.float32)
    sc = np.full(W, np.nan, np.float32)
    if len(centre):
        cc = centre[:, 1].astype(int)
        rc[cc] = centre[:, 0]
        sc[cc] = centre[:, 2]
    with np.errstate(invalid="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        med = np.nanmedian(R, axis=0)
        have = np.isfinite(R).sum(0)
        ref = np.where(np.isfinite(rc), rc, np.where(have * 2 >= n, med, np.nan))
        ok = np.abs(R - ref[None, :]) <= AVG_AGREE_PX
        cnt = ok.sum(0) + np.isfinite(rc)
        row = (np.where(ok, R, 0).sum(0) + np.nan_to_num(rc)) / np.maximum(cnt, 1)
        sig = (np.where(ok, S, 0).sum(0) + np.nan_to_num(sc)) / np.maximum(cnt, 1)
    keep = np.isfinite(ref) & (cnt > 0)
    cols = np.nonzero(keep)[0]
    out = np.c_[row[cols], cols, sig[cols]].astype(np.float64)
    if centre_at is None:
        return out
    with np.errstate(invalid="ignore", divide="ignore"):
        a = np.array(in_a, bool)[:, None]
        have_c = np.isfinite(rc)
        na = (ok & a).sum(0) + (have_c if centre_a else 0)
        nb = (ok & ~a).sum(0) + (0 if centre_a else have_c)
        sa = np.where(ok & a, R, 0).sum(0) + (np.nan_to_num(rc) if centre_a else 0)
        sb = np.where(ok & ~a, R, 0).sum(0) + (0 if centre_a else np.nan_to_num(rc))
        diff = (sa / na - sb / nb) * np.sqrt(na * nb) / (na + nb)
    diff = np.where((na > 0) & (nb > 0), diff, np.nan).astype(np.float32)
    return out, diff


def _tri_live(args):
    """Live-preview worker: _tri, and with a photo frame of the same head
    position the points' colours read from it at the pixels they were
    measured at (-> index, points, uint8 RGB or None). The photo frame is
    the nearest one, up to ~0.08 mm of travel away (under a pixel row):
    good for a preview; the final texture interpolates."""
    tri_args, photo = args
    i, P = _tri(tri_args)
    if photo is None or len(P) == 0 or P.shape[1] < 6:
        return i, P, None
    if isinstance(photo, (tuple, list)):
        # photo pass at a larger camera mode (texture_resolution): same view,
        # s times the pixels. Only the rows the line is on are decoded.
        import jpegband
        photo, s = photo
        import camera
        pr, pc = camera.photo_pixel(P[:, 4], P[:, 5], s)
        pr, pc = np.round(pr).astype(int), np.round(pc).astype(int)
        top = max(0, int(pr.min()))
        img = jpegband.read(photo, top, int(pr.max()) + 1)
        if img is None or not len(img):
            return i, P, None
        r = np.clip(pr - top, 0, img.shape[0] - 1)
        c = np.clip(pc, 0, img.shape[1] - 1)
        return i, P, np.ascontiguousarray(img[r, c, ::-1])
    img = cv2.imread(photo)
    if img is None:
        return i, P, None
    r = np.clip(np.round(P[:, 4]).astype(int), 0, img.shape[0] - 1)
    c = np.clip(np.round(P[:, 5]).astype(int), 0, img.shape[1] - 1)
    return i, P, np.ascontiguousarray(img[r, c, ::-1])


def _band_rows(args):
    path, colour, off = args
    img = cv2.imread(path)
    if img is None:
        return None
    ref = _off_image(off, 0, img.shape[0]) if off else None
    if ref is not None:
        import sweep
        p = sweep._stripe_points(ref, img, stripe.default_signal(colour), colour)
    else:
        p = stripe.extract_on_only(img, colour=colour)
    if len(p) < 50:
        return None
    return np.percentile(p[:, 0], [5, 99])     # 5th: ignore sparse stray points


def _stripe_band(jobs, pool, n_sample=24, margin=120, min_rows=240, colour="red"):
    """Image rows the laser line occupies in this scan, from a full search on
    a sample of frames (+ margin; 120 px ~ 50 mm of extra height). Frame
    processing then touches only that band: with 4 workers the Pi is limited
    by memory bandwidth, not CPU. A feature taller than the band, seen only
    between sampled frames, would be lost (not mis-measured)."""
    some = jobs[::max(1, len(jobs) // n_sample)]
    rows = [r for r in pool.map(_band_rows, [(j[1], colour, j[4]) for j in some])
            if r is not None]
    if not rows:
        return None
    rows = np.array(rows)
    r0 = int(max(0, rows[:, 0].min() - margin))
    r1 = int(min(1080, rows[:, 1].max() + margin))
    if r1 - r0 < min_rows:
        mid = (r0 + r1) // 2
        r0, r1 = max(0, mid - min_rows // 2), min(1080, mid + min_rows // 2)
    return (r0, r1)


ENRICH_BIN_MM = 0.5       # the line's heights are compared on this grid along it


def enrich_ranges(Pa, Pb, cross, step_mm, run_mm, margin_mm=1.5):
    """Where two neighbouring laser lines of a row (points Pa, Pb) disagree
    in height by more than step_mm over more than run_mm along the line: an
    edge passes between them there, and so nearly along the line that the
    two lines say only that it is somewhere in between (an edge at 45 deg
    is cut by every line and needs no help). -> list of (lo, hi) along the
    line, mm, widened by margin_mm; empty for nothing to enrich."""
    if len(Pa) < 20 or len(Pb) < 20:
        return []
    lo = min(Pa[:, cross].min(), Pb[:, cross].min())
    n = int((max(Pa[:, cross].max(), Pb[:, cross].max()) - lo) / ENRICH_BIN_MM) + 1
    Z = []
    for P in (Pa, Pb):
        z = np.full(n, -np.inf)
        np.maximum.at(z, ((P[:, cross] - lo) / ENRICH_BIN_MM).astype(int), P[:, 2])
        Z.append(z)
    both = np.isfinite(Z[0]) & np.isfinite(Z[1])
    diff = both & (np.abs(np.where(both, Z[0], 0.0) - np.where(both, Z[1], 0.0)) > step_mm)
    if not diff.any():
        return []
    # bins without a point in one of the lines (a shadow at the edge) do not end a run
    gap = ~(np.isfinite(Z[0]) & np.isfinite(Z[1]))
    out, k = [], 0
    while k < n:
        if not diff[k]:
            k += 1
            continue
        j, last, hits = k, k, 0
        while j < n and (diff[j] or (gap[j] and j - last <= 3)):
            if diff[j]:
                last, hits = j, hits + 1
            j += 1
        if hits * ENRICH_BIN_MM >= run_mm:
            out.append((lo + k * ENRICH_BIN_MM - margin_mm, lo + (last + 1) * ENRICH_BIN_MM + margin_mm))
        k = j
    return out


def triangulate_frames(capdir, shots, every=1, progress=None, workers=4, colour="red",
                       head=None, pix=False, average=False, enrich=None, log=print,
                       halves=None, dither=False):
    """-> list of (N, 4) per used frame, list of shot indices used.
    average: the frames between the used ones are not skipped but averaged
    into the nearest used frame's line (average_stripes).
    pix: (N, 6) instead, with each point's image row (sub-pixel) and column
    appended (texture.py samples the photo pass at the same pixels).
    head: function heading_deg -> (M, c) for shots whose pose has a
    non-zero "b" (hand-turned head, sweep.head_turn).
    enrich: {"step_mm", "run_mm"} - with every > 1, the frames between two
    used ones are brought in where the two lines show an edge passing
    between them nearly along the line (enrich_ranges), and only the points
    there: the edge is then placed to a frame's travel (~0.1 mm) instead of
    a line step, for a few per cent more points. With average too: across
    a step the frames disagree and are not averaged in, so the edge would
    stay a line step wide (the caller leaves it out at best detail, whose
    lines are close already). ENRICHED[0] says what was added.
    halves: a file path. With average, the difference between two halves of
    the frames averaged into each line (average_stripes) is written there,
    one float32 [x, y, dz] per point that has one - the noise of the points,
    measured (sweep.half_difference_grid reads it). HALVES[0] is the number
    of records written.
    dither: with average, each line's points are spread over the travel of
    the frames averaged into it (dithered_stripes) instead of all placed at
    the used frame."""
    from multiprocessing import Pool
    p0 = np.array([shots[0]["pose"][a] for a in AXES])
    turned = {}
    jobs = []
    d01 = [abs(shots[1]["pose"][a] - shots[0]["pose"][a]) for a in AXES] \
        if len(shots) > 1 else [0.01]
    step_guess = max(max(d01), 1e-4)                 # frame spacing along the sweep, inches
    if len(shots) > 20:
        ka = AXES[int(np.argmax(d01))]
        step_guess = float(np.median(np.abs(np.diff([s["pose"][ka] for s in shots[:400]])))) \
            or step_guess
    for i in range(0, len(shots), max(1, every)):
        s = shots[i]
        dp = (np.array([s["pose"][a] for a in AXES]) - p0) * IN_TO_MM
        b = float(s["pose"].get("b") or 0.0)
        M = None
        if head is not None and abs(b) > 0.01:
            if b not in turned:
                turned[b] = head(b)
            M = turned[b][0]
            dp = dp + turned[b][1]
        off = None
        if s.get("off_a"):
            off = (os.path.join(capdir, s["off_a"]), os.path.join(capdir, s["off_b"]),
                   float(s.get("off_w", 0.0)))
        group = []
        places = []
        centre_at = 0
        if average and every > 1:
            ax_ = None
            for a in AXES:                           # the sweep axis: the one that changes
                if i + 1 < len(shots) and abs(shots[i + 1]["pose"][a] - s["pose"][a]) > 1e-6:
                    ax_ = a
            h0, h1 = (every - 1) // 2, every // 2    # frames before / after the used one
            for j in range(max(0, i - h0), min(len(shots), i + h1 + 1)):
                t = shots[j]
                if j == i or t.get("row") != s.get("row") or ax_ is None:
                    continue
                if abs(t["pose"][ax_] - s["pose"][ax_]) > 0.75 * every * step_guess:
                    continue                         # not a neighbour in position (rescan seams)
                if j < i:
                    centre_at += 1
                o = None
                if t.get("off_a"):
                    o = (os.path.join(capdir, t["off_a"]), os.path.join(capdir, t["off_b"]),
                         float(t.get("off_w", 0.0)))
                group.append((os.path.join(capdir, t["img_on"]), o))
                places.append(float(t["pose"][ax_] - s["pose"][ax_]) * IN_TO_MM)
        dark = os.path.join(capdir, s["img_on2"]) if s.get("img_on2") else None
        jobs.append((i, os.path.join(capdir, s["img_on"]), M, dp, off, group, dark,
                     (centre_at + 1) if (halves and group) else None,
                     {"axis": AXES.index(ax_), "places": places, "at": centre_at}
                     if (dither and len(group) >= 2) else None))
    out = {}
    HALVES[0] = 0
    hf = open(halves, "wb") if halves else None
    with Pool(workers) as pool:
        band = _stripe_band(jobs, pool, colour=colour)
        BAND[0] = band
        jobs = [j[:4] + (band, colour, j[4], pix, j[5], j[6], j[7], j[8]) for j in jobs]
        for n, res in enumerate(pool.imap_unordered(_tri, jobs, chunksize=4)):
            i, P = res[0], res[1]
            if hf is not None and len(res) > 2 and res[2] is not None:
                res[2].astype("<f4").tofile(hf)      # to disk: no memory for another cloud
                HALVES[0] += len(res[2])
            out[i] = P.astype(np.float32)        # 25 M points of a 6-row scan: half the memory
            if progress:
                progress(n + 1, len(jobs))
        ENRICHED[0] = None
        if enrich and every > 1 and not turned:
            ENRICHED[0] = _enrich(capdir, shots, every, out, pool, band, colour, pix, p0,
                                  step_guess, enrich, progress, log)
    if hf is not None:
        hf.close()
    idx = sorted(out)
    return [out[i] for i in idx], idx


ENRICHED = [None]
HALVES = [0]


def _enrich(capdir, shots, every, out, pool, band, colour, pix, p0, step_guess, cfg, progress, log):
    """triangulate_frames: add to `out` the points of skipped frames where an
    edge runs nearly along the laser line (see there). -> {"frames", "points"}"""
    ax_i = int(np.argmax([abs(shots[min(every, len(shots) - 1)]["pose"][a] - shots[0]["pose"][a])
                          for a in AXES[:2]]))                # the sweep axis
    cross = 1 - ax_i
    want = {}                                                 # skipped frame -> [(lo, hi)]
    used = sorted(out)
    for a, b in zip(used[:-1], used[1:]):
        if b - a != every or shots[a].get("row") != shots[b].get("row"):
            continue
        if abs(shots[b]["pose"][AXES[ax_i]] - shots[a]["pose"][AXES[ax_i]]) > 1.5 * every * step_guess:
            continue                                          # a seam between sweeps, not neighbours
        rg = enrich_ranges(out[a], out[b], cross, float(cfg["step_mm"]), float(cfg["run_mm"]))
        if rg:
            for k in range(a + 1, b):
                want[k] = rg
    if not want:
        return {"frames": 0, "points": 0}
    jobs = []
    for k in sorted(want):
        s = shots[k]
        dp = (np.array([s["pose"][a] for a in AXES]) - p0) * IN_TO_MM
        off = None
        if s.get("off_a"):
            off = (os.path.join(capdir, s["off_a"]), os.path.join(capdir, s["off_b"]),
                   float(s.get("off_w", 0.0)))
        dark = os.path.join(capdir, s["img_on2"]) if s.get("img_on2") else None
        jobs.append((k, os.path.join(capdir, s["img_on"]), None, dp, band, colour, off, pix, None, dark))
    n_pts = n_fr = 0
    for n, (k, P) in enumerate(pool.imap_unordered(_tri, jobs, chunksize=4)):
        if len(P):
            keep = np.zeros(len(P), bool)
            for lo, hi in want[k]:
                keep |= (P[:, cross] >= lo) & (P[:, cross] <= hi)
            if keep.any():
                out[k] = P[keep].astype(np.float32)
                n_pts += int(keep.sum())
                n_fr += 1
        if progress:
            progress(n + 1, len(jobs))
    log("continuous: edges nearly along the laser line: %d frames between the lines brought in, "
        "%d points" % (n_fr, n_pts))
    return {"frames": n_fr, "points": n_pts}


if __name__ == "__main__":
    import argparse
    import fabmo_client as fabmo
    import scan_settings
    import sweep
    ap = argparse.ArgumentParser()
    ap.add_argument("name")
    ap.add_argument("--axis", default="y")
    ap.add_argument("--start", type=float, default=-0.5)
    ap.add_argument("--end", type=float, default=5.5)
    ap.add_argument("--speed", type=float)
    ap.add_argument("--reverse", action="store_true")
    ap.add_argument("--two-pass", action="store_true",
                    help="laser-off pass first, then laser-on (off/on subtraction)")
    ap.add_argument("--line-step", type=float)
    ap.add_argument("--rows", type=int, default=1, help="sweeps side by side")
    ap.add_argument("--row-spacing", type=float, default=3.0, help="inches between rows")
    ap.add_argument("--row-start", type=float, default=0.0,
                    help="first row's offset from the current position, inches")
    ap.add_argument("--repeats", type=int, default=1,
                    help="sweep each row this many times (frames averaged at best detail)")
    ap.add_argument("--detail", choices=["standard", "fine", "best"])
    ap.add_argument("--cross", action="store_true",
                    help="rows along Y, then (after you turn the head) rows along X, "
                         "both centred on the current position")
    ap.add_argument("--cross-heading", type=float, default=90.0)
    a = ap.parse_args()
    st = scan_settings.load()
    here = os.path.dirname(os.path.abspath(__file__))
    outdir = os.path.join(here, "data", "scans", a.name)
    import camera
    camera.EXPOSURE_KIND[0] = "scan"
    box = [open_raw(), open_raw]
    try:
        two = a.two_pass or bool(st["continuous_two_pass"])
        if a.cross:
            def turn(h):
                input("Turn the camera head to %+g deg, stand clear, then press Enter: " % h)
                scan_settings.update({"pan_heading_deg": h})
            man = run_cross(fabmo, box, outdir, a.start, a.end,
                            a.speed or st["continuous_speed_ips"], int(st["laser_output"]),
                            a.rows, a.row_spacing, turn, a.cross_heading,
                            float(st["continuous_latency_ms"]), two_pass=two)
        elif a.rows > 1:
            man = run_continuous_rows(fabmo, box, outdir, a.axis, a.start, a.end,
                                      a.speed or st["continuous_speed_ips"],
                                      int(st["laser_output"]), a.rows, a.row_spacing,
                                      a.row_start, float(st["continuous_latency_ms"]),
                                      two_pass=two)
        else:
            man = run_continuous(fabmo, box[0], outdir, a.axis, a.start, a.end,
                                 a.speed or st["continuous_speed_ips"], int(st["laser_output"]),
                                 float(st["continuous_latency_ms"]), reverse=a.reverse,
                                 two_pass=two)
            if man["complete"]:
                fill_missing(fabmo, box, outdir, man)
        if man["complete"] and a.repeats > 1 and not a.cross:
            repeat_sweeps(fabmo, box, outdir, man, a.repeats)
    finally:
        box[0].release()
    if not man["complete"]:
        raise SystemExit("scan did not complete")
    if man.get("missing"):
        print("WARNING: " + missing_text(man))
    man["line_step_in"] = a.line_step or st["continuous_line_step_in"]
    with open(os.path.join(outdir, "manifest.json"), "w") as fh:
        json.dump(man, fh)
    t = time.time()
    sweep.process_dir(outdir, detail=a.detail)
    print("processed in %.0f s" % (time.time() - t))
