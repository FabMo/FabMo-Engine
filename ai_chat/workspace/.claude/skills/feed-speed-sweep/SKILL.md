---
name: feed-speed-sweep
description: Cut a grid of test slots at different feed rates and spindle speeds to find the best settings for a bit in a material, then judge the results. Use when the person is unhappy with a finish, is trying a new bit or material, or asks for a feed and speed test.
---

# Feed and speed sweep

A grid of short slots: feed rate changes along one direction, spindle speed
along the other. The person looks at (and feels) the slots, shows you if they
can, and you turn that into a setting.

## 1. Ask, before writing anything

Get these, in one message, and do not guess any of them:

- The bit: diameter, number of flutes, up-cut / down-cut / compression / other.
- The material and its thickness.
- Where on the table the test goes: a corner of free material at least the size
  of the grid, clear of clamps and screws. Ask for the X,Y of its near-left
  corner in the machine's current zero, or offer to move the tool there so they
  can check it by eye.
- Depth of cut for the test (suggest one bit diameter, less for small bits).
- The range to try, or offer one. A reasonable start for wood and plastics is a
  chip load of about 1% to 5% of the bit diameter per flute; turn that into
  feed rates for the spindle speeds you propose and show them the table. For
  anything unusual, look the maker's recommendation up rather than rely on this.
- Whether this machine's spindle speed is set from software. Read the settings
  and, if you cannot tell, ask. If it is not, sweep feed only, in one row per
  speed, and stop between rows for them to change the speed by hand.

Check `get_status` for units and Z zero (top of material is what the file
assumes; confirm it), and `get_config` `machine` `envelope` for the table.

## 2. Write the file

Write an OpenSBP file into `files/` in the workspace. Keep it simple enough for
the person to read:

- A header of comments: bit, material, date, the grid as a table of
  feed x speed, the origin, the depth.
- Slots about 2 in (50 mm) long, spaced at least two bit diameters apart, each
  cut in one pass at the test depth. Feed changes along X, speed along Y.
- Before each row: set the spindle speed, and dwell a few seconds for it to
  settle. Before each slot: set the move speed. Keep the plunge speed slow and
  the same for every slot.
- Lift to a safe height between slots. Spindle on at the start, off at the end,
  and finish clear of the work so they can see it.
- Number the rows and columns in the comments. If the bit can engrave a mark
  (a shallow tick or a row of dots at the start of each row) do it, so a photo
  cannot be read upside down. Say which corner is slot 1.
- No more than about 5 x 5 slots unless they ask.

Show them the grid as a table in the chat, with slot numbers.

## 3. Queue it, preview it, run it

`submit_job` with a clear name. Then `list_jobs` and check it does not go
outside the table. Tell them to open it in the previewer and confirm the
position against their clamps. **Run it only when they say go**
(`run_next_job`), then `wait_until_idle`, calling again if it is still cutting.
Stay quiet while it cuts except to report it finished, or stopped.

## 4. Judge it

Ask what they see and feel first; their fingernail is a better instrument than
a camera. Things to ask about, slot by slot or as a pattern across the grid:

- Fuzz or tear-out on the top edge (feed too slow for the speed, or the wrong
  bit geometry for the face).
- Burning or dark, glazed walls (feed too slow / speed too high - rubbing).
- Ripples or chatter marks on the wall (feed too high, or too much stick-out).
- Chips: dust means rubbing; real chips mean cutting.
- Sound: a scream is rubbing, a growl is load.

If they can show you a picture (a camera on the machine, or a photo dropped into
the workspace), read it, but be honest about what a photo shows: tear-out,
burning and obvious chatter, yes; fine surface finish, no. Ask for low-angle
light across the slots.

## 5. Conclude

Name the best slot or the best corner of the grid, with its feed, speed and chip
load, and say how confident you are. If the best slot is on the edge of the
grid, say the answer may lie beyond it and offer a second, narrower sweep
centered there. Offer to write the result into their notes (CLAUDE.md) under the
bit and material, so the next job starts from it.
