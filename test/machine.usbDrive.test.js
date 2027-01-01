/*
 * The USB-drive check (machine.startUSBDriveManager) runs every 5 s for as long
 * as the engine does. It must send a status only when something changed, must
 * not pile up checks on a drive that has stopped answering, and must not count
 * a drive holding only hidden files as one with something to load.
 */
"use strict";

const fs = require("fs");
const machine = require("../machine");

const Machine = machine.private_Machine;

describe("USB drive check", function () {
    var m;
    var dirs;
    var hung;

    function tick(n) {
        for (var i = 0; i < (n || 1); i++) {
            jest.advanceTimersByTime(5000);
        }
    }

    beforeEach(function () {
        jest.useFakeTimers();
        dirs = { "/media": ["pi"], "/media/pi": [] };
        hung = null;
        jest.spyOn(fs, "readdir").mockImplementation(function (dir, cb) {
            if (hung) {
                hung.push(cb);
                return;
            }
            if (dirs[dir]) {
                cb(null, dirs[dir]);
            } else {
                cb(new Error("ENOENT " + dir));
            }
        });
        m = Object.create(Machine.prototype);
        m.status = { state: "idle" };
        m.emit = jest.fn();
        m.startUSBDriveManager();
    });

    afterEach(function () {
        clearInterval(m.usbDriveChecker);
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    function plugIn(name, contents) {
        dirs["/media/pi"] = [name];
        dirs["/media/pi/" + name] = contents;
    }

    test("no drive: no status sent", function () {
        tick(5);
        expect(m.emit).not.toHaveBeenCalled();
    });

    test("one status when the drive appears, none while it stays, one when it goes", function () {
        plugIn("STICK", ["part.sbp"]);
        tick(5);
        expect(m.status.usbDrive).toBe("/media/pi/STICK");
        expect(m.emit).toHaveBeenCalledTimes(1);

        dirs["/media/pi"] = [];
        tick(5);
        expect("usbDrive" in m.status).toBe(false);
        expect(m.emit).toHaveBeenCalledTimes(2);
    });

    test("a different drive is reported", function () {
        plugIn("ONE", ["a.sbp"]);
        tick(2);
        plugIn("TWO", ["b.sbp"]);
        tick(2);
        expect(m.status.usbDrive).toBe("/media/pi/TWO");
        expect(m.emit).toHaveBeenCalledTimes(2);
    });

    test("only hidden files: not reported", function () {
        plugIn("STICK", [".Trashes", ".fseventsd"]);
        tick(2);
        expect(m.emit).not.toHaveBeenCalled();
    });

    test("a check that hangs is not joined by more, and checking goes on once it ends", function () {
        hung = [];
        tick(10);
        expect(hung.length).toBe(1);

        var waiting = hung[0];
        hung = null;
        waiting(new Error("EIO"));
        plugIn("STICK", ["part.sbp"]);
        tick(1);
        expect(m.emit).toHaveBeenCalledTimes(1);
    });
});
