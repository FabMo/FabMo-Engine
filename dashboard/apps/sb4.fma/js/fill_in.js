/*
 * fill_in.js — the parameter list of the Fill-In sheet (the "legal pad").
 *
 * Opening and closing the sheet, the FP/FL "File Ready to Run" mode and the
 * RUN button stay where they were (displayFillIn in sb_app.js, the handlers
 * in init_setActions.js). This file builds the rows for a command from the
 * engine's command table (cmds[], from /opensbp/commands) and keeps the
 * Command Line (#cmd-input) in step with what is written on the pad, so that
 * what the pad shows is exactly what RUN sends.
 *
 * What the command table gives for each parameter, and how it is used:
 *   name, desc        label and its tooltip
 *   disptype          "2" = required (red *), "0" = obsolete: no row, but the
 *                     parameter keeps its (empty) place in the command
 *   opts              a choice: shown as a drop-down list
 *   default,          the starting value (for a choice, the first item of
 *   default_desc      the list); also shown in its own column beside the field.
 *                     For a parameter with a system variable the default shown
 *                     is the value this tool's profile shipped with, where the
 *                     profile has one (fiProfile below)
 *   range             shown as a note after the default (information only:
 *                     it is not enforced)
 *   sysvar            the parameter's system variable: where its current
 *                     value comes from (see fiSysvars below)
 * The table's "type" is not used: it does not line up with the parameters.
 *
 * Settings commands (V*) are treated differently. A blank parameter of a V
 * command means "leave this setting alone", so the sheet must not send the
 * table's canned defaults (that would reset speeds, limits, etc.). For V
 * commands the fields start blank — or showing the current value where it is
 * known — and only the fields the user changes are sent.
 *
 * For any other command a field starts with the current value where one is
 * known (TR: the spindle RPM), otherwise with the default; what the field
 * shows is what is sent.
 */

var fiCmd = null;       // command the sheet is open on; null in the file-ready mode
var fiSetting = false;  // true for a settings (V*) command
var fiEnterDown = false; // ENTER went down in a field (see the key handlers below)

// The list of system variables (runtime/opensbp/sysvars.json, the %(n) of
// OpenSBP). A parameter in the command table carries the number of its
// system variable ("sysvar"); the list says where in the config tree (as
// returned by fabmo.getConfig) the stored value lives, or where it is in the
// tool's status, and whether it is a length, speed or jerk kept in the
// current units ("units": "linear"; "axis_a", "axis_b", "axis_c" = only when
// that axis is set up as a linear axis).
var fiSysvars = {};
$.getJSON("/opensbp/sysvars", function (data) {
    fiSysvars = data || {};
});

// What this tool's profile shipped with, for the system variables kept in the
// config tree (/opensbp/sysvars/defaults): { units: "in", values: { n: value } }.
// It is the "default" shown for a parameter that has a system variable -- the
// tool's own original setting, in place of the one general figure in the
// command table.
var fiProfile = { units: "in", values: {} };
$.getJSON("/opensbp/sysvars/defaults", function (data) {
    if (data && data.values) {
        fiProfile = data;
    }
});

// The list's entry for a parameter ({} if it has none).
function fiSysvar(p) {
    return fiSysvars[p.sysvar] || {};
}

// The command table gives ranges in inches. For a parameter in linear units,
// show them in mm when the tool is working in mm.
function fiScaled(text, scale) {
    var n = Number(String(text).replace(/,/g, ""));
    if (scale === 1 || isNaN(n)) {
        return String(text);
    }
    return String(Number((n * scale).toPrecision(4)));
}

function fiHasText(v) {
    return v !== undefined && v !== null && String(v) !== "";
}

// The list of a choice parameter: its default first, then the options.
function fiChoices(p) {
    if (!p.opts || !p.opts.length) {
        return null;
    }
    var list = [];
    var seen = {};
    function add(value, desc) {
        value = String(value);
        if (seen[value]) {
            if (desc && !seen[value].desc) {
                seen[value].desc = desc;
            }
            return;
        }
        seen[value] = { value: value, desc: desc || "" };
        list.push(seen[value]);
    }
    if (fiHasText(p.default)) {
        add(p.default, p.default_desc);
    }
    p.opts.forEach(function (o) {
        add(o.value, o.desc);
    });
    return list;
}

// Tooltip: the description plus, for a choice, its list of values.
function fiTip(p, choices) {
    var tip = p.desc || "";
    if (choices) {
        choices.forEach(function (c) {
            tip += "\n" + c.value + " = " + c.desc;
        });
    }
    return tip;
}

