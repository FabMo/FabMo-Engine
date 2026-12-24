require('./jquery.dragster.js');
require('jquery');
var Foundation = require('../../../static/js/libs/foundation.min.js');
var moment = require('../../../static/js/libs/moment.js');
var Sortable = require('./Sortable.js');
var RestartExtract = require('../../../static/js/libs/restart_extract.js');
var extractSBPSelection = RestartExtract.extractSBPSelection;
var extractGCodeSelection = RestartExtract.extractGCodeSelection;
var Fabmo = require('../../../static/js/libs/fabmo.js');
require('./i18n.js');   // installs window.t / window.i18nReady / window.i18nApply
var fabmo = new Fabmo;
// ... there remains lots of old "tour" stuff here, needs to be carefully cleaned
// eg > var cameFromTour = false;

// Current position in the history browser
var historyStart = 0;
var historyCount = 10;
var historyTotal = 0;
// Timer for the running job indicator
var blinkTimer = null;

// The currently running Job ID
var currentJobId = -1;
var currentStatus = {};  // there is a funny conflict with window.status so we use currentStatus ("status" is then ok as parameter)

$('body').bind('focusin focus', function(e){
    e.preventDefault();
})

// Listen for the custom event from usb-browser.js for shifting to computer selection
window.top.document.addEventListener("usbFileSelection", function (event) {
  jQuery("#file").trigger("click");
});

// Pendant file-browser bridge. Engine emits pendant_file_select when the
// user scrolls or selects a USB file via the pendant wheel; we surface a
// small status line so the user knows what's highlighted even without the
// submit dialog open. On submission, refresh the queue so the new job
// shows up immediately. Highlight inside the USB browser dialog is left
// for a follow-up that can be visually verified.
fabmo.on('pendant_file_select', function(state) {
  if (!state) return;
  if (state.reason === 'submitted' && state.job) {
    fabmo.notify('success', window.t('job_manager.notify.pendant_submitted') + state.job.name);
    updateQueue(false);
  } else if (state.reason === 'submit-failed') {
    fabmo.notify('error', window.t('job_manager.notify.pendant_submit_failed') + (state.error || window.t('job_manager.notify.unknown')));
  } else if (state.file) {
    // scroll or refresh with a current selection
    var label = state.file.name + ' (' + (state.index + 1) + '/' + state.total + ')';
    $('#pendant-file-indicator').remove();
    $('body').append(
      '<div id="pendant-file-indicator" style="position:fixed;bottom:8px;right:8px;padding:6px 10px;background:rgba(0,0,0,0.7);color:#fff;border-radius:4px;font-size:12px;z-index:9999;">' + window.t('job_manager.notify.pendant_prefix') +
      $('<div>').text(label).html() + '</div>'
    );
    clearTimeout(window._pendantIndicatorTimer);
    window._pendantIndicatorTimer = setTimeout(function() {
      $('#pendant-file-indicator').fadeOut(400, function() { $(this).remove(); });
    }, 3000);
  }
});

function fileUploadProgress(progress) {
  var pg = (progress * 100).toFixed(0) + '%';
  $('.progressbar .bar-fill').width(pg);
  if (progress === 1) {
    setTimeout(function() {
      $('.progressbar').addClass('hide');
      $('.progressbar .bar-fill').width(0);
    }, 200);
  }
}

function setupDropTarget() {
  $('#tabpending').dragster({
    enter: function(devt, evt) {
      $('#tabpending').addClass('hover');
      return false;
    },

    leave: function(devt, evt) {
      $('#tabpending').removeClass('hover');
      return false;
    },
    drop: function(devt, evt) {
      evt.preventDefault();
      try {
        file = evt.originalEvent.dataTransfer.files;
        if (file.length > 0) {
          var file_size = file[0].size;
          $('.progressbar').removeClass('hide');
          fabmo.on('upload_progress', function(progress) {
            fileUploadProgress(progress.value);
          });
          fabmo.submitJob(file, {
            compressed: file.size > 2000000 ? true : false
          }, function(err, data) {
            if (err) {
              console.log(err);
              fabmo.notify('error', err);
              return
            } else {
              updateQueue()
            }
          });
        }
      } catch (e) {
      } finally {
        $('#tabpending').removeClass('hover');
        return false;
      }
    }
  });
}


/*
 * -----------
 *   QUEUE / JOBS
 * -----------
 */

// Queue, recent and history cards are built with direct t() strings
// (tooltips, menus, the recent-card "last run" line) and nothing repaints
// them on an idle machine, so a render that beats the /i18n/dict fetch
// bakes raw keys in for the session (same class as 4f244f37). Gate the
// three render entry points; the promise is already resolved on every
// call after startup, so post-load behavior is unchanged.
function initialLoad() {
  (window.i18nReady || Promise.resolve()).then(_initialLoadNow);
}

function _initialLoadNow() {
  fabmo.getQueueAndHistory({start: historyStart, count: historyCount}, function(err, data) {
    if (err) { return; }
    // Update queue display from combined result
    var jobs = { pending: data.pending, running: data.running };
    numberJobs = jobs.pending.length;
    jobs.pending.sort(function(a, b) { return (a.order || 0) - (b.order || 0); });
    if (jobs.running.length) {
      var current = jobs.running[0];
      jobs.pending.unshift(current);
      addQueueEntries(jobs.pending);
      runningJob(current);
    } else {
      runningJob(null);
      addQueueEntries(jobs.pending);
    }
    // Update history display from combined result
    historyTotal = data.history.total_count;
    $('#history_page_next').toggle(historyTotal > (historyStart + historyCount));
    $('#history_page_prev').toggle(historyStart > 0);
    clearHistory();
    addHistoryEntries(data.history.data);
  });
}

function updateQueue(callback) {
  (window.i18nReady || Promise.resolve()).then(function () {
    _updateQueueNow(callback);
  });
}

function _updateQueueNow(callback) {
  callback = callback || function() {};
  // Update the queue display.
  fabmo.getJobsInQueue(function(err, jobs) {
    numberJobs = jobs.pending.length;
    var jobElements = document.getElementById("queue_table").childElementCount;
    if (err) {
      return callback(err);
    }

    // if (jobs.pending.length === jobElements && jobs.pending.length != 0 && jobs.running.length === 0) {
    //   return
    // } else {
      jobs.pending.sort(function(a, b) {
        return a.order - b.order;
      });
      if (jobs.running.length) {
        var current = jobs.running[0];
        jobs.pending.unshift(current);
        addQueueEntries(jobs.pending);
        runningJob(current);
      } else {
        runningJob(null);
        addQueueEntries(jobs.pending);
      }
    // }
    callback();
  });

}

function clearQueue() {
  var elements = document.getElementsByClassName('job_item');
  while (elements.length > 0) {
    elements[0].parentNode.removeChild(elements[0]);
  }
  updateOrder();
}

function clearRecent() {
  var elements = document.getElementsByClassName('recent_item');
  while (elements.length > 0) {
    elements[0].parentNode.removeChild(elements[0]);
  }
}

function createQueueMenu(id) {
  var menu = "<div data-jobid='JOBID' class='ellipses' title='" + window.t('job_manager.actions.more_actions') + "'><span>...</span></div><div class='commentBox'></div><div class='dropDown'><ul class='jobActions'><li><a class='previewJob' data-jobid='JOBID'>" + window.t('job_manager.actions.preview_job') + "</a></li><li><a class='editJob' data-jobid='JOBID'>" + window.t('job_manager.actions.edit_job') + "</a></li><li><a class='downloadJob' data-jobid='JOBID'>" + window.t('job_manager.actions.download_job') + "</a></li><li><a class='deleteJob' data-jobid='JOBID'>" + window.t('job_manager.actions.delete_job') + "</a></li></ul></div>";
  return menu.replace(/JOBID/g, id);
}

function createRecentMenu(id) {
  var menu = "<div  class='ellipses' title='" + window.t('job_manager.actions.run_again') + "'><i data-jobid='JOBID'class='fa fa-arrow-circle-up add resubmitJob' aria-hidden='true'></i></div>";
  return menu.replace(/JOBID/g, id);
}

function makeActions() {
  var actions = '<div> <div class="small-2 medium-4 columns play-button" style="text-align:right;"> <div class="radial_progress"> <div class="percent_circle"> <div class="mask full"><div class="fill"></div></div><div class="mask half"><div class="fill"></div><div class="fill fix"> </div> </div> <div class="shadow"> </div> </div> <div class="inset"> <div id="run-next" class="play"><i class="fa fa-play" title="' + window.t('job_manager.actions.start_resume') + '"></i></div> </div></div></div><div class="small-8 medium-12 icon-row" sortable="false"><div class="medium-1 small-2 columns"><a class="preview" title="' + window.t('job_manager.actions.preview_job') + '"><img  class="svg" src="css/images/visible9.svg"></a></div><div class="medium-1 small-2 columns"><a class="repeat-button" title="' + window.t('job_manager.actions.repeat_job') + '"><i class="fa fa-repeat"></i><span class="repeat-count-badge"></span></a></div><div class="medium-1 small-2 columns"><a class="ghost-button" title="' + window.t('job_manager.actions.ghost_run') + '"><img class="svg" src="css/images/clipboard-check.svg"></a></div><div class="medium-1 small-2 columns"><a class="edit" title="' + window.t('job_manager.actions.edit_job') + '"><img class="svg" src="images/edit_icon.png"></a></div><div class="medium-1 small-2 columns"><a class="download" title="' + window.t('job_manager.actions.download_job') + '"><img  class="svg" src="css/images/download151.svg"></a></div><div class="medium-1 small-2 columns"><a class="cancel" title="' + window.t('job_manager.actions.cancel_job') + '"><img  class="svg" src="css/images/recycling10.svg"></a></div><div class="sm-1 columns"></div></div><div class="row"></div><div class="job-lights-container"><div class="job-status-light one off"><div class="job-status-indicator"></div></div><div class="job-status-light two off"><div class="job-status-indicator"></div></div><div class="job-status-light three off"><div class="job-status-indicator"></div></div></div>'
  return actions;
}

