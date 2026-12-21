"""Camera services for OTHER apps (print registration first): a lens-corrected
still from the scanner head's camera and a printed-dot finder.

The scan daemon owns the camera, so an app that wants a picture asks scand
rather than opening the device or the camera-server stream itself:

    GET /camera/info        what the camera is and whether it is free
    GET /camera/frame.jpg   one fresh frame, lens distortion removed
    GET /camera/dot         find the printed dot(s) in a fresh frame

None of these move the machine or switch the laser. See README.md,
"Camera services for other apps".

Pixel convention (the same as registration.fma's regcore.detectDot, so the two
finders are interchangeable): x right, y down, the centre of the top-left
pixel is (0.5, 0.5); (u, v) is the same point measured from the image centre.
"""

import json
import os

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))

_lens = {"mtime": None, "cal": None}
_maps = {"key": None, "maps": None}


def lens():
    """camera.json as {K, dist, size, rms_px}, or None when the lens has not
    been calibrated. Re-read when the file changes."""
    f = os.path.join(HERE, "camera.json")
    try:
        mt = os.path.getmtime(f)
    except OSError:
        _lens.update(mtime=None, cal=None)
        return None
    if mt != _lens["mtime"]:
        with open(f) as fh:
            c = json.load(fh)
        _lens["cal"] = {"K": np.array(c["camera_matrix"], float),
                        "dist": np.array(c["dist_coeffs"], float),
                        "size": tuple(int(v) for v in c["image_size"]),
                        "rms_px": c.get("rms_reproj_error_px")}
        _lens["mtime"] = mt
    return _lens["cal"]


def matrix_for(size):
    """The camera matrix for frames of `size` (w, h): camera.json's, scaled
    when the frame is a different size of the same shape. None if the lens is
    not calibrated or the shape differs (a different video mode's crop)."""
    cal = lens()
    if cal is None:
        return None
    w, h = size
    cw, ch = cal["size"]
    if abs(w / float(cw) - h / float(ch)) > 0.01:
        return None
    K = cal["K"].copy()
    K[0] *= w / float(cw)
    K[1] *= h / float(ch)
    return K


def undistort(frame):
    """(picture with the lens distortion removed, True), or (frame, False)
    when there is no usable lens calibration. The corrected picture keeps the
    same camera matrix, so straight lines are straight and, for a camera
    square to a flat sheet, distance on the sheet is the same number of
    pixels everywhere in the picture."""
    h, w = frame.shape[:2]
    K = matrix_for((w, h))
    if K is None:
        return frame, False
    cal = lens()
    key = (w, h, _lens["mtime"])
    if _maps["key"] != key:
        _maps["maps"] = cv2.initUndistortRectifyMap(K, cal["dist"], None, K, (w, h), cv2.CV_16SC2)
        _maps["key"] = key
    m1, m2 = _maps["maps"]
    return cv2.remap(frame, m1, m2, cv2.INTER_LINEAR), True


def jpeg(frame, max_width=None, quality=90):
    """(JPEG bytes, scale): scale < 1 when the picture was shrunk to max_width."""
    k = 1.0
    if max_width and frame.shape[1] > max_width:
        k = max_width / float(frame.shape[1])
        frame = cv2.resize(frame, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, int(quality)])
    if not ok:
        raise RuntimeError("could not encode the picture")
    return buf.tobytes(), k


def find_dots(frame, expected_dia_px=None):
    """Dark round dots on a lighter sheet, nearest the image centre first.

    Returns {"found", "threshold", "candidates", "dots": [{x, y, u, v, diaPx}]}.
    The same tests as regcore.detectDot: one light/dark threshold for the
    whole picture (Otsu), then blobs that are whole (not cut by the frame),
    round and solid; expected_dia_px narrows the size accepted (0.6x-1.6x).
    """
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY) if frame.ndim == 3 else frame
    h, w = gray.shape
    thr, dark = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)
    thr = int(thr)
    out = {"found": False, "threshold": thr, "candidates": 0, "dots": []}
    is_dark = dark > 0
    if not is_dark.any() or is_dark.all():
        return out
    if float(gray[~is_dark].mean()) - float(gray[is_dark].mean()) < 40:
        return out                      # a flat picture: nothing printed here
    n, _labels, stats, _ = cv2.connectedComponentsWithStats(dark, connectivity=4)
    pad = 3
    for i in range(1, n):
        x0, y0, bw, bh, area = (int(v) for v in stats[i])
        if area < 30:
            continue
        if x0 <= 0 or y0 <= 0 or x0 + bw >= w or y0 + bh >= h:
            continue                    # cut off by the frame
        if not 0.8 <= bw / float(bh) <= 1.25:
            continue
        fill = area / (np.pi / 4 * bw * bh)
        if not 0.85 <= fill <= 1.12:
            continue
        dia = np.sqrt(4 * area / np.pi)
        if expected_dia_px and not 0.6 * expected_dia_px <= dia <= 1.6 * expected_dia_px:
            continue
        # sub-pixel centre: darkness-weighted centroid over the blob and a
        # small rim, so the soft edge pixels count fractionally
        xa, xb = max(0, x0 - pad), min(w, x0 + bw + pad)
        ya, yb = max(0, y0 - pad), min(h, y0 + bh + pad)
        win = gray[ya:yb, xa:xb].astype(np.float64)
        d = win <= thr
        lo = win[d].mean() if d.any() else win.min()
        hi = win[~d].mean() if (~d).any() else win.max()
        wt = (hi - win) / max(1.0, hi - lo)
        wt[wt <= 0.08] = 0.0
        np.clip(wt, 0.0, 1.0, out=wt)
        sw = wt.sum()
        if not sw > 0:
            continue
        ys, xs = np.mgrid[ya:yb, xa:xb]
        cx = float((wt * (xs + 0.5)).sum() / sw)
        cy = float((wt * (ys + 0.5)).sum() / sw)
        out["dots"].append({"x": cx, "y": cy, "u": cx - w / 2.0, "v": cy - h / 2.0,
                            "diaPx": float(np.sqrt(4 * sw / np.pi))})
    out["dots"].sort(key=lambda p: p["u"] ** 2 + p["v"] ** 2)
    out["candidates"] = len(out["dots"])
    out["found"] = bool(out["dots"])
    return out


def mark(frame, dots):
    """Draw the found dots into a copy of the picture (for a look-and-check)."""
    img = frame.copy()
    for k, p in enumerate(dots):
        c = (int(round(p["x"] - 0.5)), int(round(p["y"] - 0.5)))
        col = (122, 224, 39) if k == 0 else (0, 190, 255)
        cv2.circle(img, c, int(p["diaPx"] / 2 + 5), col, 2, cv2.LINE_AA)
        cv2.drawMarker(img, c, col, cv2.MARKER_CROSS, 16, 1, cv2.LINE_AA)
    return img
