// Machine tab — Accessories. Tells FabMo what is FITTED to the machine; it
// never adds a capability, and the wording says so ("Fitted to this
// machine", not "Enable").
//
// The rotary accessories share the A and B axes, and which axis carries
// which is the setting: machine.a_axis_use / machine.b_axis_use, each
// "auto" (nothing stated), "indexer", "knife" or "five_axis". An accessory is
// fitted when an axis is given to it. The previewer reads the same keys.
// A 5-axis head takes both axes; an indexer and a tangential knife take one
// each, so a machine with both has one on A.
//
// A fitted indexer or knife also has an entry in the offset table
// (machine.coordinates.offsets, see runtime/work_offsets.js) that the SC
// command calls by number. The engine creates the entry; the card shows the
// number and how to call it, and edits where it is (X, Y, Z).
//
// The automatic tool changer is shown but not switchable here: it comes
// with the machine's profile (machine.features.atc).
//
// The rules are plain functions (exported for the tests); init() wires them
// to the page.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.Accessories = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var USES = { auto: 1, indexer: 1, knife: 1, five_axis: 1 };

    function clean(use) {
        use = use || {};
        return { a: USES[use.a] ? use.a : 'auto', b: USES[use.b] ? use.b : 'auto' };
    }

    // The axis an accessory is on ('a' / 'b'), 'ab' for a fitted 5-axis
    // head, or null when it is not fitted.
    function axisOf(use, acc) {
        use = clean(use);
        if (acc === 'five_axis') return use.a === acc || use.b === acc ? 'ab' : null;
        return use.b === acc ? 'b' : use.a === acc ? 'a' : null;
    }

    function turnOff(use, acc) {
        use = clean(use);
        if (use.a === acc) use.a = 'auto';
        if (use.b === acc) use.b = 'auto';
        return use;
    }

    // Fit an accessory. A 5-axis head takes both axes, putting off whatever
    // was there. An indexer or knife puts off a 5-axis head, then takes B if
    // it is free, otherwise A.
    function turnOn(use, acc) {
        use = clean(use);
        if (acc === 'five_axis') return { a: 'five_axis', b: 'five_axis' };
        use = turnOff(use, 'five_axis');
        if (axisOf(use, acc)) return use;
        if (use.b === 'auto') use.b = acc;
        else if (use.a === 'auto') use.a = acc;
        return use;
    }

    // Move an indexer or knife to an axis; whatever was fitted there moves
    // to the other one.
    function setAxis(use, acc, axis) {
        use = turnOff(clean(use), 'five_axis');
        if (acc === 'five_axis' || (axis !== 'a' && axis !== 'b')) return use;
        var other = axis === 'a' ? 'b' : 'a';
        var displaced = use[axis] === acc ? 'auto' : use[axis];
        use[other] = displaced;
        use[axis] = acc;
        return use;
    }

    // What still has to be true for a fitted accessory to work: its axes
    // switched on as rotary (driver <axis>am === 1). [{axis, ok}]
    function checks(use, driver, acc) {
        var on = axisOf(use, acc);
        if (!on) return [];
        return on.split('').map(function (axis) {
            return { axis: axis, ok: Number((driver || {})[axis + 'am']) === 1 };
        });
    }

    function ready(use, driver, acc) {
        var c = checks(use, driver, acc);
        return c.length > 0 && c.every(function (x) { return x.ok; });
    }

    // ---------------------------------------------------- SC offsets

    // The offset-table entry of an accessory, or null.
    function offsetFor(coords, acc) {
        var list = (coords && coords.offsets) || [];
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].accessory === acc) return list[i];
        }
        return null;
    }

    // What to type to use an entry: {on, off}. One that is a place on the
    // table is selected (SC,2) and left with SC,1; one that rides with the
    // spindle is added and taken off (SC,3,1 / SC,3,0).
    function callFor(entry) {
        if (!entry) return null;
        if (entry.applies === 'add') return { on: 'SC,' + entry.code + ',1', off: 'SC,' + entry.code + ',0' };
        return { on: 'SC,' + entry.code, off: 'SC,1' };
    }

    function inUse(coords, entry) {
        if (!coords || !entry) return false;
        return coords.base === entry.code || (coords.added || []).indexOf(entry.code) !== -1;
    }

    // The values an accessory's card shows and edits. One that is selected
    // (the indexer) is a place measured from table base, the entry's own
    // x..c; one that is added (the knife) is a distance, its `shift`. null
    // is an axis left blank: SC does not change that axis.
    function valuesOf(entry) {
        if (!entry) return {};
        return (entry.applies === 'add' ? entry.shift : entry) || {};
    }

    // The table to save after changing one accessory's values ({x, y, z};
    // null blanks an axis),
    // or putting it back where it was set up (reset). `current` (where
    // zeroing has moved an entry) is left out so the engine keeps it for
    // every entry whose values did not change; null clears it.
    function tableWith(coords, acc, values, reset) {
        return ((coords && coords.offsets) || []).map(function (e) {
            var out = {};
            Object.keys(e).forEach(function (k) { if (k !== 'current') out[k] = e[k]; });
            if (e.accessory === acc) {
                var into = out;
                if (e.applies === 'add') into = out.shift = Object.assign({}, e.shift);
                Object.keys(values || {}).forEach(function (ax) { into[ax] = values[ax]; });
                if (reset) out.current = null;
            }
            return out;
        });
    }

    // A typed number, or null when it is not one.
    function parseNumber(text) {
        text = String(text === undefined || text === null ? '' : text).trim();
        if (text === '' || !/^[-+]?(\d+\.?\d*|\.\d+)$/.test(text)) return null;
        return Number(text);
    }

    // ------------------------------------------------------------ page

    function init(fabmo, afterSave) {
        var $ = window.jQuery || window.$;
        var cfg = { machine: {}, driver: {} };
        var t = function (key, fallback, vars) {
            var s = window.t ? window.t(key, vars) : key;
            if (!s || s === key) {
                s = fallback;
                Object.keys(vars || {}).forEach(function (k) { s = s.replace('{' + k + '}', vars[k]); });
            }
            return s;
        };
        function use() {
            return clean({ a: cfg.machine.a_axis_use, b: cfg.machine.b_axis_use });
        }

        function render() {
            var u = use();
            ['indexer', 'knife', 'five_axis'].forEach(function (acc) {
                var card = $('#acc-' + acc);
                var on = axisOf(u, acc);
                var ok = ready(u, cfg.driver, acc);
                card.toggleClass('acc-on', !!on && !ok).toggleClass('acc-ready', ok).toggleClass('acc-off', !on);
                card.find('.acc-switch').prop('checked', !!on);
                card.find('.acc-fit-label').text(on ? t('config.accessories.fitted', 'Fitted to this machine')
                                                    : t('config.accessories.not_fitted', 'Not fitted'));
                card.find('.acc-badge').text(!on ? '' : ok ? t('config.accessories.ready', 'READY')
                                                           : t('config.accessories.needs_setup', 'NEEDS SETUP'));
                card.find('.acc-body').toggle(!!on);
                card.find('.acc-axis').val(on && on !== 'ab' ? on : 'b');
                var other = acc === 'indexer' ? 'knife' : 'indexer';
                card.find('.acc-shared').toggle(!!on && on !== 'ab' && !!axisOf(u, other));
                var list = card.find('.acc-checks').empty();
                checks(u, cfg.driver, acc).forEach(function (c) {
                    var A = c.axis.toUpperCase();
                    $('<li>').addClass(c.ok ? 'acc-yes' : 'acc-no').text(c.ok
                        ? t('config.accessories.axis_ok', '{axis} axis is switched on and set to Rotary', { axis: A })
                        : t('config.accessories.axis_off', '{axis} axis is not set to Rotary. Set its Axis Mode on the Axes tab.', { axis: A })
                    ).appendTo(list);
                });
                renderOffset(card, acc, !!on);
                card.find('.acc-gain-label').text(ok ? t('config.accessories.now', 'Now available:')
                                                     : t('config.accessories.when_ready', 'When ready:'));
            });
            var atc = !!(cfg.machine.features && cfg.machine.features.atc);
            $('#acc-atc').toggleClass('acc-ready', atc).toggleClass('acc-off', !atc);
            $('#acc-atc .acc-fit-label').text(atc ? t('config.accessories.fitted', 'Fitted to this machine')
                                                  : t('config.accessories.not_fitted', 'Not fitted'));
            $('#acc-atc .acc-badge').text(atc ? t('config.accessories.ready', 'READY') : '');
        }

        function coords() {
            return cfg.machine.coordinates || {};
        }

        function show(n) {
            if (n === null || n === undefined) return '';
            return String(Number(Number(n).toFixed(4)));
        }

        function renderOffset(card, acc, fitted) {
            var box = card.find('.acc-offset');
            if (!box.length) return;
            var entry = fitted ? offsetFor(coords(), acc) : null;
            box.toggle(!!entry);
            if (!entry) return;
            var call = callFor(entry);
            var live = inUse(coords(), entry);
            box.find('.acc-chip').text(call.on + (live ? ' \u2022 ' + t('config.accessories.offset_in_use', 'in use now') : ''))
                .toggleClass('acc-chip-live', live);
            box.find('.acc-offset-input').each(function () {
                if (document.activeElement !== this) this.value = show(valuesOf(entry)[$(this).data('axis')]);
            });
            box.find('.acc-units').text(cfg.machine.units === 'mm' ? 'mm' : 'in');
            var key = acc === 'knife' ? 'config.accessories.knife_call' : 'config.accessories.indexer_call';
            var fallback = acc === 'knife'
                ? 'In a file or macro: {on} when the knife is in use, {off} when it is put away.'
                : 'In a file or macro: {on} to work on the indexer, SC,1 to go back to the table.';
            // The commands go in <code>; the sentence itself is plain text.
            var parts = t(key, fallback, { on: '\u0001', off: '\u0002' }).split(/([\u0001\u0002])/);
            var line = box.find('.acc-call').empty();
            parts.forEach(function (part) {
                if (part === '\u0001') $('<code>').text(call.on).appendTo(line);
                else if (part === '\u0002') $('<code>').text(call.off).appendTo(line);
                else line.append(document.createTextNode(part));
            });
            var moved = entry.current;
            box.find('.acc-moved').toggle(!!moved);
            if (moved) {
                box.find('.acc-moved-text').text(t('config.accessories.offset_moved',
                    'Zeroing has moved it to X {x}, Y {y}, Z {z}.',
                    { x: show(moved.x) || '-', y: show(moved.y) || '-', z: show(moved.z) || '-' }));
            }
        }

        function saveTable(table) {
            fabmo.setConfig({ machine: { coordinates: { offsets: table } } }, function (err) {
                if (afterSave) afterSave(err);
                load();
            });
        }

        function load() {
            fabmo.getConfig(function (err, data) {
                if (err || !data) return;
                cfg = { machine: data.machine || {}, driver: data.driver || {} };
                render();
            });
        }

        function save(next) {
            cfg.machine.a_axis_use = next.a;
            cfg.machine.b_axis_use = next.b;
            render();
            fabmo.setConfig({ machine: { a_axis_use: next.a, b_axis_use: next.b } }, function (err) {
                if (afterSave) afterSave(err);
                load();
            });
        }

        $('#accessories').on('change', '.acc-switch', function () {
            var acc = $(this).closest('.acc-card').data('acc');
            save(this.checked ? turnOn(use(), acc) : turnOff(use(), acc));
        });
        $('#accessories').on('change', '.acc-offset-input', function () {
            var acc = $(this).closest('.acc-card').data('acc');
            var entry = offsetFor(coords(), acc);
            var n = parseNumber(this.value);
            if (!entry) return;
            // Emptied: the axis is left blank. Anything else must be a number.
            if (n === null && String(this.value).trim() !== '') {
                this.value = show(valuesOf(entry)[$(this).data('axis')]);
                return;
            }
            var values = {};
            values[$(this).data('axis')] = n;
            saveTable(tableWith(coords(), acc, values));
        });
        $('#accessories').on('click', '.acc-moved-reset', function (evt) {
            evt.preventDefault();
            saveTable(tableWith(coords(), $(this).closest('.acc-card').data('acc'), {}, true));
        });
        $('#accessories').on('change', '.acc-axis', function () {
            save(setAxis(use(), $(this).closest('.acc-card').data('acc'), this.value));
        });
        load();
        return { reload: load };
    }

    return { clean: clean, axisOf: axisOf, turnOn: turnOn, turnOff: turnOff, setAxis: setAxis,
             checks: checks, ready: ready, offsetFor: offsetFor, callFor: callFor, inUse: inUse,
             tableWith: tableWith, valuesOf: valuesOf, parseNumber: parseNumber, init: init };
});