// Returns an img string DOM element for holding the job preview thumbnail.
// function createPreviewThumbnail(job, width, height) {
//   var img = document.createElement("img");
//   img.style.marginRight = "4px";
//   img.width = width;
//   img.height = height;
//   img.alt = "[No possible preview]";
//   img.src = "/job/" + job._id + "/thumbnail";
//   return img.outerHTML;
// }

function search(nameKey, arr) {
  for (var i = 0; i < arr.length; i++) {
    if (arr[i]._id.toString() === nameKey) {
      return true;
    }
  }
}

function addQueueEntries(jobs) {
  var elements = document.getElementsByClassName('job_item'); //All current jobs in DOM
  var table = document.getElementById('queue_table');
  var recent = [];


  for (var j = 0; j < elements.length; j++) { /// If a job is in the DOM and is not pending remove it
    var found = search(elements[j].id, jobs);
    if (found) {

    } else {
      $('#' + elements[j].id).remove();
    }
  }


  if (jobs.length) {
    $('.no-jobs').css('left', '-2000px'); /// Remove no jobs menu
    nextJob();
    /// add logic to check if these exist in right order
    clearQueue();
    for (var i = 0; i < jobs.length; i++) {
      // if ($('#' + jobs[i]._id).length < 1) { // If a job already has a card do nothing else make a card for job
        var listItem = document.createElement("div");
        listItem.setAttribute("id", jobs[i]._id);
        listItem.setAttribute("class", "job_item");
        listItem.setAttribute("data-id", jobs[i]._id);
        table.appendChild(listItem);
        var id = document.getElementById(jobs[i]._id);
        // id.innerHTML = '<div id="menu"></div><div class="job_name">' + jobs[i].name + '</div><div class="description">' + jobs[i].description + '</div><div class="created-date">'+ moment(jobs[i].created_at).fromNow(); +'</div>';
        id.innerHTML = '<div id="menu"></div><div class="job_name">' + jobs[i].name + '</div><div class="description">' + jobs[i].description + '</div>';
        var menu = id.firstChild;
        menu.innerHTML = createQueueMenu(jobs[i]._id);
      // }
    };
    queueJobsById = {};
    for (var q = 0; q < jobs.length; q++) {
      queueJobsById[jobs[q]._id] = jobs[q];
    }
    setFirstCard(jobs[0]); //Add play button and css style for first card
    isTestJob = jobs[0];
    bindMenuEvents();
  } else {
    clearQueue();
    $('.no-jobs').css('left', '0px');
    fabmo.getJobHistory({
      start: 0,
      count: 20
    }, function(err, jobs) {
      var arr = jobs.data;
      var i = 0;
      for (var a = 0; a < arr.length; a++) {
        if (i === 4) {
          break;
        } else {
          var result = recent.filter(function(e) {
            return e.file_id == arr[a].file_id;
          });
          if (result.length === 0) {
            recent.push(arr[a]);
            i++;
          }
        }
      }
      var recentJobs = document.getElementById('recent');
      clearRecent();
      for (var i = 0; i < recent.length; i++) {
        var recentItem = document.createElement("div");
        recentItem.setAttribute("id", recent[i]._id);
        recentItem.setAttribute("class", "recent_item");
        recentItem.setAttribute("data-id", recent[i]._id);
        recentJobs.appendChild(recentItem);
        var id = document.getElementById(recent[i]._id);
        // For incomplete jobs, surface an "Aborted at line N" note and a
        // one-click Resume pill side-by-side on a single line directly
        // under the Last Run text. Inline keeps narrow cards from pushing
        // the button off the bottom.
        var abortedBlock = '';
        if (jobIsResumable(recent[i])) {
          abortedBlock =
            '<div class="aborted-wrap" style="position:absolute; top:30px; right:10px; ' +
            'display:flex; align-items:center; gap:8px;">' +
              '<span class="aborted-note" style="font-size:12px; color:#a23a2a;">' +
                'Aborted at line ' + recent[i].final_line +
              '</span>' +
              '<a class="restartFromLine inline-resume-card" ' +
                'data-jobid="' + recent[i]._id + '" ' +
                'title="Resume from line ' + recent[i].final_line + ' of ' + recent[i].nb_lines + '" ' +
                'style="display:inline-block; padding:2px 8px; ' +
                'background:#2ca64a; color:#fff; border-radius:4px; ' +
                'font-size:12px; font-weight:bold; cursor:pointer; white-space:nowrap;">' +
                '<i class="fa fa-play" style="font-size:10px;"></i>&nbsp;Resume' +
              '</a>' +
            '</div>';
        }
        id.innerHTML = '<div id="menu"></div><div id="name">' + recent[i].name +
                       '</div><div class="description">' + recent[i].description +
                       '</div><div class="created-date">' + window.t('job_manager.history.last_run') +
                       moment(recent[i].created_at).fromNow() + '</div>' +
                       abortedBlock;
        var menu = id.firstChild;


        menu.innerHTML = createRecentMenu(recent[i]._id);

      };
      bindMenuEvents();

      if (err) {
        return callback(err);
      }
    });
  }

}

// Jobs as last rendered into the queue, by id — lets setFirstCard() rebuild
// the action row with the job's real state when called without a job.
var queueJobsById = {};

function setFirstCard(job) {
  var firstId = $('.job_item').first().attr('id');
  if (!firstId) { return; }
  // The drag-end path calls this bare. Without the job, the repeat button
  // was redrawn as "off" with no count until the next queue refresh.
  if (!job) { job = queueJobsById[firstId]; }
  var el = document.getElementById(firstId);
  var cardActions = document.createElement("div");
  hideDropDown();  ////## trying here to prevent clickability issue after choosing from 'recent'; update to #48395
  cardActions.setAttribute("id", "actions");
  el.appendChild(cardActions);
  var actions = document.getElementById("actions");
  actions.innerHTML = makeActions();
  $('.cancel').data('id', firstId);
  $('.preview').data('id', firstId);
  $('.download').data('id', firstId);
  $('.edit').data('id', firstId);
  $('.repeat-button').data('id', firstId);
  $('.ghost-button').data('id', firstId);
  $('.ghost-button').data('bounds', (job && job.bounds) || null);
  // Bounds are scanned in the background after a job is queued. If the ghost
  // dialog is already open on this job, fill them in as they arrive.
  if (typeof refreshGhostDialog === 'function') { refreshGhostDialog(firstId, job); }

  renderPlanningNote(el, job);

  // Reflect persisted repeat state on the toggle button. Stash the count on
  // the button so the modal can pre-fill it. Badge shows remaining count when
  // finite; hidden when null (indefinite) or repeat off.
  var repeatOn = !!(job && job.repeat);
  var repeatCount =
    job && (job.repeatCount === 0 || job.repeatCount)
      ? parseInt(job.repeatCount, 10)
      : null;
  $('.repeat-button')
    .toggleClass('on', repeatOn)
    .data('repeat-count', repeatCount);
  var $badge = $('.repeat-button .repeat-count-badge');
  if (repeatOn && repeatCount !== null && isFinite(repeatCount)) {
    $badge.text(repeatCount).addClass('visible');
  } else {
    $badge.text('').removeClass('visible');
  }

  // Ghost mode requires the OpenSBP runtime (transforms aren't applied to
  // gcode); hide the slot for non-.sbp jobs and while a job is running.
  // Hide the surrounding column so we don't leave a gap in the icon row.
  var isSbp = job && /\.sbp$/i.test(job.name || '');
  var isRunning = job && job.state === 'running';
  var $ghostSlot = $('.ghost-button').closest('.columns');
  if (isSbp && !isRunning) {
    $ghostSlot.show();
  } else {
    $ghostSlot.hide();
  }

  // Pre-flight soft-limit warning. analyzeJobBounds runs server-side after
  // submit and saves `bounds` (work-coord extents) on the job; we evaluate
  // violations live here against the current envelope + g55 so the badge
  // stays correct after the user re-zeroes (VA/ZT/Z* — see location.js,
  // which fires `change`/`offsets` to retrigger this render path).
  var check = evaluateSoftLimits(job && job.bounds, configData);
  var keepout = evaluateKeepout(job && job.bounds, configData, currentStatus);
  if ((check && check.exceeds) || (keepout && keepout.enters)) {
    var $play = $('.play-button').first();
    $play.addClass('exceeds-limits');
    var msgs = [];
    if (check && check.exceeds) {
      msgs.push(window.t('job_manager.notify.exceeds_soft_limits') + check.violations
        .map(function (v) {
          if (v.direction === 'span') {
            return v.axis.toUpperCase() + ' range of file exceeds machine travel by ' + v.overage.toFixed(2);
          }
          return v.axis.toUpperCase() + ' ' + v.direction + ' by ' + v.overage.toFixed(2);
        })
        .join(', '));
    }
    if (keepout && keepout.enters) {
      var nCuts = (keepout.cuts || []).length;
      var nRapids = (keepout.rapids || []).length;
      if (nCuts) {
        msgs.push('Cutting moves ' + (keepout.approximate ? 'may enter' : 'enter') + ' ' +
          nCuts + ' keep-out zone' + (nCuts === 1 ? '' : 's'));
      }
      if (nRapids) {
        msgs.push('A jog crosses ' + nRapids + ' keep-out zone' + (nRapids === 1 ? '' : 's') +
          ' and could not be rerouted');
      }
      if (!nCuts && !nRapids) {
        msgs.push('Toolpath ' + (keepout.approximate ? 'may enter' : 'enters') + ' ' +
          keepout.zones.length + ' keep-out zone' + (keepout.zones.length === 1 ? '' : 's'));
      }
    }
    // Real DOM badge (instead of ::after) so it can carry its own tooltip —
    // the play icon's own `title` would otherwise shadow a title set on the
    // play button.
    var $badge = $('<span class="exceeds-limits-badge">!<span class="exceeds-limits-tooltip"></span></span>');
    $badge.find('.exceeds-limits-tooltip').text(msgs.join('. '));
    $play.append($badge);
  }
}

