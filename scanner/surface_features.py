#!/usr/bin/env python3
"""What a scan's surface is made of, worked out from the scan itself, and a
smoothing that follows from it - so that nobody has to pick a preset.

The question smoothing has to answer for every cell is "is this fine detail
real, or is it noise?". One height grid cannot say. Two can: build the
surface twice from independent halves of the measurements (analyse() takes
the two half grids). What the halves agree on is the object; what they
differ by is noise. From the pair, per cell:

  noise    how much the height scatters here (mm, of the two halves' mean)
  relief   how much fine detail is really there (mm), beyond what a long
           smoothing would keep
  keep     0..1, the share of the fine detail worth keeping: relief^2 /
           (relief^2 + noise^2), the least-error mix of smooth and detail
  step     height jumps the slope does not explain (edges, walls)
  kind     a label per cell for showing people: EMPTY, PLAIN, RELIEF, STEP,
           with SLOPED for plain surface that is not level

adaptive_smooth() then adds the lightly smoothed detail to a long, strong
smoothing in proportion to `keep`, with the height
tolerances set from the measured noise instead of fixed numbers. Bare
surface comes out flat, repeatable relief stays, steps stand.

STATUS (2026-12-19): scored on synthetic surfaces only
(test_surface_features.py); not yet run on a real capture. sweep.process_dir
uses it at Best detail when the surface_adaptive setting is "maps" or "on";
the half grids come from the frames averaged into each line
(continuous.average_stripes, sweep.half_difference_grid).
"""
import numpy as np
import cv2

import sweep

EMPTY, PLAIN, SLOPED, RELIEF, STEP = 0, 1, 2, 3, 4
KIND_NAMES = {EMPTY: "empty", PLAIN: "plain", SLOPED: "sloped", RELIEF: "relief", STEP: "step"}

STEP_NOISES = 6.0          # a jump this many noise-widths beyond the slope is a step ...
STEP_MIN_MM = 0.15         # ... and never less than this
NOISE_WINDOW_MM = 2.0      # the noise map is this smooth
CHANCE = (1.0, 3.0)        # agreement of the halves, in spreads of chance: none of the detail .. all of it
RELIEF_WINDOWS_MM = (0.25, 0.6)   # the sizes relief is looked for at
NULL_SHIFT_CELLS = 5       # lines this far apart share no noise
DETAIL_MM = 0.3            # detail is what is left after a blur this wide
DETAIL_MIN_WEIGHT = 0.3    # ... made of at least this share of twice-measured cells on the cell's own side of any step
STEPS = "light"            # what a step gets: the "light" smoothing or the strong "base"
BASE_REACH_MM = 1.0        # the strong smoothing's reach ...
BASE_NOISES = 3.0          # ... and its height tolerance, in noise-widths
LIGHT_REACH_MM = 0.4       # the light smoothing: sweep.smooth_surface's own reach
LIGHT_NOISES = 1.5
SLOPED_FROM = 0.05         # mm per mm (about 3 degrees): "not level"


def _blur(a, sigma_cells):
    return sweep._nan_blur(a, max(float(sigma_cells), 0.3))


