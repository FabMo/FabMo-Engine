#!/usr/bin/env python3
"""Read only a band of rows from a JPEG frame.

The laser line lives in a band of the 1920x1080 frame, but decoding the
whole frame costs ~27 ms on the Pi 4 - a third of the processing time per
frame. libjpeg can skip the rows above the band (entropy decoding only) and
stop after it: ~5 ms for a 240-400 row band, same pixels.

    read(path, r0, r1) -> BGR rows r0..r1 (contiguous), or None if unreadable

Uses libjpegband.so (jpegband.c, built per machine, not in git) and falls
back to cv2.imread when it is missing, so nothing depends on it.

    python3 jpegband.py build [include dir ...]   compile the helper
    python3 jpegband.py test frame.jpg ...        compare with OpenCV, time both
"""
import ctypes
import os
import subprocess
import sys

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
LIB_PATH = os.path.join(HERE, "libjpegband.so")
_lib = [None, False]      # handle, tried


def _load():
    if not _lib[1]:
        _lib[1] = True
        try:
            L = ctypes.CDLL(LIB_PATH)
            L.jpegband_size.argtypes = [ctypes.c_char_p, ctypes.c_ulong,
                                        ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
            L.jpegband_decode.argtypes = [ctypes.c_char_p, ctypes.c_ulong, ctypes.c_int,
                                          ctypes.c_int, ctypes.c_void_p, ctypes.c_long]
            _lib[0] = L
        except (OSError, AttributeError):
            _lib[0] = None
    return _lib[0]


def available():
    return _load() is not None


def decode(buf, r0=0, r1=None):
    """Rows r0..r1 of the JPEG in buf (bytes) -> (r1-r0, W, 3) BGR, or None."""
    L = _load()
    if L is None:
        img = cv2.imdecode(np.frombuffer(buf, np.uint8), cv2.IMREAD_COLOR)
        return None if img is None else np.ascontiguousarray(img[r0:r1])
    w, h = ctypes.c_int(), ctypes.c_int()
    if L.jpegband_size(buf, len(buf), ctypes.byref(w), ctypes.byref(h)) != 0:
        return None
    r0 = max(0, int(r0))
    r1 = h.value if r1 is None else min(int(r1), h.value)
    if r1 <= r0:
        return np.zeros((0, w.value, 3), np.uint8)
    out = np.empty((r1 - r0, w.value, 3), np.uint8)
    if L.jpegband_decode(buf, len(buf), r0, r1, out.ctypes.data, w.value * 3) != 0:
        return None
    return out


def read(path, r0=0, r1=None):
    """Rows r0..r1 of a JPEG file -> BGR array, or None (missing/damaged)."""
    if _load() is None or not path.lower().endswith((".jpg", ".jpeg")):
        img = cv2.imread(path)
        return None if img is None else np.ascontiguousarray(img[r0:r1])
    try:
        with open(path, "rb") as f:
            buf = f.read()
    except OSError:
        return None
    return decode(buf, r0, r1)


def build(include=()):
    cmd = ["gcc", "-O2", "-shared", "-fPIC"] + ["-I" + d for d in include] + \
          ["-o", LIB_PATH, os.path.join(HERE, "jpegband.c"), "-l:libjpeg.so.62"]
    subprocess.check_call(cmd)
    _lib[1] = False
    return available()


if __name__ == "__main__":
    import time
    if len(sys.argv) > 1 and sys.argv[1] == "build":
        print("built" if build(sys.argv[2:]) else "build failed", LIB_PATH)
    elif len(sys.argv) > 2 and sys.argv[1] == "test":
        print("helper", "loaded" if available() else "NOT built (OpenCV fallback)")
        for p in sys.argv[2:]:
            t = time.time(); full = cv2.imread(p); t1 = time.time() - t
            h = full.shape[0]; r0, r1 = h // 2, h // 2 + 300
            t = time.time(); b = read(p, r0, r1); t2 = time.time() - t
            print("%s: full %.1f ms, rows %d-%d %.1f ms, identical %s"
                  % (os.path.basename(p), t1 * 1e3, r0, r1, t2 * 1e3, np.array_equal(full[r0:r1], b)))
    else:
        print(__doc__)