// Planning report (runtime/planner_model.js): the engine works out, when a
// job is submitted, how fast G2 will really run the file at the current jerk
// and jt settings. On a file of many short moves that can be far below the
// feed in the file. This only tells the operator; nothing is changed.
// Shown only when the planner, not the feed, is what sets the pace.
var PLANNING_NOTE_RATIO = 1.25; // cutting time at least this much over the ideal

function planningDuration(seconds) {
  seconds = Math.max(0, Math.round(seconds));
  if (seconds < 90) { return window.t('job_manager.planning.seconds', { s: seconds }); }
  var minutes = Math.round(seconds / 60);
  if (minutes < 60) { return window.t('job_manager.planning.minutes', { m: minutes }); }
  return window.t('job_manager.planning.hours_minutes', { h: Math.floor(minutes / 60), m: minutes % 60 });
}

function renderPlanningNote(card, job) {
  $(card).find('.planning-note').remove();
  var p = job && job.planning;
  if (!p || !p.supported || !p.as_written || job.state === 'running') { return; }
  var w = p.as_written;
  if (!(w.cut_time_s > w.ideal_cut_time_s * PLANNING_NOTE_RATIO)) { return; }
  var unit = p.units === 'mm' ? 'mm/s' : 'in/s';
  var note = document.createElement('div');
  note.className = 'planning-note';

  var line = document.createElement('div');
  line.textContent = window.t('job_manager.planning.speed', {
    mean: w.mean_speed.toFixed(2), feed: w.feed.toFixed(2), unit: unit, time: planningDuration(w.time_s)
  });
  note.appendChild(line);

  if (p.suggestion) {
    var sug = document.createElement('div');
    sug.textContent = window.t('job_manager.planning.suggestion', {
      feed: p.suggestion.feed.toFixed(2), unit: unit, extra: planningDuration(Math.max(0, p.suggestion.extra_time_s))
    });
    note.appendChild(sug);
  }

  var s = p.settings || {};
  var detail = document.createElement('div');
  detail.className = 'planning-note-detail';
  var text = window.t('job_manager.planning.settings', { jerk_xy: s.jerk_xy, jerk_z: s.jerk_z, jt: s.jt });
  var whatIf = p.what_if && p.what_if[0];
  if (whatIf && whatIf.change === 'jerk_x2') {
    text += ' ' + window.t('job_manager.planning.jerk_x2', { time: planningDuration(whatIf.time_s) });
  }
  if (p.partial) { text += ' ' + window.t('job_manager.planning.partial'); }
  detail.textContent = text;
  note.appendChild(detail);

  var after = $(card).find('.description').first();
  if (after.length) { after.after(note); } else { card.appendChild(note); }
}

// Mirror of runtime/bounds.js:zCeilingActive: a Z limit input is defined and
// the homing macros have set table-base Z from it since the engine started.
function zCeilingActive(cfg) {
  var tv = cfg.opensbp && cfg.opensbp.tempVariables;
  if (!tv || String(tv.ZTABLEBASESET).toLowerCase() !== 'true') return false;
  for (var key in cfg.machine) {
    var role = String(cfg.machine[key]).toLowerCase();
    if (/^di\d+type$/.test(key) && (role === 'z_limit' || role === 'xyz_limit')) return true;
  }
  return false;
}

// Mirror of runtime/bounds.js:checkAgainstEnvelope. X/Y use envelope min/max;
// Z only against its ceiling (table-base Z 0), and only when an input is
// defined as the Z limit switch and table-base Z has been set from it.
// Returns { exceeds, violations } or null if inputs are missing.
function evaluateSoftLimits(jobBounds, cfg) {
  if (!jobBounds || !cfg || !cfg.machine || !cfg.driver) return null;
  // "Enforce Software Limits" unchecked → the user has opted out of envelope
  // enforcement, so don't badge jobs against it (matches the server-side
  // skip in routes/direct.js checkBounds).
  if (!cfg.machine.softlimits_on) return null;
  var envelope = cfg.machine.envelope;
  if (!envelope) return null;
  var driver = cfg.driver;
  var g55 = {
    x: typeof driver.g55x === 'number' ? driver.g55x : 0,
    y: typeof driver.g55y === 'number' ? driver.g55y : 0,
    z: typeof driver.g55z === 'number' ? driver.g55z : 0
  };
  var violations = [];
  ['x', 'y'].forEach(function (a) {
    var bMin = jobBounds.min && jobBounds.min[a];
    var bMax = jobBounds.max && jobBounds.max[a];
    if (typeof bMin !== 'number' || typeof bMax !== 'number') return;
    var off = g55[a];
    var envMin = envelope[a + 'min'];
    var envMax = envelope[a + 'max'];
    if (typeof envMax === 'number' && bMax + off > envMax) {
      violations.push({ axis: a, direction: 'max', overage: bMax + off - envMax });
    }
    if (typeof envMin === 'number' && bMin + off < envMin) {
      violations.push({ axis: a, direction: 'min', overage: envMin - (bMin + off) });
    }
  });
  // Z ceiling — mirror of runtime/bounds.js zCeilingActive. No Z min check.
  var bMaxZ = jobBounds.max && jobBounds.max.z;
  if (typeof bMaxZ === 'number' && zCeilingActive(cfg) && bMaxZ + g55.z > 0.0005) {
    violations.push({ axis: 'z', direction: 'max', overage: bMaxZ + g55.z });
  }
  return { exceeds: violations.length > 0, violations: violations };
}

