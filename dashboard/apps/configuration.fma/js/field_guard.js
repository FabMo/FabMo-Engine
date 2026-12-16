// Keeps a page refresh from writing over a setting the user is working on.
//
// The page is refreshed from the saved configuration on status reports and
// after every save. The configuration arrives some time after it was asked
// for, so it can be out of date for a field by the time it is written. A
// field is left alone when:
//   - it has been typed in and not yet entered (and still has focus);
//   - it was edited after this refresh asked for the configuration;
//   - its own save has not been answered yet.
// Every other field is refreshed as usual. The refresh that follows the save
// brings the field up to date.
//
// Decided per field and at the time of writing, not once for the whole page
// beforehand: a checkbox or list keeps focus after it is used, and that must
// not stop the page refreshing.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.FieldGuard = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function create(doc) {
        var seq = 0;     // counts edits and answered saves

        // 'input' comes with every keystroke, and just before 'change' for
        // checkboxes and lists. 'change' means the value has been entered.
        // Captured, so they are noted before the handlers that save.
        doc.addEventListener('input', function (e) {
            e.target._fgSeq = ++seq;
            e.target._fgTyping = true;
        }, true);
        doc.addEventListener('change', function (e) {
            e.target._fgSeq = ++seq;
            e.target._fgTyping = false;
        }, true);

        return {
            // Call when asking for the configuration; give the result to held()
            mark: function () { return seq; },

            // True if el must not be written from a configuration asked for at mark
            held: function (el, mark) {
                if (!el) return false;
                if (el._fgSaving > 0 || el._fgSeq > mark) return true;
                return !!el._fgTyping && doc.activeElement === el;
            },

            saveStarted: function (el) {
                if (el) el._fgSaving = (el._fgSaving || 0) + 1;
            },

            // Counts as an edit: a configuration asked for before the save was
            // answered may still hold the old value
            saveDone: function (el) {
                if (!el) return;
                el._fgSaving = Math.max(0, (el._fgSaving || 0) - 1);
                el._fgSeq = ++seq;
            }
        };
    }

    return { create: create };
});
