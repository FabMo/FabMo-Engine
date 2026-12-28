"""Laser-stripe extraction from a laser-off / laser-on frame pair.

The stripe is searched as one peak per image line ACROSS it: per row for a
roughly vertical stripe, per column for a roughly horizontal one
(orientation="auto" tries both and keeps the one that finds more points).
Works on the difference (on - off) in the laser's colour channel: the laser
adds red (or blue), and differencing removes the scene. Every function
takes colour="red" | "blue" (the scan setting laser_color; red is the
default so older captures process as before). In the comments below
"red"/"blue" describe the red laser; for a blue one they swap.

The EMEET camera's auto-exposure can't be locked, so the two frames may
differ slightly in overall brightness; each line's median difference is
subtracted to cancel that. Peak position is the intensity centroid over
the part of the peak above half its height, which stays centred on a
clipped (flat-topped) stripe where a simple argmax or parabola fit would
not.

Points are always returned in image coordinates as [row, col, signal].
"""

import cv2
import numpy as np

# BGR channel index of (laser channel, the channel the laser should leave flat)
_CH = {"red": (2, 0), "blue": (0, 2)}


def default_signal(colour):
    """Best off/on signal per laser: red - green for the red laser (red
    clips on pale wood); the blue channel alone for the blue one — where
    blue clips, green rises under the line, and subtracting it carves a dip
    into the peak (board fit 2026-11-21: 0.165 mm rms with "rg", 0.073 "r")."""
    return "r" if colour == "blue" else "rg"


def channels(colour):
    try:
        return _CH[colour or "red"]
    except KeyError:
        raise ValueError("laser colour must be 'red' or 'blue', not %r" % (colour,))


def _extract_vertical(d, min_signal, snr, half_window, sub=1):
    """d: difference image, stripe running top-to-bottom. -> [row, col, sig]
    sub: estimate each line's median / noise from every sub-th sample."""
    d = cv2.GaussianBlur(d, (5, 1), 0)              # smooth along the search line only
    d = d - np.median(d[:, ::sub], axis=1, keepdims=True)   # cancel AE brightness drift
    noise = 1.4826 * np.median(np.abs(d[:, ::sub]), axis=1) + 1e-3
    h, w = d.shape
    cols = np.argmax(d, axis=1)
    peak = d[np.arange(h), cols]
    rows = np.nonzero((peak > min_signal) & (peak > snr * noise))[0]
    if len(rows) == 0:
        return np.zeros((0, 3))
    # Vectorised over rows (was a per-row Python loop: ~90% of processing
    # time, and it held the GIL against the capture threads). For each row:
    # the window +-half_window around the peak, the samples above half the
    # peak height, restricted to the contiguous run containing the peak;
    # position = intensity centroid of that run.
    k = 2 * half_window + 1
    off = np.arange(-half_window, half_window + 1)
    xs = cols[rows, None] + off[None, :]                       # (R, k) column indices
    inside = (xs >= 0) & (xs < w)
    seg = d[rows[:, None], np.clip(xs, 0, w - 1)]
    pk = peak[rows, None]
    m = inside & (seg > 0.5 * pk)
    c = half_window                                            # the peak sits at the centre
    right = np.cumprod(m[:, c:], axis=1).astype(bool)          # run from centre rightwards
    left = np.cumprod(m[:, c::-1], axis=1).astype(bool)[:, ::-1]
    run = np.concatenate([left[:, :-1], right], axis=1)        # (R, k), centre counted once
    # Weights are the height ABOVE the half-peak cut, so a pixel at the edge
    # of the run counts for nothing as it enters. With the raw values an
    # edge pixel came in at half the peak's weight and the centre snapped to
    # whole and half pixels (hand scan 2026-12-18: 1% of centres fell at
    # .2-.3 px, 20% at .0 and .5) - height terraces on every slope.
    wts = np.where(run, seg - 0.5 * pk, 0.0)
    pos = (wts * xs).sum(1) / wts.sum(1)
    return np.c_[rows, pos, peak[rows]].astype(np.float64)


