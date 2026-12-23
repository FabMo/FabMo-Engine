# Rotary axes: long runs, precision and roll-over

Notes for developers on why a rotary axis (A, B or C) could go rough after many
turns, what the engine and firmware now do about it, and what is still open.
Written December 2026.

**Status when written.** The engine work in "Engine: first round" is merged and
was tested on a physical tool. The engine read-out and `ZR` command, and both
firmware changes, were committed on branches (`th_rotary_turns` in FabMo-Engine,
`th_rotary_rollover` in FabMo-G2-Core) and had **not** been run on a controller:
the firmware was compile-checked and its arithmetic modelled, nothing more.
Update this note when that changes.

## The problem

A user running wrapped (rotary) work on a B axis at 266.666 steps/degree reported
erratic motion and a Keypad that would not move the axis, cured by setting the
location with `VA`.

G2 holds positions and step counts as 32-bit floats and plans in machine
coordinates. A float carries about 7 digits, so the further a value is from zero
the coarser it gets. Two separate numbers grow on a rotary axis:

| What grows | Why | Where a float runs out |
|---|---|---|
| Machine position, in degrees | A rotary axis is never homed. Zeroing only moves the excess into the `g55` offset, and the engine saves and restores machine position across restarts, so it is the net winding over the life of the tool. | At 131,000° a float resolves 1/64° (about 4 steps at 266.666 steps/degree). |
| Step count per motor | Counted from power-up. `G28.3` does **not** reset it. | Past 2^24 (16.7 million) steps a float no longer names every step. |

Each motion segment is the difference of two such numbers. When they are coarse,
a segment that should be 2.8 steps comes out as 0 or 4: rough motion, and small
Keypad increments that round away to nothing.

Linear axes never get far enough from zero for either to matter.

## What was done

### Engine: first round (merged)

- `util.js` `rotaryRebase()` takes whole turns out of a machine position.
- Zeroing or setting a rotary axis (`ZA`/`ZB`/`ZC`, `Z4`–`Z6`, `VA`, Keypad Set)
  also sets its machine position to the value within one turn
  (`runtime/opensbp/commands/location.js`, `runtime/manual/driver.js`).
- Restoring the saved position at startup or reconnect does the same and shifts
  `g55` to match (`config/instance_config.js`). Work position is unchanged.
- A one-time warning at idle when a rotary axis is past 2^23 steps of machine
  position (`machine.js` `_warnRotaryPrecision`).

Only axes in rotary mode (`aam`/`bam`/`cam` = 1) are touched.

This fixes wind-up carried over from earlier sessions. It does not fix a single
long run, and it does not touch the step count.

### Engine: read-out and `ZR` (branch)

- A rotary axis reads as the angle within the turn plus a turn count: 756 shows
  as `36.00 T2`, −90 as `270.00 T-1`. **Display only.** Commands still count
  total degrees, so existing wrapped files and `%(5)` are unaffected.
- Keypad entry boxes keep the full value, because Go To and Set send every
  visible box.
- `ZR` drops the whole turns from every rotary axis, keeping the angle. Nothing
  moves.

### Firmware: step-count rebase (branch)

`mp_rebase_steps()` in `planner.cpp`. When a motor's step count passes 2^20, the
same whole number of steps is subtracted from every place the count is held (the
step vectors of both runtimes, the encoder count as read, the kinematics motor
offset). Differences are unchanged, so nothing moves.

### Firmware: rotary roll-over (branch)

See the "Rotary roll-over" comment block in `canonical_machine.cpp`. When a move
would take a rotary axis more than 10 turns from zero, the firmware renumbers it
internally by whole turns. The block that triggers it carries the shift, and the
runtime changes over as that block starts, without stopping. The amount taken
out is added back wherever a position leaves the firmware, so the engine sees no
change: commands and reports still count total degrees and offsets are untouched.
`ROTARY_ROLLOVER_ENABLED false` builds without it.