// Mirror of runtime/bounds.js:checkAgainstZones — tests the job's stored
// toolpath polyline (work coords) against machine.keepout.zones (machine
// coords, drawn in the camera app) with the live g55 offset, so the badge
// stays correct after re-zeroing. Jobs with no stored path (scanned before
// path storage existed) fall back to a bounding-box overlap (approximate).
function evaluateKeepout(jobBounds, cfg, status) {
  if (!jobBounds || !cfg || !cfg.machine || !cfg.driver) return null;
  var zones = (cfg.machine.keepout && cfg.machine.keepout.zones) || [];
  if (!zones.length) return null;
  var g55 = {
    x: typeof cfg.driver.g55x === 'number' ? cfg.driver.g55x : 0,
    y: typeof cfg.driver.g55y === 'number' ? cfg.driver.g55y : 0,
    z: typeof cfg.driver.g55z === 'number' ? cfg.driver.g55z : 0
  };

  function pointInPoly(x, y, pts) {
    var inside = false;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      if ((pts[i][1] > y) !== (pts[j][1] > y) &&
          x < ((pts[j][0] - pts[i][0]) * (y - pts[i][1])) / (pts[j][1] - pts[i][1]) + pts[i][0]) {
        inside = !inside;
      }
    }
    return inside;
  }
  function segsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
    function ccw(px, py, qx, qy, rx, ry) { return (qx - px) * (ry - py) - (qy - py) * (rx - px); }
    function onSeg(px, py, qx, qy, rx, ry) {
      return Math.min(px, qx) <= rx && rx <= Math.max(px, qx) &&
             Math.min(py, qy) <= ry && ry <= Math.max(py, qy);
    }
    var d1 = ccw(cx, cy, dx, dy, ax, ay), d2 = ccw(cx, cy, dx, dy, bx, by);
    var d3 = ccw(ax, ay, bx, by, cx, cy), d4 = ccw(ax, ay, bx, by, dx, dy);
    if (((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0))) return true;
    // Collinear touching counts, symmetrically in both travel directions
    if (d1 === 0 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
    if (d2 === 0 && onSeg(cx, cy, dx, dy, bx, by)) return true;
    if (d3 === 0 && onSeg(ax, ay, bx, by, cx, cy)) return true;
    if (d4 === 0 && onSeg(ax, ay, bx, by, dx, dy)) return true;
    return false;
  }
  function zoneEdges(zone) {
    if (zone.type === 'rect') {
      var x0 = Math.min(zone.x0, zone.x1), x1 = Math.max(zone.x0, zone.x1);
      var y0 = Math.min(zone.y0, zone.y1), y1 = Math.max(zone.y0, zone.y1);
      return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    }
    return zone.pts || [];
  }
  function pointInZone(zone, x, y) {
    if (zone.type === 'rect') {
      return x >= Math.min(zone.x0, zone.x1) && x <= Math.max(zone.x0, zone.x1) &&
             y >= Math.min(zone.y0, zone.y1) && y <= Math.max(zone.y0, zone.y1);
    }
    return pointInPoly(x, y, zone.pts || []);
  }
  function segmentHitsZone(zone, ax, ay, bx, by) {
    if (pointInZone(zone, ax, ay) || pointInZone(zone, bx, by)) return true;
    var edges = zoneEdges(zone);
    for (var i = 0, j = edges.length - 1; i < edges.length; j = i++) {
      if (segsIntersect(ax, ay, bx, by, edges[j][0], edges[j][1], edges[i][0], edges[i][1])) return true;
    }
    return false;
  }

  var result = { enters: false, zones: [], approximate: false };
  var path = jobBounds.path;
  // First segment runs from the machine's current position (work coords),
  // not the simulator's assumed (0,0,0) start — mirror of the server check
  if (path && path.length > 1 && status &&
      typeof status.posx === 'number' && typeof status.posy === 'number') {
    path = path.slice();
    path[0] = [status.posx, status.posy,
      typeof status.posz === 'number' ? status.posz : path[0][2], path[0][3]];
  }
  zones.forEach(function (zone) {
    if (!zone || (zone.type !== 'rect' && zone.type !== 'poly')) return;
    var hit = false;
    if (path && path.length > 1) {
      for (var i = 1; i < path.length; i++) {
        var a = path[i - 1], b = path[i];
        if (typeof zone.z === 'number' && g55.z !== 0 && Math.min(a[2], b[2]) + g55.z >= zone.z) continue;
        if (segmentHitsZone(zone, a[0] + g55.x, a[1] + g55.y, b[0] + g55.x, b[1] + g55.y)) { hit = true; break; }
      }
    } else if (jobBounds.min && jobBounds.max) {
      var bbox = {
        type: 'rect',
        x0: jobBounds.min.x + g55.x, y0: jobBounds.min.y + g55.y,
        x1: jobBounds.max.x + g55.x, y1: jobBounds.max.y + g55.y
      };
      var edges = zoneEdges(zone);
      for (var k = 0; k < edges.length && !hit; k++) {
        if (pointInZone(bbox, edges[k][0], edges[k][1])) hit = true;
      }
      var bEdges = zoneEdges(bbox);
      for (var m = 0; m < bEdges.length && !hit; m++) {
        if (pointInZone(zone, bEdges[m][0], bEdges[m][1])) hit = true;
      }
      for (var p = 0, q = bEdges.length - 1; p < bEdges.length && !hit; q = p++) {
        for (var r = 0, s = edges.length - 1; r < edges.length && !hit; s = r++) {
          if (segsIntersect(bEdges[q][0], bEdges[q][1], bEdges[p][0], bEdges[p][1],
                            edges[s][0], edges[s][1], edges[r][0], edges[r][1])) hit = true;
        }
      }
      if (hit) result.approximate = true;
    }
    if (hit) result.zones.push(zone.id || zone.type);
  });
  result.enters = result.zones.length > 0;
  return result;
}


/*
 * -----------
 *   HISTORY
 * -----------
 */

function updateHistory(callback) {
  (window.i18nReady || Promise.resolve()).then(function () {
    _updateHistoryNow(callback);
  });
}

function _updateHistoryNow(callback) {
  fabmo.getJobHistory({
    start: historyStart,
    count: historyCount
  }, function(err, jobs) {
    if (err) {
      return callback(err);
    }
    // Hide/show the next/prev buttons according to the history total
    historyTotal = jobs.total_count;
    $('#history_page_next').toggle(historyTotal > (historyStart + historyCount));
    $('#history_page_prev').toggle(historyStart > 0);
    // Eliminate entries in the table and repopulate with fresh data
    clearHistory();
    addHistoryEntries(jobs.data);
    typeof callback === 'function' && callback();
  });
}

function historyPreviousPage(callback) {
  historyStart -= historyCount;
  if (historyStart < 0) {
    historyStart = 0;
  }
  updateHistory(callback);
}

function historyNextPage(callback) {
  historyStart += historyCount;
  updateHistory(callback);
}

function clearHistory() {
  var table = document.getElementById('history_table');
  var rows = table.rows.length;
  for (var i = 0; i < rows; i++) {
    table.deleteRow(0);
  }
}

// extractSBPSelection / extractGCodeSelection moved to
// dashboard/static/js/libs/restart_extract.js (required at top of file)
// so the main dashboard's pause→clear-bit→resume flow can reuse the same
// preamble-building logic.

function createHistoryMenu(id) {
  var menu = "<div class='ellipses' title='" + window.t('job_manager.actions.more_actions_caps') + "'><span>...</span></div><div class='commentBox'></div><div class='dropDown'><ul class='jobActions'><li><a class='previewJob' data-jobid='JOBID'>" + window.t('job_manager.actions.preview_job') + "</a></li><li><a class='editJob' data-jobid='JOBID'>" + window.t('job_manager.actions.edit_job') + "</a></li><li><a class='resubmitJob' data-jobid='JOBID'>" + window.t('job_manager.actions.add_to_queue') + "</a></li><li><a class='restartFromLine' data-jobid='JOBID'>" + window.t('job_manager.actions.restart_from_last_line') + "</a></li><li><a class='downloadJob' data-jobid='JOBID'>" + window.t('job_manager.actions.download_job') + "</a></li><li><a class='deleteJob' data-jobid='JOBID'>" + window.t('job_manager.actions.delete_job') + "</a></li></ul></div>"
  return menu.replace(/JOBID/g, id)
}

// Whether a job is genuinely incomplete and worth offering a one-click resume.
// The authoritative signal is the job's terminal STATE recorded by the engine
// — NOT a final_line vs nb_lines comparison. ShopBot (.sbp) programs routinely
// terminate with an END / RETURN statement (or M30) well before the physical
// end of the file, so final_line < nb_lines is normal for a CLEAN run and must
// not be read as "aborted". Only jobs the engine marked 'cancelled' (user
// quit/stop) or 'failed' (error, lost connection) actually stopped short.
function jobIsResumable(job) {
  return !!job &&
         (job.state === 'cancelled' || job.state === 'failed') &&
         job.final_line != null;
}

function addHistoryEntries(jobs) {
  var table = document.getElementById('history_table');
  jobs.forEach(function(job) {
    var row = table.insertRow(table.rows.length);
    var menu = row.insertCell(0);
    menu.className += ' actions-control';
    var thumbnail = row.insertCell(1);
    thumbnail.style.width = "60px";
    var name = row.insertCell(2);
    var done = row.insertCell(3);
    var time = row.insertCell(4);
    var progress = row.insertCell(5);

    menu.innerHTML = createHistoryMenu(job._id);
    name.innerHTML = '<div class="job-' + job.state + '">' + job.name + '</div>';
    done.innerHTML = moment(job.finished_at).fromNow();
    time.innerHTML = moment.utc(job.finished_at - job.started_at).format('HH:mm:ss');
    if (jobIsResumable(job)) {
      // Job stopped short — pause+quit, stop-pressed, lost connection, etc.
      // Surface a one-click resume right in the row; the same action lives in
      // the ellipses menu, but most users will never dig in there for what's a
      // common follow-up. Show progress as a ratio against the file length.
      var progressHtml = job.final_line + (job.nb_lines != null ? ' / ' + job.nb_lines : '');
      progressHtml += '&nbsp;&nbsp;<a class="restartFromLine inline-resume" data-jobid="' +
                      job._id +
                      '" title="Resume this job from the line it stopped at" ' +
                      'style="display:inline-block; padding:2px 8px; margin-left:4px; ' +
                      'background:#2ca64a; color:#fff; border-radius:4px; ' +
                      'font-size:12px; font-weight:bold; cursor:pointer;">' +
                      '<i class="fa fa-play" style="font-size:10px;"></i>&nbsp;Resume</a>';
      progress.innerHTML = progressHtml;
    } else if (job.state === 'finished') {
      // Ran to completion. Don't show a final_line / nb_lines ratio here — a
      // clean run that ENDs before the physical end of file (END/RETURN/M30)
      // has final_line < nb_lines and would misleadingly read as incomplete.
      progress.innerHTML = '<span style="color:#2ca64a;"><i class="fa fa-check"></i>&nbsp;Complete</span>';
    } else {
      progress.innerHTML = '—';
    }
  });
  bindMenuEvents();
}

function hideDropDown() {
  $('.dropDownWrapper').hide();
  $('.dropDown').hide();
  $('.commentBox').hide();
}

