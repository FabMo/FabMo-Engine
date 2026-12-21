/*
 * cam_link.js
 *
 * The link between the dashboard and a CAM program on a PC (the ShopBot FabMo
 * gadget inside Vectric VCarve or Aspire). The dashboard asks for work on a
 * toolpath ("recut this one deeper"); the CAM program does it and sends the
 * result back as an ordinary job.
 *
 * The PC always calls the tool, never the other way round, so this module is
 * the meeting point: the dashboard leaves requests here, the gadget collects
 * them (routes/cam.js) and answers. Protocol: doc/cam_link.md.
 *
 * Everything is held in memory. A restart of the engine forgets the open
 * requests and the last job sent; the gadget's next call reconnects it.
 */

// The gadget counts as connected for this long after it last called.
var CONNECTED_FOR = 15000;
// A request the gadget has not collected by then is given up on.
var PICKUP_LIMIT = 30000;
// A collected request with no answer by then is given up on.
var REPLY_LIMIT = 5 * 60 * 1000;
// The longest a call for work is held open.
var MAX_WAIT = 25000;
// Requests waiting on the gadget at one time, and finished ones remembered.
var MAX_OPEN = 10;
var KEEP = 20;
// Size limits on what either side may leave here, as JSON text.
var MAX_REQUEST_BYTES = 16 * 1024;
var MAX_SENT_BYTES = 512 * 1024;

var partner = null; // {name, version, file, address} as the gadget described itself
var lastContact = 0;
var wasConnected = false;
var sent = null; // the last job the gadget sent
var requests = []; // oldest first
var waiters = []; // calls for work being held open
var counter = 0;
var timer = null;
var notify = function () {};

function isOpen(request) {
    return request.state === "pending" || request.state === "taken";
}

function isConnected() {
    return waiters.length > 0 || (lastContact > 0 && Date.now() - lastContact < CONNECTED_FOR);
}

function text(value, limit) {
    return value === undefined || value === null ? "" : String(value).slice(0, limit || 200);
}

// Keep the housekeeping timer running only while there is something to watch.
function watch() {
    var needed = wasConnected || requests.some(isOpen);
    if (needed && !timer) {
        timer = setInterval(tick, 1000);
        if (timer.unref) {
            timer.unref();
        }
    } else if (!needed && timer) {
        clearInterval(timer);
        timer = null;
    }
}

function giveUp(request, message) {
    request.state = "expired";
    request.done_at = Date.now();
    request.message = message;
}

// Notice the gadget going away and requests running out of time.
function tick() {
    var now = Date.now();
    var changed = false;
    requests.forEach(function (request) {
        if (request.state === "pending" && now - request.at >= PICKUP_LIMIT) {
            giveUp(request, "The CAM program did not collect this request.");
            changed = true;
        } else if (request.state === "taken" && now - request.taken_at >= REPLY_LIMIT) {
            giveUp(request, "The CAM program collected this request but never answered.");
            changed = true;
        }
    });
    var connected = isConnected();
    if (connected !== wasConnected) {
        wasConnected = connected;
        changed = true;
    }
    if (changed) {
        notify();
    }
    watch();
}

function trim() {
    var finished = requests.filter(function (r) {
        return !isOpen(r);
    });
    var drop = finished.slice(0, Math.max(0, finished.length - KEEP));
    if (drop.length) {
        requests = requests.filter(function (r) {
            return drop.indexOf(r) === -1;
        });
    }
}

// The gadget called. `info` is how it describes itself; all of it optional.
function contact(info, address) {
    info = info || {};
    lastContact = Date.now();
    var next = {
        name: text(info.name) || (partner && partner.name) || "",
        version: text(info.version, 40) || (partner && partner.version) || "",
        file: info.file !== undefined ? text(info.file, 400) : (partner && partner.file) || "",
        address: text(address, 80),
    };
    var changed = !wasConnected || JSON.stringify(next) !== JSON.stringify(partner);
    partner = next;
    wasConnected = true;
    watch();
    if (changed) {
        notify();
    }
}

function hand(request) {
    request.state = "taken";
    request.taken_at = Date.now();
    notify();
    return { id: request.id, action: request.action, params: request.params };
}

/*
 * The gadget asks for work. Calls back once: with a request, or with null if
 * there was none within `waitMs` (0 answers at once). A request is handed out
 * one time only, so a change to a cut is never made twice.
 * Returns a function that drops the call if the gadget hangs up first.
 */
function takeWork(info, address, waitMs, callback) {
    contact(info, address);
    var next = requests.filter(function (r) {
        return r.state === "pending";
    })[0];
    if (next) {
        callback(hand(next));
        return function () {};
    }
    waitMs = Math.min(Math.max(Number(waitMs) || 0, 0), MAX_WAIT);
    if (!waitMs) {
        callback(null);
        return function () {};
    }
    var waiter = { callback: callback };
    function leave() {
        var at = waiters.indexOf(waiter);
        if (at === -1) {
            return false;
        }
        waiters.splice(at, 1);
        clearTimeout(waiter.timeout);
        lastContact = Date.now();
        return true;
    }
    waiter.timeout = setTimeout(function () {
        if (leave()) {
            callback(null);
        }
    }, waitMs);
    waiters.push(waiter);
    waiter.leave = leave;
    return leave;
}