## Unit values that do not give a whole number of steps per turn

No steps are gained or lost by any of the renumbering above, whether or not 360°
is a whole number of steps.

- **Why.** Every renumbering (firmware roll-over, the engine's `G28.3` on
  zero/set, the startup restore) changes the number and then re-derives the motor
  offset from the step position the motor is actually at. A fractional step per
  turn ends up in that offset, not in the motor position.
- **What does change.** The firmware rounds each move's endpoint to a whole step
  counted from machine zero. After a renumbering that grid can sit a fraction of
  a step differently, so an endpoint may land up to half a step from where it
  would have. It does not accumulate.
- **Evidence.** A numeric model at 266.666 steps/degree (95,999.76 steps per
  turn) stayed within 0.36 of a step of ideal over 1,174 roll-overs. This is a
  model of the arithmetic, not a measurement.

Two related points:

- **Zeroing at very high turn counts is slightly coarse.** The firmware still
  reports total degrees as a 32-bit float. At 131,000° the report is good to
  1/64°, so a zero or set done there carries up to about 0.008° of one-time
  error (about 2 steps at 266.666 steps/degree). Below roughly 16,000°
  (45 turns) it is under half a step at that resolution.
- **The unit value itself matters more.** If the true gearing is 96,000 steps
  per turn (266.6667 steps/degree), entering 266.666 is short by 0.24 step every
  turn, about 6 steps over a 26-turn file. That is independent of everything
  here. Enter rotary unit values to full precision.

## Performance of the firmware changes

Estimated from the code. Not measured.

- **Step interrupt (150 kHz):** untouched. This is the timing-critical path.
- **Step-count rebase:** six float compares per segment. The SAM3X8E has no
  floating-point hardware, so that is a few microseconds per segment against a
  segment period of 750 to 1,500 microseconds: well under 1%.
- **Roll-over:** nothing per segment. Three compares when a block starts, three
  when it is freed, and a few when a move comes in.
- **An actual rebase or roll-over:** a handful of float operations, once per
  million steps or per 10 turns.
- **Size:** about 2.4 KB more code and 0.3 KB more RAM.

To measure it, the firmware's `INSTRUMENT_SEGMENTS_N_MOVES` build option with a
logic analyzer shows segment preparation time before and after.

Switching the firmware to doubles was considered and rejected: without
floating-point hardware it would slow every segment on every axis to fix a
problem only rotary axes have.

## Still open

- **Physical tests of the firmware.** A long wrapped file past 10 turns
  (watch for a tick or pause at the roll-over); feedhold/resume and stop near a
  roll-over; holding a Keypad direction past 10 turns; `ZB`, `ZR` and Keypad Set
  afterwards; a restart.
- **The engine warning.** With roll-over firmware, total degrees still grow but
  no longer cost precision, so `_warnRotaryPrecision` will fire needlessly. It
  should be switched off for firmware builds that have roll-over once that build
  has a number.
- **Radius mode (3).** The engine-side rebase covers rotary mode (1) only. The
  firmware roll-over covers both.
- **Continuous spinning** (lathe-style, e.g. turning a bat). Deferred. Coordinated
  moves suit it poorly: feed follows XYZ, and motor speed is capped by the step
  rate. A separate "spin mode" was discussed.

## How other controls present rotary axes

Looked at when choosing the read-out. Most rollover options change what a
command *means*, which is why FabMo changed only the display.

- Siemens has separate settings for modulo motion and modulo display; with modulo
  motion, a move of more than 360° in one block needs incremental mode.
- Fanuc's roll-over makes an absolute command go the shorter way, or in the
  direction of its sign.
- LinuxCNC can wrap a rotary axis to 0–359.999, with the sign giving direction.
- Haas has a setting to return a rotary axis home in under a turn.

On such controls 756 usually means "go to 36°", not "two turns then 36°". Wrapped
toolpaths count up continuously, so that rule would silently drop turns.