function bindMenuEvents() {

  $('.resubmitJob').off('click');
  $('.resubmitJob').click(function(e) {
    fabmo.resubmitJob(this.dataset.jobid, function(err, result) {
      //refresh_jobs_list();
      updateOrder();
      fabmo.getJobsInQueue(function(err, data) {
        $('.toggle-topbar').click();
        $('#nav-pending').click();
        updateQueue(false);
      });
    });
    hideDropDown();
  });

  $('.restartFromLine').off('click');
  $('.restartFromLine').click(function(e) {
    e.preventDefault();
    var jobid = this.dataset.jobid;
    hideDropDown();

    fabmo.getJobInfo(jobid, function(err, job) {
      if (err || !job) {
        fabmo.notify(window.t('job_manager.notify.could_not_load_job_info'), 'error');
        return;
      }
      if (job.final_line == null) {
        fabmo.notify(window.t('job_manager.notify.no_line_data'), 'error');
        return;
      }

      // Fetch the original file content
      $.ajax({
        type: 'GET',
        url: '/job/' + jobid + '/file',
        dataType: 'text',
        success: function(fileContent) {
          // Get safeZ from config
          fabmo.getConfig(function(err, config) {
            var safeZ = (config && config.opensbp) ? config.opensbp.safeZpullUp : 0;
            // Step back one line: the recorded final_line is where the machine
            // was interrupted (potentially mid-move), so restart one line
            // earlier to re-run the interrupted line in full.
            var inLine = Math.max(1, job.final_line - 1);
            var jobName = job.name || '';
            var isSBP = /\.(sbp|sbc)$/i.test(jobName);
            var code, fileName, ext;

            if (isSBP) {
              code = extractSBPSelection(fileContent, inLine, null, safeZ);
              ext = '.sbp';
            } else {
              code = extractGCodeSelection(fileContent, inLine, null, safeZ);
              ext = '.nc';
            }

            if (!code) {
              fabmo.notify(window.t('job_manager.notify.could_not_generate_restart'), 'error');
              return;
            }

            // Strip extension from job name for the new filename
            var baseName = jobName.replace(/\.[^.]+$/, '');
            fileName = baseName + '_restart_L' + inLine + ext;
            var file = new File([code], fileName, { type: 'text/plain' });

            fabmo.submitJob(file, {}, function(err, data) {
              if (err) {
                fabmo.notify(window.t('job_manager.notify.failed_submit_restart') + err, 'error');
              } else {
                fabmo.notify(window.t('job_manager.notify.restart_added'));
                updateOrder();
                fabmo.getJobsInQueue(function(err, data) {
                  $('.toggle-topbar').click();
                  $('#nav-pending').click();
                  updateQueue(false);
                });
              }
            });
          });
        },
        error: function() {
          fabmo.notify(window.t('job_manager.notify.could_not_fetch_job_file'), 'error');
        }
      });
    });
  });

  $('.previewJob').off('click');
  $('.previewJob').click(function(e) {
    e.preventDefault();
    fabmo.launchApp('previewer', {
      'job': this.dataset.jobid
    });
    hideDropDown();
  });

  $('.editJob').off('click');
  $('.editJob').click(function(e) {
    e.preventDefault();
    fabmo.launchApp('editor', {
      'job': this.dataset.jobid
    });
    hideDropDown();
  });

  $('.downloadJob').off('click')
  $('.downloadJob').click(function(e) {
    fabmo.navigate('/job/' + this.dataset.jobid + '/file');
  });

  $('.deleteJob').off('click')
  $('.deleteJob').click(function(e) {
    fabmo.deleteJob(this.dataset.jobid, function(err,data){
      if(err){
        console.log(err);
      } else {
        updateQueue();
        updateHistory();
        updateOrder();
      }
    });
  });

  $('.dropDownWrapper').off('click')
  $('.dropDownWrapper').click(function() {
    hideDropDown();
  });

  $('.ellipses').off('click')
  $('.ellipses').click(function(evt) {
    //create and show a transparent overlay that you can click to close
    $('.dropDownWrapper').show();
    var dd = $(this).nextAll();
    dd.show();
  });
}

function noJob() {
  $('.with-job').data('job', false);
  $('.up-next').css('left', '-2000px');
};

function nextJob(job) {
  $('.with-job').data('job', true);
  $('.with-job').css('left', '10px');
  $('.up-next').css('left', '0px');
};

// Job should be the running job or null
function runningJob(job) {
  if (!job) {
    setProgress(status);
    $('.play').removeClass('active');
    $('.play').show(); // Show the icon when idle
    $('body').css('background-color', '#EEEEEE');
    sortable.options.disabled = false;
    return;
  }

  $('.cancel').slideUp(100);
  $('.download').slideUp(100);
  $('.edit').slideUp(100);

  $('.preview').off('click');
  $('.preview').click(function(e) {
    e.preventDefault();
    fabmo.launchApp('previewer', {
      'job': job._id,
      "isLive": true
    });
    hideDropDown();
  });

  $('body').css('background-color', '#898989');
  $('.topjob').addClass('running');
  $('.up-next').css('left', '-2000px');
  $('.no-jobs').css('left', '-2000px');
  $('.now-running').css('left', '0px');
  
  // Keep the progress circle visible but hide the icon during running
  $('.play-button').show(); // Keep container visible
  $('.play').hide(); // Hide the icon
  $('.play').removeClass('active');
  
  sortable.options.disabled = true;
}

var setProgress = function(status) {
  var prog = ((status.line / status.nb_lines) * 100).toFixed(2);
  if (prog > 100) {
    prog = 100;
  }
  if (isNaN(prog)) {
    prog = 0;
  }
  var percent = Math.ceil(prog);
  var rotation = Math.ceil(180 * (percent / 100));
  var fill_rotation = rotation;
  var fix_rotation = rotation * 2;
  var transform_styles = ['-webkit-transform', '-ms-transform', 'transform'];
  if (!status.job) {
    $('.up-next').css('left', '-2000px');
    $('.now-running').css('left', '-2000px');

    for (i in transform_styles) {
      $('.fill, .mask.full').css(transform_styles[i], 'rotate(0deg)');
      $('.fill.fix').css(transform_styles[i], 'rotate(0deg)');
    }

  }
  for (i in transform_styles) {
    $('.fill, .mask.full').css(transform_styles[i], 'rotate(' + fill_rotation + 'deg)');
    $('.fill.fix').css(transform_styles[i], 'rotate(' + fix_rotation + 'deg)');
  }
}


/*
 * ---------
 *  STATUS
 * ---------
 */

function handleStatusReport(status) {
  // A ghost run has a current job but no stored id (it is never saved), so
  // key the progress ring on the job being there, not on its id.
  try {
    var jobId = status.job._id || (status.job.ghost ? 'ghost' : null);
    var jobState = status.state;
  } catch (e) {
    var jobId = null;
  }

  // Always update the play button based on current status
  updatePlayButton(status);

  if (jobId && jobState === "running") {
    setProgress(status);
  }
}


function updateOrder(){
  var newOrder = sortable.toArray();
  fabmo.getJobsInQueue(function(err, jobs) {
    if (err || !jobs || !jobs.pending) { return; }
    for (var i = 0; i < newOrder.length; i++) {
      var id = jobs.pending.filter(function(id) {
        return id._id == newOrder[i];
      });
      // Cards that are no longer pending (the running job heads the list;
      // a job may have started or been removed since the last render) have
      // no order to set — this used to throw and abandon the rest.
      if (!id.length) { continue; }
      id[0].order = i + 1;
      fabmo.updateOrder({
        id: id[0]._id,
        order: id[0].order
      }, function(err, result) {
        if (err) {
          console.log(err);
        } else {
          updateQueue();
        }
      });
    }
  });
}

var el = document.getElementById('queue_table');
var sortable = Sortable.create(el, {
  ghostClass: 'ghost',
  chosenClass: 'chosen',
  dataIdAttr: 'data-id',
  clickDelay: 0,
  touchDelay: 100,
  animation: 150,
  filter: ".cancel, .preview, .edit, .download, .play, .repeat-button, .ghost-button, .previewJob, .editJob, .downloadJob, .deleteJob, .restartFromLine, .ellipses",
  onStart: function(evt) {
    var remove = document.getElementById('actions');
    remove.parentNode.removeChild(remove);
    var ctrl = evt.item;
    ctrl.removeAttribute("style");
  },
  onFilter: function(evt) {
    var item = evt.item,
      ctrl = evt.target;
    var id = ctrl.getAttribute('data-jobid');
    if (Sortable.utils.is(ctrl, ".cancel")) {
      fabmo.deleteJob($('.cancel').data('id'), function(err, data) {
        updateQueue();
        updateHistory();

      });
    } else if (Sortable.utils.is(ctrl, ".preview")) {
      fabmo.launchApp('previewer', {
        'job': $('.preview').data('id')
      });
    } else if (Sortable.utils.is(ctrl, ".edit")) {
      fabmo.launchApp('editor', {
        'job': $('.edit').data('id')
      });
    } else if (Sortable.utils.is(ctrl, ".download")) {
      $('.download').attr({
        'data-href': '/job/' + $('.download').data('id') + '/file'
      });
      fabmo.navigate($('.download').data('href'));
    } else if (Sortable.utils.is(ctrl, ".ellipses")) {
      var dd = ctrl.parentNode.childNodes[2];
      var cd = ctrl.parentNode.childNodes[1];
      $('.dropDownWrapper').show();
      dd.style.display = 'block';
      cd.style.display = 'block';
    } else if (Sortable.utils.is(ctrl, ".previewJob")) {
      fabmo.launchApp('previewer', {
        'job': id
      });
      hideDropDown();
    } else if (Sortable.utils.is(ctrl, ".editJob")) {
      fabmo.launchApp('editor', {
        'job': id
      });
      hideDropDown();
    } else if (Sortable.utils.is(ctrl, ".downloadJob")) {
      fabmo.navigate('/job/' + id + '/file');
    } else if (Sortable.utils.is(ctrl, ".deleteJob")) {
      fabmo.deleteJob(id);

    }
  },

  onMove: function(evt) {
    var ctrl = evt.dragged;
    ctrl.removeAttribute("style");
  },
  onEnd: function(evt) {
    setFirstCard();
    // Only write the order when something actually moved. On touch, a tap
    // held past the drag delay starts and ends a "drag" in place; that used
    // to re-save every pending job on each such tap.
    if (evt.oldIndex !== evt.newIndex) {
      updateOrder();
    }
    $('.cancel').show(500);
    $('.download').show(500);
    $('.edit').show(500);
    $('.preview').show(500);
    $('.play-button').show();
  }
});

