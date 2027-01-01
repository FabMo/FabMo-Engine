# scanner-poc — webcam-on-gantry 3D scanning proof of concept

Milestone 1: prove that machine-known camera poses give metric depth
from a plain webcam. No laser, no printed mount — tape is fine.

## Milestone 2: scan daemon + dashboard app

`scand.py` is an HTTP/JSON daemon (port 3150) that owns the camera, the
laser output, and machine motion, and runs the scan workflow:

1. **Capture Reference** — stop-and-shoot survey of the (empty) table;
   every frame is warped onto the table plane (`table_map.py`) into a
   metric orthophoto mosaic.
2. **Find Part** — re-survey, diff against the reference, morphological
   cleanup → part bounding box in machine coordinates.
3. **Scan** — `orbit.py` plans sweeps around the bbox: for each indexed
   pan heading (B axis), straight stop-and-shoot passes that walk the
   vertical laser plane across the part (lanes if the part is wider
   than one stripe), capturing laser off/on frame pairs with full pose
   stamping into `data/scans/<session>/manifest.json`. Triangulation is
   the next milestone and runs offline from the manifest.

`scanner.fma/` is the dashboard app (thin client; polls the daemon,
shows the table map + bbox + plan overlay, runs the workflow). Install:
zip the directory to `scanner_app.fma` and upload through the app
manager. Hardware toggles live in settings: `use_laser`, `use_pan`
(B axis wired?), `pan_prompt` (manual head rotation), `laser_output`
(M100 ({outN:…}), default out5).

Run the daemon: `python3 scand.py` (data + settings in `data/`), or as a
service (paths in the unit assume the checkout at
/home/pi/dev/fabmo-scanner):

    sudo cp scand.service /etc/systemd/system/
    sudo systemctl daemon-reload && sudo systemctl enable --now scand
    journalctl -u scand -f

The video app's camera server (`camera-server-2` on the PRS Pi) holds the
camera at boot; stop it before sweeping
(`sudo systemctl stop camera-server-2`). A sweep refuses to start if the
frames aren't the calibrated size (scand would otherwise fall back to the
camera server's stream).

## One-time setup

1. Plug in the webcam. Sanity check: `python3 camera.py` → `test_frame.jpg`.
2. `python3 make_target.py` → print `chessboard_letter.png` at **actual
   size** (300 DPI), tape it to something flat. Measure a square with
   calipers.
3. Intrinsics (camera can be handheld/desk-mounted for this):
   `python3 capture_calib.py 20` — wave the board through the view
   (vary tilt/distance/corners), then
   `python3 calibrate_intrinsics.py <square_mm>` → `camera.json`.
   Want RMS < 0.5 px.

## Machine session

4. Tape the camera to the Z carriage pointing down, cable strain-relieved.
   Lay the chessboard flat on the table.
