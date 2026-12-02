# Assistant link: the engine's end

A customer presses Help, types a problem, and an agent on ShopBot's side
diagnoses it through the coach panel. The agent reads the machine and points
at settings. It never changes anything.

The wire protocol belongs to the assistant service and is served by it:

    https://labs.shopbottools.com/assistant-dev/v1/protocol

In short: `POST /v1/session` to start, a long poll on
`/v1/session/ID/next` for messages coming down, `POST /v1/session/ID/events`
for events going up. Every request goes out from the machine; nothing
connects to it. This file covers what the protocol leaves to the engine.

Code: `assistant.js` (tool list, link, session), `routes/assistant.js` (what
the coach panel calls), `dashboard/static/js/coach.js` (`help()`).

## Setting a machine up

- **Service address:** the engine setting `assistant_url`, without `/v1`.
  Empty means the assistant is not offered.

      curl -X POST -H 'Content-Type: application/json' \
           -d '{"engine":{"assistant_url":"https://labs.shopbottools.com/assistant-dev"}}' http://<machine>/config

- **Token:** one line in `/opt/fabmo-support/assistant.token` (root only,
  mode 600). It is sent as `Authorization: Bearer` on `POST /v1/session`
  only; after that the session's own secret is used. It is not an engine
  setting, because `GET /config` is open to the shop's network, and it is
  only sent over `https://` (or to the machine itself, for bench work).

      sudo sh -c 'umask 077; openssl rand -hex 32 > /opt/fabmo-support/assistant.token'
      sudo cat /opt/fabmo-support/assistant.token | tr -d '\n' | sha256sum

  The second line prints the token's SHA-256, which is safe to pass around
  if the service stores hashes.

- `machine.id` in the session request is the controller's hardware id
  (`engine_id`: the Pi's serial number with leading zeros stripped). It
  never changes and survives updates and re-imaging.

## What the engine guarantees

These hold whatever the service sends:

- A `tool` naming anything outside `TOOLS` gets an error result. No tool
  writes config, runs a file or macro, moves the machine, reads a file from
  disk or runs a command.
- `get_setting` and `show_setting` only know settings in the setting map
  (`dashboard/static/js/setting_map.json`, sent as `settings` at session
  start). Anything else comes back in `unknown`.
- A session starts only from the machine's own dashboard, with the
  customer's first message. Requests from the remote-support tunnel or from
  a page on another site are refused.
- A session ends after 20 minutes here regardless of the service, when the
  customer closes the panel (a `close` event is sent), when the service
  sends `end`, when polling has failed for 75 seconds, or when the engine
  restarts.
- Session start and end and every read go to the support audit log
  (`/opt/fabmo-support/audit.log`, shown to the customer under Remote
  Support). The transcript, with any hand-off summary and findings, is kept
  in `/opt/fabmo-support/assistant/` (newest 30 sessions).
- `say` text and check findings are shown as plain text. `**bold**` is the
  only formatting.

## Where this end differs from, or adds to, the v0 draft

- **`show_screen` tool (added).** For how-to answers about things that are
  not settings. Input `{app, tab?, selector?}`: `app` is an installed app's
  id (the session request carries `apps: [{id, name}]`); `tab` is the `#id`
  a tab link in that app points at; `selector` is a CSS selector inside the
  app. The dashboard opens the app and the tab, highlights the first match
  and holds the coach's last words on screen with a Done button. Nothing
  else is clicked for the customer. Unlike the other panel tools the result
  waits for the dashboard (up to 20 s): `{}` when the control was found, or
  an error such as "Nothing on that screen matched the selector.", "That
  control is on the screen but the app is hiding it right now." (useful in
  itself: the Video app hides its AR button until a camera is found) or "No
  app with that id is installed on this machine." Send the `say` that
  explains the highlight just before it, as with `show_setting`. Selectors
  must come from the app's source at the machine's engine version, not from
  memory. An operator account can only open the Console, Job Manager and
  Previewer; anything else comes back as "That screen did not open."
- **`setting_done` event (added).** `show_setting` answers at once with an
  empty result, as the draft says. When the customer presses Done or saves
  the field, the engine sends

      { "type": "setting_done", "id": "s3", "name": "opensbp.jogxy_speed",
        "before": 0.001, "after": 15, "changed": true }

  in `events`. Without it the agent cannot tell when to re-check. The
  values are read by the engine, not taken from the browser.
- **Numbers are filled in by the engine**, not the dashboard:
  `{{value:NAME}}` and `{{default:NAME}}` in `say` text and in a
  `say_check` `finding`. A name outside the setting map becomes
  "(not available)". `{{status:KEY}}` gives a live reading from the status
  report at the moment the text is shown (`{{status:posx}}`,
  `{{status:state}}`). `{{before:NAME}}` gives what a setting was before
  the customer changed it in this session (from the first `setting_done`
  that reported a change); it is "(not available)" until then.
- **Values and units are as the screen shows them.** Each `get_setting`
  entry carries `units` when the configuration app prints one beside the
  field ("in/sec", "mm", "in/min³", "steps/unit"...), already resolved for
  the machine's units; settings with no printed unit have none. The motion
  board's feed-rate limits (`driver.xfr`, `yfr`, ...) are stored per minute
  and shown per second; `get_setting` and the markers give the per-second
  number.
- **`get_setting` results** also carry `where` (the tab) and `group`, and
  `default_note` when the profile default is written for other units and
  must not be compared.
- **`watch_status`** returns `{seconds, units, start, end, moved, states}`:
  positions at the start and end, the distance moved per axis, and the
  machine states passed through.
- **`say_check` states** each have their own mark on the panel: `running`
  (in progress), `ok` (tick), `problem` (highlighted as the finding) and
  `unknown` (a question mark: the check ran but settled nothing).
- **`get_job_history`** includes job names for now (an open question in the
  design).
- **`get_recent_log`** drops lines that mention passwords, keys or tokens.
- **Operator accounts:** if `show_setting` arrives anyway, the panel tells
  the customer to ask the shop admin and the tool answers with an error.
- **Start refusals** reach the panel as an ended session: `token` as
  "the service did not accept this machine", `daily_limit` as the daily
  limit, `busy` and `rate` as "busy, try again". Each offers a technician.
- A tool result over 24,000 characters is answered with an error asking
  for less.

## Trying it

`scripts/assistant-mock-service.js` plays the service on the bench with no
network: the same protocol, a fixed script, no model.

    node scripts/assistant-mock-service.js 8765
    curl -X POST -H 'Content-Type: application/json' \
         -d '{"engine":{"assistant_url":"http://127.0.0.1:8765"}}' http://localhost/config

Then press **Help** in the dashboard's sidebar (the button appears, after a
page reload, on any machine with an `assistant_url`).

Type anything for the scripted check, `show opensbp.jogxy_speed` to have it
point at a setting, `jog` to have it watch the machine move, `technician`
for the hand-off.

The same session can be driven without a browser:

    curl -X POST -H 'Content-Type: application/json' -d '{"text":"it will not move"}' http://<machine>/assistant/start
    curl 'http://<machine>/assistant/events?since=0'
    curl -X POST http://<machine>/assistant/stop