var current_job_id = 0;

function bindRepeatToggle() {
  // Click on the repeat button opens a Foundation reveal-modal where the
  // operator picks "Off", or sets a count (blank = run until canceled). The
  // server response refreshes the queue, which then updates the button class
  // and count badge — so we don't bother with optimistic UI flips here.
  //
  // Save/Off resolve the target job at *click* time (not modal-open time):
  // if the modal is left open across a clone-on-finish, the originally-
  // captured job ID is already finished and its repeat flag is irrelevant —
  // the running clone is the one we need to mutate. The queue refresh keeps
  // `.repeat-button`'s data('id') pointed at the current running/next job.
  function currentRepeatJobId() {
    return $('.repeat-button').first().data('id') || null;
  }

  $('#queue_table').on('click touchstart', '.repeat-button', function(e) {
    e.preventDefault();
    e.stopPropagation();
    var jobid = $(this).data('id') || $(this).closest('.job_item').attr('id');
    if (!jobid) return;
    var isOn = $(this).hasClass('on');
    var count = $(this).data('repeat-count');
    $('#repeat-count').val(
      isOn && count !== null && count !== undefined && isFinite(count) ? count : ''
    );
    // Hide "Turn Off" when repeat is already off — only "Save" / "Cancel"
    // make sense in that case.
    $('#repeat-off').toggle(isOn);
    $('#repeat-modal').foundation('reveal', 'open');
    setTimeout(function() { $('#repeat-count').focus().select(); }, 100);
  });

  $('#repeat-save').on('click', function() {
    var jobid = currentRepeatJobId();
    if (!jobid) {
      $('#repeat-modal').foundation('reveal', 'close');
      return;
    }
    var raw = $('#repeat-count').val();
    var trimmed = (raw || '').toString().trim();
    var count = null;
    if (trimmed !== '') {
      var n = parseInt(trimmed, 10);
      if (!isFinite(n) || n < 1) {
        fabmo.notify('error', window.t('job_manager.notify.count_positive_integer'));
        return;
      }
      count = n;
    }
    $('#repeat-modal').foundation('reveal', 'close');
    fabmo.setJobRepeat(jobid, { repeat: true, count: count }, function(err) {
      if (err) fabmo.notify('error', err);
    });
  });

  $('#repeat-off').on('click', function() {
    var jobid = currentRepeatJobId();
    if (!jobid) {
      $('#repeat-modal').foundation('reveal', 'close');
      return;
    }
    $('#repeat-modal').foundation('reveal', 'close');
    fabmo.setJobRepeat(jobid, { repeat: false, count: null }, function(err) {
      if (err) fabmo.notify('error', err);
    });
  });

  $('#repeat-cancel').on('click', function() {
    $('#repeat-modal').foundation('reveal', 'close');
  });
}

// Set by bindGhostRun; lets a queue repaint update an open ghost dialog.
var refreshGhostDialog = null;

function bindGhostRun() {
  // Sandboxed iframes block window.prompt(), so we drive a Foundation
  // reveal-modal defined in index.html instead.
  var pendingJobId = null;
  var pendingBounds = null;
  var pendingJob = null;
  var liftEdited = false; // the operator typed a lift: don't overwrite it

  function fillGhostLift() {
    var units = ghostUnits();
    var suggested = describeGhostZ(pendingBounds);
    if (!liftEdited) {
      $('#ghost-zoffset').val(suggested !== null ? suggested : (units === 'mm' ? 12 : 0.5));
    }
    checkGhostCeiling();
  }

  // Called on every queue repaint (see setFirstCard).
  refreshGhostDialog = function(id, job) {
    if (!pendingJobId || String(id) !== String(pendingJobId)) return;
    if (!$('#ghost-modal').hasClass('open')) return;
    pendingJob = job || pendingJob;
    pendingBounds = (job && job.bounds) || pendingBounds;
    fillGhostLift();
  };

  function ghostUnits() {
    var u = configData && configData.machine && configData.machine.units;
    return u === 'mm' ? 'mm' : 'in';
  }

  function fmtZ(v) {
    return (Math.round(v * 1000) / 1000).toString();
  }

  // Work out how much lift a dry run needs from the Z summary the server
  // records with the job's bounds: z.cut is the lowest Z any cutting move
  // reaches, z.travel is the height the file itself rapids across at. Lifting
  // by (travel - cut) puts the deepest cut at the file's own travel height,
  // which clears the material whether Z zero is its top or the table.
  // Returns the suggested lift, or null when there is nothing to go by.
  function describeGhostZ(bounds) {
    var units = ghostUnits();
    var $info = $('#ghost-z-info');
    var z = bounds && bounds.z;
    if (!bounds && pendingJob && pendingJob.state === 'pending' && !pendingJob.bounds_failed) {
      // Queued a moment ago: the server is still scanning the file.
      $info.html('<i class="fa fa-spinner fa-spin"></i> ').append(
        document.createTextNode(window.t('job_manager.ghost_modal.z_info_calculating')));
      return null;
    }
    if (!z || typeof z.cut !== 'number') {
      $info.text(window.t('job_manager.ghost_modal.z_info_unknown'));
      return null;
    }
    var text = window.t('job_manager.ghost_modal.z_info_lowest', { cut: fmtZ(z.cut), units: units });
    if (typeof z.travel !== 'number' || z.travel <= z.cut) {
      $info.text(text + ' ' + window.t('job_manager.ghost_modal.z_info_no_travel'));
      return null;
    }
    // Round up so the suggestion never falls short of the travel height.
    var step = units === 'mm' ? 0.1 : 0.01;
    var lift = Math.ceil((z.travel - z.cut) / step - 1e-9) * step;
    lift = Math.round(lift * 1000) / 1000;
    $info.text(text + ' ' + window.t('job_manager.ghost_modal.z_info_suggest',
      { travel: fmtZ(z.travel), lift: fmtZ(lift), units: units }));
    return lift;
  }

  // Warn when the lifted run would reach past the top of Z travel (machine
  // Z 0). Same rule as the soft-limit badge: skipped until Z has been zeroed.
  function checkGhostCeiling() {
    var $warn = $('#ghost-z-warning');
    var lift = parseFloat($('#ghost-zoffset').val());
    var top = pendingBounds && pendingBounds.max && pendingBounds.max.z;
    var g55z = configData && configData.driver && configData.driver.g55z;
    if (!isFinite(lift) || typeof top !== 'number' || typeof g55z !== 'number' || g55z === 0) {
      return $warn.hide();
    }
    var over = top + lift + g55z;
    if (over > 0.0005) {
      $warn.text(window.t('job_manager.ghost_modal.z_warn_ceiling', { over: fmtZ(over), units: ghostUnits() })).show();
    } else {
      $warn.hide();
    }
  }

  function syncGhostModeOpts() {
    var mode = $('input[name="ghost-mode"]:checked').val();
    $('#ghost-mode-lift-opts').toggle(mode === 'lift');
    $('#ghost-mode-trace-opts').toggle(mode === 'trace');
  }

  $('#queue_table').on('click touchstart', '.ghost-button', function(e) {
    e.preventDefault();
    e.stopPropagation();
    pendingJobId = $(this).data('id') || $(this).closest('.job_item').attr('id');
    if (!pendingJobId) return;
    pendingBounds = $(this).data('bounds') || null;
    pendingJob = queueJobsById[pendingJobId] || null;
    liftEdited = false;
    $('#ghost-mode-lift').prop('checked', true);
    var units = ghostUnits();
    $('#ghost-zoffset-units').text(units);
    $('#ghost-zoffset').attr('step', units === 'mm' ? 1 : 0.05);
    // The Z summary is a convenience; nothing in it may stop the dialog
    // from opening.
    try { fillGhostLift(); } catch (err) { console.error('ghost dialog Z summary failed', err); }
    syncGhostModeOpts();
    $('#ghost-modal').foundation('reveal', 'open');
    setTimeout(function() { $('#ghost-zoffset').focus().select(); }, 100);
  });

  $('input[name="ghost-mode"]').on('change', syncGhostModeOpts);
  $('#ghost-zoffset').on('input change', checkGhostCeiling);
  $('#ghost-zoffset').on('input', function() { liftEdited = true; });

  $('#ghost-go').on('click', function() {
    var mode = $('input[name="ghost-mode"]:checked').val() || 'lift';
    var payload = { mode: mode };
    if (mode === 'lift') {
      var zOffset = parseFloat($('#ghost-zoffset').val());
      if (!isFinite(zOffset) || zOffset === 0) {
        fabmo.notify('error', window.t('job_manager.notify.z_offset_nonzero'));
        return;
      }
      payload.zOffset = zOffset;
    }
    var jobid = pendingJobId;
    $('#ghost-modal').foundation('reveal', 'close');
    fabmo.ghostRunJob(jobid, payload, function(err) {
      if (err) fabmo.notify('error', err);
    });
  });

  $('#ghost-cancel').on('click', function() {
    $('#ghost-modal').foundation('reveal', 'close');
  });
}

