"""Where scans are kept: the scanner's own storage, or a USB stick.

A scan is always captured and processed on the scanner (data/scans): the
camera gives 60 small files a second and a stick that stalls for a moment
would lose frames. When it is finished the whole scan directory - frames
included - is moved to the stick, if one is in and set up for scans, and
nothing of it stays here. Scans on the stick are listed, opened, exported
and re-processed where they are; a job that scans more into one (fill gaps,
dark pass, texture) brings it back first (scand.run_job).

A stick is "the scans stick" when it has a FabMo-Scans folder at its top
(use_drive makes it): any other stick plugged in - one with cut files on
it, say - is left alone.

Sticks are whatever is mounted under /media/<user>/ or /mnt/ (where the
desktop session mounts them, and where the engine's USB file routes look).
Nothing here mounts a stick.

A move copies to <name>.moving on the destination, flushes, checks every
file's size, renames it to <name>, and only then deletes the original:
pulled out or full half way, the scan is still where it was.

A delete first renames the scan to <name>.deleting, which takes it off the
list at once, then removes the files. One cut short (power off) is finished
the next time scand starts or a scan is deleted.
"""

import os
import shutil
import subprocess

from scan_settings import DATA_DIR

LOCAL = os.path.join(DATA_DIR, "scans")
MARK = "FabMo-Scans"
PARTIAL = ".moving"
DELETING = ".deleting"
MOUNT_ROOTS = ("/media", "/mnt")
HEADROOM = 64 << 20         # left free on the destination after a move


class Aborted(Exception):
    pass


def _unescape(p):
    """A /proc/mounts field: space, tab, newline, backslash come as \\ooo."""
    out, i = [], 0
    while i < len(p):
        if p[i] == "\\" and p[i + 1:i + 4].isdigit():
            out.append(chr(int(p[i + 1:i + 4], 8)))
            i += 4
        else:
            out.append(p[i])
            i += 1
    return "".join(out)


def _usage(path):
    try:
        u = shutil.disk_usage(path)
        return u.free, u.total
    except OSError:
        return 0, 0


def drives():
    """The removable drives mounted now, the scans stick(s) first."""
    out, seen = [], set()
    try:
        with open("/proc/mounts") as fh:
            lines = fh.read().splitlines()
    except IOError:
        return out
    for ln in lines:
        f = ln.split()
        if len(f) < 4:
            continue
        dev, mnt, fstype, opts = f[0], _unescape(f[1]), f[2], f[3].split(",")
        if mnt in seen or not dev.startswith("/dev/"):
            continue
        if not any(mnt.startswith(r + "/") for r in MOUNT_ROOTS):
            continue
        seen.add(mnt)
        free, total = _usage(mnt)
        out.append({"mount": mnt, "device": dev, "fstype": fstype,
                    "label": os.path.basename(mnt), "free": free, "total": total,
                    "writable": "rw" in opts and os.access(mnt, os.W_OK),
                    "scans": os.path.isdir(os.path.join(mnt, MARK))})
    out.sort(key=lambda d: (not d["scans"], d["mount"]))
    return out


def usb_drive():
    """The scans stick, or None."""
    for d in drives():
        if d["scans"]:
            return d
    return None


def usb_dir():
    d = usb_drive()
    return os.path.join(d["mount"], MARK) if d else None


def use_drive(mount):
    """Make the stick at `mount` the scans stick."""
    for d in drives():
        if d["mount"] == mount:
            if not d["writable"]:
                raise RuntimeError("%s cannot be written to (read-only, or locked)" % d["label"])
            os.makedirs(os.path.join(mount, MARK), exist_ok=True)
            return d
    raise RuntimeError("no USB stick at %s" % mount)


def _names(root):
    try:
        return [n for n in os.listdir(root)
                if not n.endswith((PARTIAL, DELETING)) and not n.startswith(".")
                and os.path.isdir(os.path.join(root, n))]
    except OSError:
        return []


def names():
    """{scan name: "pi" | "usb"}; a name in both places is the one here."""
    out = {}
    u = usb_dir()
    if u:
        for n in _names(u):
            out[n] = "usb"
    for n in _names(LOCAL):
        out[n] = "pi"
    return out


def find(session):
    """The scan's directory: here, else on the stick, else where a new one
    of that name would be made (here)."""
    local = os.path.join(LOCAL, session)
    if session and not os.path.isdir(local):
        u = usb_dir()
        if u and os.path.isdir(os.path.join(u, session)):
            return os.path.join(u, session)
    return local


def where(session):
    return "usb" if os.path.dirname(find(session)) != LOCAL else "pi"


def _files(root):
    out = []
    for base, _dirs, files in os.walk(root):
        for f in files:
            full = os.path.join(base, f)
            if os.path.islink(full):
                continue
            out.append((os.path.relpath(full, root), os.path.getsize(full)))
    return out


def size(session):
    return sum(n for _f, n in _files(find(session)))