def analyse(a, b, cell):
    """a, b: two height grids of the same surface from independent halves
    of the measurements (NaN = empty). -> dict of maps (see the top of the
    file) plus "mean" (the surface to smooth), "noise_mm" (the scan's
    typical noise) and "base" (the strongly smoothed surface relief is
    measured against)."""
    a = np.asarray(a, np.float32)
    b = np.asarray(b, np.float32)
    both = np.isfinite(a) & np.isfinite(b)
    mean = np.where(both, 0.5 * (a + b), np.where(np.isfinite(a), a, b)).astype(np.float32)
    have = np.isfinite(mean)
    d = np.where(both, 0.5 * (a - b), np.nan).astype(np.float32)   # noise of the mean, no object in it
    if not both.any():
        z = np.zeros(mean.shape, np.float32)
        return {"mean": mean, "noise": z, "relief": z, "keep": z + 1.0,
                "step": np.zeros(mean.shape, bool), "kind": np.zeros(mean.shape, np.uint8),
                "noise_mm": 0.0, "base": mean, "detail": z}
    noise_mm = float(1.4826 * np.nanmedian(np.abs(d)))

    # steps: the height change over two cells that the local slope does not account for
    tx, ty = sweep.local_tilt(mean, cell)
    ex = np.zeros(mean.shape, np.float32)
    ey = np.zeros(mean.shape, np.float32)
    with np.errstate(invalid="ignore"):
        ex[:, 1:-1] = np.abs(mean[:, 2:] - mean[:, :-2] - tx[:, 1:-1] * 2 * cell)
        ey[1:-1, :] = np.abs(mean[2:, :] - mean[:-2, :] - ty[1:-1, :] * 2 * cell)
    jump = np.nan_to_num(np.maximum(ex, ey), nan=0.0)
    step = jump > max(STEP_NOISES * noise_mm, STEP_MIN_MM)
    step = cv2.dilate(step.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool) & have

    # noise map: local size of the half difference, steps left out (the two
    # halves never land a step in quite the same place)
    cap = 25.0 * noise_mm ** 2 + 1e-12
    d2 = np.where(step, np.nan, np.minimum(d * d, cap))
    noise2 = _blur(d2, NOISE_WINDOW_MM / cell)
    noise2 = np.where(np.isfinite(noise2), noise2, noise_mm ** 2).astype(np.float32)

    # base: the strongly smoothed surface. A strong smoothing flattens the
    # tops of humps a little (0.1 mm on a 10 mm high knuckle); the smooth
    # part of what it took away is put back, which is curvature, not noise.
    base = sweep.smooth_surface(mean, cell, sigma_mm=BASE_REACH_MM,
                                sigma_z=max(BASE_NOISES * noise_mm, 1e-3), iters=2)
    took = _blur(np.where(step, np.nan, mean - base), BASE_REACH_MM / cell)
    base = (base + np.nan_to_num(took, nan=0.0)).astype(np.float32)
    base = np.where(have, base, np.nan)

    # detail: what each half, blurred just enough to quieten it, has beyond
    # the base. The halves are independent, so where the product of the two
    # is positive beyond chance the detail is real. A plain blur, not the
    # edge-keeping filter: that one cannot tell relief lower than its height
    # tolerance from noise and flattens it (0.15 mm pads came through at a
    # third of their height), which is the very thing to be decided here.
    #
    # The blur must not reach across a step, and must not be stretched over
    # cells it has nothing for: it is a mean of the cells that have both
    # halves, and beside an edge those are often missing (the frames
    # disagree there), so the nearest ones can be on the far side of the
    # edge - table cells beside a hand got the hand's height (hand scan,
    # 2026-12-21: 1,230 cells up to 65 mm out). Step cells are left out of
    # it, and a cell where too little of the blur is real (`thin`) gets no
    # verdict: it comes out as sweep.smooth_surface would have left it, the
    # same as with this turned off. (Not the light smoothing a step gets:
    # its height tolerance follows the level-surface noise, and on the
    # steep skin beside an edge, where most thin cells are, that left the
    # noise in.)
    sd = DETAIL_MM / cell
    src = both & ~step
    weight = cv2.GaussianBlur(src.astype(np.float32), (0, 0), max(float(sd), 0.3))
    thin = have & ~step & (weight < DETAIL_MIN_WEIGHT)
    # What is blurred is each half's difference from the base, not its
    # height: with step cells left out the blur is one-sided beside them,
    # and a one-sided mean of heights on a slope is off by the slope times
    # its lean (0.2-0.5 mm on the steep skin beside the hand's edges).
    la = np.where(thin, np.nan, _blur(np.where(src, a - base, np.nan), sd))
    lb = np.where(thin, np.nan, _blur(np.where(src, b - base, np.nan), sd))
    detail = 0.5 * (la + lb)
    dn = 0.5 * (la - lb)                                   # the noise left in the detail
    dn2 = _blur(np.where(step, np.nan, np.minimum(dn * dn, cap)), NOISE_WINDOW_MM / cell)
    dn2 = np.where(np.isfinite(dn2), dn2, noise_mm ** 2).astype(np.float32)
    # How large the product of two halves gets by chance is measured, not
    # assumed: dn is noise alone, and dn times dn from a few lines away is
    # the product of two unrelated noises of the same kind. Looked for at
    # two sizes - narrow things (creases) and things a few cells across
    # that only stand out when averaged (pads) - and the better one counts.
    far = np.roll(dn, NULL_SHIFT_CELLS, axis=0)
    null = np.where(step | np.roll(step, NULL_SHIFT_CELLS, axis=0), np.nan, 2.0 * dn * far)
    keep = np.zeros(mean.shape, np.float32)
    relief2 = np.zeros(mean.shape, np.float32)
    for w in RELIEF_WINDOWS_MM:
        shared = np.nan_to_num(_blur(la * lb, w / cell), nan=0.0)
        nb = _blur(null, w / cell)
        spread = np.sqrt(np.maximum(_blur(np.minimum(nb * nb, cap * cap), NOISE_WINDOW_MM / cell), 0))
        spread = np.where(np.isfinite(spread), spread, 2.0 * dn2)
        # sure: 0 where the halves agree no more than chance (CHANCE[0]
        # spreads), 1 where it cannot be chance (CHANCE[1]). Then the
        # least-error share of the detail for relief of this size.
        z = np.clip((shared / (spread + 1e-12) - CHANCE[0]) / (CHANCE[1] - CHANCE[0]), 0.0, 1.0)
        sure = z * z * (3.0 - 2.0 * z)
        r2 = np.maximum(shared, 0.0)
        k = sure * r2 / (r2 + dn2 + 1e-12)
        r2 = sure * r2
        relief2 = np.where(k > keep, r2, relief2)
        keep = np.maximum(keep, k)
    keep = np.clip(np.nan_to_num(_blur(np.where(have & ~step & ~thin, keep, np.nan), 1.0), nan=0.0), 0.0, 1.0)
    detail = np.where(np.isfinite(detail), detail, mean - base).astype(np.float32)  # seen by one half only
    # at a step a blur would smear the edge: there the detail is the
    # edge-keeping light smoothing's, all of it
    if STEPS == "light":
        light = sweep.smooth_surface(mean, cell, LIGHT_REACH_MM, max(LIGHT_NOISES * noise_mm, 1e-3), 2)
        detail = np.where(step, light - base, detail)
        keep = np.where(step, 1.0, keep)
    else:                                                  # "base": the strong smoothing as it is
        keep = np.where(step, 0.0, keep)
    if thin.any():
        detail = np.where(thin, sweep.smooth_surface(mean, cell) - base, detail)
        keep = np.where(thin, 1.0, keep)
    keep = np.where(have, keep, 0.0).astype(np.float32)

    btx, bty = sweep.local_tilt(base, cell)
    kind = np.full(mean.shape, PLAIN, np.uint8)
    kind[np.hypot(btx, bty) > SLOPED_FROM] = SLOPED
    kind[(keep > 0.5) & ~thin] = RELIEF                    # thin: nothing was found out, not relief
    kind[step] = STEP
    kind[~have] = EMPTY
    return {"mean": mean, "noise": np.sqrt(noise2), "relief": np.sqrt(relief2).astype(np.float32),
            "keep": keep, "step": step, "kind": kind, "noise_mm": noise_mm, "base": base,
            "detail": detail}