function runNext() {
  $('#queue_table').on('click touchstart', '.play', function(e) {
    if ($('.play').hasClass('active')) {
      // Currently running - trigger pause (footer handles this)
      fabmo.pause(function(err, data) {
        if (err) {
          fabmo.notify('error', err);
        }
      });
    } else {
      // Check if we're paused and should resume instead of starting new job
      if (currentStatus && currentStatus.state === 'paused') {
        // Resume the paused job
        //console.log('JobManager: Resuming paused job');
        // Add spinner to footer Resume button
        $('.fabmo-resume-stop .resumeJob div:first-child').addClass('spinner green');
        
        fabmo.resume(function(err, data) {
          if (err) {
            fabmo.notify('error', err);
            // Clear spinner on error
            $('.fabmo-resume-stop .resumeJob div:first-child').removeClass('spinner green');
          }
          // Spinner will be cleared by status update when job resumes
        });
      } else {
        // Not running or paused - start the next job
        //console.log('JobManager: Starting next job');
        var startJob = function () {
          jobLoading = true;
          fabmo.runNext(function(err, data) {
            if (err) {
              fabmo.notify('error', err);
              jobLoading = false;
            }
          });
        };
        // Soft-limit checking happens centrally in the dashboard's runNext
        // handler (and the server backstops /jobs/queue/run), so this just
        // starts the job.
        startJob();
      }
    }
  });
}

// Update the play button state based on status
function updatePlayButton(status) {
  if (status.state === 'running' || status.state === 'probing' || status.state === 'homing') {
    // Job running - HIDE the icon but keep the progress circle visible
    $('.play-button').show(); // Keep the container visible
    $('.play').hide(); // Hide the icon inside
    $('.play').removeClass('active loading');
  } else if (status.state === 'paused' && status.inFeedHold && status.hold === 10) {
    // Fully stopped in feedhold - show play icon (ready to resume or start)
    $('.play-button').show();
    $('.play').show(); // Show the icon
    $('.play').removeClass('active loading');
    $('.play i').removeClass('fa-pause fa-spinner').addClass('fa-play');
  } else if (status.state === 'idle') {
    // Idle with jobs in queue - show play icon (ready to start)
    $('.play').removeClass('active loading');
    $('.play i').removeClass('fa-pause fa-spinner').addClass('fa-play');
    // Only show if there are jobs in the queue
    if ($('#queue_table').children().length > 0) {
      $('.play-button').show();
      $('.play').show();
    } else {
      $('.play-button').hide();
      $('.play').hide();
    }
  } else {
    // Any other state (pausing, stopping, etc.) - hide just the icon
    $('.play-button').show(); // Keep progress circle
    $('.play').hide(); // Hide the icon
  }
}


function findUpTag(el, id) {
  while (el.parentNode) {
    el = el.parentNode;
    if (el.id === id)
      return el;
  }
  return null;
}

//   ... generally modified to include transforms page from here on 

var unit_label_index = {}
var registerUnitLabel = function(label, in_label, mm_label) {
  var labels = {
    'in' : in_label,
    'mm' : mm_label
  }
  unit_label_index[label] = labels;
}

var updateLabels = function(unit) {
	$.each(unit_label_index, function(key, value) {
		$(key).html(value[unit]);
	});
}

var flattenObject = function(ob) {
  var toReturn = {};
  for (var i in ob) {
    if (!ob.hasOwnProperty(i)) continue;

    if ((typeof ob[i]) == 'object') {
      var flatObject = flattenObject(ob[i]);
      for (var x in flatObject) {
        if (!flatObject.hasOwnProperty(x)) continue;

        toReturn[i + '-' + x] = flatObject[x];
      }
    } else {
      toReturn[i] = ob[i];
    }
  }
  return toReturn;
};

var configFirstLoaded = false;
function update() {
  fabmo.getConfig(function(err, data) {
    var ckTransform = false;  // for TRANSFORM state test below
    if(err) {
      console.error(err);
    } else {
      var wasFirstLoad = !configFirstLoaded;
      configData = data;
      configFirstLoaded = true;
      // Soft-limit badges (setFirstCard) need configData to evaluate live.
      // initialLoad runs before this callback resolves on page load, so the
      // first render has no badge — repaint the queue once configData lands.
      if (wasFirstLoad) updateQueue();
        ['opensbp'].forEach(function(branchname) {
                branch = flattenObject(data[branchname]);
          for(key in branch) {
            v = branch[key];

            // Quick Display of TRANSFORM STATE in Job-manager nav bar
            if (key === "transforms-rotate-apply") {
                if (v===true) {ckTransform = true};
            }
            if (key === "transforms-scale-apply") {
                if (v===true) {ckTransform = true};
            }
            if (key === "transforms-move-apply") {
                if (v===true) {ckTransform = true};
            }
            if (key === "transforms-shearx-apply") {
                if (v===true) {ckTransform = true};
            }
            if (key === "transforms-sheary-apply") {
                if (v===true) {ckTransform = true};
            }
            if (key === "transforms-interpolate-apply") {
                if (v===true) {ckTransform = true};
            }
            if (key === "transforms-level-apply") {
                if (v===true) {ckTransform = true};
            }

            input = $('#' + branchname + '-' + key);
            if(input.length) {
                if (input.is(':checkbox')){
                  if (v){
                      input.prop( "checked", true );
                  } else {
                      input.prop( "checked", false );
                  }
                } else {
                  input.val(String(v));
                }
            }
          }
      });

      // Quick Display of TRANSFORM STATE in Job-manager nav bar.
      // Rendered after the dictionaries are in — a direct t() here races
      // the /i18n/dict fetch at app startup, and a too-early call bakes
      // raw keys into the nav with no data-i18n spans left for the DOM
      // walker to repair (same failure as the editor header, 4f244f37).
      window.i18nReady.then(function () {
            if (ckTransform === true) {
                $('#nav-transforms').html(
                  '<strong>' + window.t('job_manager.nav.transforms_label') + '</strong>' +
                  '<strong style="color: #FF4013;">&nbsp;&nbsp;' + window.t('job_manager.nav.on_caps') + '</strong>' +
                  ' |<span style="color: lightgray; opacity: 0.5;"> ' + window.t('job_manager.nav.off') + '</span>'
                );
            } else {
                $('#nav-transforms').html(
                  window.t('job_manager.nav.transforms_label') + '&nbsp;&nbsp;' +
                  '<span style="color: lightgray; opacity: 0.5;">' + window.t('job_manager.nav.on') + '</span>' +
                  ' |<span style="color: lightgray;"><strong>&nbsp;' + window.t('job_manager.nav.off_caps') + '</strong></span>');
            }
      });
    }
  });
}

function setConfig(id, value) {
    var parts = id.split("-");
    var o = {};
    var co = o;
    var i=0;

    do {
      co[parts[i]] = {};
      if(i < parts.length-1) {
        co = co[parts[i]];
      }
    } while(i++ < parts.length-1 );
    co[parts[parts.length-1]] = value;
    fabmo.setConfig(o, function(err, data) {
        notifyChange(err,id);
        update();
        
        // Request a status update after config change to propagate transform state
        // This ensures the dashboard transform warning gets updated
        fabmo.requestStatus();
    });
}

var notifyChange = function(err,id){
  if(err){
    $('#'+id).addClass("flash-red");
  }else{
    $('#'+id).addClass("flash-green");
  }
  setTimeout(function(){$('#'+id).removeClass("flash-red flash-green")},500);
};

