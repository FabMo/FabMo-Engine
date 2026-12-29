#!/usr/bin/env python3
"""Run a laser G-code file on this FabMo: select the laser tool first, in its
own run, then send the file, then always put tool 0 back.

Why two runs: G2 plans moves as soon as it reads them, and M4 only fires on
moves planned while tool 5 is ALREADY the current tool. A T5 M6 at the top of
the same file is too late for the moves right behind it.

While tool 5 is selected any spindle-on command fires the laser (and the
engine's default speed is S1000 = full power), so tool 0 is restored on every
exit path.

  engrave.py file.nc            # asks nothing, runs now: the machine moves and the laser fires
  engrave.py --direct file.nc   # small files only: bypass the job queue
"""
import json
import os
import subprocess
import sys
import time
import urllib.request

BASE = "http://localhost"
LASER_TOOL = 5
BAD = ("paused", "limit", "lock", "interlock", "driverFault", "dead", "not_ready")


def post(path, data):
    req = urllib.request.Request(BASE + path, json.dumps(data).encode(), {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=15))


def status():
    return json.load(urllib.request.urlopen(BASE + "/status", timeout=5))["data"]["status"]


def raw(cmd):
    return post("/g2/raw", {"cmd": cmd})["data"].get("response")


def wait_settled(seconds=3.0, timeout=60):
    """Wait until the machine has been idle for `seconds` without a break.

    The engine can report idle for a moment while a run is still going, and a
    /code run sent right after another one can be dropped or can overlap it.
    """
    t0 = time.time()
    idle_since = None
    while time.time() - t0 < timeout:
        st = status()["state"]
        if st == "idle":
            idle_since = idle_since or time.time()
            if time.time() - idle_since >= seconds:
                return True
        else:
            idle_since = None
        time.sleep(0.5)
    return False


def submit_job(path):
    """Put the file in the engine's job queue (metadata POST, then the file)."""
    name = os.path.basename(path)
    r = post("/job", {"files": [{"filename": name, "name": name, "description": "laser engraving"}], "meta": {}})
    key = r["data"]["key"]
    out = subprocess.run(["curl", "-s", "-m", "60", "-X", "POST", BASE + "/job",
                          "--form-string", "key=" + key, "--form-string", "index=0", "-F", "file=@" + path],
                         capture_output=True, text=True).stdout
    r = json.loads(out)
    if r.get("status") != "success":
        raise RuntimeError("job upload failed: " + out[:200])
    return r


def run(code, timeout, show=False, laser=False, job=False):
    """Send code to the G-code runtime and wait for it to finish.

    Finished means idle for 4 s without a break. With laser=True the run is
    quit if the laser toolhead goes off while the machine is still running
    (seen 2026-12-23: the engine ended the run early and sent M5, and the head
    went on moving with no beam).
    """
    if job:
        # A big program pasted through /code is ended by the engine a fraction of
        # a second after it starts (it sees G2's old "program end" state once the
        # whole text is queued), which sends M5 and leaves the head moving with
        # no beam. The job queue is the path large files normally take.
        q = json.load(urllib.request.urlopen(BASE + "/jobs/queue", timeout=5))["data"]["jobs"]
        if q["pending"] or q["running"]:
            raise RuntimeError("job queue is not empty: not adding to it")
        submit_job(code)
        r = post("/jobs/queue/run", {})
    else:
        r = post("/code", {"cmd": code, "runtime": "g"})
    if r.get("status") != "success":
        raise RuntimeError("engine refused the run: %r" % (r,))
    t0 = time.time()
    idle_since = None
    beam_off = 0
    last = None
    while time.time() - t0 < timeout:
        time.sleep(0.5)
        s = status()
        st = s["state"]
        if st in BAD:
            return st
        if show:
            key = (st, round(s["posx"], 1))
            if key != last:
                print("  %s %-8s x=%.3f y=%.2f spc=%s" % (time.strftime("%T"), st, s["posx"], s["posy"], s.get("spc")), flush=True)
                last = key
        if st == "idle":
            idle_since = idle_since or time.time()
            if time.time() - idle_since >= 4.0:
                return "idle"
            continue
        idle_since = None
        if laser and time.time() - t0 > 5:
            beam_off = beam_off + 1 if not s.get("spc") else 0
            if beam_off >= 4:
                print("  laser toolhead is OFF while the machine is running: quitting the run", flush=True)
                post("/quit", {})
                return "beam-off"
    return "timeout"


def main():
    args = [a for a in sys.argv[1:] if a != "--direct"]
    direct = "--direct" in sys.argv[1:]
    if len(args) != 1:
        sys.exit(__doc__)
    code = open(args[0]).read()
    # A closing T0 M6 is fine (and wanted); a tool change anywhere else is not.
    body = [l.strip().upper() for l in code.splitlines() if l.strip() and not l.startswith("(")]
    if any("M6" in l for l in body[:-1]) or (body and "M6" in body[-1] and body[-1] != "T0 M6"):
        sys.exit("file has its own tool change (M6): generate it without --tool")
    # Pulses must not overlap: S (pulses/mm) x feed x 25 us has to stay under 90% duty.
    import re as _re
    smax = max([float(v) for v in _re.findall(r"S([0-9.]+)", "\n".join(body))] or [0])
    fmax = max([float(v) for v in _re.findall(r"F([0-9.]+)", "\n".join(body))] or [0])
    limit = int(0.9 / (fmax * 25.4 / 60 * 25e-6)) if fmax else 0
    if smax > limit:
        sys.exit("refused: S%d at F%d overlaps the laser's pulses (limit S%d at this feed)" % (smax, fmax, limit))
    if direct and len(body) > 1500:
        sys.exit("--direct is for small files only (the engine ends a large pasted program early): %d lines" % len(body))
    s = status()
    if s["state"] != "idle":
        sys.exit("machine is not idle (%s)" % s["state"])
    print("start: x=%.3f y=%.3f z=%.3f" % (s["posx"], s["posy"], s["posz"]))
    result = "not run"
    try:
        run("T%d M6\n" % LASER_TOOL, 30)
        wait_settled()
        tool = (raw({"tool": None}) or {}).get("tool")
        if tool != LASER_TOOL:
            sys.exit("G2 reports tool %r, not %d: file not sent" % (tool, LASER_TOOL))
        t0 = time.time()
        # --direct: send through /code instead of the job queue (leaves the queue alone)
        result = run(code if direct else args[0], code.count("\n") * 2 + 900, show=True, laser=True, job=not direct)
        print("file ended: %s after %.0f s" % (result, time.time() - t0))
    finally:
        if not wait_settled(timeout=30):
            post("/quit", {})
            if not wait_settled(timeout=30):
                post("/quit", {})
                wait_settled(timeout=30)
        if status()["state"] == "idle":
            run("M5\nT0 M6\n", 30)
            wait_settled()
        else:
            print("machine is %s: tool 0 NOT restored - quit the run, then send M5 / T0 M6" % status()["state"])
        sp = (raw({"sp": None}) or {}).get("sp", {})
        print("end: tool %r, out15 %r, spindle on %r" % (
            (raw({"tool": None}) or {}).get("tool"), (raw({"out15": None}) or {}).get("out15"), sp.get("c")))
    return 0 if result == "idle" else 1


if __name__ == "__main__":
    sys.exit(main())
