"""How much disk a scan will need, and stopping one before the disk is full.

estimate() works from the request the app sends to /sweep: how long the
camera records (length, rows, directions, speed), times its frame rate, times
the size of a frame. Checked against the scans on the PRS Alpha, 2026-12-15
(see FRAME_KB). "low" is what such a scan takes at the least, "high" what it
should stay under; a scan that has to repeat many rows can go over it, so
Guard watches the free space while the scan is being captured.

Always the scanner's own storage: a scan is captured and processed there and
only then moved to a USB stick (storage.py).
"""

import math
import shutil
import threading
import time

from scan_settings import DATA_DIR

RESERVE = 10 ** 9           # bytes: a scan is stopped when less than this is free
PERIOD_S = 1.0              # a 4K photo pass writes about 12 MB/s

# KB per camera frame (low, high). Averages of whole sweeps measured: line
# 38-71, 1080p photo 147-219, dark pass 122-135; 4K photo 561-617, from the
# two rows of one scan only, hence the wide range.
FRAME_KB = {"line": (38, 75), "dark": (110, 150), "photo": (145, 230), "photo4k": (450, 800)}
# MB of results per inch of sweep. Measured: 1.3 at standard detail, 7-22 at fine / best.
RESULT_MB = {"standard": (1, 5), "averaged": (1, 5), "fine": (5, 25), "best": (5, 25)}
RUN_IN = 0.3                # continuous.RUN_IN: recorded before and after the length asked for
RESCANS = 1.1               # rows swept again after a camera drop-out (high only)


class LowSpace(Exception):
    pass


def free_bytes():
    return shutil.disk_usage(DATA_DIR).free


def sweeps(body):
    """[(length_in, number of sweeps, first direction?)] of a continuous scan
    request; the directions as continuous.cross_layout lays them out."""
    length = float(body["end"]) - float(body["start"])
    rows = max(1, int(body.get("rows", 1) or 1))
    spacing = float(body.get("row_spacing", 0) or 0)
    if not (0 < length < 1e4) or rows > 1000:
        raise ValueError("no usable length or rows")
    out = [(length, rows, True)]
    if body.get("cross") and body.get("mount") != "side":
        for h in body.get("cross_headings") or [body.get("cross_heading") or 90.0]:
            if abs(abs(float(h)) - 90.0) > 1.0 or rows == 1 or spacing <= 0:
                out.append((length, rows, False))
            else:
                out.append((rows * spacing, max(1, int(math.ceil(length / spacing - 1e-6))), False))
    return out


def estimate(body, s):
    """{"low", "high"} in bytes for a /sweep request, s: the settings.
    None for a stop-and-go scan (few frames, not offered by the app)."""
    if body.get("mode") != "continuous":
        return None
    speed = float(body.get("speed") or s["continuous_speed_ips"])
    if not speed > 0:
        raise ValueError("no usable speed")
    side = body.get("mount") == "side" or body.get("axis") == "z"
    cross = bool(body.get("cross")) and not side
    fps = 30 if float(s.get("camera_exposure_scan") or 0) > 150 else 60   # continuous.open_raw
    two = bool(body["two_pass"] if "two_pass" in body else s.get("continuous_two_pass"))
    dark = bool(body["dark_pass"] if "dark_pass" in body else s.get("continuous_dark_pass")) \
        and not (cross or side)
    repeats = 1 if cross or side else max(1, int(body.get("repeats") or 1))
    photo = bool(body.get("texture")) and not side
    detail = body.get("detail") if body.get("detail") in RESULT_MB else "best"
    total = [0.0, 0.0]

    def add(kind, frames, low=1.0, high=1.0):
        for i, f in enumerate((low, high)):
            total[i] += frames * FRAME_KB[kind][i] * 1e3 * f

    for length, n, first in sweeps(body):
        run = length + 2 * RUN_IN
        add("line", n * run / speed * fps * (2 if two else 1) * repeats, high=RESCANS)
        if dark:
            add("dark", n * run / speed * 30)
        if photo:
            if body.get("texture_quality") == "high" and first:
                add("photo4k", n * run / 0.06 * 20)         # texture.QUALITY; ~20 fps at 4K
            else:
                big = str(s.get("texture_resolution") or "1080p").lower() != "1080p"
                add("photo4k" if big else "photo",
                    n * run / float(s.get("texture_speed_ips") or 0.2) * 32)
        for i in (0, 1):
            total[i] += n * length * RESULT_MB[detail][i] * 1e6
    return {"low": int(total[0]), "high": int(total[1])}


def gb(n):
    return "%.0f MB" % (n / 1e6) if n < 1e8 else "%.1f GB" % (n / 1e9)


def check(body, s):
    """Why this /sweep request cannot be started, or None. Only a scan that
    cannot fit is refused; one that might not is the operator's decision
    (the app asks), with Guard behind it."""
    try:
        e = estimate(body, s)
    except (KeyError, TypeError, ValueError):
        return None                         # job_sweep says what is wrong with it
    free = free_bytes()
    if e and e["low"] + RESERVE > free:
        return ("not enough room for this scan: it needs at least %s and %s is free "
                "(%s is kept free). Delete scans, or scan a smaller area"
                % (gb(e["low"]), gb(free), gb(RESERVE)))
    return None


class Guard:
    """with Guard(abort): capture...  Sets `abort` - the same stop as the Abort
    button: motion ended, laser off, manifest written - when the free space
    falls under RESERVE, and turns the end of the block into LowSpace."""

    def __init__(self, abort, free=free_bytes, reserve=None, period=PERIOD_S):
        self.abort, self.free, self.period = abort, free, period
        self.reserve = RESERVE if reserve is None else reserve
        self.fired = None
        self._end = threading.Event()

    def _watch(self):
        while not self._end.is_set():
            try:
                n = self.free()
            except OSError:
                n = None
            if n is not None and n < self.reserve:
                self.fired = n
                self.abort.set()
                return
            self._end.wait(self.period)

    def __enter__(self):
        self._t = threading.Thread(target=self._watch, daemon=True)
        self._t.start()
        return self

    def __exit__(self, etype, e, tb):
        self._end.set()
        self._t.join(timeout=5)
        if self.fired is None:
            return False
        why = "" if etype is None or "abort" in etype.__name__.lower() else " (%s)" % e
        raise LowSpace("scan stopped: only %s was left on the scanner's card%s. What was captured "
                       "is kept, but the scan is not finished. Delete scans to make room, then "
                       "scan again" % (gb(self.fired), why)) from e