def extract(img_off, img_on, min_signal=12.0, snr=5.0, half_window=12,
            orientation="auto", return_orientation=False, signal="r", colour="red"):
    """Stripe points as an (N, 3) array of [row, col_subpixel_or_row_subpixel,
    signal] in image coordinates — for a vertical stripe the column is
    sub-pixel, for a horizontal one the row is.

    orientation : "vertical", "horizontal" or "auto"
    min_signal  : minimum peak height (red levels, 0-255 scale)
    snr         : minimum peak height in units of the line's robust noise
    signal      : "r"  — red difference (on - off)
                  "rg" — red difference minus green difference. Use on bright
                  surfaces (pale wood): there the red channel clips at 255
                  over a band ~40 px wide around the stripe, leaving a flat
                  plateau, while the camera's colour processing still shows
                  the line as a sharp dip in green (seen on pine, Nov 2026).
    """
    on = img_on.astype(np.float32)
    off = img_off.astype(np.float32)
    cm, _ = channels(colour)
    d = on[..., cm] - off[..., cm]
    if signal == "rg":
        d = d - (on[..., 1] - off[..., 1])
    elif signal != "r":
        raise ValueError("signal must be 'r' or 'rg'")
    res = {}
    if orientation in ("vertical", "auto"):
        res["vertical"] = _extract_vertical(d, min_signal, snr, half_window)
    if orientation in ("horizontal", "auto"):
        t = _extract_vertical(np.ascontiguousarray(d.T), min_signal, snr, half_window)
        res["horizontal"] = t[:, [1, 0, 2]]          # back to [row, col, sig]
    ori = max(res, key=lambda k: len(res[k]))
    return (res[ori], ori) if return_orientation else res[ori]


