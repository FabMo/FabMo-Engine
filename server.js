/*
 * server.js
 *
 * Engine server module.
 *
 * This is the entry point for the fabmo engine.  It just starts the engine.
 */
// Number of threads node does file work on. The default is 4, and the G2 serial
// port reads and writes on the same threads, so a few slow file operations (a
// tired SD card, a USB drive that stopped answering) could hold up G2 traffic.
// Must come before anything else: the threads are made on first use.
// (stall_log.js notes it when they are all busy.)
if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = "16";
}

// Bind the web port immediately — BEFORE the (slow) engine module tree is
// require()'d — and serve a "FabMo is starting…" page, so the browser shows
// progress instead of connection-refused during the cold-boot window. The
// engine hands the port over to the real server at the end of startup.
var bootSplash = require("./boot_splash");
bootSplash.start(function () {
    bootSplash.setStatus("Loading engine…");
});

var engine = require("./engine");
// eslint-disable-next-line no-undef
var argv = require("minimist")(process.argv); // process is undefined

// eslint-disable-next-line no-unused-vars
engine.start(function (err, data) {
    // Start the debug monitor if requested, but only after the engine is fully started
    if ("debug" in argv) {
        require("./debug").start();
    }
});

exports.engine = engine;
