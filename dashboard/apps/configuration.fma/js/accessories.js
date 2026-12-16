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
                card.find('.acc-gain-label').text(ok ? t('config.accessories.now', 'Now available:')
                                                     : t('config.accessories.when_ready', 'When ready:'));
            });
            var atc = !!(cfg.machine.features && cfg.machine.features.atc);
            $('#acc-atc').toggleClass('acc-ready', atc).toggleClass('acc-off', !atc);
            $('#acc-atc .acc-fit-label').text(atc ? t('config.accessories.fitted', 'Fitted to this machine')
                                                  : t('config.accessories.not_fitted', 'Not fitted'));
            $('#acc-atc .acc-badge').text(atc ? t('config.accessories.ready', 'READY') : '');
        }

        // Saves started. A configuration asked for before a save would put a
        // switch just used back to its old setting; the save's own load follows.
        var saves = 0;

        function load() {
            var asked = saves;
            fabmo.getConfig(function (err, data) {
                if (err || !data || asked !== saves) return;
                cfg = { machine: data.machine || {}, driver: data.driver || {} };
                render();
            });
        }

        function save(next) {
            saves++;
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
        $('#accessories').on('change', '.acc-axis', function () {
            save(setAxis(use(), $(this).closest('.acc-card').data('acc'), this.value));
        });
        load();
        return { reload: load };
    }

    return { clean: clean, axisOf: axisOf, turnOn: turnOn, turnOff: turnOff, setAxis: setAxis,
             checks: checks, ready: ready, init: init };
});