5. Jog so the board is centered in view at a comfortable height
   (~12" standoff works), then:
   `python3 capture_grid.py handeye --nx 3 --ny 3 --step 0.75`
   (keep the board fully in view at all 9 positions).
6. `python3 hand_eye.py captures/handeye` → `mount.json` + the headline
   accuracy number (machine-vs-camera residuals, mm).
7. Put a textured object (wood block etc.) on the table, jog over it:
   `python3 capture_grid.py block --nx 2 --ny 1 --step 1.0`
   `python3 stereo_depth.py captures/block` → `depth.png`, `cloud.ply`.
8. Measure the block top vs table in the cloud; compare to calipers.

## Calibrating a head-mounted camera (PRS Alpha, Nov 2026)

With the camera fixed in a canted head (30° here) the board can only lie
roughly flat under it, so handheld views alone leave the focal length
loose (it trades off against distance; fx/fy wandered ±2-5%). What worked:

1. Lock the video mode and focus at the scanning standoff first (camera.py
   keeps the current focus value; set it with v4l2-ctl).
2. Size the board to about half the view: `python3 make_target.py 12`
   → print the PDF at Actual Size. Measure the WHOLE board both ways
   (10 squares long, 7 short) — a single-square caliper read was 1.7% off.
3. `python3 capture_calib.py 30` with the board flat, pushed into every
   image corner, plus some propped views (far edge raised so it faces
   the camera — stays in focus, unlike lifting the near edge). Then
   `python3 calibrate_intrinsics.py <sq>` → provisional `camera.json`.
4. Machine grid with Z steps, board centered on the grid:
   `python3 capture_grid.py handeye --nx 3 --ny 3 --step 0.3 --zs 0,-0.3,-0.6`
   `python3 hand_eye.py captures/handeye` → initial `mount.json`.
5. `python3 refine_calib.py <long>x<short> captures/handeye --scale-from-machine`
   jointly refines intrinsics + mount using the known machine moves as
   the length reference (verify the machine's steps-per-unit with a tape
   first). Good result: machine-grid RMS close to the handheld RMS.
   Its per-shot-PnP "motion scale" lines are a noisy diagnostic only.

## Notes

- Machine moves go through `POST /code` (gcode runtime, idle only).
  Poses are stamped from `/status` after each move settles.
- All moves in capture_grid are relative to the start point, same Z.
- `fabmo_client.py` / `camera.py` are the reusable building blocks for
  the eventual laser-line scanner app.

## Laser-plane calibration

The line must run ACROSS the camera's cant: with the camera tilted about
machine X (looking toward +Y), the line runs along machine X —
horizontal in the image. A line along Y puts the laser sheet through the
camera centre (edge-on, no triangulation; first PRS mount, Nov 2026).

1. Lay the chessboard flat so the stripe crosses it (the whole board need
   not be in view — a 9x5/9x4 sub-grid fixes the board plane just as well).
2. `python3 laser_plane.py capture laserboard` — laser off/on pairs at Z
   offsets 0..-0.6 in (down only; laser forced off, Z restored at the end).
3. `python3 laser_plane.py fitboard captures/laserboard` → `laser.json`.
   Each laser-off frame locates the board, so stripe pixels become exact
   3D points; the plane is a direct mm fit. Good: RMS ~0.1 mm, per-shot
   mean offsets ~0.01 mm.

A table-only fit (`laser_plane.py fit`) can't work alone: over a usable
Z range the stripe position vs Z is almost linear, which fixes the
plane's direction and the offset/height ratio but not the absolute
distance. Kept as a diagnostic.

`fabmo_client.goto()` verifies every move and re-sends a dropped one;
`set_output()` verifies output changes. A /code run sent right after
another can be accepted and silently never executed.

## Line sweeps (first real scans, Nov 2026)

`sweep.py` steps one axis and captures a laser off/on pair per stop, then
triangulates every stripe pixel into machine axes (mm, relative to the
camera at the first shot) and levels heights to the table:

    python3 sweep.py capture block2 --axis y --start -0.5 --end 8.0 --step 0.1
    python3 sweep.py process captures/block2   # points.npy, cloud.ply, heightmap.png
    python3 sweep.py stl captures/block2 [--all] [--base 2]   # closed STL solid

The STL is the height surface closed into a watertight solid (walls + flat
bottom `--base` mm below the table, gaps filled at table level), cropped
to the part (+5 mm) unless `--all`. The app's scan list links to it
(`GET /export/stl?session=…`).

Moving +Y walks the line away from the camera across the part. Results
at Z 5.22 / focus 470 (0.1 in steps):

| part | true height | scanned | top plane rms |
|---|---|---|---|
| pine 2x4 offcut (uneven) | ~37.7 mm | 37.59 mm | 0.23 mm |
| black plastic block | 28.08 mm | 27.79 mm | 0.13 mm |

Heights read ~1% low, and the table shows a -0.55° tilt in X with tops
another ~+0.2° — residual laser-plane / mount error. Calibrating the
plane over a larger depth range should help.

Pale wood clips the red channel over a wide band around the stripe; the
line still shows as a sharp green dip, so `sweep.py` extracts with
`stripe.extract(..., signal="rg")` (red change minus green change).

## Camera services for other apps (Dec 2026)

scand owns the head's camera, so another app (print registration is the
first) asks scand for pictures instead of opening the device or the
camera-server stream on :3142. Code in `vision.py`; routes in `scand.py`.
All are GETs with `Access-Control-Allow-Origin: *`, none moves the machine or
switches the laser, and all answer **409** while a scan or calibration job
has the camera and **503** when there is no picture.

| Route | Returns |
|---|---|
| `/camera/info` | `{busy, op, open, lens_calibrated, exposure, width, height, rms_px, fx, fy, cx, cy}`. Does not open the camera. |
| `/camera/frame.jpg` | One fresh frame as a JPEG, lens distortion removed when `camera.json` exists. |
| `/camera/dot` | A fresh frame searched for printed dots; JSON. |