// True if a parameter's values are in the current linear units (in or mm).
// The rotary axes count only when set up as linear (G2 axis mode 2).
function fiLinear(def, config) {
    var m = /^axis_([abc])$/.exec(def.units || "");
    if (m) {
        return !!(config && config.driver && Number(config.driver[m[1] + "am"]) === 2);
    }
    return def.units === "linear";
}

// The default, as shown beside a field: "default 75", "default 1 = Limits ON".
// "profile" is the profile's own value for the parameter, already in the
// current units, when there is one; it is shown in place of the table's.
function fiDefault(p, scale, profile) {
    var text, desc;
    if (fiHasText(profile)) {
        text = String(profile);
        desc = String(p.default).trim() === text ? p.default_desc : "";
        (p.opts || []).forEach(function (o) {
            if (String(o.value) === text) {
                desc = o.desc;
            }
        });
        return window.t("sb4.fillin.default") + " " + text + (desc ? " = " + desc : "");
    }
    if (!fiHasText(p.default)) {
        return "";
    }
    text = window.t("sb4.fillin.default") + " " + fiScaled(String(p.default).trim(), scale || 1);
    return p.default_desc ? text + " = " + p.default_desc : text;
}

// The profile's value for a parameter, put into the current units ("" if the
// profile has none). Lengths, speeds and jerks are converted when the profile
// is in the other unit system.
function fiProfileValue(p, def, config) {
    var val = fiProfile.values[p.sysvar];
    if (val === undefined || val === null || !def.config) {
        return "";
    }
    var units = config && config.machine && config.machine.units;
    if (typeof val === "number" && fiLinear(def, config) && units && units !== fiProfile.units) {
        val = Number((val * (units === "mm" ? 25.4 : 1 / 25.4)).toPrecision(4));
    }
    return String(val);
}

// The allowed range, as shown beside a field. For information: not enforced.
function fiRange(p, scale) {
    if (!p.range) {
        return "";
    }
    scale = scale || 1;
    var lo = fiHasText(p.range[0]) ? fiScaled(String(p.range[0]).trim(), scale) : "";
    var hi = fiHasText(p.range[1]) ? fiScaled(String(p.range[1]).trim(), scale) : "";
    if (lo && hi) {
        return lo + " – " + hi;
    } else if (hi) {
        return isNaN(Number(hi.replace(/,/g, ""))) ? hi : "≤ " + hi;
    } else if (lo) {
        return "≥ " + lo;
    }
    return "";
}

// Fill the notes cell of a row: the default in its own column, then the range.
// The cell is left empty when there is neither.
function fiFillNote($note, p, scale, profile) {
    var dflt = fiDefault(p, scale, profile);
    var range = fiRange(p, scale);
    $note.empty();
    if (dflt || range) {
        $note.append($('<span class="fi-default"></span>').text(dflt), $('<span class="fi-range"></span>').text(range));
    }
    return $note;
}

// A command's parameters ([] for a command the table lists without any).
function fiParams(command) {
    return (cmds[command] && cmds[command].params) || [];
}

function fiClearRows() {
    fiCmd = null;
    fiSetting = false;
    $(".fi-listing").empty();
    $("#fi_preview").text("");
}

// Build the rows of the sheet for a command.
function fiBuildRows(command) {
    var $list = $(".fi-listing").empty();
    fiCmd = command;
    fiSetting = command.charAt(0) === "V";

    fiParams(command).forEach(function (p, i) {
        if (p.disptype === "0") {
            return; // obsolete: no row, the slot stays empty
        }
        var id = "fi_" + (i + 1);
        var choices = fiChoices(p);
        var tip = fiTip(p, choices);
        var $field;

        var $label = $("<label></label>").attr("for", id).attr("title", tip).text(p.name || "");
        if (p.disptype === "2") {
            $label.append('<span class="fi-req">*</span>');
        }

        if (choices) {
            $field = $("<select></select>");
            if (fiSetting || !fiHasText(p.default)) {
                // For a setting this blank is only a place holder until the
                // current value arrives (fiShowCurrent then takes it away).
                $field.append($("<option></option>").val("").text(""));
            }
            choices.forEach(function (c) {
                $field.append($("<option></option>").val(c.value).text(c.desc ? c.value + " — " + c.desc : c.value));
            });
            $field.prop("selectedIndex", 0);
        } else {
            $field = $('<input type="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">');
            $field.val(!fiSetting && fiHasText(p.default) ? String(p.default) : "");
        }
        $field.addClass("fi-field").attr("id", id).attr("data-idx", i).attr("title", tip);
        if (p.disptype === "2") {
            $field.attr("data-req", "1");
        }
        $field.attr("data-initial", $field.val() || "");

        $list.append(
            $label,
            $('<div class="fi-cell fi_val"></div>').append($field),
            fiFillNote($('<div class="fi-note"></div>').attr("id", id + "_note"), p, 1)
        );
    });

    fiShowLastButton();
    fiShowCurrent(command);
}

