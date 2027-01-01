# AI chat ("Assistant" app)

The person at the machine talks to an AI in the dashboard, and it runs the
machine for them through FabMo's own API: "get the machine ready to cut",
"what's in the queue", "run a feed and speed test with me".

It is a chat window for the AI command-line program the person installs and
signs in to themselves (Claude Code, `claude`). The engine starts that program,
passes it what they type and draws what it prints. FabMo ships no AI and never
handles the sign-in.

## Pieces

| Where | What |
|-------|------|
| `ai_chat.js` | Starts the program, keeps the one conversation, turns its output into events, answers its "may I?" questions |
| `routes/ai_chat.js` | `/ai/status`, `/ai/events` (event stream), `/ai/say`, `/ai/answer`, `/ai/interrupt`, `/ai/mode`, `/ai/new` |
| `ai_chat/fabmo_mcp.js` | The machine tools, as an MCP server the program runs. Each tool is an ordinary engine route over loopback |
| `ai_chat/workspace/` | Shipped guidance (`FABMO.md`) and recipes (`.claude/skills/`) |
| `dashboard/apps/ai_chat.fma` | The chat page |

## How it runs

- The program runs as the login user (uid 1000, "pi"), never as root, in
  `~/fabmo-assistant`. As root the engine starts it through `runuser`.
- `~/fabmo-assistant/FABMO.md` and the shipped skills are rewritten on every
  start. `CLAUDE.md` there is the person's own and is only created if missing.
  Cut files the assistant writes go in `files/`.
- `.fabmo-chat/` holds the conversation id, the mode and the page's event log,
  so a reload or an engine restart shows the same chat. The program is stopped
  after 30 minutes of quiet and resumed, same conversation, on the next message.
- Started with `-p --input-format stream-json --output-format stream-json
  --permission-prompt-tool stdio`: one JSON message per line each way. A
  question arrives as a `control_request` (`can_use_tool`) and is answered with
  a `control_response`.
- FabMo Loom and ShopBot Toolpaths (labs.shopbottools.com) are connected for
  every machine: they need no account, so they are listed in the assistant's
  own tool configuration rather than left to each person's connectors. Their
  design and build calls never ask; `shopbot_cut_send` does. A verified
  program reaches this machine's queue with the `queue_from_link` machine tool
  (asked about unless the link is on labs.shopbottools.com).
- In the default mode those and the machine are the only outside tools; the
  full modes also bring whatever the person's own account is connected to.

## Installing