def clean(pts, max_jump=3.0, max_line_dev=None, orientation="vertical"):
    """Drop points whose across-stripe position jumps away from their
    neighbours (specks, reflections). pts as returned by extract().

    max_line_dev: if set, additionally keep only points within that many
    pixels of a robust straight-line fit (use for a stripe on a flat
    surface, e.g. calibration)."""
    if len(pts) < 3:
        return pts
    # along = index running along the stripe, across = the sub-pixel coordinate
    al, ac = (0, 1) if orientation == "vertical" else (1, 0)
    pts = pts[np.argsort(pts[:, al])]
    c = pts[:, ac]
    # running median over +-3 neighbours (window truncated at the ends)
    win = np.lib.stride_tricks.sliding_window_view(
        np.pad(c, 3, constant_values=np.nan), 7)
    srt = np.sort(win, axis=1)                      # NaN (the padding) sorts last
    kv = 7 - np.isnan(win).sum(1)                   # valid samples: 4..7
    ar = np.arange(len(c))
    med = 0.5 * (srt[ar, (kv - 1) // 2] + srt[ar, kv // 2])    # = nanmedian, 15x quicker
    pts = pts[np.abs(c - med) <= max_jump]
    if max_line_dev is not None and len(pts) > 10:
        keep = np.ones(len(pts), bool)
        for _ in range(5):
            A = np.c_[pts[keep, al], np.ones(keep.sum())]
            coef = np.linalg.lstsq(A, pts[keep, ac], rcond=None)[0]
            dev = np.abs(pts[:, ac] - np.c_[pts[:, al], np.ones(len(pts))] @ coef)
            keep = dev <= max(max_line_dev, 3 * 1.4826 * np.median(dev[keep]))
            keep &= dev <= 5 * max_line_dev
        pts = pts[keep]
    return pts


def _run_medians(values, lab, n):
    """np.median of `values` within each run (lab: run index of each point,
    non-decreasing; n: points per run) without a Python loop over the runs
    (27 np.median calls per frame were a sixth of the line finder's time)."""
    order = np.lexsort((values, lab))
    v = values[order]
    starts = np.r_[0, np.cumsum(n)[:-1]]
    return 0.5 * (v[starts + (n - 1) // 2] + v[starts + n // 2])


def _median_rows(a):
    """np.median(a, axis=1) for a C-contiguous 2-D array, by partition."""
    k = a.shape[1]
    if k % 2:
        return np.partition(a, k // 2, axis=1)[:, k // 2]
    p = np.partition(a, (k // 2 - 1, k // 2), axis=1)
    return 0.5 * (p[:, k // 2 - 1] + p[:, k // 2])


def _extract_horizontal(d, min_signal, snr, half_window, sub=1):
    """_extract_vertical for a stripe running left-to-right, searched down
    each column, without transposing the image (two 3 MB copies per frame).
    Same arithmetic, same result. -> [row, col, sig]"""
    d = cv2.GaussianBlur(d, (1, 5), 0)              # smooth along the search line only
    samp = np.ascontiguousarray(d[::sub, :].T)      # (cols, rows/sub): small, contiguous
    med = _median_rows(samp)
    d = d - med[None, :]                            # cancel AE brightness drift
    noise = 1.4826 * _median_rows(np.abs(samp - med[:, None])) + 1e-3
    h, w = d.shape
    rpk = cv2.reduceArgMax(d, 0).ravel() if hasattr(cv2, "reduceArgMax") \
        else np.argmax(d, axis=0)                  # same result, half the time
    ca = np.arange(w)
    peak = d[rpk, ca]
    cols = np.nonzero((peak > min_signal) & (peak > snr * noise))[0]
    if len(cols) == 0:
        return np.zeros((0, 3))
    off = np.arange(-half_window, half_window + 1)
    xs = rpk[cols, None] + off[None, :]                        # (C, k) row indices
    inside = (xs >= 0) & (xs < h)
    seg = d[np.clip(xs, 0, h - 1), cols[:, None]]
    pk = peak[cols, None]
    m = inside & (seg > 0.5 * pk)
    c = half_window
    right = np.cumprod(m[:, c:], axis=1).astype(bool)
    left = np.cumprod(m[:, c::-1], axis=1).astype(bool)[:, ::-1]
    run = np.concatenate([left[:, :-1], right], axis=1)
    # Weights are the height ABOVE the half-peak cut, so a pixel at the edge
    # of the run counts for nothing as it enters. With the raw values an
    # edge pixel came in at half the peak's weight and the centre snapped to
    # whole and half pixels (hand scan 2026-12-18: 1% of centres fell at
    # .2-.3 px, 20% at .0 and .5) - height terraces on every slope.
    wts = np.where(run, seg - 0.5 * pk, 0.0)
    pos = (wts * xs).sum(1) / wts.sum(1)
    return np.c_[pos, cols, peak[cols]].astype(np.float64)


def _runs(pts, al, ac, max_gap, max_jump):
    brk = np.r_[True, (np.diff(pts[:, al]) > max_gap) |
                (np.abs(np.diff(pts[:, ac])) > max_jump)]
    return np.cumsum(brk) - 1


def drop_off_colour_runs(pts, img_off, img_on, orientation="vertical", max_gap=2,
                         max_jump=3.0, max_blue=0.15, colour="red"):
    """Keep only stripe pieces whose colour change looks like the red laser:
    red goes UP and blue barely moves (|dB| <= max_blue * dR, medians over
    the run, 5x5-averaged). The camera's auto-exposure shifting a patch of
    clutter between the off/on frames changes all channels together (blue
    with red, or red going down), so this rejects it without the shot-
    relative brightness cut that also threw away dim real line on black
    plastic (2026-11-08)."""
    if len(pts) < 3:
        return pts
    al, ac = (0, 1) if orientation == "vertical" else (1, 0)
    pts = pts[np.argsort(pts[:, al])]
    d = cv2.blur(img_on.astype(np.float32) - img_off.astype(np.float32), (5, 5))
    r = np.clip(np.round(pts[:, 0]).astype(int), 0, d.shape[0] - 1)
    c = np.clip(np.round(pts[:, 1]).astype(int), 0, d.shape[1] - 1)
    cm, cf = channels(colour)
    dR, dB = d[r, c, cm], d[r, c, cf]
    lab = _runs(pts, al, ac, max_gap, max_jump)
    n = np.bincount(lab)
    order = np.argsort(lab, kind="stable")
    starts = np.r_[0, np.cumsum(n)[:-1]]
    ok = np.zeros(len(n), bool)
    for k, (s0, m) in enumerate(zip(starts, n)):
        idx = order[s0:s0 + m]
        mr, mb = np.median(dR[idx]), np.median(dB[idx])
        ok[k] = mr > 0 and abs(mb) <= max_blue * mr
    return pts[ok[lab]]


def drop_glow(pts, img_off, img_on, orientation="vertical", max_width=30, clip=245,
              colour="red", reach=40):
    """Drop points that sit on scattered laser light instead of the line.

    On white, translucent parts (polystyrene letter, 2026-11-22) the whole
    neighbourhood of the line glows. Where the line itself is hidden from
    the camera behind a wall, the brightest thing left in the column is that
    glow on the wall, and it triangulates as surface up to several mm too
    high. The glow is dim and very wide — ~100 px at half its peak, against
    ~10 px for line on MDF or black plastic; a clipped line is wide too
    (~23 px on the same part) but saturated. So: a point is dropped when its
    laser channel is below `clip` in the laser-on frame AND the off/on
    difference stays above half the peak for more than max_width px across
    the stripe (measured out to `reach` px each side)."""
    if len(pts) == 0:
        return pts
    cm, _ = channels(colour)
    on = img_on[..., cm]
    d = on.astype(np.float32) - img_off[..., cm].astype(np.float32)
    if orientation == "vertical":                  # work with the stripe horizontal
        on, d = on.T, d.T
        ac, al = pts[:, 1], pts[:, 0]
    else:
        ac, al = pts[:, 0], pts[:, 1]
    d = cv2.GaussianBlur(d, (1, 5), 0)
    h, w = d.shape
    r = np.clip(np.round(ac).astype(int), 0, h - 1)
    c = np.clip(np.round(al).astype(int), 0, w - 1)
    cand = np.nonzero(on[r, c] < clip)[0]
    if len(cand) == 0:
        return pts
    r, c = r[cand], c[cand]
    half = 0.5 * d[r, c][:, None]
    o = np.arange(1, reach + 1)
    up = d[np.clip(r[:, None] - o[None], 0, h - 1), c[:, None]] > half
    dn = d[np.clip(r[:, None] + o[None], 0, h - 1), c[:, None]] > half
    width = (np.where(up.all(1), reach, np.argmin(up, 1)) +
             np.where(dn.all(1), reach, np.argmin(dn, 1)) + 1)
    keep = np.ones(len(pts), bool)
    keep[cand[width > max_width]] = False
    return pts[keep]


def drop_weak_runs(pts, orientation="vertical", min_run=15, max_gap=2, max_jump=3.0,
                   rel_signal=0.2, ref_cap=None):
    """Keep only stripe pieces that look like laser line: continuous runs of
    at least min_run lines (gaps <= max_gap lines, steps <= max_jump px)
    whose median signal is at least rel_signal x the shot's strong-line
    level (90th percentile of signal).

    ref_cap: upper limit on that strong-line level. Without it a white part
    whose line saturates (255) next to a black one (signal ~22) puts the bar
    at 25 and whole lines of the black part are lost (black block beside a
    PVC fitting, 2026-11-29).

    Removes false stripe points from clutter outside the table: things whose
    colour shifts a little between the laser-off and laser-on frames (camera
    auto-exposure) show up as short, faint fragments, and because they sit
    in the same image region in every shot, neighbouring shots 'confirm'
    them (seen as 100 mm spikes on a PVC-fitting scan, Nov 2026). Real line
    on glossy parts breaks into pieces too, but long, bright ones.
    """
    if len(pts) < 3:
        return pts
    al, ac = (0, 1) if orientation == "vertical" else (1, 0)
    pts = pts[np.argsort(pts[:, al])]
    brk = np.r_[True, (np.diff(pts[:, al]) > max_gap) |
                (np.abs(np.diff(pts[:, ac])) > max_jump)]
    lab = np.cumsum(brk) - 1
    n = np.bincount(lab)
    ref = np.percentile(pts[:, 2], 90)
    if ref_cap is not None:
        ref = min(ref, ref_cap)
    med = _run_medians(pts[:, 2], lab, n)
    return pts[(n[lab] >= min_run) & (med[lab] >= rel_signal * ref)]


# ------------------------------------------------------- laser-on frame only
# Background of the laser-on fast path: a median filter on a reduced copy of
# the frame, about 36-40 px wide at full size either way.
CLIP_LEVEL = 245.0      # laser channel (5x5 mean at the line) from here on counts as clipped
CLIP_RELAX = 2.5        # ... and gets this much more room in the colour test
BG_SCALE, BG_KSIZE, BG_INTERP = 4, 9, cv2.INTER_AREA


# The camera's MJPEG flattens a sloping line inside each 16-px block: on the
# bare table (line at 0.034 px/col) the mean line row per column was a
# sawtooth of period exactly 16 columns, up to 0.3 px start to end of a block
# = ridges ALONG the sweep, 2.1 mm apart, ~0.1 mm high (2026-12-02). The
# fraction of the slope that is lost grows as the line gets dimmer (fixed
# quantisation against a smaller signal): measured 0.09 / 0.16 / 0.37 / 0.40
# / 0.60 at signal 136 / 89 / 58 / 49 / 38, i.e. about 140 / signal^1.5.
# Block means are not affected, so the slope between neighbouring blocks is
# the true one. Measured with the blue laser at exposure 35 on a flat table
# only; other slopes and the red laser are untested (blue only, see callers).
DESTAIR = [True]
DESTAIR_BLOCK = 16
DESTAIR_C, DESTAIR_P, DESTAIR_KMAX = 140.0, 1.5, 0.8


def destair(pts, block=None, min_fill=10, max_ptp=2.5, max_slope=0.2, max_corr=0.5):
    """pts [row, col, signal] of a horizontal stripe (one point per column):
    add back the part of the line's slope the JPEG blocks flattened,
    + k * slope to the neighbouring blocks * (col - block centre), k from the
    block's signal. Blocks that are sparsely filled, hold a jump or have no
    even neighbour are left alone. Returns the points sorted by column."""
    block = block or DESTAIR_BLOCK
    if not DESTAIR[0] or len(pts) < 2 * block:
        return pts
    pts = pts[np.argsort(pts[:, 1], kind="stable")].copy()
    r, c = pts[:, 0], pts[:, 1]
    b = (c // block).astype(np.int64)
    ub, start, n = np.unique(b, return_index=True, return_counts=True)
    mr = np.add.reduceat(r, start) / n
    mc = np.add.reduceat(c, start) / n
    sig = np.add.reduceat(pts[:, 2], start) / n
    ok = (n >= min_fill) & (np.maximum.reduceat(r, start) - np.minimum.reduceat(r, start) <= max_ptp)
    s = np.zeros(len(ub))
    w = np.zeros(len(ub))
    for d in (1, -1):                       # slope to the next / the previous block
        j = np.clip(np.arange(len(ub)) + d, 0, len(ub) - 1)
        good = ok & ok[j] & (ub[j] - ub == d)
        sl = np.where(good, (mr[j] - mr) / np.where(good, mc[j] - mc, 1.0), 0.0)
        good &= np.abs(sl) <= max_slope
        s += np.where(good, sl, 0.0)
        w += good
    s = np.where(w > 0, s / np.maximum(w, 1), 0.0)
    k = np.minimum(DESTAIR_KMAX, DESTAIR_C / np.maximum(sig, 1.0) ** DESTAIR_P)
    i = np.searchsorted(ub, b)
    pts[:, 0] = r + np.clip(k[i] * s[i] * (c - mc[i]), -max_corr, max_corr)
    return pts


def extract_on_only(img_on, min_signal=6.0, snr=3.5, half_window=12, win=31,
                    max_blue=0.15, fast_bg=True, colour="red"):
    """Horizontal stripe from a single laser-ON frame (continuous scans:
    no laser-off reference). Redness (R - G) minus its smooth background
    (2-D median) leaves thin red features; each found piece must then look
    like laser in colour too — red up, blue flat in the same high-pass
    (scene edges and print show in every channel). Returns [row, col,
    signal] like extract(). On the black-block scan this matched the off/on
    method to ~0.003 mm on 85-99% of the points; weaker against clutter
    (elbow-scan test: ~50 spike points left vs 0).

    fast_bg: background medians on a 4x downscale (9 x 9 there ~ 36 px),
    the colour test sampled only at the found points, noise from every 4th
    sample — ~5x cheaper than full-res 31 x 31 medians, same points
    (2026-11-08: 720 -> ~150 ms per frame, single thread)."""
    h0, w0 = img_on.shape[:2]
    if not fast_bg:
        return _extract_on_only_full(img_on, min_signal, snr, half_window, win, max_blue,
                                     colour=colour)
    cm, cf = channels(colour)
    BG = BG_SCALE
    sw, sh = w0 // BG, h0 // BG
    small = cv2.resize(img_on, (sw, sh), interpolation=BG_INTERP)
    bgs = [cv2.medianBlur(np.ascontiguousarray(small[..., k]), BG_KSIZE) for k in range(3)]
    bg_rg = bgs[cm].astype(np.float32) - bgs[1].astype(np.float32)
    rg = cv2.subtract(img_on[..., cm], img_on[..., 1], dtype=cv2.CV_32F)
    d = rg - cv2.resize(bg_rg, (w0, h0), interpolation=cv2.INTER_LINEAR)
    pts = clean(_extract_horizontal(d, min_signal, snr, half_window, sub=4),
                orientation="horizontal")
    if len(pts) < 3:
        return pts
    pts = pts[np.argsort(pts[:, 1])]
    # colour test at the points only: high-pass red / blue = 5x5 mean around
    # the point minus the small-image background there
    r = np.clip(np.round(pts[:, 0]).astype(int), 2, h0 - 3)
    c = np.clip(np.round(pts[:, 1]).astype(int), 2, w0 - 3)
    o = np.arange(-2, 3)
    rr = r[:, None, None] + o[None, :, None]
    cc = c[:, None, None] + o[None, None, :]
    rs = np.clip(r // BG, 0, sh - 1)
    cs = np.clip(c // BG, 0, sw - 1)
    Rraw = img_on[rr, cc, cm].reshape(len(r), -1).mean(1)
    R = Rraw - bgs[cm][rs, cs]
    B = img_on[rr, cc, cf].reshape(len(r), -1).mean(1) - bgs[cf][rs, cs]
    lab = _runs(pts, 1, 0, 2, 3.0)
    n = np.bincount(lab)
    mr, mb = _run_medians(R, lab, n), _run_medians(B, lab, n)
    # A clipped line (shiny metal: capacitor cans, 2026-11-30) cannot rise any
    # further in the laser's channel while its spill into the other one keeps
    # growing, so the ratio creeps over the limit and whole lines came and
    # went (0.13 kept, 0.16-0.22 dropped, stripes of holes on the can tops).
    # Clipped runs get a wider limit; a white glint is ~1.0 and still fails.
    limit = np.where(_run_medians(Rraw, lab, n) >= CLIP_LEVEL, max_blue * CLIP_RELAX, max_blue)
    ok = (mr > 0) & (np.abs(mb) <= limit * mr)
    pts = pts[ok[lab]]
    pts = drop_weak_runs(pts, orientation="horizontal", rel_signal=0.1, ref_cap=150.0)
    return destair(pts) if colour == "blue" else pts


def _extract_on_only_full(img_on, min_signal=6.0, snr=3.5, half_window=12, win=31,
                          max_blue=0.15, fast_bg=False, colour="red"):
    """Horizontal stripe from a single laser-ON frame (continuous scans:
    no laser-off reference). Redness (R - G) high-passed across the line
    (minus a win x win median background) leaves thin red features; each
    found piece must then look like laser in colour too — red up, blue flat
    in the same high-pass (scene edges and print show in every channel).
    Returns [row, col, signal] like extract(). On the black-block scan this
    matched the off/on method to ~0.003 mm on 85-99% of the points; it is
    weaker against clutter (one elbow-scan test: 51 spike points left vs 0).
    """
    f = img_on.astype(np.float32)
    hp = []
    h0, w0 = img_on.shape[:2]
    for k in range(3):
        c = img_on[..., k]
        if fast_bg:
            # the background is smooth: median on a 4x downscale (9 x 9 there
            # ~ 36 px here) and scale back — ~10x cheaper than a full-res
            # 31 x 31 median, which was 55% of continuous-scan processing
            small = cv2.resize(c, (w0 // 4, h0 // 4), interpolation=cv2.INTER_AREA)
            bg = cv2.resize(cv2.medianBlur(small, 9), (w0, h0),
                            interpolation=cv2.INTER_LINEAR).astype(np.float32)
        else:
            bg = cv2.medianBlur(c, win).astype(np.float32)
        hp.append(f[..., k] - bg)
    cm, cf = channels(colour)
    hR, hG, hB = hp[cm], hp[1], hp[cf]
    d = hR - hG
    t = _extract_vertical(np.ascontiguousarray(d.T), min_signal, snr, half_window)
    pts = t[:, [1, 0, 2]]
    pts = clean(pts, orientation="horizontal")
    if len(pts) < 3:
        return pts
    al, ac = 1, 0
    pts = pts[np.argsort(pts[:, al])]
    r = np.clip(np.round(pts[:, 0]).astype(int), 0, img_on.shape[0] - 1)
    c = np.clip(np.round(pts[:, 1]).astype(int), 0, img_on.shape[1] - 1)
    R = cv2.blur(hR, (5, 5))[r, c]
    B = cv2.blur(hB, (5, 5))[r, c]
    lab = _runs(pts, al, ac, 2, 3.0)
    n = np.bincount(lab)
    order = np.argsort(lab, kind="stable")
    starts = np.r_[0, np.cumsum(n)[:-1]]
    ok = np.zeros(len(n), bool)
    for k, (s0, m) in enumerate(zip(starts, n)):
        idx = order[s0:s0 + m]
        mr, mb = np.median(R[idx]), np.median(B[idx])
        ok[k] = mr > 0 and abs(mb) <= max_blue * mr
    pts = pts[ok[lab]]
    pts = drop_weak_runs(pts, orientation="horizontal", rel_signal=0.1, ref_cap=150.0)
    return destair(pts) if colour == "blue" else pts



def add_dark_columns(pts_main, pts_dark, img_dark, colour="red", clip=CLIP_LEVEL, half=25,
                     min_clipped=2):
    """Fill from a second, LONGER-exposure frame of the same line (dark-surface
    pass, continuous.run_dark_pass): the scan-exposure points stay as they
    are; a dark-frame point is added only in an image column where the scan
    frame found nothing, and only where the dark frame's line is not
    saturated there (>= min_clipped pixels >= clip within +-half rows) - a
    clipped line is a bright surface the scan frame should have had, and
    its centre is less sure. Black print on yellow plastic returns ~10x less
    of the blue laser than the plastic: at the scan exposure it is noise
    (2026-12-09, DEWALT battery: 2% of the letters found).
    Returns (points sorted by column, number added)."""
    if len(pts_dark) == 0 or img_dark is None:
        return pts_main, 0
    h, w = img_dark.shape[:2]
    c = np.clip(np.round(pts_dark[:, 1]).astype(int), 0, w - 1)
    keep = np.ones(len(pts_dark), bool)
    if len(pts_main):
        have = np.zeros(w, bool)
        have[np.clip(np.round(pts_main[:, 1]).astype(int), 0, w - 1)] = True
        keep &= ~have[c]
    cm, _ = channels(colour)
    r = np.clip(np.round(pts_dark[:, 0]).astype(int), 0, h - 1)
    rr = np.clip(r[:, None] + np.arange(-half, half + 1)[None, :], 0, h - 1)
    keep &= (img_dark[rr, c[:, None], cm] >= clip).sum(1) < min_clipped
    if not keep.any():
        return pts_main, 0
    out = np.vstack([pts_main, pts_dark[keep]]) if len(pts_main) else pts_dark[keep]
    return out[np.argsort(out[:, 1])], int(keep.sum())


def merge_exposures(pts_long, pts_short, on_long, colour="red", clip=250, half=25,
                    min_clipped=2):
    """Combine the stripe found at the scan exposure with the one found in a
    second, short-exposure laser frame (horizontal stripe, [row, col, sig]).
    Per image column: the long-exposure point, unless the line is clipped
    there (>= min_clipped saturated pixels within +-half rows of it) and the
    short frame has a point — then that one. Columns only one frame found
    keep what they have. Returns (points, n_from_short)."""
    if len(pts_short) == 0:
        return pts_long, 0
    cm, _ = channels(colour)
    h, w = on_long.shape[:2]
    if len(pts_long) == 0:
        return pts_short, len(pts_short)
    r = np.round(pts_long[:, 0]).astype(int)
    c = pts_long[:, 1].astype(int)
    rr = np.clip(r[:, None] + np.arange(-half, half + 1)[None, :], 0, h - 1)
    n_clip = (on_long[rr, c[:, None], cm] >= clip).sum(1)      # saturated px near each point
    # vectorised lookup of the short frame's point in each long-point column
    s_idx = np.full(w, -1, dtype=np.int64)
    s_idx[np.clip(pts_short[:, 1].astype(int), 0, w - 1)] = np.arange(len(pts_short))
    j = s_idx[c]
    swap = (j >= 0) & (n_clip >= min_clipped)
    has_long = np.zeros(w, bool)
    has_long[c] = True
    extra = ~has_long[np.clip(pts_short[:, 1].astype(int), 0, w - 1)]
    out = np.vstack([pts_long[~swap], pts_short[j[swap]], pts_short[extra]])
    n_short = int(swap.sum() + extra.sum())
    return out[np.argsort(out[:, 1])], n_short
