# CAM link

The dashboard can ask a CAM program on a PC to rework a toolpath of a job it
sent earlier: recut it deeper today, add tabs or an engraving later. The CAM
side is a gadget running inside the program (the ShopBot FabMo gadget in
Vectric VCarve or Aspire). The reworked toolpath comes back as an ordinary job
in the queue. Nothing in the link starts a job.

- `cam_link.js`: the requests and their states, held in memory.
- `routes/cam.js`: the HTTP routes for both sides.
- `dashboard/apps/vectric_link.fma`: the dashboard app.
- The gadget's source is not in this repository. This page is what it follows.

## Who calls whom

The PC always calls the tool. The tool never opens a connection to the PC, so
nothing has to be set up or allowed on the Windows side.

```
dashboard app                   engine                        gadget in Vectric
     |  POST /cam/request  ----->  |                               |
     |                             |  <-----  GET /cam/work        |
     |  <-- "cam" change (socket)  |  request  ----->              |
     |                             |                (recalculates) |
     |                             |  <-----  POST /job            |
     |                             |  <-----  POST /cam/sent       |
     |                             |  <-----  POST /cam/reply      |
     |  <-- "cam" change (socket)  |                               |
```

Every route answers `{"status": "success", "data": {...}}` or
`{"status": "error", "message": "..."}`, both with HTTP 200.

## The gadget's side

### `GET /cam/work`

Ask for work. Every call also tells the tool the gadget is alive: the tool
shows "connected" for 15 seconds after the last call, and for as long as a
call is being held open.

Query parameters, all optional:

| name | meaning |
|------|---------|
| `wait` | seconds to hold the call open if there is no work (0 to 25; default 0, which answers at once) |
| `name`, `version` | the gadget's name and version |
| `file` | the file open in the CAM program; shown beside "connected" |

Answer: `data.request` is `null`, or

```json
{ "id": "rmb2k1x-3", "action": "recut_deeper",
  "params": { "toolpath_id": "…", "name": "Pocket", "deeper_by": 0.02, "units": "in" } }
```

Use whichever fits the gadget. If it can hold a call open without freezing
the CAM program, call with `wait=25` and call again as soon as each call
returns: a request then arrives the moment it is made. If it cannot, call
with no `wait` every few seconds (well inside 15).

**A request is handed out once.** If the answer carrying it is lost, the tool
does not send it again; the dashboard gives up after five minutes and the
person asks again. This is deliberate: a change to a cut must never be made
twice.

A request not collected within 30 seconds is given up on and never handed out.

### `POST /cam/reply`

Answer a request, once, when the work is finished or has failed.

```json
{ "id": "rmb2k1x-3", "ok": true, "message": "Recut \"Pocket\" 0.020 in deeper. New job is first in the queue.", "job_id": 412 }
```

`message` is shown to the person as written (500 characters at most). Any
other fields are kept with the request as `detail`. An answer that arrives
after the dashboard gave up is still recorded and shown as late.

An unknown `action` should be answered `ok: false` with a message saying this
version of the gadget cannot do it, so an older gadget fails plainly against a
newer dashboard.

### `POST /cam/sent`

Describe the job the gadget has just sent (after its `POST /job`). This is what
the dashboard lists and what requests refer to.

```json
{ "name": "sign", "sheet": "Sheet 1", "units": "in", "job_id": 412,
  "toolpaths": [ { "id": "a086ffbd-…", "name": "Pocket", "tool": "End Mill (0.25\")", "depth": 0.25 } ] }
```

`depth` is the toolpath's cut depth as a number in `units`. The app offers
"Recut deeper" only for a toolpath whose depth is given.

### `POST /cam/bye`

Optional. Say the gadget is closing, so the tool shows "not connected" at once.

## The dashboard's side

### `GET /cam/status`

```json
{ "connected": true,
  "partner": { "name": "ShopBot FabMo gadget", "version": "0.2.0", "file": "sign.crv", "address": "192.168.1.50" },
  "last_contact": 1797289587672,
  "sent": { "…as posted to /cam/sent…": "", "at": 1797285675472 },
  "requests": [ { "id": "…", "action": "recut_deeper", "params": {}, "state": "done",
                  "at": 0, "taken_at": 0, "done_at": 0, "message": "…", "detail": {}, "late": false } ] }
```

`requests` is newest first: every open one and the last 20 finished.

States: `pending` (waiting for the gadget) → `taken` (the gadget has it) →
`done` or `failed` (answered). Or `expired` (not collected in 30 s, or not
answered in 5 min) or `cancelled`.

### `POST /cam/request`

Body: `{"action": "...", ...}`. Everything except `action` is passed to the
gadget as `params` (16 KB at most). Refused when the gadget is not connected,
when ten requests are already open, and when it comes from a page on another
site. Operator accounts may make requests.

### `POST /cam/request/:id/cancel`

Stop waiting. A `pending` request is withdrawn. A `taken` one cannot be called
back: the gadget may still do the work, and its answer is recorded if it comes.

### Changes

The engine emits the `"cam"` change topic whenever `/cam/status` would answer
differently. In an app: `fabmo.on("change", function (topic) { ... })`.

## Actions

| action | params | what the gadget does |
|--------|--------|----------------------|
| `recut_deeper` | `toolpath_id`, `name`, `deeper_by`, `units` | deepens that toolpath by `deeper_by`, recalculates it, sends it as a new job at the front of the queue |

New actions need no change to the engine: the app sends them and the gadget
handles them.

## Limits of this first version

- State is in memory. Restarting the engine forgets open requests and the
  last job sent. Recording what a job was made from on the job itself is the
  next step.
- One CAM program at a time. A second gadget calling in would share the queue.
- The routes need no sign-in, like the rest of the FabMo API.
