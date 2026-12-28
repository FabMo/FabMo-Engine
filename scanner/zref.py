"""Head height from the Z limit switch.

The Z number the machine reports is only as good as its zero: it is set by
hand, moved by a tool change, and lost when the control box is switched off.
What the scanner needs is the head's real height, the same from one day to
the next - the camera's focus, the laser's focus and the corrections fitted
at calibration all belong to one distance between head and surface.

probe() finds the switch at the top of the Z travel the way the machine's
own homing does (macro 3: fast search, pull back, slow search), but changes
no zero: it reports where the switch is in the Z numbers of the moment, and
puts the head back where it was. Height is then "so far below the switch",
whatever the zero is. Jobs call it before they start (scand.z_check); the
calibration files and every scan's manifest keep the figure.

The switch, its input and the search speeds are the machine's own
(OpenSBP variables set by macro 201); a machine without a Z switch is
left alone (probe() -> None).
"""
import time

MISS_TOL = 0.002            # in: this close to a search's target = the switch was not met


def switch():
    """The Z switch as the machine's homing knows it, in machine units, or
    None when the machine has none (or macro 201 never ran)."""
    import fabmo_client as fabmo
    cfg = fabmo.config()
    v = {k.upper(): x for k, x in (cfg.get("opensbp", {}).get("variables") or {}).items()}
    u = "1" if cfg.get("machine", {}).get("units") == "mm" else "0"
    try:
        if not int(v.get("SB_HASZPROX", 0) or 0):
            return None

        def uu(name, key=None):
            x = v[name]
            x = x.get(u, x.get(int(u))) if isinstance(x, dict) and (u in x or int(u) in x) else x
            if key is not None:
                x = {k.upper(): y for k, y in x.items()}[key]
            return float(x)
        return {"input": int({k.upper(): y for k, y in v["SB_PROXNUM"].items()}["Z"]),
                "search": uu("SB_SEARCHDISTUU", "Z"), "fast": uu("SB_SEARCHSPEEDUU", "Z"),
                "slow": uu("SB_SLOWSEARCHSPEEDUU", "Z"), "off": uu("SB_HOMEOFFUU", "Z"),
                "ooch": uu("SB_OOCHUU")}
    except (KeyError, TypeError, ValueError, AttributeError):
        return None


def _sbp(fabmo, prog, abort):
    s, ran = fabmo.run_sbp(prog, abort=abort)
    if not ran:                             # accepted but not run: once more
        time.sleep(0.5)
        s, ran = fabmo.run_sbp(prog, abort=abort)
        if not ran:
            raise RuntimeError("the machine did not run the Z switch search")
    return s


def probe(fabmo, note=None, abort=None, back=True, sw=None):
    """Find the Z switch and come back. -> None (no switch), or
      switch_z   the Z number at which the switch trips, as Z reads now
      z          where the head is now
      below_in   how far below the switch that is
      first_z    the fast search's reading (the slow one is the answer)
    back: return to the starting height (never closer to the switch than the
    homing pull-back); False leaves the head at the pull-back, just under
    the switch. The work zero is not changed. Z only ever moves UP from the
    start and back down to it - except off a switch the head starts on."""
    sw = sw or switch()
    if sw is None:
        return None
    n, off = sw["input"], sw["off"]
    st = fabmo.status()
    z0 = st["posz"]
    if note:
        note("Checking the head height against the Z switch")
    target = z0 + sw["search"]
    prog = []
    if st.get("in%d" % n):                  # on the switch already: down is away from it
        prog.append("MZ, %.4f" % (z0 - 5 * sw["ooch"]))
    prog += ["PZ, %.4f, %g, %d" % (target, sw["fast"], n), "JZ, %%(3) - %g" % off]
    s = _sbp(fabmo, "\n".join(prog), abort)
    z1 = s["posz"] + off
    if z1 >= target - MISS_TOL:
        raise RuntimeError("the Z switch (input %d) was not found in %g of travel" % (n, sw["search"]))
    ck = z1 + sw["ooch"]
    s = _sbp(fabmo, "PZ, %.4f, %g, %d\nJZ, %%(3) - %g" % (ck, sw["slow"], n, off), abort)
    z2 = s["posz"] + off
    if z2 >= ck - MISS_TOL:
        raise RuntimeError("the Z switch (input %d) did not trip on the slow approach" % n)
    z = z2 - off
    if back and z0 < z - MISS_TOL:
        z = fabmo.goto(z=z0)["posz"]
    return {"switch_z": round(z2, 5), "z": round(z, 5), "below_in": round(z2 - z, 5),
            "first_z": round(z1, 5), "rest_z": round(z2 - off, 5),
            "when": time.strftime("%Y-%m-%d %H:%M:%S")}
