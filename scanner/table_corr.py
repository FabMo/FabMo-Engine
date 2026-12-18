#!/usr/bin/env python3
"""Height correction along the laser line, from a bare-table scan.

    python3 table_corr.py fit data/scans/<multi-row table scan>   -> line_corr.json
    python3 table_corr.py show                                     (print the curve)
    python3 table_corr.py clear                                    (remove it)

The scan must be a continuous multi-row sweep of the EMPTY table (rows side
by side across the laser line, e.g. X -3 / 0 / +3 in). Every row sees the
same error along the line; the rows differ only by the table's real slope,
which is taken from the offsets between rows and left in the data. With one
row the two cannot be told apart, so that is refused.

Valid for the reference heading only (a turned head is not corrected), and
measured at table height: on the foam-logo scan of 2026-11-29 it also closed
the row seams at 25 mm (1.1 mm -> 0.05 / 0.23 mm). Redo after mount_check or
a new laser.json.
"""
import sys, os, json, time
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "line_corr.json")
IN_TO_MM = 25.4


# The real error along the line (sheet tilt and bow) is smooth. The raw 3 mm
# bin medians zig-zag by ~0.06 mm rms about it (up to 0.35 mm p-p, 2026-12-02:
# the camera's 16-px JPEG sawtooth sampled by 3 mm bins) and, interpolated,
# stamped ridges along the sweep into every scan. So the curve that is used is
# a local straight-line fit (Gaussian weights) through the bins.
SMOOTH_MM = 9.0


def _smooth(u, f, sigma=None):
    sigma = sigma or SMOOTH_MM
    out = np.empty(len(u))
    for i, u0 in enumerate(u):
        w = np.exp(-0.5 * ((u - u0) / sigma) ** 2)
        out[i] = np.polyval(np.polyfit(u - u0, f, 1, w=np.sqrt(w)), 0.0)
    return out


def fit(scan_dir, bin_mm=3.0, every=24):
    import sweep, continuous
    with open(os.path.join(scan_dir, "manifest.json")) as fh:
        man = json.load(fh)
    if man.get("kind") != "continuous" or int(man.get("rows", 1)) < 2:
        raise SystemExit("need a continuous multi-row scan of the bare table")
    other = "x" if man.get("axis", "y") == "y" else "y"
    if other != "x":
        raise SystemExit("rows must be offset in X (sweeps along Y)")
    sweep.USE_LINE_CORR[0] = False                  # measure the raw error
    rows, cam = [], []
    for r in range(int(man["rows"])):
        sh = [s for s in man["shots"] if s.get("row", 0) == r]
        Ps, _ = continuous.triangulate_frames(scan_dir, sh, every,
                                              colour=man.get("laser_color") or "red")
        P = np.vstack(Ps)                           # relative to this row's camera position
        rows.append(P)
        cam.append(sh[0]["pose"]["x"] * IN_TO_MM)
    lo = max(P[:, 0].min() for P in rows)
    hi = min(P[:, 0].max() for P in rows)
    ub = np.arange(np.ceil(lo), hi, bin_mm)
    span = max(np.ptp(P[:, 2]) for P in rows)
    if span > 15:
        raise SystemExit("heights span %.0f mm: this is not a bare table" % span)

    def prof(P):
        out = np.full(len(ub), np.nan)
        for i, u in enumerate(ub):
            z = P[np.abs(P[:, 0] - u) <= bin_mm / 2, 2]
            if len(z) > 50:
                out[i] = np.median(z)
        return out
    pr = np.array([prof(P) for P in rows])
    ok = np.isfinite(pr).all(0)
    ub, pr = ub[ok], pr[:, ok]
    off = np.median(pr - pr[0], axis=1)             # row offsets = real table slope x row shift
    slope = np.polyfit(np.array(cam) - cam[0], off, 1)[0]
    shape = pr - off[:, None]
    raw = shape.mean(0) - slope * ub
    f = _smooth(ub, raw)
    raw -= np.interp(0.0, ub, f)
    f -= np.interp(0.0, ub, f)
    agree = float((shape - shape.mean(0)).std())
    lin = np.polyfit(ub, f, 1)
    out = {"u_mm": np.round(ub, 2).tolist(), "dz_mm": np.round(f, 4).tolist(),
           "dz_raw_mm": np.round(raw, 4).tolist(),
           "zigzag_removed_rms_mm": round(float((raw - f).std()), 4),
           "table_slope_x_deg": round(float(np.degrees(np.arctan(slope))), 4),
           "tilt_deg": round(float(np.degrees(np.arctan(lin[0]))), 4),
           "bow_rms_mm": round(float((f - np.polyval(lin, ub)).std()), 4),
           "rows_agree_rms_mm": round(agree, 4),
           "source": os.path.abspath(scan_dir), "created": time.strftime("%Y-%m-%d %H:%M:%S")}
    if os.path.exists(PATH):
        os.makedirs(os.path.join(HERE, "calib"), exist_ok=True)
        os.replace(PATH, os.path.join(HERE, "calib", "line_corr.%s.json" % time.strftime("%Y%m%d_%H%M%S")))
    with open(PATH, "w") as fh:
        json.dump(out, fh)
    print("line correction: %d points over %.0f..%.0f mm along the line; tilt %.3f deg, "
          "bow %.2f mm rms, range %.2f..%.2f mm" % (len(ub), ub[0], ub[-1], out["tilt_deg"],
                                                    out["bow_rms_mm"], f.min(), f.max()))
    print("smoothed over %.0f mm: %.3f mm rms of bin-to-bin zig-zag left out"
          % (SMOOTH_MM, out["zigzag_removed_rms_mm"]))
    print("rows agree to %.3f mm rms; real table slope in X %.3f deg (left in the data)"
          % (agree, out["table_slope_x_deg"]))
    print("wrote", PATH)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "fit" and len(sys.argv) == 3:
        fit(sys.argv[2])
    elif cmd == "show":
        lc = json.load(open(PATH))
        print({k: v for k, v in lc.items() if k not in ("u_mm", "dz_mm")})
        for u, z in list(zip(lc["u_mm"], lc["dz_mm"]))[::5]:
            print("%7.1f  %+.2f" % (u, z))
    elif cmd == "clear":
        os.remove(PATH)
        print("removed", PATH)
    else:
        raise SystemExit(__doc__)
