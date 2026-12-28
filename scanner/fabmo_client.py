"""Minimal FabMo engine client for the scanner proof-of-concept.

Talks to the local engine over HTTP: status polling, wait-for-idle,
and direct gcode execution via POST /code (machine must be idle).
"""

import json
import time
import urllib.request

BASE = "http://localhost"


def _get(path):
    with urllib.request.urlopen(BASE + path, timeout=5) as r:
        return json.loads(r.read())


def _post(path, payload):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read())


def status():
    return _get("/status")["data"]["status"]


def pose():
    """Current work position as a dict (x, y, z, a, b).

    Rotary axes are only in the status report when the machine has them
    enabled (e.g. no posa on a PRS without an A axis) — missing ones are None.

    On a hand-turned head (settings use_pan false) B is not the head's
    angle, so b is reported as 0 (heading 0; turned passes set their own).
    Shot poses carry b into processing, where a non-zero b means "head
    turned by b degrees": a G2 reflash moved this unit's unused B reading
    from 0 to 1028 and a plain scan came out rotated (2026-12-09).
    """
    import scan_settings
    s = status()
    b = s.get("posb")
    if b is not None and not scan_settings.load().get("use_pan"):
        b = 0.0
    return {"x": s["posx"], "y": s["posy"], "z": s["posz"],
            "a": s.get("posa"), "b": b}


def run_gcode(cmd):
    """Run gcode and block until the machine is idle again.

    Returns the final status. Raises on engine-reported errors.
    """
    resp = _post("/code", {"cmd": cmd, "runtime": "g"})
    if resp.get("status") != "success":
        raise RuntimeError("engine rejected code: %s" % resp.get("message"))

    # Wait for the machine to leave idle (fast moves may finish before we
    # ever see a non-idle state, so cap this phase).
    deadline = time.time() + 2.0
    while time.time() < deadline:
        if status()["state"] != "idle":
            break
        time.sleep(0.05)

    # Now wait for it to come back to idle.
    deadline = time.time() + 120.0
    while time.time() < deadline:
        s = status()
        if s["state"] == "idle":
            return s
        # 'stopped' is a transient state on the way back to idle after a
        # direct /code run — keep waiting. Only 'dead' is fatal.
        if s["state"] == "dead":
            raise RuntimeError("machine entered state 'dead' during move")
        time.sleep(0.1)
    raise RuntimeError("timed out waiting for idle")


def config():
    """The engine's whole configuration tree."""
    return _get("/config")["data"]["config"]


def run_sbp(cmd, abort=None, timeout=120.0):
    """Run an OpenSBP program and block until the machine is idle again.
    -> (final status, ran): ran is False when the machine was never seen to
    leave idle (the engine can accept a /code run right after another one
    and not execute it - see goto). A program the engine ends with an error
    leaves a message waiting on the dashboard: it is cleared and raised.
    abort: a callable; when it returns true the program is stopped."""
    resp = _post("/code", {"cmd": cmd, "runtime": "sbp"})
    if resp.get("status") != "success":
        raise RuntimeError("engine rejected code: %s" % resp.get("message"))
    ran, t0, bad_since = False, time.time(), None
    while time.time() - t0 < timeout:
        s = status()
        if s["state"] != "idle":
            ran = True
        elif ran or time.time() - t0 > 2.0:
            return s, ran
        if abort is not None and abort():
            quit()
            wait_idle(15.0)
            raise RuntimeError("stopped")
        if s["state"] == "dead":
            raise RuntimeError("machine entered state 'dead'")
        info = s.get("info") or {}
        if s["state"] in ("stopped", "paused") and (info.get("error") or info.get("message")):
            bad_since = bad_since or time.time()
            if time.time() - bad_since > 1.0:
                quit()
                try:
                    wait_idle(15.0)
                except RuntimeError:
                    pass
                raise RuntimeError(str(info.get("error") or info.get("message")))
        else:
            bad_since = None
        time.sleep(0.05)
    raise RuntimeError("timed out waiting for idle")


