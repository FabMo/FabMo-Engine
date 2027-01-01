#!/usr/bin/env python3
"""Checks sight.py on a made-up camera and made-up pictures:
    python3 test_sight.py
A camera turned, mirrored-or-not and offset from the head looks at one dot
from several head positions; the sight solved from those views has to place
other points, aim the head and draw a grid that agrees with the truth.
Exits non-zero on a miss. No machine, no camera.
"""
import math
import os
import sys
import tempfile

import cv2
import numpy as np

import sight
import vision

W, H = 1920, 1080


def camera(scale_mm=0.05, turn_deg=7.0, offset_mm=(31.0, -58.5)):
    t = math.radians(turn_deg)
    R = np.array([[math.cos(t), -math.sin(t)], [math.sin(t), math.cos(t)]])
    return R @ np.array([[scale_mm, 0], [0, -scale_mm]]), np.array(offset_mm)


def seen(A, off, head_mm, point_mm):
    """Pixel from centre at which a table point shows."""
    return np.linalg.solve(A, np.asarray(point_mm) - np.asarray(head_mm) - off)


def picture(A, off, head_mm, dots_mm, dia_mm=3.0):
    img = np.full((H, W, 3), 205, np.uint8)
    for d in dots_mm:
        u, v = seen(A, off, head_mm, d)
        cv2.circle(img, (int(round((u + W / 2 - 0.5) * 16)), int(round((v + H / 2 - 0.5) * 16))),
                   int(round(dia_mm / 2 / math.sqrt(abs(np.linalg.det(A))) * 16)), (25, 25, 25), -1,
                   cv2.LINE_AA, 4)
    return img


def check(name, ok, detail=""):
    print("%-58s %s %s" % (name, "ok" if ok else "MISS", detail))
    return bool(ok)


