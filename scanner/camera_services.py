"""Borrow the webcam from the dashboard's camera servers.

video.fma's camera-server-1/2 (systemd units, started by the engine at boot
and again after every engine update) open /dev/video0 and keep it. The
scanner needs the device itself at full resolution, so before scand uses the
camera it stops whichever of those units are running, and once the scanner
has left the camera alone for IDLE_S it starts them again.

The units stopped are recorded in data/camera_services.json, so a daemon that
died mid-scan still gives the camera back on its next start.

Needs passwordless `sudo systemctl` for the user scand runs as (pi).
"""

import json
import os
import subprocess
import threading
import time

UNITS = ["camera-server-1.service", "camera-server-2.service"]
IDLE_S = 60.0           # give the camera back after this long unused

_HERE = os.path.dirname(os.path.abspath(__file__))
STATE_FILE = os.path.join(_HERE, "data", "camera_services.json")

_lock = threading.Lock()
_stopped = []           # units this daemon stopped and still owes a start
_last_use = [0.0]


def _systemctl(*args):
    return subprocess.run(["sudo", "-n", "systemctl"] + list(args),
                          capture_output=True, text=True, timeout=30)


def _is_active(unit):
    r = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True)
    return r.stdout.strip() == "active"


def _save():
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        tmp = STATE_FILE + ".tmp"
        with open(tmp, "w") as fh:
            json.dump({"stopped": _stopped}, fh)
        os.replace(tmp, STATE_FILE)
    except OSError as e:
        print("camera_services: could not record stopped units: %s" % e)


def touch():
    """The scanner used the camera just now."""
    _last_use[0] = time.time()


def acquire():
    """Stop the camera servers that are running, so the device is free.
    Raises RuntimeError if one cannot be stopped."""
    with _lock:
        touch()
        for unit in UNITS:
            if not _is_active(unit):
                continue
            r = _systemctl("stop", unit)
            if r.returncode != 0:
                raise RuntimeError(
                    "the dashboard's camera service %s holds the camera and could not "
                    "be stopped (%s) - stop it with: sudo systemctl stop %s"
                    % (unit, (r.stderr or r.stdout).strip() or "systemctl failed", unit))
            print("camera_services: stopped %s" % unit)
            if unit not in _stopped:
                _stopped.append(unit)
            _save()
        touch()


def borrowed():
    with _lock:
        return list(_stopped)


def idle_for():
    return time.time() - _last_use[0]


def restore():
    """Start again the units this daemon stopped."""
    with _lock:
        for unit in list(_stopped):
            r = _systemctl("start", unit)
            if r.returncode == 0:
                print("camera_services: started %s" % unit)
                _stopped.remove(unit)
            else:
                print("camera_services: could not start %s: %s"
                      % (unit, (r.stderr or r.stdout).strip()))
        _save()


def recover():
    """At daemon start: give back units a previous run stopped and never restarted."""
    try:
        with open(STATE_FILE) as fh:
            owed = json.load(fh).get("stopped", [])
    except (OSError, ValueError):
        return
    with _lock:
        for unit in owed:
            if unit in UNITS and unit not in _stopped:
                _stopped.append(unit)
    if owed:
        print("camera_services: restarting %s left stopped by a previous run" % ", ".join(owed))
        restore()


def start_watcher(is_idle, release_camera):
    """Background thread: once is_idle() and the camera has gone unused for
    IDLE_S, call release_camera() (close scand's own handle) and restore()."""
    def loop():
        while True:
            time.sleep(5)
            try:
                if borrowed() and idle_for() > IDLE_S and is_idle():
                    release_camera()
                    restore()
            except Exception as e:
                print("camera_services: watcher: %s" % e)
    threading.Thread(target=loop, daemon=True, name="camera-services").start()
