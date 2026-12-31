---
name: get-ready-to-cut
description: Get the machine ready to cut - home it, zero the Z to the material or table, and leave it parked and ready. Use when the person says "get the machine ready", "home it", "set up", "zero the Z", or starts a session.
---

# Get ready to cut

The startup routine every job begins with. Do the steps in order, one motion at
a time, and say what you are doing in a sentence each.

1. **Look.** `get_status`. If it is not `idle`, say what it is doing or what
   message it is showing, and stop here until that is sorted out.
2. **Find the routines.** `list_macros`. Pick the homing macro and the Z-zero
   macro by their names and descriptions on this machine. (Usually 3 and 2.)
3. **Ask about the table.** One question: is the table clear for the tool to
   travel to its home corner, and is the bit they want already in the spindle?
   Wait for the answer.
4. **Home.** `run_macro` for homing, then `wait_until_idle`. Some homing macros
   also zero Z and will ask for the plate; if `message_on_screen` comes back,
   tell the person what it says and that the answer goes on the dashboard.
   Report the position when it is done.
5. **Z zero - their part first.** Ask them to put the Z-zero plate flat under
   the bit, on the surface they want to be zero (top of the material, or the
   table), and snap the clip on the bit. Ask which surface they chose. **Do not
   run the Z-zero macro until they say the plate and clip are in place.**
6. **Zero Z.** `run_macro` for Z zero, `wait_until_idle`, report the Z.
7. **Remind them: take the clip off and stow the plate before cutting.** Say
   this every time. It is the step people forget.
8. If they asked to be parked or moved somewhere, do that last.

Finish with one line: where the tool is, what zero is set to, and that it is
ready. If any step did not finish cleanly, say which and do not go on.

Skip a step only when they tell you to ("already homed, just zero the Z").