var configData = null;
$(document).ready(function() {
    $(document).foundation();

    // Operator accounts get the full Job Manager and the Previewer, but not
    // the Editor (the shell sends them back to the Console if they try).
    // Take the "Edit" entries off the screen; see css/style.css.
    fabmo.getCurrentUser(function (err, user) {
        if (!err && user && user.role === "operator") {
            $("body").addClass("operator-mode");
        }
    });

    fabmo.on('job_end',function (cmd) {
        updateQueue();
        updateHistory();
    });

    fabmo.on('job_start',function (cmd, data) {
        updateQueue();
        updateHistory();
    });

    // Server fires `change`/`jobs` after async work mutates a job record
    // (e.g. analyzeJobBounds saving bounds post-submit). Without this
    // listener the queue card never picks up the soft-limit badge.
    // `offsets` fires when VA/ZT/Z* commands change g55 or machine base
    // coords — we refresh configData first so live-eval sees fresh g55,
    // then re-render so the badge reflects the new ceiling.
    fabmo.on('change', function (topic) {
        if (topic === 'jobs') {
            updateQueue();
        } else if (topic === 'offsets') {
            fabmo.getConfig(function (err, data) {
                if (!err) configData = data;
                updateQueue();
            });
        }
    });

    // The queue will update when the status report comes in
    // But the history needs to be updated manually
    fabmo.requestStatus();
    initialLoad();

    setupDropTarget();
    runNext();
    bindRepeatToggle();
    bindGhostRun();

    ////## this did not fix issue with another client
    ////## TODO // look for some sort of change 
    // Because the job-manager may be changed by another client device, we need to update the queue manually
    // ... it is not efficient to use the status report to update the queue as it is not always sent or too frequently sent
    // Try an interval of 2 seconds for updateQueue
    // setInterval(updateQueue, 2000); //Disrupts the job-manager UI 

////## th - experiment on FLOW back re: Sb4 and similar apps

    // get info for setting up exit-back behavior
    let this_App = "job-manager";
    let default_App = localStorage.getItem("defaultapp");
    let back_App = localStorage.getItem("backapp");
    let current_App = localStorage.getItem("currentapp");
    // do nothing if current (e.g. refreshes and returns)
    if (this_App != current_App) {
        back_App = current_App;
        if (back_App === null || back_App === "") {back_App = default_App};
        back_App = default_App; // * > always to here for job-manager
        current_App = this_App;
        localStorage.setItem("currentapp", current_App);
        localStorage.setItem("backapp", back_App);
    } 

    $(".exit-button").on("click", function(){
        fabmo.launchApp(back_App);
    });
 
    document.onkeyup = function (evt) {
        if (evt.key === "Escape") {
            evt.preventDefault();
            fabmo.launchApp(back_App);
        }
    };

    $('#history_page_next').click(function(evt) {
        evt.preventDefault();
        historyNextPage();
    });

    $('#history_page_prev').click(function(evt) {
        evt.preventDefault();
        historyPreviousPage();
    });

    $('.no-jobs-item').click(function(e) {
        $('#job_selector').click();
    });

    $('#clear-jobs').click(function(e) {
        fabmo.clearJobQueue(function(err, data) {
        updateQueue();
        });
    });

    
/*
 * -----------
 *   FILE SELECTION & LOADING
 * -----------
 */

    $('.submit-button').click(function(evt) {
        // Use currentStatus instead of status
        if (currentStatus && currentStatus.usbDrive) {
          fabmo.showUSBFileBrowser();
        } else {
          jQuery('#file').trigger('click');
        }
    });

    $('.without-job').click(function(evt) {
      jQuery('.submit-button').trigger('click'); // start everything from the submit button
    });

    $('#file').change(function(evt) {
        var file_size = $('#fileform').find('input:file')[0].files[0].size;
        $('.progressbar').removeClass('hide');
        fabmo.on('upload_progress', function(progress) {
        fileUploadProgress(progress.value);
        });
        fabmo.submitJob($('#fileform'), {
        compressed: file_size > 2000000 ? true : false
        }, function(err, data) {
        if (err) {
            fabmo.notify('error', err);
        }
        resetFormElement($('#file'));
        updateQueue();
        updateOrder();
        $('#nav-pending').click();
        });
    });

    // FOR TRANSFORMS 
    // Setup Unit Labels
    registerUnitLabel('.in_mm_label', 'in', 'mm');
    registerUnitLabel('.ipm_mmpm_label', 'in/min', 'mm/min');
    registerUnitLabel('.ips_mmps_label', 'in/sec', 'mm/sec');
    registerUnitLabel('.inpm2_mmpm2_label', 'in/min<sup>2</sup>', 'mm/min<sup>2</sup>');
    registerUnitLabel('.inrev_mmrev_label', 'in/rev', 'mm/rev');
    registerUnitLabel('.inpm3_mmpm3_label', 'in/min<sup>3</sup>', 'mm/min<sup>3</sup>');

    $('#nav-transforms').click(function(evt) {
        evt.preventDefault();
      });

    // Populate Settings
    update();

    ///tool tip logic
    $('.tool-tip').click(function(){
        var tip =$(this).parent().data('tip');
        var eTop = $(this).offset().top;
        var eLeft = $(this).offset().left;
        var realTop = eTop - 10;
        $('.tip-output').show();
        var eWidth = $('.tip-output').width();
        var realLeft = eLeft - eWidth - 40;
        $('.tip-text').text(tip);
        $('.tip-output').css('top', realTop + 'px');
        $('.tip-output').css('left', realLeft + 'px');
    });

    $('body').scroll(function(){
        $('.tip-output').hide();
    });

    $('body').click(function(event){   
        if($(event.target).attr('class') == "tool-tip"){
            return
        } else {
            $('.tip-output').hide();
        }
    });

    // Update settings on change
    $('.driver-input').change( function() {
      var parts = this.id.split("-");
      var new_config = {};
      new_config.driver = {};
      var v = parts[1];
      if(v === "gdi") {
          new_config.driver.gdi = this.value;
          if (this.value == 0) { fabmo.runGCode("G90"); }
          else { fabmo.runGCode("G91"); }
          fabmo.setConfig(new_config, function(err, data) {
              notifyChange(err, data.driver.gid);
              setTimeout(update, 500);
          });
      // Handle getting the driver input value from seconds to min before saving to g2.config
      } else if(v === "xfr" || v === "yfr" || v === "zfr" || v === "afr" || v === "bfr" || v === "cfr") {
          new_config.driver[v] = this.value * 60;
          setConfig(this.id,  new_config.driver[v]);
          }    
      else {
          setConfig(this.id, this.value);
      }
      // How to send G90 or G91 from here?
    });

    $('.opensbp-input').change( function() {
      setConfig(this.id, this.value);
    });

    $('.opensbp-values').change( function() {
       var parts = this.id.split("-");
       var new_config = {};
       new_config.driver = {};
       var v = parts[1];

       if (!configData) { return; }
       if(v !== undefined) {
           if(v === "units1"){
               new_config.driver['1tr']=(360/configData.driver["1sa"])*configData.driver["1mi"]/this.value;
           }
           else if(v === "units2"){
               new_config.driver['2tr']=(360/configData.driver["2sa"])*configData.driver["2mi"]/this.value;
           }
           else if(v === "units3"){
               new_config.driver['3tr']=(360/configData.driver["3sa"])*configData.driver["3mi"]/this.value;
           }
           else if(v === "units4"){
               new_config.driver['4tr']=(360/configData.driver["4sa"])*configData.driver["4mi"]/this.value;
           }
           else if(v === "units5"){
               new_config.driver['5tr']=(360/configData.driver["5sa"])*configData.driver["5mi"]/this.value;
           }
           else if(v === "units6"){
               new_config.driver['6tr']=(360/configData.driver["6sa"])*configData.driver["6mi"]/this.value;
           }
           fabmo.setConfig(new_config, function(err, data) {
               notifyChange(err,id);
               setTimeout(update, 500);
           });
       }
    });

    fabmo.on('reconnect', function() {
        update();  // for transforms
        updateQueue();
        updateOrder();
        updateHistory();
    });

    // Update the currentStatus variable whenever a status report is received
    fabmo.on('status', function(newStatus) {
        currentStatus = newStatus;
        updateLabels(currentStatus.unit);
        handleStatusReport(currentStatus);
        updatePlayButton(currentStatus); // This will handle icon visibility

        // Update UI elements based on the status
        if (currentStatus.job == null && currentStatus.state != 'idle') {
            $('.play-button').show(); // Keep container
            $('.play').hide(); // Hide icon
        } else if (currentStatus.state == 'idle' && el.firstChild) {
            $('.play-button').show();
            $('.play').show(); // Show icon when idle
        }
    });

    // Request the initial status to populate the `status` variable
    fabmo.requestStatus();

    function resetFormElement(e) {
        e.wrap('<form>').closest('form').get(0).reset();
        e.unwrap();
    }

    fabmo.getAppArgs(function(err, args) {
      if('tab' in args) {
          var tab = $("#" + args.tab);
          if(tab.length) {
              tab.click();
          } else {
              console.log('Tab not found: ' + args.tab);
          }
      }
    });

    update();  
    $(window).trigger("focus");

    window.addEventListener('keyup', function(event) {
      // If the key is either the + or the _ , then send the key code to the parent window
      if (event.key === "+" || event.key === "_" || event.key === "<" || event.key === ">") {
          //console.log("Sending key code to parent window: " + event.key);
          window.parent.postMessage({ key: event.key }, '*');
          event.stopPropagation();
          event.preventDefault();
      }
    });

    // Listen for messages from the parent window
    window.addEventListener("message", function (event) {
        if (event.data && event.data.type === "updateQueueEvent") {
            console.log("updateQueueEvent received via postMessage. Updating job queue...");
            updateQueue(function (err) {
                if (err) {
                    console.error("Failed to update job queue:", err);
                } else {
                    console.log("Job queue updated successfully.");
                }
            });
        }
    });

});
