# Darkness calibration, 2026-12-29

Laser module on "I" (50% power, engraving). Light plywood, flipped (clean) side. Z -5.658.
M4, defaults th2pd 25 us / th2mxp 1000, F360, 100 lines/in, scan along Y, 0.3 in filled patches.
Measured with the gantry camera (10-frame average, 1280x720): darkness = 1 - patch luminance / bare wood
luminance beside it. Bare-wood boxes read within +/-1%.

| S   | darkness % |    | S  | darkness % |
|-----|-----------:|----|----|-----------:|
| 30  | 0   |  | 30 | 0 |
| 60  | 2.5 |  | 35 | 0 |
| 90  | 19  |  | 40 | 0 |
| 120 | 29  |  | 45 | 0 |
| 150 | 32  |  | 50 | 2 |
| 180 | 32  |  | 55 | 4 |
| 210 | 37  |  | 60 | 3 |
| 240 | 40  |  | 65 | 4 |
| 270 | 43  |  | 70 | 4 |
| 300 | 47  |  | 75 | 3 |

Threshold about S50-60; steep S60 -> S120; still rising at S300 (not saturated).
The other face of the same board looked much darker by eye at the same S (S60 ~45%, not measured).

## Fine column S60-S150 (burned 12:5x on fixed firmware v101.57.69-1-gd0f2, same settings)

| S | 60 | 70 | 80 | 90 | 100 | 110 | 120 | 130 | 140 | 150 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| darkness % | 2 | 6 | 28 | 31 | 30 | 31 | 36 | 36 | 35 | 38 |

Nearly a step: nothing below S60, jump between S70 and S80, then a slow rise. Different spot and camera
view from the first table (S90 read 19% there, 31% here), so compare shapes, not single values.

## Strip at F120, S100-S700 (same wood, 100 lines/in, 25 us pulses; limit at F120 is S708)

| S | 100 | 167 | 233 | 300 | 367 | 433 | 500 | 567 | 633 | 700 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| darkness % | 36 | 46 | 50 | 55 | 52 | 54 | 55 | 58 | 62 | 66 |

Same frame, F360 fine column re-read: S60 3, S70 8, S80 32, S90 35, S100 34, S110 34, S120 39, S130 39, S140 37, S150 40.
S100 reads 36% at F120 and 34% at F360: darkness follows S (pulses per mm), feed only caps S.
The darkest patches are charred and slightly glossy; glare may make them read lighter than they look.