On a machine without the program the page offers one button, Install Claude
Code. It runs Anthropic's installer (`curl -fsSL https://claude.ai/install.sh |
bash`) as the login user, which puts the program in that user's `~/.local/bin`;
nothing is installed system-wide. Progress reaches the page as `install` events
on the event stream. It needs the internet, and it only runs when a signed-in
person presses the button. Then the page moves on to signing in.

## Signing in

The page's Sign in button runs the program's own `claude auth login` (as the
login user). That prints the address of Claude's sign-in page and waits for the
code the page gives; the app opens the address in a new browser tab - from the
dashboard's window, not the app frame, whose restrictions a new tab would
inherit - and passes the pasted code to the program. The code is used once, is
not kept or logged, and the sign-in it produces is stored by the program in the
user's home folder, as if it had been typed in a terminal. The password is only
ever typed on Claude's own page.

## Modes

| Mode | The assistant has | Asks first |
|------|-------------------|------------|
| `guided` (default) | The machine tools, files in its workspace, web search | Anything that moves the machine or changes a setting |
| `full` | Also a shell and any file, as in a terminal | Everything it would ask in a terminal |
| `full_noask` | The same | Nothing |

Reading, queueing a job, pause and stop never ask. "Always allow this" lasts for
the conversation and the mode it was given in.

## Buttons, not typing

Two things in the chat are answered by pressing, never by typing "yes":

- An approval card ("The machine will move - OK?") for a call that moves the
  machine or changes a setting. The assistant is told (once per start, in a
  note the chat does not show) that the card is the confirmation, so it does
  not also ask in words.
- A question from the assistant, through the program's `AskUserQuestion` tool:
  the question with a button for each obvious answer. Typing in the box
  answers it in the person's own words instead.

## A design is approved before it is queued

When Loom or Toolpaths reports a VERIFIED program, the engine fetches that
program (only from labs.shopbottools.com), reads its stock, bits and cut paths
(`ai_chat/design_preview.js`) and sends the page a `design` event. The page
draws a card (`js/design_card.js`): a rendering of the piece, made from the
service's depth picture; an overhead layout of the cuts on the stock, one
colour per operation, drawn from the program that would run; the facts; and
three buttons - queue it, change something, drop it. The buttons send the
assistant an ordinary message, and its guidance is to queue nothing until that
approval arrives. A newer revision retires the older card.

Limits: the rendering exists only when the service sends a depth picture (one
piece, not an assembly of parts); arcs in a program are counted as "not drawn"
rather than guessed; a multi-sheet Toolpaths job gets one card per sheet (at
most four) and that path has not been tried with a real job.

## A design with controls is an app

A Loom design can have controls (a number, a choice, a text). The engine reads
them from the design's recipe and the card shows them: change a value, press
Update, and the engine asks Loom to build the design with the new values
(`ai_chat/loom_apps.js`, `POST /ai/design/build`). The AI is not involved and
no tokens are spent; values are held to each control's range here, because
Loom does not refuse a value outside it.

**Install as an app** puts the design on the dashboard as an ordinary app
(`POST /ai/apps/install`, through the app manager like any uploaded `.fma`).
The package is the shared page in `ai_chat/loom_app/`, the card code and
stylesheet copied from the Assistant app, a `design.json` naming the design,
and the piece's picture as its icon. Its id is `loom-<design>`; installing a
design again replaces its app.

An installed app calls `routes/loom_app.js`, not `/ai/*`:

| Route | What |
|-------|------|
| `POST /loomapp/build {design, values}` | the design built with these values; the card comes back |
| `POST /loomapp/program {design, program}` | a built program's text; the app adds it to the queue with the dashboard's ordinary `submitJob` |

These are open to operators (and need no sign-in, like the rest of the API),
which is why they are narrow: only a design that is installed as an app here,
only the values of the controls it already has, never from another site.

The design itself stays with Loom; the app only names it. So an installed app
needs the internet, and a change made to the design later - "Change this app
with the assistant" opens the chat with the design named - shows up in the app
the next time it opens. There is one design behind an app: a change is a change
for everyone who uses it. Every open and every Update makes a new revision on
Loom's side.

## The camera

`look_through_camera` takes one JPEG out of the camera service's stream
(`video.fma/camera-server`, ports 3141 and 3142) and hands it back as a
picture: the assistant sees it and the chat shows it under the step. It is
asked about first (the picture goes to the person's AI service), with "always
allow" available. Pictures over 500 KB are refused rather than shrunk.

### The camera on the head

A machine with the scanner head has a camera beside the spindle, owned by the
scan daemon (`scanner/scand.py`, port 3150). Three tools use it:

| Tool | Does | Moves |
|---|---|---|
| `picture_with_coordinates` | A picture with where it is: grid marks in it, centre and scale in words, round dark marks measured on request | no |
| `look_at` | Puts the camera over x, y (for the bit or the laser) and takes that picture | X and Y |
| `find_camera_sight` | Finds where the camera looks relative to a head from one mark that head made | X and Y, about ten short moves |

The geometry ("sight") is `scanner/sight.py` and is kept by the daemon in
`scanner/sight.json`, per head: `point = head position + offset + A.(pixel
from centre)`. The tools ask the daemon's `/camera/placed`, `/camera/aim`,
`/camera/dot` and `POST /camera/sight`; none of those moves the machine or
switches a laser. Every move is `G90 G0 X.. Y..` through the engine's own
`POST /code`, so limits, keep-outs and the support session's motion lock
apply as for `run_code`. Rules to keep:

- Z is never moved by these tools.
- A move is checked afterwards; a picture is never returned as "of the spot"
  when the machine ended somewhere else.
- The burning laser is never switched on here. (The scanner's dim line laser
  may be, by the scan daemon, when measuring by scan is added.)
- All three are asked about first; the two that move say so on the card.

The sight holds at the head height it was found at. With a lens calibration
(`camera.json`) the scale follows a change of height; without one the picture
comes back with a caution and the assistant is told not to give numbers.

## When the machine itself had a problem

The assistant only speaks when spoken to, so the engine puts what happens
between messages into the chat itself. Today that is one thing: the motion
controller disconnecting and coming back (`watchMachine` in `ai_chat.js`
listens to the driver's `disconnect` and `reconnected`). The chat shows a card
"From the machine" with "Look into it" / "Not now"; nothing is sent to the AI,
and nothing is spent, until the person presses the first.

To look, the assistant has `get_diagnostics` (one read of `GET
/log/diagnostics`: the Pi's power events, the tail of the flight recorder, the
log lines of note, the status now) and `get_log`. To report, it has
`send_report_to_support`, which is `POST /log/bundle/send` with its findings as
the note. That call sends the machine's logs to ShopBot, so it is asked about
every time, in every mode that asks: the card shows the note, and there is no
"always allow" for it.

## Who may use it

Tighter than the rest of the API: a signed-in dashboard user who is not an
operator, from the machine's own network and its own pages. The support tunnel
is refused.

## What it must not become

- A way round the engine's checks. The tools call the same routes the dashboard
  does; do not add a tool that talks to G2, or that passes `force`.
- Something that holds the person's sign-in, or starts the program as root.
- A poller. The page gets everything over the one event stream.

## Not done yet

- The head-camera tools have run only against a pretend camera and machine
  (`test/aiChatVision.test.js`, `scanner/test_sight.py`): not yet on a real
  head.
- More of the vision toolkit: a stitched picture of a region, finding parts
  and stock edges, checking a cut against its toolpath (with the line laser
  for depth), the sight from the puck (`mount.json`) instead of a mark.
- Pictures from the person (a photo of a cut); pictures from tools are shown.
- Translations.
- Other AI programs. The seam is `buildArgs` and `handle` in `ai_chat.js`.