def check_envelope(points):
    """Raise if any (x, y) work-coordinate point lies outside the machine's
    travel envelope (machine config, machine coords = work + g55 offset).
    Limit switches are live on the PRS — a move past the envelope can trip
    one mid-scan."""
    cfg = _get("/config")["data"]["config"]
    env = cfg["machine"].get("envelope") or {}
    drv = cfg.get("driver", {})
    bad = []
    for x, y in points:
        for ax, v in (("x", x), ("y", y)):
            lo, hi = env.get(ax + "min"), env.get(ax + "max")
            if lo is None or hi is None:
                continue
            m = v + float(drv.get("g55" + ax, 0) or 0)
            if m < lo - 1e-6 or m > hi + 1e-6:
                bad.append("%s%.3f (machine %.3f, travel %.2f..%.2f)" % (
                    ax.upper(), v, m, lo, hi))
    if bad:
        raise RuntimeError("outside machine travel: " + "; ".join(sorted(set(bad))[:4]))


def check_axis(axis, values):
    """Raise if any work coordinate along `axis` ("x", "y" or "z") lies
    outside the travel in the machine config's envelope (machine coords =
    work + g55 offset). Used for Z sweeps (check_envelope is X/Y only). An
    axis with no limits in the envelope is not checked: the engine's own
    limits still apply to the move."""
    cfg = _get("/config")["data"]["config"]
    env = cfg["machine"].get("envelope") or {}
    lo, hi = env.get(axis + "min"), env.get(axis + "max")
    if lo is None or hi is None:
        return
    off = float(cfg.get("driver", {}).get("g55" + axis, 0) or 0)
    bad = ["%s%.3f (machine %.3f, travel %.2f..%.2f)" % (axis.upper(), v, v + off, lo, hi)
           for v in values if v + off < lo - 1e-6 or v + off > hi + 1e-6]
    if bad:
        raise RuntimeError("outside machine travel: " + "; ".join(sorted(set(bad))[:4]))


def start_gcode(cmd):
    """Start a gcode program and return immediately (machine must be idle).
    The caller follows it through status()."""
    resp = _post("/code", {"cmd": cmd, "runtime": "g"})
    if resp.get("status") != "success":
        raise RuntimeError("engine rejected code: %s" % resp.get("message"))


def quit():
    """Stop the running job (same as the dashboard's Stop)."""
    _post("/quit", {})


def wait_idle(timeout=30.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        s = status()
        if s["state"] == "idle":
            return s
        time.sleep(0.1)
    raise RuntimeError("timed out waiting for idle")


POS_TOL = 0.002   # inches


B_TOL = 0.1       # degrees: B reports whole motor steps (5.55 steps/deg = 0.18 deg/step)
B_LIMIT = 95.0    # degrees each way: camera/laser cables on the PRS head (user, 2026-11-08)


def goto(x=None, y=None, z=None, feed=None, retries=2, b=None):
    """Absolute move in work coordinates. Only supplied axes move.

    Verifies the position afterwards and re-sends the move if the machine
    didn't get there: a /code run sent immediately after another one can
    be accepted by the engine yet never execute (seen 2026-11-07: an
    M100 output command followed at once by a G0 Z move — the Z move was
    silently dropped). Raises if the target still isn't reached.
    """
    if b is not None and abs(b) > B_LIMIT:
        raise RuntimeError("B %.2f outside the allowed +-%.0f deg" % (b, B_LIMIT))
    target = {"posx": x, "posy": y, "posz": z, "posb": b}
    words = []
    for axis, val in (("X", x), ("Y", y), ("Z", z), ("B", b)):
        if val is not None:
            words.append("%s%.4f" % (axis, val))
    if not words:
        return status()
    cmd = ("G90 G1 F%g %s" % (feed, " ".join(words))) if feed \
        else ("G90 G0 " + " ".join(words))
    for attempt in range(retries + 1):
        s = run_gcode(cmd)
        off = {k: s[k] - v for k, v in target.items()
               if v is not None and abs(s[k] - v) > (B_TOL if k == "posb" else POS_TOL)}
        if not off:
            return s
        time.sleep(0.3)
    raise RuntimeError("move %r did not reach target after %d tries (error %s)" % (
        cmd, retries + 1, off))


def set_output(n, value, retries=2):
    """Set digital output n (M100 ({outN:v})) and verify it in the status."""
    for attempt in range(retries + 1):
        s = run_gcode("M100 ({out%d:%d})" % (n, value))
        if s.get("out%d" % n) == value:
            return s
        time.sleep(0.3)
        s = status()
        if s.get("out%d" % n) == value:
            return s
    raise RuntimeError("out%d did not change to %d" % (n, value))


if __name__ == "__main__":
    print(json.dumps(pose(), indent=2))