// Show the values the tool has now, for the parameters that have a system
// variable. For a settings command they are for reference: a field left at
// its current value is not sent. Defaults and ranges of parameters in linear
// units are put into mm if that is what the tool is in.
// The status is asked for once, when the sheet opens; it is not polled.
function fiShowCurrent(command) {
    var defs = fiParams(command).map(fiSysvar);
    var usesList = defs.some(function (def) {
        return def.config || def.status || def.units;
    });
    if (!usesList) {
        return;
    }
    var needStatus = defs.some(function (def) {
        return !def.config && def.status;
    });

    function lookup(tree, path) {
        var val = path ? tree : undefined;
        (path || "").split(".").forEach(function (part) {
            val = val === undefined || val === null ? undefined : val[part];
        });
        return val;
    }

    function show(config, status) {
        if (fiCmd !== command) {
            return; // the sheet has moved on to another command
        }
        var mm = config && config.machine && config.machine.units === "mm";
        fiParams(command).forEach(function (p, i) {
            var def = defs[i];
            var $f = $("#fi_" + (i + 1));
            if (!$f.length) {
                return;
            }
            var profile = fiProfileValue(p, def, config);
            if (profile !== "" || (mm && fiLinear(def, config))) {
                fiFillNote($("#fi_" + (i + 1) + "_note"), p, mm && fiLinear(def, config) ? 25.4 : 1, profile);
            }
            var val = def.config ? lookup(config, def.config) : lookup(status, def.status);
            if (val === undefined || val === null || typeof val === "object") {
                return;
            }
            if (!def.config && val === -1) {
                return; // status value not available (no spindle control, ...)
            }
            if ($f.val() !== $f.attr("data-initial")) {
                return; // already being edited
            }
            if (typeof val === "boolean") {
                val = val ? 1 : 0; // on/off settings are 1/0 in OpenSBP
            }
            if (def.config === "machine.units") {
                val = val === "mm" ? 1 : 0; // as system variable 25 reports it (SU)
            }
            if ($f.is("select")) {
                // A choice shows the current value itself, not "(no change)"
                var has = $f.find("option").filter(function () {
                    return this.value === String(val);
                }).length;
                if (!has) {
                    $f.append($("<option></option>").val(String(val)).text(String(val)));
                }
                $f.find("option")
                    .filter(function () {
                        return this.value === "";
                    })
                    .remove();
            }
            $f.val(String(val)).attr("data-initial", String(val));
        });
        fiSync();
    }

    fabmo.getConfig(function (err, config) {
        if (err || !config) {
            return;
        }
        if (!needStatus) {
            return show(config, null);
        }
        fabmo.requestStatus(function (err, status) {
            show(config, err ? null : status);
        });
    });
}

// The command as written on the pad: "CC, 5, T, 1". Parameters with no row
// and (for settings commands) unchanged fields are empty places; trailing
// empty places are dropped.
function fiAssemble() {
    var vals = [];
    var i;
    for (i = 0; i < fiParams(fiCmd).length; i++) {
        vals.push("");
    }
    $("#fi-modal .fi-field").each(function () {
        var $f = $(this);
        var v = $.trim($f.val() || "");
        if (fiSetting && v === $f.attr("data-initial")) {
            v = "";
        }
        vals[Number($f.attr("data-idx"))] = v;
    });
    while (vals.length && vals[vals.length - 1] === "") {
        vals.pop();
    }
    return vals.length ? fiCmd + ", " + vals.join(", ") : fiCmd;
}

// RETRIEVE LAST: the parameters a command was last run with from this Console.
// Kept in the browser (localStorage), one entry per command, written by sendCmd
// (sb_app.js) for every command it sends -- from a sheet or typed.
var FI_LAST_KEY = "fabmo_sb4_fi_last";

function fiLastAll() {
    try {
        return JSON.parse(localStorage.getItem(FI_LAST_KEY) || "{}") || {};
    } catch (e) {
        return {};
    }
}