def main():
    good = True
    for unit in ("in", "mm"):
        k = sight.mm_per(unit)
        A, off = camera()
        mark = np.array([254.0, 127.0])                     # mm, where the head made the dot
        heads = [mark - off + np.array(d) for d in
                 [(3, -2), (5, -2), (3, 0), (-12, 1), (14, 2), (1, -9), (0, 11)]]
        views = []
        for hd in heads:
            found = vision.find_dots(picture(A, off, hd, [mark]))
            if not found["found"]:
                good = check("dot found (%s)" % unit, False)
                continue
            d = found["dots"][0]
            views.append({"x": hd[0] / k, "y": hd[1] / k, "u": d["u"], "v": d["v"]})
        e = sight.solve(views, {"x": mark[0] / k, "y": mark[1] / k}, unit, 40.0 / k, (W, H), 1500.0)
        dA = np.abs(np.array(e["A_mm_per_px"]) - A).max()
        do = np.abs(np.array(e["offset_mm"]) - off).max()
        good &= check("solve (%s): scale and turn" % unit, dA < 2e-5, "%.2g mm/px" % dA)
        good &= check("solve (%s): offset" % unit, do < 0.02, "%.3f mm" % do)
        good &= check("solve (%s): fit" % unit, e["rms_mm"] < 0.02, "%.3f mm" % e["rms_mm"])

        # a picture somewhere else: a point in it, and the aim back at it
        hd = np.array([400.0, 90.0])
        m = {"x": hd[0] / k, "y": hd[1] / k, "z": 40.0 / k, "unit": unit}
        pl = sight.place(e, m, (W, H), 0.0, 0.5)
        other = hd + off + np.array([11.0, -6.0])
        u, v = seen(A, off, hd, other)
        got = np.array(sight.to_machine(pl, (u + W / 2) * 0.5, (v + H / 2) * 0.5)) * k
        good &= check("place (%s): a point in a half-size picture" % unit,
                      np.abs(got - other).max() < 0.03, "%.3f mm" % np.abs(got - other).max())
        back = sight.to_pixel(pl, *(got / k))
        good &= check("place (%s): and back to its pixel" % unit,
                      abs(back[0] - (u + W / 2) * 0.5) < 0.01 and abs(back[1] - (v + H / 2) * 0.5) < 0.01)
        good &= check("place (%s): not mirrored, turned 7 deg" % unit,
                      not pl["mirrored"] and abs(pl["turned_deg"] - 7.0) < 0.05, "%.2f" % pl["turned_deg"])
        a = sight.aim(e, other[0] / k, other[1] / k, m)
        at = np.array([a["x"], a["y"]]) * k
        good &= check("aim (%s): centre lands on the point" % unit,
                      np.abs(at + off - other).max() < 0.03 and a["note"] is None)

        # higher up: the scale follows with the lens known, is refused a number without
        H0 = 0.05 * 1500.0
        up = dict(m, z=(40.0 + 15.0) / k)
        pl2 = sight.place(e, up, (W, H))
        want = 0.05 * (H0 + 15.0) / H0 / k
        good &= check("height (%s): scale follows the head up" % unit,
                      abs(pl2["per_pixel"] - want) / want < 1e-3 and pl2["note"])
        e2 = dict(e, focal_px=None)
        pl3 = sight.place(e2, up, (W, H))
        good &= check("height (%s): no lens, said so" % unit, "not known" in (pl3["note"] or ""))

    # what cannot be solved is said in words
    for name, vs in (("too few views", views[:3]),
                     ("views along one line", [dict(views[0], u=10.0 * i, v=5.0 * i, x=views[0]["x"] + i)
                                               for i in range(6)])):
        try:
            sight.solve(vs, {"x": 0, "y": 0}, "mm", 40, (W, H))
            good &= check("refused: " + name, False)
        except ValueError as err:
            good &= check("refused: " + name, True, "(%s)" % str(err)[:40])
    bad = [dict(v) for v in views]
    bad[2]["u"] += 60
    try:
        sight.solve(bad, {"x": mark[0], "y": mark[1]}, "mm", 40, (W, H))
        good &= check("refused: a view of a different mark", False)
    except ValueError:
        good &= check("refused: a view of a different mark", True)

    # the file, and the grid
    with tempfile.TemporaryDirectory() as d:
        f = os.path.join(d, "sight.json")
        sight.save("laser", e, f)
        good &= check("kept and read back", sight.head("laser", f)["views"] == e["views"]
                      and sight.head("bit", f) is None)
        try:
            sight.save("knife", e, f)
            good &= check("unknown head refused", False)
        except ValueError:
            good &= check("unknown head refused", True)
    good &= check("grid steps are round", [sight.grid_step(s) for s in (3.3, 50, 96, 0.8)] == [1, 10, 20, 0.2],
                  str([sight.grid_step(s) for s in (3.3, 50, 96, 0.8)]))
    pl = sight.place(e, {"x": 400.0, "y": 90.0, "z": 40.0, "unit": "mm"}, (W, H), 0.0, 0.5)
    img = picture(A, off, np.array([400.0, 90.0]), [])
    img = cv2.resize(img, None, fx=0.5, fy=0.5)
    out, step = sight.draw_grid(img, pl)
    # a cross where a round X meets a round Y, and nothing between crosses
    gx = math.ceil(pl["centre"][0] / step) * step
    gy = math.ceil(pl["centre"][1] / step) * step
    px, py = sight.to_pixel(pl, gx, gy)
    qx, qy = sight.to_pixel(pl, gx + step / 2, gy + step / 2)
    on = out[int(round(py)) - 2:int(round(py)) + 3, int(round(px)) - 2:int(round(px)) + 3].astype(int).sum(axis=2).min()
    between = out[int(round(qy)), int(round(qx))].astype(int).sum()
    good &= check("grid: a cross where round X meets round Y", on < 200 and between == 205 * 3, "step %g (%d, %d)" % (step, on, between))
    if len(sys.argv) > 1:
        cv2.imwrite(sys.argv[1], out)
    print("\n" + ("all good" if good else "SOMETHING MISSED"))
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
