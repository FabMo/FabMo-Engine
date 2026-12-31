# Shading out of focus, and dot spread, 2026-12-31

Laser module on "I" (50%). Light plywood. In focus at Z 0 unless a height is given. M4, th2pd 25 us,
F120, scan along Y, 0.3 in patches. Firmware v101.57.69-1-gd0f2. Measured with the scanner camera
(1920x1080 still): darkness = 1 - patch grey level / bare wood beside it. Different frames and
places on the board differ by a few points, so compare shapes, not single values.

The picture used for the trials was a 257 x 386 px photograph of a painting with a pale sky, a dark
tree line and a lit house front a few tenths of an inch wide. It is not kept here.

## 1. Raising the head (100 lines/in) — `tools/defocus_grid.py`, `tools/defocus_sweep.py`

Darkness % at each height above focus (in):

| S \ Z | 0 | 0.1 | 0.2 | 0.3 | 0.4 | 0.5 | 0.6 | 0.7 | 0.8 | 0.9 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 100 | 30 | 38 | 52 | 53 | 57 | 42 | 29 | 22 | 15 | 11 |
| 200 | 54 | 50 | 50 | 64 | 68 | 70 | 70 | 77 | 81 | 83 |
| 350 | 72 | 64 | 61 | 68 | 71 | 78 | 81 | 86 | 88 | 88 |

Raising the head makes the burn DARKER and more even, not lighter, until the spot is so wide that
the wood is under its threshold (S100 from 0.5 in up, blotchy). `2026-12-31_defocus_grid_rois.jpg`.

S100 to S200 in steps of 10, at two heights (`2026-12-31_sweep_rois.jpg`):

| S | 100 | 110 | 120 | 130 | 140 | 150 | 160 | 170 | 180 | 190 | 200 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| Z 0.6 | 29 | 40 | 64 | 67 | 76 | 75 | 79 | 80 | 84 | 80 | 83 |
| Z 0.9 | 13 | 29 | 22 | 33 | 47 | 68 | 78 | 82 | 85 | 83 | 88 |

Raised 0.9 in there is a usable ramp only from about S130 (33%) to S160 (78%). Below that the wood
is at its threshold and burns in blotches or not at all.

## 2. Pictures with a raised shading burn

| Trial | Result |
|---|---|
| 4 x 6 in, app's two burns (shading 50 lines/in, raised, S evenly spread; dots on top) | dark base about 83%, no shading in the sky |
| 2 x 3 in, shading at 100 lines/in | sky 4% or less between the dots, ground 91%: still no light shading |
| 2 x 3 in, shading only where it can reach 33% or more, S from the table above (130/140/150/160 for 33/47/68/78%), raised 0.9 in, carrying 75% (`tools/build_shaded2.js`) | ground 86%, house front 65%, sky 10%: works, but the light tones are all dots anyway |

So on this wood the raised burn cannot make light tones; it can only lay a mid-to-dark base. The
app's Shading section still spreads S evenly and has no floor: `tools/build_shaded2.js` is the form
that worked, and it is not in the app.

## 3. Dot spread (in focus) — `tools/dot_wedge.js`, `tools/dot_wedge2.js`

Share of points with a dot, against darkness measured:

| dots % | 9 | 19 | 29 | 40 | 50 | 60 | 71 | 81 | 91 | 100 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 100 lines/in, S600 | 9 | 25 | 41 | 55 | 75 | 77 | 84 | 88 | 92 | 96 |

| dots % | 9 | 20 | 30 | 40 | 50 |
|---|--:|--:|--:|--:|--:|
| 200 lines/in, S300 | 12 | 28 | 45 | 64 | 71 |
| 200 lines/in, S450 | 15 | 38 | 65 | 82 | 81 |

The 200 lines/in strip ran off the board: only five patches of each row were burned, and which
five (taken as the lightest five) and which row is which S (taken as darker = S450) are assumed.
`2026-12-31_dot_wedge_rois.jpg`, `2026-12-31_dot_wedge_200lpi_rois.jpg`.

Dots darken by more than their share (the burned dot is wider than its space), most in the middle:
half the points as dots is about three quarters dark. These two strips are the curves built into
`raster.js` (`DOT_CURVES`); the 200 lines/in one ends at 80% for all dots, taken from the darkest
parts of a picture, with nothing measured between 50 and 100%.

## 4. Pictures in dots only, thinned by those curves — `tools/build_dots.js`

All 2 x 3 in, in focus, F120. Darkness % of parts of the picture:

| | sky | tree | house front | beside the house | ground | time |
|---|--:|--:|--:|--:|--:|--:|
| 100 lines/in, S600, thinned | 10-15 | 79-84 | 64 | – | 85 | 6 min |
| 200 lines/in, S300, not thinned | 14 | 72 | 66 | 75 | 80 | 16 min |
| 200 lines/in, S300, thinned | 7-9 | 72-76 | 53-55 | 73-78 | 76-79 | 19 min |

- Thinning brought the house front back out of the trees at 200 lines/in (9 points lighter than
  its surroundings before, about 20 after).
- 200 lines/in gives a smooth sky with no visible dots, but the house's windows (0.03 to 0.04 in
  wide) are gone on the wood, thinned or not. The 100 lines/in pictures kept them. The burned dot
  is wider than 0.005 in, so finer spacing blends tone and closes small light gaps. The head's
  maker rates it at 125 DPI (spot under 180 um), which agrees.
- S for the same energy per area goes as 1 / (lines per inch): S600 at 100, S300 at 200. S300 at
  200 lines/in tops out near 80% where S600 at 100 reached 85%.
- A 4 x 6 in at 150 lines/in, S400, with a curve halfway between the two was burned last; not
  measured when this was written.

## 5. Things that stopped the beam with everything else reading normal

Tool 5 selected, `spc` 2, the laser controller's PWM display moving, and no mark on the wood:
(1) laser not armed, (2) protective glass fouled, (3) nozzle opening clogged. The controller cannot
see any of them. A little nozzle air keeps smoke off the glass; more than a little sprays ash over
the picture, and wiping that off with a wet rag takes the contrast with it.
