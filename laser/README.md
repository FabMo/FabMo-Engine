# Laser engraving (diode laser on the G2 laser toolhead)

Work in progress from a PRS Alpha with a 45 W diode laser module wired to G2 output 15
(the laser toolhead's fire pin; tool 5).

## What is here

| Path | What |
|------|------|
| `laser_engrave.fma/` | "Laser Engrave" dashboard app: load a picture, size and place it, preview, burn. `js/raster.js` turns a picture into raster G-code (and thins dots for their spread) and `js/layers.js` splits a picture into a shading burn and a detail burn; neither has DOM dependencies (`test/laser_layers.test.js`, `test/laser_raster.test.js`). `js/app.js` is the page and the burn sequence. |
| `install_app.sh` | Zips the app and installs it on the tool it is run on (an engine update removes add-in apps). |
| `img2laser.py` | Command-line picture/test-strip to G-code generator (OpenCV). |
| `engrave.py` | Command-line runner: selects tool 5, runs a file, restores tool 0. |
| `tools/` | Command-line builders used for the calibration burns, on the app's own modules: dot strips, raised sweeps, a shaded picture, a picture in thinned dots. They write a `.nc` for `engrave.py`. |
| `calibration/` | Darkness measurements on plywood, taken with the gantry and scanner cameras. |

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
- **When everything reads normal and nothing burns**, it has been one of three things, none
  of which the controller can see: the laser not armed, the protective glass fouled, or the
  nozzle opening clogged.

## Settings that worked (light plywood, module on its 50% "I" setting)

Dots (Floyd-Steinberg) at a fixed S of about 600, 120 in/min, 100 lines/in, scan lines along Y.
Greys by varying S do not work on this wood: nothing burns below about S60 and it jumps to
about 30% dark by S80. Darkness follows S; the feed rate only caps how high S can go. Air
assist blows the ash away and makes the mark lighter. See `calibration/`.

Measured 2026-12-31 (`calibration/2026-12-31_shading_and_dots_plywood.md`):

- **Dots spread.** Half the points as dots burns about three quarters dark, so mid-tones fill
  in. The app thins the dots to make up for it ("Thin dots for spread", on by default with
  dots), from a strip measured at 100 lines/in S600 and at 200 lines/in S300. For another
  material, burn the test strip with dots on and type what it measures under "Measured strip".
- **Line spacing.** S for the same darkness goes as 1 / (lines per inch): S600 at 100, S300 at
  200. At 200 the tone is smooth and no dots show, but light gaps under about 0.04 in close
  up; at 100 they survive. The burned dot looks to be about 0.01 in wide (not measured; the
  head is rated 125 DPI).
- **A little air** from the nozzle keeps smoke off the glass. More sprays ash over the work.

## Shading out of focus (built 2026-12-29, burned 2026-12-31: of little use on plywood as built)

**What the burns showed** (`calibration/2026-12-31_shading_and_dots_plywood.md`): raising the
head makes the burn darker and more even, not lighter, until the wide spot drops under the
wood's threshold and burns in blotches. Raised 0.9 in the only usable ramp is S130 to S160
(33 to 78% dark), so a raised burn can lay a mid-to-dark base but no light tones: the sky of
a test picture got no shading at all from the app's even spread of S. `tools/build_shaded2.js`
(shading only where it can reach 33%, S from a measured table) did work, and dots alone,
thinned for spread, did about as well in a third of the time. The section below describes the
app as built; its defaults are still the guesses.

Wood gives almost no greys from S alone (see above), so the app can make the smooth tones a
different way: raise the head so the beam is a wide, soft spot, burn the shading with that,
then come back down and burn the edges and dark parts in focus on top. One job, two passes:

1. **Shading**, head raised by "Raise the head by", S varied in 32 steps, at a coarser line
   spacing (the spot is wide). It only holds tone that is there over a patch wider than the
   spot: the lightest value nearby, smoothed, and never more than "Shading carries".
2. **Detail**, in focus, with the settings under Darkness (dots or greys): whatever the
   shading left undone.

Shading goes first because a shading pass over burned lines would darken and widen them.

Z: the height the head is at when Burn is pressed is taken as in focus. The file moves Z up
from there on a `G0` with `S0` and brings it back at the end. A job stopped during the
shading pass leaves the head raised; the app says so, and Z has to be put back by hand before
the next burn.

What is assumed and has to be measured:

- **Every number in the Shading section is a guess** (0.2 in raise, 0.03 in spot, S40-150,
  40%). The test strip now takes "Heights": it burns the same strip again beside the first
  with the head a step higher each time. Read those with the camera as in `calibration/` to
  get, for a height, the S range that gives a ramp, how dark its top is ("Shading carries")
  and how wide the line is ("Spot width raised").
- **How the two burns add.** `layers.js` assumes the light left after both is the product
  of the light each leaves alone. Burn a focused strip over a shaded patch to check.
- **The beam is taken to be parallel to Z.** If it is not, the shading lands to one side of
  the detail. A dot burned in focus and one burned raised, from the same X/Y, shows it.
- **S on the shading pass is not turned into darkness by a table**: S runs evenly from the
  lightest to the darkest shading S, so the shading is only as even as the wood's response.

## Hatch: direction of the scan lines (built 2026-12-29, NOT YET BURNED)

Under Scan in the app:

- **Hatch angle** turns the lines up to 45 degrees either way from the axis chosen. At an
  angle the picture is sampled again on a grid turned to match (`turned()` in `raster.js`),
  so dots are dithered along the lines actually burned. Run-up then sticks out past all four
  sides of the picture, not two.
- **Hatch: Crossed** burns in two directions at right angles. With shading on, the shading
  is burned across the detail: no more time. With shading off, the whole picture is burned
  twice and the time doubles; each burn is asked for a lighter tone so the two together give
  the picture (same product assumption as the shading), which means black is burned by both.

Along X or Y with one direction, the file is the same as before these were added. The test
strip always runs along the axis.

## Hatch: following the picture (built 2026-12-29, NOT YET BURNED)

The third Hatch choice draws the burn as long curves instead of scan lines
(`js/streamlines.js`, `test/laser_streamlines.test.js`):

1. **A direction for every point**: the smoothed structure tensor of the picture, which
   runs along edges and along lines of equal tone. "Edges carry" is how far an edge bends
   the lines around it. Where the picture is flat the lines lie at the hatch angle.
2. **Evenly spaced streamlines** (Jobard and Lefer, 1997) along that direction. The spacing
   at a point is the closest spacing (1 / Resolution) divided by the tone there, so line
   length per area follows the tone. Tones that would need lines further apart than
   "Widest gap" get none.

The lines are then thinned to the points that matter and put in an order that keeps the
moves between them short. Every line burns at the darkest S; dots, grey levels and the
lightest S are not used. With shading on, the shading is still a raster burn and the lines
replace the detail burn: they are placed by what the shading left, but follow the whole
picture.

What is assumed and has to be seen on wood:

- **No run-up.** The head starts each line from rest with the beam on, on the grounds that
  pulses are tied to distance. If line starts come out dark or light, that is not so.
- **Tone from spacing** takes the burned line to be as wide as the closest spacing. A
  narrower line burns everything lighter than the preview; Resolution is the correction.
- **The time shown leaves out slowing for curves**, so a real burn takes longer.

## Vector outlines (built 2026-12-29, NOT YET BURNED)

When the picture dropped on the app is a drawing (SVG), a "Vector outlines" section appears.
The drawing is still rasterised for the fill, as any picture is, and its outlines are also
read (`readOutlines` in `js/app.js`): every drawn path, rectangle, circle, ellipse, line,
polyline and polygon is walked along its edge, wherever its transforms put it. Those lines
are burned as one more pass, last, in focus, at the darkest S, with no run-up, so edges are
the drawing's own and not a row of dots. "Outlines only, no fill" burns nothing else.

Not followed: text that has not been converted to outlines, shapes brought in with `<use>`,
white shapes with no edge (backgrounds), and anything hidden or in `<defs>`, clips or masks.
Parts of an outline outside the drawing's page are left out. Scripts and event handlers in
the file are taken out before it is put in the page to be measured.

A stroke is followed down its middle, once, whatever its width: a thick stroke comes out as
a thin line (plus whatever the fill burn makes of it). A closed shape starts and ends at the
same point, which may show as a darker spot.

This part needs a browser, so it has no test under `npm test`; it was checked in headless
Chromium against a drawing with transforms, a two-part path, hidden shapes and text.

`img2laser.py` does none of this (shading, hatch, outlines or thinning dots); only the app does.
