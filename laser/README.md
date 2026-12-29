# Laser engraving (diode laser on the G2 laser toolhead)

Work in progress from a PRS Alpha with a 45 W diode laser module wired to G2 output 15
(the laser toolhead's fire pin; tool 5).

## What is here

| Path | What |
|------|------|
| `laser_engrave.fma/` | "Laser Engrave" dashboard app: load a picture, size and place it, preview, burn. `js/raster.js` turns a picture into raster G-code and has no DOM dependencies; `js/app.js` is the page and the burn sequence. |
| `install_app.sh` | Zips the app and installs it on the tool it is run on (an engine update removes add-in apps). |
| `img2laser.py` | Command-line picture/test-strip to G-code generator (OpenCV). |
| `engrave.py` | Command-line runner: selects tool 5, runs a file, restores tool 0. |
| `calibration/` | Darkness measurements on plywood, taken with the gantry camera. |

## What has to be true for a burn to work

- **M4, not M3.** `M4` fires pulses in step with motion; S is pulse density (pulses per mm
  with the default `th2mxp` 1000 / `th2mxs` 1000). `M3` ignores S words on motion lines.
- **Tool 5 must already be current when the moves are planned.** `T5 M6` goes in its own run
  before the file. In the same run, the moves are planned with tool 0 and nothing fires.
- **Big files go through the job queue.** A program of several thousand lines sent through
  `POST /code` is ended by the engine as soon as it starts: the head keeps moving with the
  beam off. Small pieces sent that way have also run beam-off once; cause not found.
- **Put tool 0 back afterwards** (`M5`, `T0 M6`). While tool 5 is selected, any spindle-on
  command fires the laser.
- **Keep S x feed below the point where pulses overlap:** with 25 us pulses the limit is about
  S = 85,000 / feed (in/min) at 90% duty: S236 at 360 in/min, S708 at 120.
- **Firmware:** v101.57.69 leaves the beam on after about a million pulses since boot. Fixed
  on branch `fix/laser-step-rebase` of FabMo-G2-Core.
- The software cannot see the beam. Neither `spc` nor reading `out15` back shows a stuck or
  missing beam; the laser's own power switch is the stop to trust.

## Settings that worked (light plywood, module on its 50% "I" setting)

Dots (Floyd-Steinberg) at a fixed S of about 600, 120 in/min, 100 lines/in, scan lines along Y.
Greys by varying S do not work on this wood: nothing burns below about S60 and it jumps to
about 30% dark by S80. Darkness follows S; the feed rate only caps how high S can go. Air
assist blows the ash away and makes the mark lighter. See `calibration/`.
