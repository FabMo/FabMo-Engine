# Startup power test

Does starting the engine at the same moment as wifi tip a marginal power
supply over?

Some tools reset about ten seconds after power-on, as the wifi radio first
transmits: a power-level reset, with no under-voltage flag. On the units
examined the root cause was electrical (a poor contact in the 5 V pigtail on
one). Since October 2026 the engine starts alongside NetworkManager instead of
waiting for the network, so its CPU-heavy startup now overlaps that moment.
This tool measures whether that overlap matters on a given unit.

It is a diagnostic to run on a suspect unit, not something FabMo installs.

## Use

    sudo python3 fabmo-startup-test install     # copies itself to /usr/local/sbin
    sudo fabmo-startup-test mode alternate      # overlap / wait on alternate boots
    # power-cycle the tool a few dozen times (or: sudo fabmo-startup-test cycle 40; sudo reboot)
    fabmo-startup-test report
    sudo fabmo-startup-test uninstall

| Mode | The engine starts |
|---|---|
| `overlap` | with NetworkManager, as FabMo ships today |
| `wait` | once NetworkManager has finished starting up (45 s at most), as before October 2026 |
| `delay:<s>` | `<s>` seconds late |
| `alternate` | `overlap` and `wait` on alternate boots |

A boot counts as survived once it reaches 60 s of uptime. The report gives,
per mode, how many boots survived, and for each one that did not, its last
heartbeat: uptime, throttle flags, NetworkManager, wifi link and address,
access point, Ethernet, engine, motion controller.

## Reading the result

- Deaths in `overlap` and none (or far fewer) in `wait`: the overlap is what
  tips this unit over. Staggering the engine's start is a workaround; the
  supply is still marginal.
- Deaths in both at about the same uptime: the radio alone is enough. Look at
  the 5 V path (pigtail, connector, cable).
- No deaths in either: this unit is not failing at startup.

A few dozen boots per mode are needed before a difference means much.

## What it installs

- `/etc/systemd/system/fabmo-startup-trap.service`: counts the boot, decides
  its mode, then writes a line every half second for the first two minutes to
  `/var/log/fabmo-startup-test/trap.log`. Every line is forced to the card
  before the next, because the boots of interest end in a power cut.
- `/etc/systemd/system/fabmo.service.d/zz-startup-test.conf`: runs
  `fabmo-startup-test pre` before the engine. It returns at once in `overlap`
  and on any engine restart after the first of a boot.

`uninstall` removes both and keeps the log.

## Limits

- `cycle <n>` reboots in software; the supply is never switched off. That
  exercises the same startup load but not a cold start. For cold starts, cycle
  the power by hand or with a timer.
- On engine v4.2.69 a software reboot was once seen to leave the motion
  controller unresponsive until the next power cycle. The count of surviving
  boots is unaffected.
- `wait` reproduces the old ordering closely, not exactly: it waits for
  NetworkManager to finish its startup connections, where the old unit waited
  for `network-online.target`.
- The log grows by about 30 KB a boot and is not rotated. Remove the tool when
  the test is done.