def adaptive_smooth(a, b, cell, found=None):
    """The surface of the two half grids, smoothed by what analyse() found:
    the strongly smoothed base where nothing real is there, the lightly
    smoothed detail added where there is. -> (grid, found)."""
    f = found or analyse(a, b, cell)
    out = f["base"] + f["keep"] * f["detail"]
    return np.where(np.isfinite(f["mean"]), out, np.nan).astype(np.float32), f


def write_maps(found, folder):
    """Pictures of what analyse() found, one pixel per cell, into `folder`:
    features_noise.png (black 0 .. white 3x the scan's typical noise),
    features_keep.png (black: smoothed hard .. white: detail kept) and
    features_kind.png (grey plain, blue sloped, green relief, red step,
    black empty). -> the file names."""
    import os
    n = max(found["noise_mm"], 1e-6)
    kind = found["kind"]
    colours = {EMPTY: (0, 0, 0), PLAIN: (150, 150, 150), SLOPED: (200, 130, 60),
               RELIEF: (70, 190, 70), STEP: (50, 50, 230)}                 # BGR
    pic = np.zeros(kind.shape + (3,), np.uint8)
    for k, c in colours.items():
        pic[kind == k] = c
    out = {"features_noise.png": np.clip(found["noise"] / (3 * n) * 255, 0, 255).astype(np.uint8),
           "features_keep.png": np.clip(found["keep"] * 255, 0, 255).astype(np.uint8),
           "features_kind.png": pic}
    for name, img in out.items():
        cv2.imwrite(os.path.join(folder, name), img[::-1])                # +Y up, as on the table
    return sorted(out)


def summary(found):
    """Numbers for a log line or a JSON file."""
    kind = found["kind"]
    n = max(int((kind != EMPTY).sum()), 1)
    return {"noise_mm": round(found["noise_mm"], 4),
            "share": {KIND_NAMES[k]: round(float((kind == k).sum()) / n, 4)
                      for k in (PLAIN, SLOPED, RELIEF, STEP)}}
