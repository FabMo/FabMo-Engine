var util = require("../util");
var machine = require("../machine").machine;
var log = require("../log").logger("websocket");
var authentication = require("../authentication");
var sessions = require("client-sessions");
var parseCookie = require("./util").parseCookie;
var gestureLog = require("../runtime/manual/gesture_log");
var support = require("../support");
var server = null;

// eslint-disable-next-line no-unused-vars
function setupAuthentication(svr) {
    server.io.of("/private").use(function (socket, next) {
        var handshakeData = socket.request;
        // Check that the cookie header is present
        if (!handshakeData.headers.cookie) {
            return next(new Error("No cookie transmitted."));
        }
        // Get all the cookie objects
        var cookie = parseCookie(handshakeData.headers.cookie);

        if (!cookie["session"]) {
            var err = new Error("No session provided.");
            log.error(err);
            return next(err);
        }
        // Pull out the user from the cookie by using the decode function
        handshakeData.sessionID = sessions.util.decode(
            {
                cookieName: "session",
                secret: server.cookieSecret,
            },
            cookie["session"]
        );

        log.debug("SessionID: " + JSON.stringify(handshakeData.sessionID));
        if (
            handshakeData.sessionID &&
            handshakeData.sessionID.content &&
            handshakeData.sessionID.content.passport !== undefined
        ) {
            var user = handshakeData.sessionID.content.passport.user;
            if (user != undefined) {
                authentication.getUserById(user, function (err, data) {
                    if (err) {
                        err = new Error(err);
                        log.error(err);
                        // delete socket.request.headers.cookie;
                        return next(err);
                    } else {
                        authentication.setCurrentUser(data);
                        next();
                    }
                });
                // authentication.configure();
                if (!handshakeData.sessionID) {
                    err = new Error("Wrong session.");

                    return next(err);
                }
            } else {
                // Logged-out session cookie (passport: {}). Refuse the
                // handshake; without this the middleware never called next()
                // and the connection attempt hung until it timed out.
                return next(new Error("Not logged in."));
            }
        } else {
            //log.error("Session content is undefined or passport is missing.");
            next(new Error("Session content is undefined or passport is missing."));
            //next();
        }
    });
}

function setupStatusBroadcasts(server) {
    machine.on("status", function (status) {
        //Add Server Timestamp to status updates
        status.server_ts = Date.now();
        server.io.of("/private").emit("status", status);
        server.io.of("/").emit("status", status);
    });

    machine.on("change", function (topic) {
        server.io.of("/private").emit("change", topic);
        server.io.of("/").emit("change", topic);
    });

    // Data Bridge: Broadcast DATA_SEND events from OpenSBP to dashboard apps
    machine.on('data_send', function(message) {
        server.io.of('/private').emit('data_send', message);
        server.io.of('/').emit('data_send', message);
        log.debug('Broadcasting data_send: ' + message.channel);
    });

    // Pendant joystick deflection — drives the on-keypad direction indicator.
    // Throttled at the pendant adapter, so this only fires on perceptible
    // change; otherwise the channel is silent.
    machine.on("pendant_joystick", function (state) {
        server.io.of("/private").emit("pendant_joystick", state);
        server.io.of("/").emit("pendant_joystick", state);
    });

    // Pendant file-browser scroll/select state. Fires on refresh, scroll, or
    // submission so the Job Manager can highlight the current entry.
    machine.on("pendant_file_select", function (state) {
        server.io.of("/private").emit("pendant_file_select", state);
        server.io.of("/").emit("pendant_file_select", state);
    });

    // Canned-cut controller state. Fires on enter/exit, every param adjust,
    // commit, and done — payload contains current cutType + full params so
    // a dashboard UI or pendant LCD can render the live values.
    machine.on("canned_cut_state", function (state) {
        server.io.of("/private").emit("canned_cut_state", state);
        server.io.of("/").emit("canned_cut_state", state);
    });

    // REMOVE the data_request broadcast here
}

var networkDiagnostics = require("../network_diagnostics");

var onPublicConnect = function (socket) {
    var client_address = util.getClientAddress(socket.client.request);
    log.info("Anonymous client at " + client_address + " connected.");
    // Times and reasons of browser connects and drops, for the diagnostic bundle.
    networkDiagnostics.noteClient("connect", client_address);
    //    socket.emit("status", machine.status.clientDisconnected);
    // Deliberately NOT clearing CLIENT_DISCONNECTED here: a connect proves
    // nothing about the client that was driving. Clearing on connect opened
    // a runaway race — jogging client dies, any other socket reconnects
    // within the 300ms renew window, flag flips back and (keep_moving never
    // decays) the motion renewal runs forever. The flag now clears only when
    // a live client issues a motion command (manual runtime executeCode).

    var connected_at = Date.now();
    socket.on("disconnect", function (reason) {
        // Logged at info, with the reason socket.io gives ("transport close",
        // "ping timeout", "client namespace disconnect"...) and how long the
        // connection lasted. A dashboard that drops and comes back used to
        // leave only "connected" lines, so a network drop could not be told
        // from a page reload, or timed.
        log.info(
            "Anonymous client at " +
                client_address +
                " disconnected (" +
                reason +
                ") after " +
                Math.round((Date.now() - connected_at) / 1000) +
                "s."
        );
        networkDiagnostics.noteClient("disconnect", client_address, reason);
        //driver.status.clientDisconnected = true;  // Used only here for case of disconnect during Manual motion
        global.CLIENT_DISCONNECTED = true;
    });

    // eslint-disable-next-line no-unused-vars
    socket.on("status", function (data) {
        socket.emit("status", machine.status);
    });

    // eslint-disable-next-line no-unused-vars
    socket.on("ping", function (data) {
        socket.emit("pong");
    });
};