// Remember a command line as sent ("CC, 5, T, 1"). Only commands that have a
// sheet are kept, and only when at least one parameter was given.
function fiRememberLast(line) {
    var m = /^\s*([A-Za-z][A-Za-z0-9#])\s*,(.*)$/.exec(String(line || "").split("\n")[0]);
    if (!m) {
        return;
    }
    var command = m[1].toUpperCase();
    var vals = m[2].split(",").map(function (v) {
        return $.trim(v);
    });
    var given = vals.some(function (v) {
        return v !== "";
    });
    if (!given || !fiParams(command).length) {
        return;
    }
    try {
        var all = fiLastAll();
        all[command] = vals;
        localStorage.setItem(FI_LAST_KEY, JSON.stringify(all));
    } catch (e) {
        // storage not available (private mode, ...): there is just no "last"
    }
}

// Show the button only when the open command has something to retrieve.
function fiShowLastButton() {
    $("#fi_last").toggle(!!(fiCmd && fiLastAll()[fiCmd]));
}

// Write the last-used parameters onto the pad. A parameter that was left out
// last time is not touched, so the rest of the pad stays as it is.
function fiRetrieveLast() {
    var vals = fiCmd && fiLastAll()[fiCmd];
    if (!vals) {
        return;
    }
    $("#fi-modal .fi-field").each(function () {
        var $f = $(this);
        var v = vals[Number($f.attr("data-idx"))];
        if (v === undefined || v === "") {
            return;
        }
        if ($f.is("select")) {
            var has = $f.find("option").filter(function () {
                return this.value.toUpperCase() === v.toUpperCase();
            });
            if (has.length) {
                v = has.first().val();
            } else {
                $f.append($("<option></option>").val(v).text(v));
            }
        }
        $f.val(v);
    });
    fiSync();
}

// Put the pad's command on the Command Line and in the sheet's preview line,
// and mark required fields that are still empty.
function fiSync() {
    if (!fiCmd) {
        return;
    }
    var line = fiAssemble();
    $("#cmd-input").val(line);
    $("#fi_preview").text(line);
    $("#fi-modal .fi-field[data-req]").each(function () {
        $(this).toggleClass("fi-missing", $.trim($(this).val() || "") === "");
    });
}

$(document).ready(function () {
    $("#fi-modal").on("input change", ".fi-field", fiSync);

    // ENTER in a field runs the command. The run is done on key-UP: RUN closes
    // the sheet and hands the keyboard back to the Command Line, and a run on
    // key-down would leave the key-up to land there, where ENTER on an empty
    // line means "re-run the last file".
    $("#fi-modal").on("keydown", ".fi-field", function (e) {
        var $fields, at;
        if (e.key === "Enter") {
            e.preventDefault(); // never submit the form
            fiEnterDown = true;
        } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && this.tagName === "INPUT") {
            $fields = $("#fi-modal .fi-field");
            at = $fields.index(this) + (e.key === "ArrowDown" ? 1 : -1);
            if (at >= 0 && at < $fields.length) {
                e.preventDefault();
                $fields.eq(at).focus();
                if ($fields.eq(at).is("input")) {
                    $fields.eq(at).select();
                }
            }
        }
    });
    $("#fi-modal").on("keyup", ".fi-field", function (e) {
        if (e.key === "Enter" && fiEnterDown) {
            fiEnterDown = false;
            fiSync();
            // Leave the field first, as a click on the RUN button does. Otherwise the field
            // still has the focus when the sheet closes: the Command Line cannot take it
            // back, and the field's late "change" event writes the command, already run,
            // onto the Command Line again.
            $(this).blur();
            $("#btn_ok_run").click();
        }
    });
    // RETRIEVE LAST: the button; ALT-L anywhere on the sheet; and plain L while the
    // keyboard is on the Command Line, which with a sheet open only mirrors the pad.
    // (Plain L is left alone in the pad's own fields, where it may be part of a value.)
    $("#fi_last").on("click", function (e) {
        e.preventDefault();
        fiRetrieveLast();
    });
    function fiLastKey(e) {
        var isL = e.key === "l" || e.key === "L";
        if (!isL || !fiCmd || e.ctrlKey || e.metaKey || !$("#fi_last").is(":visible")) {
            return false;
        }
        return e.altKey || e.target.id === "cmd-input";
    }
    $(document).on("keydown", "#fi-modal, #cmd-input", function (e) {
        if (fiLastKey(e)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            fiRetrieveLast();
        }
    });
    $(document).on("keyup", "#cmd-input", function (e) {
        if (fiLastKey(e)) {
            e.stopImmediatePropagation();
        }
    });
    $("#fi-modal form").on("submit", function (e) {
        e.preventDefault();
    });
    // Once the sheet starts to close, nothing written on it goes to the Command Line.
    $(document).on("close.fndtn.reveal", "#fi-modal", function () {
        fiCmd = null;
    });
    $("#fi_close_x").on("click", function () {
        $("#btn_cmd_quit").click();
    });
});
