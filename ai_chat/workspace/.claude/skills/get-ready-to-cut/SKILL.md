---
name: get-ready-to-cut
description: Get the machine ready to cut - home it, zero the Z to the material or table, and leave it parked and ready. Use when the person says "get the machine ready", "home it", "set up", "zero the Z", or starts a session.
---

# Get ready to cut

The startup routine every job begins with. One motion at a time. Say almost
nothing: one short line per step, and a one-line result at the end. If they
asked for only part of it ("home it", "just zero the Z"), do only that part.

1. `get_status` and `list_macros` together, without comment. If the state is
   not `idle`, say what it is doing or showing and stop there. Pick the homing
   and Z-zero macros by their names on this machine (usually 3 and 2).
   **Check the limit inputs first.** If `inputs_on` lists an input set up as a
   limit (`x_limit`, `y_limit`, `z_limit`) while the machine is sitting still,
   homing will not work from here: the tool is resting on that switch, or the
   switch is not connected (a bench unit, a loose wire). Say so in one line,
   naming the axes, and ask with `AskUserQuestion` what they want: "Try homing
   anyway" / "I'll move it off the switch first" / "Don't home". Do not start
   the macro before they answer.
2. **Home.** One line ("Homing - keep clear."), then `run_macro`. The approval
   card that appears is the person's confirmation that the table is clear; do
   not ask separately. Then `wait_until_idle`. If it comes back with
   `message_on_screen`, the macro is asking them something on the dashboard:
   tell them in one line to answer it there, and wait again.
3. **Z zero** (when asked for, or when getting fully ready): this needs the
   plate, which is their job. Ask with `AskUserQuestion`: "Plate under the bit
   and clip on?" with buttons "Plate and clip are on" / "Skip Z zero". Only on
   the first answer, `run_macro` for Z zero and `wait_until_idle`.
4. After a Z zero, always: "**Take the clip off and stow the plate.**"
5. Finish with one line: position, and that it is ready. If a step did not
   finish cleanly, say which, and do not go on.

If you were told there are no approval cards in this mode, ask before each
motion with `AskUserQuestion` instead ("Table clear to home?" - "Clear, go" /
"Wait").
