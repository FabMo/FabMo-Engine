// Vectric Link: a FabMo dashboard app.
//
// It shows what the machine's CAM link knows (doc/cam_link.md): whether the
// ShopBot FabMo gadget inside Vectric is connected, the last job it sent, and
// the requests made of it. Everything shown comes from GET /cam/status, which
// is read again whenever the machine says the "cam" topic changed. The app
// keeps no state of its own, so two browsers show the same thing.

var fabmo = new FabMoDashboard();
var state = { connected: false, partner: null, sent: null, requests: [] };
var shownSent = '';
var localError = '';

function $(id) { return document.getElementById(id); }

function api(method, url, body) {
  var options = { method: method, cache: 'no-store' };
  if (body) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  return fetch(url, options)
    .then(function (r) { return r.json(); })
    .then(function (answer) {
      if (!answer || answer.status !== 'success') {
        throw new Error((answer && answer.message) || 'The machine refused that.');
      }
      return answer.data;
    });
}

function isOpen(request) {
  return request.state === 'pending' || request.state === 'taken';
}

function waitingOn() {
  return state.requests.filter(isOpen)[0] || null;
}

function showLink() {
  // While the gadget works on a request it cannot call in, so the machine may count
  // it as gone. A request it has collected and not answered means it is there, busy.
  var waiting = waitingOn();
  var working = waiting !== null && waiting.state === 'taken';
  var on = state.connected || working;
  $('link').textContent = working ? 'Vectric is working' : on ? 'Vectric is connected' : 'Vectric is not connected';
  $('link').className = 'link ' + (on ? 'on' : 'off');
  $('link-hint').hidden = on;
  $('file').textContent = on && state.partner && state.partner.file ? state.partner.file : '';
  var busy = waiting !== null;
  var buttons = document.querySelectorAll('#toolpaths button');
  for (var i = 0; i < buttons.length; i++) buttons[i].disabled = !on || busy;
}

function showSent() {
  var sent = state.sent;
  var key = JSON.stringify(sent || null);
  if (key === shownSent) return;
  shownSent = key;
  var body = $('toolpaths');
  body.innerHTML = '';
  if (!sent || !sent.toolpaths || !sent.toolpaths.length) {
    $('table').hidden = true;
    $('job').textContent = 'Nothing has been sent from Vectric yet.';
    return;
  }
  var units = sent.units === 'mm' ? 'mm' : 'in';
  $('job').textContent = (sent.name || '') + (sent.sheet ? ', sheet "' + sent.sheet + '"' : '');
  sent.toolpaths.forEach(function (toolpath) {
    var row = document.createElement('tr');
    function cell(text) {
      var td = document.createElement('td');
      td.textContent = text;
      row.appendChild(td);
      return td;
    }
    cell(toolpath.name);
    cell(toolpath.tool || '');
    var known = typeof toolpath.depth === 'number';
    cell(known ? toolpath.depth.toFixed(units === 'mm' ? 2 : 3) + ' ' + units : 'not given');
    var amount = document.createElement('input');
    amount.type = 'number';
    amount.min = '0';
    amount.step = units === 'mm' ? '0.1' : '0.005';
    amount.value = units === 'mm' ? '0.5' : '0.02';
    cell('').appendChild(amount);
    var button = document.createElement('button');
    button.textContent = 'Recut deeper';
    button.addEventListener('click', function () { ask(toolpath, parseFloat(amount.value), units); });
    cell('').appendChild(button);
    // Without the present depth there is nothing to check a deeper cut against.
    if (!known) {
      amount.disabled = true;
      button.hidden = true;
    }
    body.appendChild(row);
  });
  $('table').hidden = false;
}

function describe(request) {
  var name = request.params && request.params.name ? '"' + request.params.name + '": ' : '';
  var fallback = request.state === 'done' ? 'Done.' : 'It could not be done.';
  return name + (request.message || fallback) + (request.late ? ' (answered late)' : '');
}

function showRequests() {
  var waiting = waitingOn();
  var status = $('status');
  $('stop-waiting').hidden = !waiting;
  if (waiting) {
    var p = waiting.params || {};
    status.textContent = (waiting.state === 'taken' ? 'Vectric is recutting "' : 'Asking Vectric to recut "') +
      (p.name || '') + '" ' + p.deeper_by + ' ' + p.units + ' deeper…';
    status.parentNode.className = 'status';
  } else {
    status.textContent = localError;
    status.parentNode.className = 'status' + (localError ? ' error' : '');
  }
  var finished = state.requests.filter(function (r) { return !isOpen(r); });
  var log = $('log');
  log.innerHTML = '';
  if (!finished.length) {
    var none = document.createElement('li');
    none.className = 'hint';
    none.textContent = 'No requests yet.';
    log.appendChild(none);
  }
  finished.forEach(function (request) {
    var li = document.createElement('li');
    li.textContent = describe(request);
    if (request.state !== 'done') li.className = 'error';
    log.appendChild(li);
  });
}

function show() {
  showSent();
  showRequests();
  showLink();
}

function refresh() {
  return api('GET', '/cam/status').then(function (data) {
    state = data;
    show();
  }).catch(function () {
    localError = 'This app could not reach the machine.';
    show();
  });
}

function ask(toolpath, amount, units) {
  var limit = units === 'mm' ? 6 : 0.25;
  if (!(amount > 0) || amount > limit) {
    localError = 'Give an amount between 0 and ' + limit + ' ' + units + '.';
    show();
    return;
  }
  localError = '';
  api('POST', '/cam/request', {
    action: 'recut_deeper',
    toolpath_id: toolpath.id,
    name: toolpath.name,
    deeper_by: amount,
    units: units
  }).then(refresh, function (err) {
    localError = err.message;
    show();
  });
}

$('stop-waiting').addEventListener('click', function () {
  var waiting = waitingOn();
  if (!waiting) return;
  api('POST', '/cam/request/' + encodeURIComponent(waiting.id) + '/cancel').then(refresh, refresh);
});

fabmo.on('change', function (topic) {
  if (topic === 'cam') refresh();
});
// A browser tab that was asleep may have missed a change.
document.addEventListener('visibilitychange', function () {
  if (!document.hidden) refresh();
});

refresh();
