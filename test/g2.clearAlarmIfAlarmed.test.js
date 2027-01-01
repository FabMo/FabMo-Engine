/*
 * A G2 in alarm answers every setting and g-code line with status 204
 * (rejected by alarm). The controller stays powered when the engine or the Pi
 * goes down, so the engine can start - or reconnect - to an alarmed
 * controller; everything it then sent was refused (bench, 12/3/2026: 228
 * rejected writes at startup). The alarm is now cleared before configuration.
 */
"use strict";

var g2 = require("../g2");

// A driver whose controller answers {"stat":null} from a list of states
// (the last one repeats), or not at all if the list is empty.
function makeDriver(stats) {
    var d = new g2.G2();
    d.sent = [];
    d.command = function (obj) {
        d.sent.push(obj);
    };
    d._write = function (str) {
        d.sent.push({ write: str });
    };
    d.get = function (key, cb) {
        d.sent.push({ get: key });
        if (!stats.length) {
            return;
        }
        var stat = stats.length > 1 ? stats.shift() : stats[0];
        cb(null, stat);
    };
    return d;
}

describe("clearAlarmIfAlarmed", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test("a controller that is not in alarm is left alone", () => {
        var d = makeDriver([g2.STAT_END]);
        var result = [];
        d.clearAlarmIfAlarmed((err, cleared) => result.push([err, cleared]));
        expect(result).toEqual([[null, false]]);
        expect(d.sent).toEqual([{ get: "stat" }]);
    });

    test("a stale status event does not count as an answer", () => {
        var d = makeDriver([]);
        var result = [];
        d.clearAlarmIfAlarmed((err, cleared) => result.push([err, cleared]));
        d.emit("status", { stat: 0 });
        expect(result).toEqual([]);
    });

    test("an alarm is cleared once, then the controller is taken to program end", () => {
        var d = makeDriver([g2.STAT_ALARM, g2.STAT_ALARM, g2.STAT_STOP, g2.STAT_STOP, g2.STAT_END]);
        var result = [];
        d.clearAlarmIfAlarmed((err, cleared) => result.push([err, cleared]));
        expect(d.sent).toEqual([{ get: "stat" }, { clear: null }]);
        jest.advanceTimersByTime(100); // still in alarm
        jest.advanceTimersByTime(100); // stopped: job kill sent
        expect(d.sent.filter((c) => "write" in c)).toEqual([{ write: "\x04\n" }]);
        expect(result).toEqual([]);
        jest.advanceTimersByTime(100); // still stopped
        jest.advanceTimersByTime(100); // program end
        expect(result).toEqual([[null, true]]);
        expect(d.sent.filter((c) => "clear" in c).length).toBe(1);
        expect(d.sent.filter((c) => "write" in c).length).toBe(1);
    });

    test("a cleared alarm is reported even if the controller stays stopped", () => {
        var d = makeDriver([g2.STAT_ALARM, g2.STAT_STOP]);
        var result = [];
        d.clearAlarmIfAlarmed((err, cleared) => result.push([err, cleared]));
        jest.advanceTimersByTime(g2.ALARM_CHECK_TIMEOUT_MS);
        expect(result).toEqual([[null, true]]);
    });

    test("it calls back even if the controller never answers", () => {
        var d = makeDriver([]);
        var result = [];
        d.clearAlarmIfAlarmed((err, cleared) => result.push([err, cleared]));
        jest.advanceTimersByTime(g2.ALARM_CHECK_TIMEOUT_MS);
        expect(result).toEqual([[null, false]]);
    });

    test("it calls back if the alarm will not clear", () => {
        var d = makeDriver([g2.STAT_ALARM]);
        var result = [];
        d.clearAlarmIfAlarmed((err, cleared) => result.push([err, cleared]));
        jest.advanceTimersByTime(g2.ALARM_CHECK_TIMEOUT_MS);
        expect(result).toEqual([[null, false]]);
        var sentAfter = d.sent.length;
        jest.advanceTimersByTime(1000);
        expect(d.sent.length).toBe(sentAfter); // stops polling
    });
});