Query options: `undistort=0` (raw frame), `flush=N` (stale frames to drop,
default 4); for the picture `max=W` (shrink to W wide), `q=` (JPEG quality,
default 90), `dots=1` (draw the found dots in); for the dot finder
`dia_px=D` (only dots 0.6x-1.6x that size), `all=1` (every dot as `dots`,
nearest the centre first).

`/camera/dot` answers in the shape of registration.fma's
`regcore.detectDot` - `{found, x, y, u, v, diaPx, threshold, candidates}`,
same pixel convention, same tests - plus `frame`:
`{width, height, undistorted, machine: {state, x, y, z, unit}, still, time}`.
`still` is false when the machine was not idle or its position changed
across the exposure: take the picture again. The picture route carries the
same facts as `X-Frame-*`, `X-Undistorted`, `X-Still`, `X-Machine-State` and
`X-Machine-Position` headers (readable cross-origin).

The first request after a sweep switches the camera back to the long
("calib") exposure and waits about a second for it.

With the lens corrected and the camera square to the sheet, a distance on
the sheet is the same number of pixels anywhere in the picture, so the
registration app's own camera model (pixels per unit, rotation, offset from
the bit) holds across the whole frame rather than only near the centre.

Checked only against simulated frames (dot centres within 0.2 px after lens
correction; identical to the app's finder on the same picture). Not yet run
on the real camera.

### Pictures that know where they are (Jan 2027)

`sight.py` holds where the camera looks relative to a head (the bit, or the
burning laser): `point = head position + offset + A.(pixel from centre)`,
kept per head in `sight.json`. It is solved from several views of one mark
that head made, so it needs neither `mount.json` nor the puck; `camera.json`
lets the scale follow a change of head height. Routes (no motion, no laser):

| Route | Returns |
|---|---|
| `GET /camera/sight` | What is kept, and whether the lens is calibrated. |
| `GET /camera/placed` | A fresh picture as `jpeg_base64` with its `placement` (centre, 2x2 matrix, scale, what it covers, in machine units), the machine's grid drawn in (`grid=0` leaves it out), and with `dots=1` the round dark marks as table coordinates. `head=`, `surface_z=`, `max=`, `dia=`. **412** when that head's sight has not been found. |
| `GET /camera/aim?x=&y=` | Where the head goes for the picture's centre to be on x, y. |
| `POST /camera/sight` | `{head, mark:{x,y}, views:[{x,y,u,v}], unit, z_above, size}`: solve and keep. |

The Assistant's `find_camera_sight`, `look_at` and
`picture_with_coordinates` (`ai_chat/fabmo_mcp.js`) are the users; the moving
is theirs, through the engine. `python3 test_sight.py` checks the arithmetic
and the grid on made-up pictures. Not yet run on the real camera.

## Checking a cut against its toolpath (Dec 2026, measuring half only)

`cutcheck.py` measures the groove along a toolpath centreline in a processed
scan and compares it with the bit diameter and depth asked for:

    POST /cutcheck {session, path: [[x, y], ...], bit_dia, depth,
                    units: "in" | "mm", tolerance_mm: {depth, width, position}}

Answers `{match, message, summary: {depth_mm, depth_error_mm, width_mm,
width_error_mm, shift_mm: [x, y], shift_known: "xy" | "across" | "none"},
stations: [...], skipped: {...}}`; `match` is null when the scan could not
answer (does not cover the cut, floor in shadow). A straight cut gives the
shift across it only; a path with two directions gives X and Y.

Not built: pausing the job, moving the head over the cut and taking the scan.
Tested on simulated height grids only (0.25 mm cells: about 0.15 mm error);
default tolerances of 0.5 mm are guesses.

## Where the camera sits on the spindle (puck.py, Dec 2026)

The head comes off and goes back on a little turned and shifted. `puck.py`
finds the camera's angle and its distance from the spindle from a round
puck that stays on the machine: a dowel in the collet touches it once
(`puck.py place`), and after that each remount is a grid of photos
(`puck.py find`). See the top of the file. First cut: made-up pictures
only (`python3 test_puck.py`), nothing in the app, nothing reads
`camera_offset_mm` yet.