def move(session, to, progress=None, abort=None):
    """Move a scan to the stick ("usb") or back here ("pi"). Returns
    {"session", "to", "bytes", "moved"} (moved False: it was there already)."""
    src = find(session)
    if not session or not os.path.isdir(src):
        raise RuntimeError("no such scan %r" % session)
    if to == "usb":
        dst_root = usb_dir()
        if not dst_root:
            raise RuntimeError("no USB stick set up for scans is plugged in")
    else:
        dst_root = LOCAL
    if os.path.dirname(src) == dst_root:
        return {"session": session, "to": to, "bytes": 0, "moved": False}
    place = "the USB stick" if to == "usb" else "the scanner's own storage"
    files = _files(src)
    total = sum(n for _f, n in files)
    if to == "usb" and max([n for _f, n in files] or [0]) >= (4 << 30) and \
            (usb_drive() or {}).get("fstype") == "vfat":
        raise RuntimeError("a file of this scan is over 4 GB, more than a FAT32 stick "
                           "can hold (format the stick as exFAT)")
    os.makedirs(dst_root, exist_ok=True)
    free = _usage(dst_root)[0]
    if total + HEADROOM > free:
        raise RuntimeError("not enough room on %s: the scan is %.1f GB, %.1f GB free"
                           % (place, total / 1e9, free / 1e9))
    dst, tmp = os.path.join(dst_root, session), os.path.join(dst_root, session + PARTIAL)
    if os.path.exists(dst):
        raise RuntimeError("%s already has a scan named %s" % (place, session))
    shutil.rmtree(tmp, ignore_errors=True)
    done = 0
    try:
        for rel, n in files:
            if abort is not None and abort.is_set():
                raise Aborted()
            out = os.path.join(tmp, rel)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            shutil.copyfile(os.path.join(src, rel), out)
            try:
                st = os.stat(os.path.join(src, rel))
                os.utime(out, (st.st_atime, st.st_mtime))   # viewcache compares dates
            except OSError:
                pass
            done += n
            if progress:
                progress(done >> 20, total >> 20)
        for base, dirs, _f in os.walk(src):                 # empty folders too
            for d in dirs:
                os.makedirs(os.path.join(tmp, os.path.relpath(os.path.join(base, d), src)),
                            exist_ok=True)
        os.sync()
        for rel, n in files:
            if os.path.getsize(os.path.join(tmp, rel)) != n:
                raise RuntimeError("%s did not copy whole" % rel)
        os.rename(tmp, dst)
        os.sync()
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    shutil.rmtree(src, ignore_errors=True)
    return {"session": session, "to": to, "bytes": total, "moved": True}


def finish_deletes():
    """Remove what deletes that were cut short left behind."""
    for root in (LOCAL, usb_dir()):
        try:
            left = [n for n in os.listdir(root) if n.endswith(DELETING)] if root else []
        except OSError:
            continue
        for n in left:
            shutil.rmtree(os.path.join(root, n), ignore_errors=True)


def delete(session):
    """Delete a scan for good: frames, results, edits, cut file. Returns
    {"session", "where", "bytes"}. The name must be exactly one on the list:
    anything else ("", ".", "..", a path) never reaches the disk."""
    if session not in names():
        raise RuntimeError("no such scan %r" % session)
    src, place = find(session), where(session)
    nbytes = size(session)
    finish_deletes()
    gone = src + DELETING
    os.rename(src, gone)
    shutil.rmtree(gone)
    return {"session": session, "where": place, "bytes": nbytes}


def eject():
    """Flush and unmount the scans stick. Returns {"ejected", "message"};
    ejected False with the data flushed still means it can be pulled out."""
    d = usb_drive()
    if not d:
        raise RuntimeError("no USB stick set up for scans is plugged in")
    os.sync()
    tried = []
    for cmd in (["udisksctl", "unmount", "--no-user-interaction", "-b", d["device"]],
                ["sudo", "-n", "umount", d["mount"]]):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired) as e:
            tried.append(str(e))
            continue
        if r.returncode == 0:
            return {"ejected": True, "message": "%s can be unplugged now" % d["label"]}
        tried.append((r.stderr or r.stdout).strip().splitlines()[-1:] or [""])
    return {"ejected": False, "detail": tried,
            "message": "Everything is written to %s, but it could not be unmounted "
                       "(something may have a file on it open). Wait a few seconds "
                       "before unplugging it." % d["label"]}


def summary(auto_move=True):
    """For /status: what the app shows about where scans go."""
    pfree, ptotal = _usage(LOCAL if os.path.isdir(LOCAL) else DATA_DIR)
    ds = drives()
    usb = next((d for d in ds if d["scans"]), None)
    return {"pi": {"free": pfree, "total": ptotal},
            "usb": usb,
            "other_drives": [d for d in ds if not d["scans"]],
            "auto_move": bool(auto_move)}