/*
 * The dashboard asks the CAM program to do something.
 * body: {action: "recut_deeper", ...whatever that action needs}
 * Returns the stored request; throws an Error the user can be shown.
 */
function request(body) {
    body = body || {};
    var action = text(body.action, 60);
    if (!action) {
        throw new Error("The request does not say what to do.");
    }
    if (!isConnected()) {
        throw new Error("The CAM program is not connected.");
    }
    if (requests.filter(isOpen).length >= MAX_OPEN) {
        throw new Error("Too many requests are already waiting on the CAM program.");
    }
    var params = {};
    Object.keys(body).forEach(function (key) {
        if (key !== "action" && key !== "id") {
            params[key] = body[key];
        }
    });
    if (JSON.stringify(params).length > MAX_REQUEST_BYTES) {
        throw new Error("The request is too large.");
    }
    counter += 1;
    var entry = {
        id: "r" + Date.now().toString(36) + "-" + counter,
        action: action,
        params: params,
        state: "pending",
        at: Date.now(),
    };
    requests.push(entry);
    trim();
    watch();
    var waiter = waiters[0];
    if (waiter && waiter.leave()) {
        waiter.callback(hand(entry));
    } else {
        notify();
    }
    return entry;
}

// The dashboard stops waiting. A request already collected cannot be called
// back, so its answer is still recorded if one comes.
function cancel(id) {
    var entry = find(id);
    if (!entry || !isOpen(entry)) {
        throw new Error("That request is not waiting any more.");
    }
    var collected = entry.state === "taken";
    entry.state = "cancelled";
    entry.done_at = Date.now();
    entry.message = collected
        ? "Stopped waiting. The CAM program had already collected this request and may still carry it out."
        : "Cancelled before the CAM program collected it.";
    watch();
    notify();
    return entry;
}

function find(id) {
    return requests.filter(function (r) {
        return r.id === id;
    })[0];
}

/*
 * The gadget answers a request.
 * body: {id, ok: true|false, message, ...anything else worth keeping}
 * An answer to a request that was given up on is still recorded (as late):
 * the work may have been done.
 */
function reply(body, address) {
    body = body || {};
    contact(null, address);
    var entry = find(text(body.id, 80));
    if (!entry) {
        throw new Error("There is no request with that id.");
    }
    if (entry.state === "done" || entry.state === "failed") {
        throw new Error("That request has already been answered.");
    }
    var detail = {};
    Object.keys(body).forEach(function (key) {
        if (key !== "id" && key !== "ok" && key !== "message") {
            detail[key] = body[key];
        }
    });
    if (JSON.stringify(detail).length > MAX_REQUEST_BYTES) {
        detail = {};
    }
    entry.late = !isOpen(entry);
    entry.state = body.ok === true || body.ok === "true" ? "done" : "failed";
    entry.done_at = Date.now();
    entry.message = text(body.message, 500);
    entry.detail = detail;
    trim();
    watch();
    notify();
    return entry;
}

// The gadget describes the job it has just sent to the tool:
// {name, sheet, units, job_id, toolpaths: [{id, name, tool, depth}, ...]}
function setSent(body, address) {
    contact(null, address);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("The description of the job sent is missing.");
    }
    if (JSON.stringify(body).length > MAX_SENT_BYTES) {
        throw new Error("The description of the job sent is too large.");
    }
    sent = JSON.parse(JSON.stringify(body));
    sent.at = Date.now();
    notify();
    return sent;
}

// The gadget is closing.
function bye() {
    lastContact = 0;
    waiters.slice().forEach(function (waiter) {
        if (waiter.leave()) {
            waiter.callback(null);
        }
    });
    lastContact = 0;
    tick();
}

// Everything the dashboard shows. Requests newest first.
function status() {
    return {
        connected: isConnected(),
        partner: partner,
        last_contact: lastContact || null,
        sent: sent,
        requests: requests.slice().reverse(),
    };
}

// Called whenever status() would answer differently.
function onChange(fn) {
    notify = fn || function () {};
}

// For tests.
function reset() {
    waiters.forEach(function (waiter) {
        clearTimeout(waiter.timeout);
    });
    partner = null;
    lastContact = 0;
    wasConnected = false;
    sent = null;
    requests = [];
    waiters = [];
    counter = 0;
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    notify = function () {};
}

exports.takeWork = takeWork;
exports.request = request;
exports.cancel = cancel;
exports.reply = reply;
exports.setSent = setSent;
exports.bye = bye;
exports.status = status;
exports.isConnected = isConnected;
exports.onChange = onChange;
exports.reset = reset;
exports.CONNECTED_FOR = CONNECTED_FOR;
exports.PICKUP_LIMIT = PICKUP_LIMIT;
exports.REPLY_LIMIT = REPLY_LIMIT;
exports.MAX_WAIT = MAX_WAIT;
exports.MAX_OPEN = MAX_OPEN;
