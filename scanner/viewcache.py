"""Compact copies of a scan's viewer data, so that opening a scan in the app
is not a 35 MB download over the shop Wi-Fi.

  points.bin  (float32 x y z, 12 bytes a point) is sent to the viewer as
              uint16 steps from the cloud's lower corner, gzipped: about a
              quarter of the size. The step is 0.02 mm or, for a cloud more
              than 1.3 m across, whatever fits 16 bits - well under the
              scanner's noise either way.
  other .bin  (surface.bin, walls.bin) are sent gzipped.

The copies are kept in <scan>/.view/ and made again when the file they come
from is newer. sweep.process_dir makes them at the end of processing; an
older scan gets them the first time it is opened. Nothing else reads them:
deleting .view/ only costs the time to make them again.
"""

import gzip
import json
import os

import numpy as np

VIEW_DIR = ".view"
Q_STEP_MM = 0.02
Q_MAX = 65535
GZ_LEVEL = 6


def _fresh(path, src):
    try:
        return os.path.getmtime(path) >= os.path.getmtime(src)
    except OSError:
        return False


def _write(path, data):
    """Atomically: two requests for a scan nobody has opened yet may both
    make the copy."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid() ^ id(data))
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def gz_copy(full):
    """Path of a gzipped copy of the file at full (made if missing or stale)."""
    out = os.path.join(os.path.dirname(full), VIEW_DIR, os.path.basename(full) + ".gz")
    if not _fresh(out, full):
        with open(full, "rb") as fh:
            _write(out, gzip.compress(fh.read(), GZ_LEVEL))
    return out


def quantized_points(full, max_points):
    """The viewer's copy of points.bin: every k-th point so that there are at
    most max_points, as uint16 x y z, gzipped.
    -> (path of the .gz, {"origin": [x, y, z] mm, "step": mm, "n": points})
    A point is origin + q * step."""
    base = os.path.join(os.path.dirname(full), VIEW_DIR, "points_%d" % max_points)
    out, meta_path = base + ".q16.gz", base + ".json"
    if _fresh(out, full) and _fresh(meta_path, full):
        try:
            with open(meta_path) as fh:
                return out, json.load(fh)
        except (IOError, ValueError):
            pass
    pts = np.memmap(full, "<f4", "r").reshape(-1, 3)
    k = max(1, -(-len(pts) // max(1, int(max_points))))
    p = np.asarray(pts[::k], dtype=np.float64)
    if len(p):
        lo = p.min(0)
        step = max(Q_STEP_MM, float((p.max(0) - lo).max()) / Q_MAX)
        q = np.clip(np.rint((p - lo) / step), 0, Q_MAX).astype("<u2")
    else:
        lo, step, q = np.zeros(3), Q_STEP_MM, np.zeros((0, 3), "<u2")
    meta = {"origin": [float(v) for v in lo], "step": step, "n": int(len(q))}
    _write(out, gzip.compress(q.tobytes(), GZ_LEVEL))
    _write(meta_path, json.dumps(meta).encode())
    return out, meta


def warm(capdir, max_points=3000000, log=None):
    """Make the compact copies of a scan's viewer files now (end of
    processing), so its first opening in the app is as quick as the rest.
    max_points must match the app's VIEW_MAX_POINTS."""
    try:
        full = os.path.join(capdir, "points.bin")
        if os.path.isfile(full):
            quantized_points(full, max_points)
        for name in ("surface.bin", "walls.bin"):
            full = os.path.join(capdir, name)
            if os.path.isfile(full):
                gz_copy(full)
    except Exception as e:          # only a speed-up: never fail processing for it
        if log:
            log("viewer copies not made (%s)" % e)
