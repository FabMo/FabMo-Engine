"""Scanner settings: one JSON file, defaults filled in on load.

All *_in values are machine units (inches on this machine); all *_mm
values are metric vision-side units. Machine coords stay in inches and
are converted at the vision boundary (MM_PER_UNIT).
"""

import json
import os

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
SETTINGS_PATH = os.path.join(DATA_DIR, "scanner.json")

MM_PER_UNIT = 25.4  # machine runs in inches

DEFAULTS = {
    # --- survey / locate ---
    "survey_region_in": [0.0, 0.0, 24.0, 18.0],   # x0, y0, x1, y1 (work coords)
    "survey_z_in": 4.0,          # head Z for table survey shots
    "survey_overlap": 0.25,      # fraction of frame footprint
    "mosaic_mm_per_px": 0.5,
    "diff_threshold": 30,        # 0-255 on blurred grayscale absdiff
    "min_blob_mm2": 400.0,       # ignore diff blobs smaller than this
    "bbox_margin_mm": 10.0,

    # --- camera mounting (nominal until hand-eye/head calibration) ---
    "cam_offset_in": [0.0, 0.0],   # camera center minus machine X/Y position
    "cam_z_at_zero_in": 4.0,       # lens height above table when machine Z=0

    # --- orbit scan ---
    "headings_deg": [0, 90, 180, 270],  # B-axis indexed stops
    "laser_offset_in": 0.0,     # laser plane ahead of head position (along facing)
    "scan_step_mm": 2.0,        # sweep increment between frame pairs
    "lane_width_mm": 120.0,     # usable stripe width on the table per lane
    "part_zmax_in": 2.0,        # assumed part height until laser height probe exists
    "clearance_in": 1.0,        # head stays this far above part_zmax
    "safe_z_in": 5.0,           # traverse height between passes
    "settle_s": 0.4,

    # --- line sweeps / multi-heading ---
    # Table height below the camera centre at the reference heading, measured
    # from a sweep at table_ref_z_in (PRS, 2026-11-08: raw table level of the
    # first shots). Multi-heading scans use it to put every heading's laser
    # line on the same target; scaled with Z automatically.
    "table_below_cam_mm": 141.98,
    "table_ref_z_in": 5.21988,

    # --- continuous (laser-on, constant feed) sweeps ---
    # head speed during the sweep. Not 0.3 on the PRS: a height ripple that
    # repeats every 2.71 mm of Y travel then passes at 2.8 Hz, where the head
    # resonates, and grows from 0.03 to 0.29 mm (speed test 2026-11-29: ripple
    # 0.05 / 0.05 / 0.06 / 0.07 / 0.22 mm rms at 0.05 / 0.1 / 0.15 / 0.2 / 0.3).
    "continuous_speed_ips": 0.2,
    "continuous_line_step_in": 0.04,  # process a frame every this many inches (~1 mm)
    "continuous_latency_ms": 0.0,     # frame-time vs position-report offset (calibrate)
    # laser-off pass before the laser-on one; frames are paired by position
    # and processed off/on like stop-and-go (rejects room light, surface colour)
    "continuous_two_pass": False,

    # --- camera (set on every open; the device forgets them on replug) ---
    "camera_focus": 470,        # focus_absolute the calibration (camera.json) was made at
    "camera_brightness": 90,    # post-AE brightness: headroom for the laser in red
    # exposure_time_absolute (manual mode). The stripe centre moves by a few
    # tenths of a pixel with exposure, so the laser plane must be calibrated at
    # the scan exposure. Chessboard / table-photo work needs the long one.
    "camera_exposure_scan": 300,    # laser frames: sweeps, laser_plane (blue head: 75)
    # laser-off photo pass for the texture (texture.py): long enough to see the
    # part by room light, short enough not to smear at the sweep speed
    "camera_exposure_texture": 300,
    # shop light is warm and dim: at gain 0 / 5000 K the photo pass came out
    # at 36/255 and orange. 20 / 2800 K gave a neutral white with no clipping
    # (PRS, 2026-11-29); other lighting will want other values.
    "camera_gain_texture": 20,
    "camera_wb_texture": 2800,
    "texture_speed_ips": 0.2,       # head speed of the photo pass (see continuous_speed_ips)
    "texture_texel_mm": 0.15,       # size of one texture pixel on the part
    # camera mode of the photo pass: "1080p", "1440p" or "4k" (the laser pass
    # is always 1080p). The larger modes only show in the texture with a slow
    # photo pass and small texels: the exposure smears 0.15 mm at 0.2 in/s
    # and every photo frame colours ONE line across the sweep, so 4k wants
    # about texture_speed_ips 0.05 and texture_texel_mm 0.07 (4 x the sweep
    # time, ~4 x the photo files).
    "texture_resolution": "1080p",
    # scans from several directions: trim the result to the rectangle every
    # direction swept (the laser line, ~8 in wide, hangs over it along the
    # line: a plus-shaped outline). Off: whatever any direction measured is
    # kept - including parts of the workpiece outside the scanned area.
    "cross_trim": False,
    "texture_mesh_cell_mm": 0.5,    # grid of the textured mesh (OBJ)
    # Best detail: smooth the surface harder (sweep.smooth_surface_strong).
    # Flat areas come out flat; real relief under ~0.5 mm is lost with the noise.
    "surface_smooth_strong": False,
    # Trial (2026-12): at Best detail, work out from the scan itself what is
    # noise and what is real detail (surface_features) - "off"; "maps" writes
    # features_*.png and the numbers into the scan's folder and leaves the
    # surface as it is; "on" also smooths the surface by what was found.
    # Not for two-direction scans or objects beside the machine yet.
    "surface_adaptive": "off",
    # Trial (2026-12): at the detail levels that average frames (Averaged,
    # Best), spread each line's points over the travel of the frames that
    # went into it instead of putting them all on the line
    # (continuous.dithered_stripes): an even cloud, and edges that cross the
    # sweep at an angle found to a frame's travel instead of a line step
    # (no stairs), for about 1.4 times the noise per point. Needs three or
    # more frames per line. Edge enrichment is left out while it is on.
    "frame_dither": False,
    # Trial (2026-12): edges of the surface that cross its grid at an angle
    # (a watch strap, the rim of a part) come out as a staircase, a cell at
    # a time. On: each such edge is put on the line through its staircase
    # and the cells beside it get in-between heights (edge_place), so the
    # viewer, the OBJ and sections show a straight edge. The surface only;
    # the points are not changed. Walls lean by up to 0.5 mm over their height.
    "edge_subcell": False,
    # Continuous scans below Best detail use one frame in several (a line
    # about every millimetre at Standard). Where two neighbouring lines differ
    # in height by more than edge_enrich_step_mm over more than
    # edge_enrich_run_mm along the line, an edge runs between them nearly
    # along the line: the frames in between are then used too, for the points
    # there (continuous.enrich_ranges). Smaller run: more edges, more time.
    "edge_enrich": True,
    "edge_enrich_step_mm": 1.0,
    "edge_enrich_run_mm": 2.0,
    "camera_exposure_calib": 300,   # chessboard and reference photos
    # second, short laser exposure per stop (0 = off). Surfaces differ ~40x in
    # returned light (black plastic vs white PVC); where the line clips at the
    # scan exposure, the short frame's line is used instead.
    "camera_exposure_scan2": 0,
    # continuous scans: a second laser sweep of the same rows at this longer
    # exposure fills what the scan exposure cannot see - black print, dark
    # plastic (continuous.run_dark_pass; ~10x less light than yellow plastic).
    # Over ~150 the camera runs at 30 fps instead of 60.
    "camera_exposure_dark": 250,
    "continuous_dark_pass": False,

    # --- mounting position ---
    # "table": the head looks down at a part on the table (sweeps along X or
    # Y). "side": the head is fitted looking sideways at an object standing
    # beside the machine, its laser sheet level (parallel to the table):
    # sweeps run up Z and rows step along the axis ACROSS the view.
    # side_view: the axis the camera looks along ("x" or "y") when on the side.
    "mount": "table",
    "side_view": "x",
    # Which way along that axis: -1 = toward X- / Y- (where the mount puts it,
    # 2026-12-05). side_camera_above: on its side the camera sits above the
    # laser, looking down on the subject (sweep.side_mount_rotation).
    "side_view_sign": -1,
    "side_camera_above": True,

    # --- head height ---
    # Before a scan, the two calibration steps that move, and a focus search,
    # the head goes up to the Z limit switch and back (zref.py): its height is
    # then known from the switch, whatever the Z zero is at the moment, and is
    # kept with the scan / the calibration. Needs a machine with a Z switch.
    "z_probe": True,
    # focus search (focus.py): the share of the picture's width, in its
    # middle, in which the laser line's width is measured
    "focus_band": 0.3,

    # --- hardware ---
    "laser_output": 5,          # M100 ({out<N>:...}); 1=spindle, 4=arm motion here
    "laser_color": "red",       # "red" or "blue" (450 nm): which channel carries the line
    "use_laser": True,          # False: capture laser-off frames only
    # a finished scan is moved, frames and all, to the USB stick set up for
    # scans when one is plugged in (storage.py); nothing of it stays here
    "usb_auto_move": True,
    # Pan head. use_pan True: motorised B axis (1 unit = 1 deg). False: the
    # head is turned BY HAND between detents pan_index_deg apart — line sweeps
    # then stop and ask before each heading, and pan_heading_deg tracks the
    # detent the head is in now (set it if the head was turned outside a scan).
    "use_pan": False,
    "pan_prompt": False,        # orbit prototype: pause for manual rotation per heading
    "pan_index_deg": 45.0,
    "pan_heading_deg": 0.0,
}


def load():
    s = dict(DEFAULTS)
    try:
        with open(SETTINGS_PATH) as fh:
            s.update(json.load(fh))
    except (IOError, ValueError):
        pass
    return s


def save(s):
    os.makedirs(DATA_DIR, exist_ok=True)
    known = {k: s[k] for k in s if k in DEFAULTS}
    with open(SETTINGS_PATH, "w") as fh:
        json.dump(known, fh, indent=2)
    return known


def update(changes):
    s = load()
    for k, v in changes.items():
        if k in DEFAULTS:
            s[k] = v
    return save(s)