var onPrivateConnect = function (socket) {
    if (!socket.request.sessionID || !socket.request.sessionID.content || !socket.request.sessionID.content.passport) {
        log.info("disconnect - no passport");
        return socket.disconnect();
    }

    var userId = socket.request.sessionID.content.passport.user;

    var user_change_listener = function (data) {
        socket.emit("user_change", data);
    };
    authentication.eventEmitter.on("user_change", user_change_listener);
    var connected_at = Date.now();
    socket.on("disconnect", function (reason) {
        authentication.eventEmitter.removeListener("user_change", user_change_listener);
        log.info(
            "Client #" +
                userId +
                " at " +
                util.getClientAddress(socket.client.request) +
                " disconnected (" +
                reason +
                ") after " +
                Math.round((Date.now() - connected_at) / 1000) +
                "s."
        );
    });

    authentication.eventEmitter.on("user_kickout", function user_kickout_listener(user) {
        authentication.eventEmitter.removeListener("user_kickout", user_kickout_listener);
        if (user.username == userId) {
            socket.emit("authentication_failed", "kicked out");
            log.info("disconnect - kickedout auth");
            return socket.disconnect();
        }
    });

    var client_address = util.getClientAddress(socket.client.request);
    log.info("Client #" + userId + " at " + client_address + " connected.");

    // Remote support: is this socket a tech on the support tunnel? Decided
    // from the socket's real peer address, never a forwarded-for header.
    var peer_address = (socket.conn && socket.conn.remoteAddress) || socket.handshake.address || "";
    var via_support = support.isTunnelAddress(peer_address);
    if (via_support) {
        support.noteTunnelClient(peer_address);
    }

    socket.on("code", function (data) {
        var handshakeData = socket.request;
        var cookie = parseCookie(handshakeData.headers.cookie);
        handshakeData.sessionID = sessions.util.decode(
            {
                cookieName: "session",
                secret: server.cookieSecret,
            },
            cookie["session"]
        );

        if (!authentication.getCurrentUser() || authentication.getCurrentUser().username != userId) {
            log.error(userId);
            log.error(authentication.getCurrentUser());
            socket.emit("authentication_failed", "not authenticated");
            log.info("disconnect: authentication_failed, code");
            return socket.disconnect();
        } // make sure that if the user logout, he can't talk through the socket anymore.
        if (via_support && support.isMotionCode(data) && !support.motionAllowed()) {
            // a support tech may not move the machine until the customer allows it
            support.requestMotion(peer_address);
            return;
        }
        if ("rt" in data) {
            try {
                if (data.rt === "manual") {
                    // Who is driving — lets an abnormal gesture ending in
                    // the manual-gesture log name the browser it came from.
                    gestureLog.noteClient(handshakeData.headers["user-agent"], client_address);
                    if (via_support) {
                        support.noteTunnelMotion(peer_address);
                    }
                }
                machine.executeRuntimeCode(data.rt, data.data);
            } catch (e) {
                log.error(e);
            }
        }
    });

    socket.on("cmd", function (data, callback) {
        if (!authentication.getCurrentUser() || authentication.getCurrentUser().username != userId) {
            log.error(userId);
            log.error(authentication.getCurrentUser());
            socket.emit("authentication_failed", "not authenticated");
            log.info("disconnect: authentication_failed, cmd");
            return socket.disconnect();
        } // make sure that if the user logouts, he can't talk through the socket anymore.
        log.debug("This Command = " + data.name);
        if (via_support && data && data.name === "resume" && !support.motionAllowed()) {
            support.requestMotion(peer_address);
            if (typeof callback === "function") {
                callback(new Error(support.MOTION_REFUSAL));
            }
            return;
        }
        if (via_support && data && (data.name === "pause" || data.name === "quit" || data.name === "resume")) {
            support.audit(
                { pause: "Paused the machine", quit: "Quit the running job", resume: "Resumed the machine" }[data.name],
                peer_address
            );
        }
        try {
            switch (data.name) {
                case "pause":
                    machine.pause(callback);
                    break;

                case "quit":
                    machine.quit(callback);
                    break;

                case "resume":
                    if (data.args && data.args.var && data.args.type && data.args.val) {
                        machine.resume(callback, {
                            var: { expr: data.args.var, type: data.args.type },
                            val: data.args.val,
                        });
                    } else {
                        machine.resume(callback);
                    }
                    break;

                default:
                    // TODO: Logging needed?  Error handling?
                    log.debug("command switch hit default");
                    break;
            }
        } catch (e) {
            log.error(e);
        }
    });

    socket.on("user_kickout", function (data) {
        console.error(data);
    });

    onPublicConnect(socket); // inherit routes from the public function
};

module.exports = function (svr) {
    server = svr;
    setupAuthentication(server);
    server.io.of("/").on("connection", onPublicConnect);
    server.io.of("/private").on("connection", onPrivateConnect);
    setupStatusBroadcasts(server);
};
