/**
 * Loads, displays and simulates GCode paths.
 *
 * @author Joseph Coffland <joseph@cauldrondevelopment.com>
 */

'use strict';


var parser = require('./parser');
var util   = require('./util');
var cookie = require('./cookie');
var Move   = require('./move');
var FiveAxis = require('./fiveaxis');


var buffer_size = 10000;
var max_errors = 100;
var max_arc_error = 0.0001;    // a little more resolution for mm
// var max_arc_error = 0.001;
var rapid_feed = 120;

var red     = [1, 0, 0];
var green   = [0, 1, 0];
var magenta = [1, 0, 1];
var amber   = [1, 0.65, 0];  // rapids the engine rerouted around keep-out zones

var infoLine = "Line: ";

function vertArray(v) {return [v.x, v.y, v.z]}
function vertVector3(v) {return new THREE.Vector3(v.x, v.y, v.z)}


function clean_gcode(s) {
  var in_comment = false;
  var result = [];

  for (var i = 0; i < s.length; i++) {
    var c = s[i].toUpperCase();

    switch (c) {
    case ' ': case '\t': case '\r': case '%': break;
    case '(': in_comment = true; break;
    case ')': in_comment = false; break;
    default: if (!in_comment) result.push(c); break;
    }

}
  return result.join('');
}


module.exports = function(scene, callbacks) {
  var self = this;
  var unitSetInFile = false;


  self.setUnits = function (metric) {      // For changing to New Unit from inside file
    if(self.metric != metric) {            // ... check if different than what we have for machine
      self.metric = metric;
      unitSetInFile = true;
      infoLine = ("File Units Differ from Machine (Display) Units! -- Line: ");
    }                                      // Not sure if we want display in changed-to units or machine units 
//  $('[name="units"]').trigger('change'); // ... remove this line to leave display in machine units 
    callbacks.metric(metric);
  }


  self.newBuffer = function () {
    self.positions = new Float32Array(buffer_size * 6);
    self.colors    = new Float32Array(buffer_size * 6);
    self.fill = 0;

    var positions = new THREE.BufferAttribute(self.positions, 3);
    var colors    = new THREE.BufferAttribute(self.colors, 3);
    self.buffers.push([positions, colors]);

    // The line object for this buffer goes into the scene now, empty, and
    // its draw range grows as segments are added (see showProgress), so the
    // path can be painted while the file is still being processed. It used
    // to be created only once the buffer was full.
    //
    // One object per buffer, in order, every buffer the same size:
    // getMoveAtIntersection() relies on that to map a picked segment back
    // to its move.
    var geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', positions);
    geometry.setAttribute('color', colors);
    geometry.setDrawRange(0, 0);

    var material = new THREE.LineBasicMaterial({
      vertexColors: THREE.VertexColors,
      linewidth: 1,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor
    });

    self.liveLines = new THREE.LineSegments(geometry, material);
    // No bounding sphere worth having until the buffer is finished; without
    // this the renderer would cull the lines against a stale one.
    self.liveLines.frustumCulled = false;
    self.obj.add(self.liveLines);
  }


  // Make the segments added so far to the buffer being filled drawable.
  // Cheap: it moves the draw range and re-sends this one buffer.
  self.showProgress = function () {
    if (!self.liveLines || typeof self.positions == 'undefined') return;
    var geometry = self.liveLines.geometry;
    var buffers = self.buffers[self.buffers.length - 1];
    geometry.setDrawRange(0, self.fill * 2);
    buffers[0].needsUpdate = true;
    buffers[1].needsUpdate = true;
  }


  self.flushBuffer = function () {
    if (typeof self.positions == 'undefined' || self.fill == 0) return;

    // Cap the raycaster (and renderer) at the actually-used vertices.
    // The BufferAttribute spans the full pre-allocated 10000-segment slab,
    // so without this raycaster tests phantom zero-length segments at the
    // origin that mask hits on the real toolpath nearby.
    self.showProgress();
    if (self.liveLines) {
      self.liveLines.geometry.computeBoundingSphere();
      self.liveLines.frustumCulled = true;
    }
    self.liveLines = null;

    self.positions = undefined;
    self.colors = undefined;
    self.fill = 0;
  }


  self.addError = function (type, msg) {
    if (self.errors.length == max_errors)
      self.errors.push({line: self.lines, type: 'error',
                        message: 'Too many errors'});
    if (max_errors < self.errors.legth) return;

    self.errors.push({line: self.lines, type: type, message: msg});

    msg = self.lines + ': ' + msg;
    if      (type == 'error')   console.error(msg);
    else if (type == 'warning') console.warn(msg);
    else if (type == 'debug')   console.debug(msg);
    else                        console.log(msg);
  }


  self.addPoint = function(p) {                        // growing bounds by inspecting all points
    var bounds = self.bounds;
    var axes = ['x', 'y', 'z']

    for (var i = 0; i < 3; i++) {
      var axis = axes[i];

      if (typeof bounds.min[axis] == 'undefined' || p[i] < bounds.min[axis])
        bounds.min[axis] = p[i];

      if (typeof bounds.max[axis] == 'undefined' || bounds.max[axis] < p[i])
        bounds.max[axis] = p[i];
    }
  }


  // ---- Rotary (indexer) files ----------------------------------------
  // On an indexer the tool stays over the rotation axis and the B axis
  // turns the work under it, so the raw X/Y/Z path is a line along the
  // axis. The path is drawn on the workpiece instead: each point is turned
  // about the rotation axis by the B angle it was cut at. During playback
  // the viewer turns the whole path back by the current angle, so the cut
  // point stays under the tool as it does on the machine.

  var ROTARY_STEP = 6 * Math.PI / 180;    // longest turn drawn as one chord
  var ROTARY_SIGN = 1;                     // sense of positive B (looking down the axis)
  var wrapTmp = new THREE.Vector3();

  function wordValue(line, letter) {
    var m = new RegExp(letter + '\\s*(-?\\d*\\.?\\d+)', 'i').exec(line);
    return m ? parseFloat(m[1]) : undefined;
  }

  // Look through the file for indexer motion. The indexer is the B axis; a
  // file that also turns A is 5-axis work, which this does not draw. The
  // indexer is parallel to whichever of X and Y the cutting moves travel
  // along; the other one sits still over the rotation axis.
  //
  // What each rotary axis is fitted with comes from the machine settings
  // (machine.a_axis_use / b_axis_use, see setAxisUse): an indexer may be on
  // A when B carries something else; an axis that steers a tangential
  // knife turns all the time on an ordinary flat job and says nothing about
  // how to draw it; and on a 5-axis machine any turn is 5-axis work. An axis
  // left on "auto" is read the old way: A turning is 5-axis, B alone an indexer.
  self.axisUse = {a: 'auto', b: 'auto'};
  self.setAxisUse = function (a, b) {
    var ok = {auto: 1, indexer: 1, knife: 1, five_axis: 1};
    self.axisUse = {a: ok[a] ? a : 'auto', b: ok[b] ? b : 'auto'};
  };

  // 'fiveAxis', 0 (indexer on A), 1 (indexer on B) or null (draw it flat).
  function rotaryKind(turnsA, turnsB) {
    var use = self.axisUse;
    if (use.a === 'knife') turnsA = false;
    if (use.b === 'knife') turnsB = false;
    if (!turnsA && !turnsB) return null;
    if (use.a === 'five_axis' || use.b === 'five_axis') return 'fiveAxis';
    if (use.a === 'indexer') return turnsA ? 0 : null;
    if (use.b === 'indexer') return turnsB ? 1 : null;
    if (turnsA && use.a === 'auto') return 'fiveAxis';
    if (turnsB && use.b === 'auto') return 1;
    return null;
  }

  function detectRotary(lines) {
    var x = 0, y = 0, z = 0, a = 0, b = 0, cutting = false, turns = false, turnsA = false;
    var range = {x: [Infinity, -Infinity], y: [Infinity, -Infinity]};
    var minCutZ = Infinity;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var paren = line.indexOf('(');
      if (paren !== -1) line = line.substring(0, paren);
      if (!line) continue;
      // Drop the N word so its digits are not read as an axis value.
      line = line.replace(/^\s*N\d+\s*/i, '');

      if (/G0*1(?!\d)/i.test(line)) cutting = true;
      else if (/G0*0(?!\d)/i.test(line)) cutting = false;

      var v;
      if ((v = wordValue(line, 'B')) !== undefined) {
        if (v !== b) turns = true;
        b = v;
      }
      if ((v = wordValue(line, 'A')) !== undefined) {
        if (v !== a) turnsA = true;
        a = v;
      }
      if ((v = wordValue(line, 'X')) !== undefined) x = v;
      if ((v = wordValue(line, 'Y')) !== undefined) y = v;
      if ((v = wordValue(line, 'Z')) !== undefined) z = v;

      if (cutting) {
        range.x[0] = Math.min(range.x[0], x); range.x[1] = Math.max(range.x[1], x);
        range.y[0] = Math.min(range.y[0], y); range.y[1] = Math.max(range.y[1], y);
        minCutZ = Math.min(minCutZ, z);
      }
    }

    var kind = rotaryKind(turnsA, turns);
    // A 5-axis head is drawn by the tip of the tool.
    if (kind === 'fiveAxis') return {fiveAxis: true};
    if (kind === null) return null;

    var spanX = range.x[1] - range.x[0], spanY = range.y[1] - range.y[0];
    return {
      ri: kind,              // which of [A, B] is the indexer: 0 or 1
      // Axis the indexer is parallel to. Y is the usual arrangement, and
      // the answer when the file gives nothing to choose by.
      axis: (isFinite(spanX) && spanY < spanX) ? 'x' : 'y',
      centre: null,          // set from the first turned move
      // Z zero at the centre of rotation when every cut is above zero;
      // otherwise the file is zeroed somewhere this cannot work out.
      zeroAtCentre: minCutZ > 0
    };
  }

  function rotaryAxisVector() {
    return self.rotary.axis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  }

  // Machine position + indexer angle (degrees) -> point on the workpiece.
  self.wrapPoint = function (p, aDeg) {
    var r = self.rotary;
    if (!r || !r.centre || !aDeg) return [p[0], p[1], p[2]];
    var c = r.centre;
    wrapTmp.set(p[0] - c[0], p[1] - c[1], p[2] - c[2])
      .applyAxisAngle(r.axisVector, -ROTARY_SIGN * aDeg * Math.PI / 180);
    return [wrapTmp.x + c[0], wrapTmp.y + c[1], wrapTmp.z + c[2]];
  }

  // Point on the workpiece -> where it is on the machine at angle aDeg.
  self.unwrapPoint = function (p, aDeg) {
    return self.wrapPoint(p, -aDeg);
  }

  // Angle the work group has to be turned by so the workpiece is shown as
  // it sits on the machine at angle aDeg (radians, about rotary.axisVector).
  self.workAngle = function (aDeg) {
    return ROTARY_SIGN * aDeg * Math.PI / 180;
  }

  function growMachineBounds(p) {
    var b = self.machineBounds, axes = ['x', 'y', 'z'];
    for (var i = 0; i < 3; i++) {
      var k = axes[i];
      if (typeof b.min[k] == 'undefined' || p[i] < b.min[k]) b.min[k] = p[i];
      if (typeof b.max[k] == 'undefined' || b.max[k] < p[i]) b.max[k] = p[i];
    }
  }

  // Add a move given in machine coordinates. rot0/rot1 are the [A, B]
  // angles at its ends. Plain files go straight to the line buffer.
  // Indexer files are wrapped onto the workpiece and 5-axis files are
  // drawn by the tool tip; either way a turning move becomes short chords.
  self.addLine = function(start, end, rapid, rot0, rot1) {
    growMachineBounds(start);
    growMachineBounds(end);

    var r = self.rotary, five = self.fiveAxis;
    if (!r && !five) return addSegment(start, end, rapid);

    if (typeof rot0 == 'undefined') rot0 = rot1 = self.rot;
    var ri = r ? r.ri : 1;                 // the indexer's place in [A, B]
    var turn = Math.abs(rot1[ri] - rot0[ri]);

    if (r) {
      if (!r.centre && (rot0[ri] || rot1[ri])) {
        // First turned move: the tool is over the rotation axis here.
        // With Z zeroed on the surface the centre is one stock radius down;
        // the viewer supplies that from Setup.
        r.centre = [end[0], end[1], r.zeroAtCentre ? 0 : -(self.rotaryStockRadius || 0)];
        if (r.axis === 'y') r.centre[1] = 0; else r.centre[0] = 0;
        r.axisVector = rotaryAxisVector();
      }
      if (!rapid) {
        var radius = Math.min(start[2], end[2]) - (r.centre ? r.centre[2] : 0);
        if (typeof r.minRadius == 'undefined' || radius < r.minRadius) r.minRadius = radius;
        if (typeof r.maxRadius == 'undefined' || radius > r.maxRadius) r.maxRadius = radius;
      }
    } else {
      turn = Math.max(turn, Math.abs(rot1[0] - rot0[0]));
    }

    function drawn(m, rot) {
      return r ? self.wrapPoint(m, rot[ri])
               : FiveAxis.tipOf([m[0], m[1], m[2], rot[0], rot[1]], five);
    }

    var steps = Math.max(1, Math.ceil(turn * Math.PI / 180 / ROTARY_STEP));
    var prevM = start, prevRot = rot0, prev = drawn(start, rot0);
    for (var i = 1; i <= steps; i++) {
      var t = i / steps;
      var rot = [rot0[0] + (rot1[0] - rot0[0]) * t, rot0[1] + (rot1[1] - rot0[1]) * t];
      var m = [start[0] + (end[0] - start[0]) * t,
               start[1] + (end[1] - start[1]) * t,
               start[2] + (end[2] - start[2]) * t];
      var next = drawn(m, rot);
      var move = addSegment(prev, next, rapid);
      // Where the axes are at each end of this piece.
      move.m0 = prevM;  move.rot0 = prevRot;
      move.m1 = m;      move.rot1 = rot;
      prev = next; prevM = m; prevRot = rot;
    }
  }


  function addSegment(start, end, rapid) {
    if (typeof self.positions == 'undefined') self.newBuffer();

    var rerouted = rapid && self.inReroute;
    var color = rapid ? (rerouted ? amber : red) : green;

    // Lead-in moves hang off wherever the tool happens to be (see "Where
    // the path starts"). That spot is not part of the job, so it is kept out
    // of the job's extents - the stock, the dimensions and the camera
    // framing go by those. jobPoint() gives the extents what they always
    // had: the point as it would be had the tool started at work zero.
    var f = self.segFree;
    var lead = !!f && (f[0][0] || f[0][1] || f[0][2]);
    self.addPoint(lead ? jobPoint(start, f[0]) : start);
    self.addPoint(lead ? jobPoint(end, f[1]) : end);

    for (var i = 0; i < 3; i++) {
      self.positions[self.fill * 6 + 0 + i] = start[i];
      self.positions[self.fill * 6 + 3 + i] = end[i];
      self.colors[self.fill * 6 + 0 + i] = color[i];
      self.colors[self.fill * 6 + 3 + i] = color[i];
    }

    var feed = rapid ? rapid_feed : self.feed;
    var move = new Move(self.buffers[self.buffers.length - 1], self.fill * 6,
                        self.lines + 1, rapid, feed, self.duration);

    // Store move metadata for material simulation
    move.start = start;
    move.end = end;
    move.type = 'line';
    move.rerouted = rerouted;
    move.startTime = self.duration;
    if (lead) {
      move.free0 = f[0].slice();
      move.free1 = f[1].slice();
      // A cut made on the way in is part of the material preview. A plunge
      // from whatever height the tool is at (only Z open) cuts the same
      // whatever that height; anything else pins the lead-in.
      if (!rapid && (f[0][0] || f[0][1])) self.reaimable = false;
    }

    // Store source line (SBP line from N-word, or GCode line as fallback)
    move.sourceLine = self.hasSourceLines ? self.currentSourceLine : (self.lines + 1);
    move.gcLine = self.lines + 1;
    
    self.distance += move.getLength();
    self.duration += move.getDuration();
    
    // ADD: Store end time
    move.endTime = self.duration;
    
    self.moves.push(move);

    if (++self.fill == buffer_size) self.flushBuffer();
    return move;
  }


  function getPlaneAxes(plane) {
    switch (plane) {
    case 'xy': return [0, 1, 2];
    case 'xz': return [0, 2, 1];
    case 'yz': return [1, 2, 0];
    default: throw 'Invalid plane ' + plane;
    }
  }


  function getPlaneOffsets(plane) {
    switch (plane) {
    case 'xy': return 'ij';
    case 'xz': return 'ik';
    case 'yz': return 'jk';
    default: throw 'Invalid plane ' + plane;
    }
  }


  function checkArc(words, plane) {
    // P word
    if (typeof words.p != 'undefined') {
      if (parseInt(words.p) != words.p)
        self.addError('error', 'P word in arc move must be an integer value.');

      else if (words.p < 1)
        self.addError('error', 'P word in arc move cannot be less than 1.');
    }

    // Offsets
    var offsets = ['i', 'j', 'k'];
    var planeOffsets = getPlaneOffsets(plane);
    var hasOffset = false;

    for (var i = 0; i < 3; i++) {
      var has = isFinite(words[offsets[i]]);

      if (planeOffsets.indexOf(offsets[i]) != -1) {
        if (has) hasOffset = true ;

      } else if (has)
        self.addError('error', 'Invalid offset word ' +
                      offsets[i].toUpperCase() + ' for arc in ' +
                      plane.toUpperCase() + ' plane');
    }

    if (!hasOffset)
      self.addError('error', 'Arc in ' + plane.toUpperCase() + ' plane ' +
                    'needs ' + planeOffsets[0].toUpperCase() + ' or ' +
                    planeOffsets[1].toUpperCase() + ' offset');
  }


  self.addArc = function (start, end, offset, radius, p, plane, clockwise) {
    if (plane == 'xz') clockwise = !clockwise;

    var planeAxis = getPlaneAxes(plane);

    var start2D = [];
    var end2D = [];
    for (var i = 0; i < 2; i++) {
      start2D[i] = start[planeAxis[i]];
      end2D[i]   = end[planeAxis[i]];
    }

    var center2D;

    if (typeof radius != 'undefined') {
      var a = util.distance(start, end);
      if (Math.abs(radius) < a - 0.00001) {
        self.addError('error', 'Impossible radius format arc, replacing with ' +
                      'line segment');
        self.addLine(start, end, false);
        return;
      }

      // Compute arc center
      var m = [start2D[0] + end2D[0] / 2, start2D[1] + end2D[1] / 2];
      var e = util.normalize([start2D[1] - end2D[1], start2D[0] - end2D[0]]);
      var d = util.distance(start, end) / 2;
      var l = radius * radius - d * d;

      // Handle possible small negative caused by rounding errors
      l = l < 0 ? 0 : Math.sqrt(l);
      if (!clockwise) l = -l;
      if (0 < radius) l = -l;

      center2D = [m[0] + e[0] * l, m[1] + e[1] * l];

    } else {
      center2D = [];
      for (i = 0; i < 2; i++) {
        if (isFinite(offset[planeAxis[i]]))
          center2D.push(offset[planeAxis[i]] + start2D[i]);
        else center2D.push(start2D[i]);
      }

      radius = util.distance(start2D, center2D);
      var radiusDiff = Math.abs(radius - util.distance(end2D, center2D));

      if (0.0005 < radiusDiff)
        self.addError('warning', 'Arc radius differs from end point by ' +
                      radiusDiff + ' in');
    }

    // Compute angle
    var startAngle =
        Math.atan2(start2D[1] - center2D[1], start2D[0] - center2D[0]);
    var endAngle =
        Math.atan2(end2D[1] - center2D[1], end2D[0] - center2D[0]);

    var angle = endAngle - startAngle;
    if (0 <= angle) angle -= 2 * Math.PI;
    if (!clockwise) angle += 2 * Math.PI;
    if (!angle) angle = 2 * Math.PI;

    if (typeof p != 'undefined')
      angle += Math.PI * 2 * (p - 1) * (angle < 0 ? -1 : 1);

    // Z offset
    var zStart = start[planeAxis[2]];
    var deltaZ = end[planeAxis[2]] - zStart;

    // Segments from allowed error
    var error = Math.min(max_arc_error, radius);

    var segAngle = 2 * Math.acos(1 - error / radius);
    segAngle = Math.min(2 * Math.PI / 3, segAngle);

    var segments = Math.ceil(Math.abs(angle) / segAngle);


    // Render arc
    for (var i = 1; i < segments - 1; i++) {
      var a = i * angle / segments;
      var next = [0, 0, 0];

      next[planeAxis[0]] = center2D[0] + radius * Math.cos(startAngle + a);
      next[planeAxis[1]] = center2D[1] + radius * Math.sin(startAngle + a);
      next[planeAxis[2]] = zStart + deltaZ * a / angle;

      self.addLine(self.position, next, false);
      
      // REMOVED: Don't mark individual segments as arcs!
      // The arc has already been linearized - these are just short line segments
      
      self.position = next;
    }

    // Final move to exact end
    self.addLine(self.position, end, false);
    
    // REMOVED: Don't mark final segment either
  }


  self.nextPosition = function (words) {
    var axes  = ['x', 'y', 'z'];
    var scale = 1;
    if (unitSetInFile) scale = self.metric ? 25.4 : .03937;
    var next  = [];

    for (var i = 0; i < 3; i++) {
      var axis = words[axes[i]];
      next[i] = self.position[i];

      if (isFinite(axis))
        next[i] = axis / scale + (self.relative ? next[i] : 0);
    }

    return next;
  }


  self.arcOffset = function (words) {
    var axes    = ['x', 'y', 'z'];
    var offsets = ['i', 'j', 'k'];
    var scale = 1;
    if (unitSetInFile) scale = self.metric ? 25.4 : .03937;
    var result  = [];

    for (var i = 0; i < 3; i++) {
      var offset = words[offsets[i]];
      var axis = self.position[axes[i]];

      if (isFinite(offset))
        result.push(offset / scale - (self.arcRelative ? 0 : axis));
      else result.push(undefined);
    }

    return result;
  }


  self.parseLine = function (line) {
    // TODO parser does not handle number ending with a dot.  E.g. 0.

    var o = parser.parse(clean_gcode(line));
    var result = {cmds: [], words: {}}
    var hasAxis = false;

    // Preserve N-word (SBP source line number, offset by +20)
    // PEG parser returns N as ["N", integer] array, not a plain number
    var nVal = Array.isArray(o.N) ? o.N[1] : o.N;
    if (typeof nVal === 'number') result.N = nVal;

    for (var i = 0; i < o.words.length; i++) {
      var letter = o.words[i][0];
      var number = o.words[i][1];

      if (letter == 'G' || letter == 'M') result.cmds.push(letter + number)
      else result.words[letter.toLowerCase()] = parseFloat(number, 10);
      if ('XYZ'.indexOf(letter) != -1) hasAxis = true;
    }

    if (!result.cmds.length && typeof self.modalMove != 'undefined' && hasAxis)
      result.cmds.push(self.modalMove);

    return result;
  }


  self.processLine = function (line) {
    // Keep-out reroute markers: the engine's simulator brackets jog legs
    // it detoured around keep-out zones so they can be colored distinctly.
    // Detected on the raw line — parseLine strips comments.
    if (line.indexOf('(KO-REROUTE)') !== -1) { self.inReroute = true; return; }
    if (line.indexOf('(KO-END)') !== -1) { self.inReroute = false; return; }

    try {
      line = self.parseLine(line);

    } catch (e) {
      self.addError('error', e);
      return;
    }

    // Track source line from N-word (SBP line = N - 20)
    if (typeof line.N === 'number') {
      self.currentSourceLine = line.N - 20;
      self.hasSourceLines = true;
    }

    if (typeof line.words.f != 'undefined')
      self.feed = line.words.f ;
    if (unitSetInFile) self.feed = line.words.f / (self.metric ? 25.4 : .03937);

    var next = self.nextPosition(line.words);
    // An axis stops depending on where the tool started once the file gives
    // it an absolute value.
    var nextFree = self.free;
    if (!self.relative && (self.free[0] || self.free[1] || self.free[2])) {
      nextFree = [self.free[0] && !isFinite(line.words.x),
                  self.free[1] && !isFinite(line.words.y),
                  self.free[2] && !isFinite(line.words.z)];
    }
    var nextRot = [self.rot[0], self.rot[1]];      // [A, B] angles
    if (isFinite(line.words.a)) nextRot[0] = line.words.a + (self.relative ? self.rot[0] : 0);
    if (isFinite(line.words.b)) nextRot[1] = line.words.b + (self.relative ? self.rot[1] : 0);

    for (var j = 0; j < line.cmds.length; j++) {
      var cmd = line.cmds[j];
      self.commands++;

      // Check for GCode errors
      var motion = cmd == 'G0' || cmd == 'G1' || cmd == 'G2' || cmd == 'G3';
      if (motion) self.modalMove = cmd;

      if (!self.feed && motion && cmd != 'G0')
        self.addError('error', cmd + ' with zero feed rate');

      if (typeof self.metric == 'undefined' && motion) {
        self.addError('error', cmd + ' with out units set, assuming imperial');
        self.metric = false;
      }

      switch (cmd) {
      case 'G0': case 'G1':
        self.segFree = [self.free, nextFree];
        self.addLine(self.position, next, cmd == 'G0', self.rot, nextRot);
        self.segFree = null;
        break;

      case 'G2': case 'G3':
        // An arc struck from a spot that depends on the start: drawn as it
        // comes, and the lead-in is then left alone (see applyStartPosition)
        if (self.free[0] || self.free[1] || self.free[2]) self.reaimable = false;
        checkArc(line.words, self.plane);
        var offset = self.arcOffset(line.words);
        self.addArc(self.position, next, offset, line.words.r, line.words.p,
                    self.plane, cmd == 'G2');
        break;

      case 'G17':   self.plane       = 'xy';  break;
      case 'G18':   self.plane       = 'xz';  break;
      case 'G19':   self.plane       = 'yz';  break;
      case 'G20':   self.setUnits(false);     break;
      case 'G21':   self.setUnits(true);      break;
      case 'G90':   self.relative    = false; break;
      case 'G90.1': self.arcRelative = false; break;
      case 'G91':   self.relative    = true;  break;
      case 'G91.1': self.arcRelative = true;  break;
      case 'M2':    self.done        = true;  break;
      }

      self.position = next;
      self.free = nextFree;
    }
    self.rot = nextRot;
  }


  // Guarantee usable bounds even when the file produced no motion at all
  // (bounds stay {min:{}, max:{}} — every axis undefined) or only a single
  // point (zero extent). Undefined axes turn the viewer's center/zoom math
  // into NaN, and zero extent computes a camera placed exactly at its own
  // orbit target (radius 0) — either way OrbitControls goes completely
  // dead: rotate, pan and zoom all collapse and the view is frozen.
  function normalizeBounds() {
    var axes = ['x', 'y', 'z'];
    var extent = 0;
    for (var i = 0; i < 3; i++) {
      var a = axes[i];
      if (!isFinite(self.bounds.min[a])) self.bounds.min[a] = 0;
      if (!isFinite(self.bounds.max[a])) self.bounds.max[a] = 0;
      extent = Math.max(extent, self.bounds.max[a] - self.bounds.min[a]);
    }
    if (!extent) {
      for (var i = 0; i < 3; i++) {
        var a = axes[i];
        self.bounds.min[a] -= 1;
        self.bounds.max[a] += 1;
      }
    }
  }

  // Work through the file in slices of about SLICE_MS, handing control back
  // to the browser between slices so it can paint and take input. This used
  // to be 1000 lines and then a fixed 10 ms pause, which on a large file
  // added up to seconds of doing nothing.
  var SLICE_MS = 30;

  self.process = function (done) {
    var sliceStart = performance.now();
    while (!self.done && self.lines < self.gcode.length) {
      self.processLine(self.gcode[self.lines]);
      self.lines += 1;
      // Reading the clock every line would cost more than it saves.
      if ((self.lines & 127) === 0 && performance.now() - sliceStart >= SLICE_MS) break;
    }

    callbacks.progress(self.lines / self.gcode.length);

    if (!self.done && self.lines < self.gcode.length) {
      // Let the viewer paint what there is so far.
      if (callbacks.partial) callbacks.partial();
      setTimeout(function () {self.process(done)}, 0);
    }

    else {
      if (!self.commands) self.addError('error', 'No commands.');
      self.flushBuffer();
      normalizeBounds();
      self.loaded = true;
      console.log('Path distance:', self.distance.toFixed(2),
                  'duration:', self.duration.toFixed(2) + 's');
      done();
    }
  }


  self.load = function (gcode, done) {
    console.log('Path loading');

    if (typeof gcode !== 'string' || gcode  === '') {
      self.addError('error', 'No commands; or, Vectric file with mis-matched Units.');
      normalizeBounds();
      done();
      return;
    }

    self.gcode = gcode.split('\n');
    self.rot = [0, 0];
    self.angle = 0;
    self.machineState = null;
    self.machineBounds = {min: {}, max: {}};
    var kind = detectRotary(self.gcode);
    self.fiveAxis = kind && kind.fiveAxis ? (self.fiveAxisSettings || FiveAxis.settings()) : null;
    self.rotary = kind && !kind.fiveAxis ? kind : null;
    if (self.rotary || self.fiveAxis) {
      // These are drawn on the work / by the tool tip, and the blank is
      // sized from where the axes go: they start from work zero as before.
      self.position = [0, 0, 0];
      self.free = [false, false, false];
      self.reaimable = false;
    }
    self.aimedStart = self.position.slice();
    // Order: the viewer's done() first (it builds the cone, among other
    // things), then reset() to put the cone at the starting location. The
    // reset has to wait for the end of processing: a file that takes more
    // than one slice is not loaded yet when process() returns, and a reset
    // then does nothing - the cone was left at the END of the file.
    self.process(function () {
      done();
      self.reset();
    });
  }


  function findMove(cmp, first, last) {
    if (typeof first == 'undefined') first = 0;
    if (typeof last == 'undefined') last = self.moves.length - 1;
    if (last < first) return undefined;

    if (first == last) return cmp(self.moves[first]) ? undefined : first;

    var mid = first + Math.floor((last - first) / 2);
    var result = cmp(self.moves[mid]);

    if (result < 0) return findMove(cmp, first, mid - 1);
    if (0 < result) return findMove(cmp, mid + 1, last);
    return mid;
  }


  function findMoveAtTime(time, first, last) {
    if (time <= 0) return 0;
    if (self.duration <= time) return self.moves.length - 1;

    function cmp(move) {return move.compareTime(time)}
    return findMove(cmp, first, last);
  }


  function findMoveAtLine(line, first, last) {
    if (line <= 0) return 0;
    if (self.lines < line) return self.moves.length - 1;

    function cmp(move) {return line - move.getLine()}
    var move = findMove(cmp, first, last);

    while (move && self.moves[move - 1].getLine() == line) move--;

    return move;
  }


  // Display the line number in the file's native language: SBP source line
  // if the GCode was simulated from an SBP file (sourceLine is the 0-based
  // pc, displayed 1-based), otherwise the GCode line as-is.
  function setCurrentLine(gcLine, sourceLine) {
    var displayed = (typeof sourceLine === 'number') ? (sourceLine + 1) : gcLine;
    self.codeLine.text(infoLine + displayed.toLocaleString());
  }
  self.setCurrentLine = setCurrentLine;

  // Helper: apply material removal for a range of moves
  function applyMaterialForMoves(fromMove, toMove) {
    if (!callbacks.materialUpdate || self.rotary || self.fiveAxis) return;
    for (var i = fromMove; i < toMove; i++) {
      var currentMove = self.moves[i];
      if (currentMove.rapid) continue;

      // Notify of per-move tool info if it changed
      if (currentMove.toolInfo && callbacks.materialToolChange) {
        callbacks.materialToolChange(currentMove.toolInfo);
      }

      if (currentMove.type === 'arc') {
        var arcLength = currentMove.getLength();
        var samplesPerInch = 1500;
        var numSegments = Math.max(15, Math.ceil(arcLength * samplesPerInch));
        var prevPos = currentMove.start;

        for (var seg = 1; seg <= numSegments; seg++) {
          var t = seg / numSegments;
          var segTime = currentMove.startTime + t * currentMove.getDuration();
          var currentPos = currentMove.getPositionAt(segTime);
          callbacks.materialUpdate(prevPos, currentPos, true);
          prevPos = currentPos;
        }
      } else {
        callbacks.materialUpdate(currentMove.start, currentMove.end, false);
      }
    }
  }

  // Apply all material removal at once (called after path loads).
  // Material shows the final cut result immediately; animation only moves the tool.
  // Collect move segments for the segment-indexed material computation
  function collectSegments() {
    var segments = [];
    var currentDia = 0.25;
    var currentType = 'flat';
    var currentAngle = 90;

    for (var i = 0; i < self.moves.length; i++) {
      var m = self.moves[i];
      if (m.rapid) continue;
      if (m.toolInfo) {
        if (m.toolInfo.toolDiameter) currentDia = m.toolInfo.toolDiameter;
        if (m.toolInfo.toolType) currentType = m.toolInfo.toolType;
        if (m.toolInfo.vbitAngle) currentAngle = m.toolInfo.vbitAngle;
      }
      segments.push({
        start: m.start, end: m.end,
        toolType: currentType, toolDia: currentDia, vbitAngle: currentAngle
      });
    }
    return segments;
  }

  // Apply all material: async with progress callback
  self.applyAllMaterial = function(onProgress, onDone) {
    if (!self.loaded || !self.moves.length) { if (onDone) onDone(); return; }

    var segments = collectSegments();

    if (callbacks.materialComputeFromSegments) {
      callbacks.materialComputeFromSegments(segments,
        onProgress || null,
        function() {
          if (callbacks.materialForceUpdate) callbacks.materialForceUpdate();
          if (onDone) onDone();
        }
      );
    } else {
      applyMaterialForMoves(0, self.moves.length);
      if (callbacks.materialForceUpdate) callbacks.materialForceUpdate();
      if (onDone) onDone();
    }
  };

  // Apply material in chunks so the UI stays responsive.
  // Calls onDone() when complete; updates the mesh periodically.
  self.applyAllMaterialChunked = function(chunkSize, onDone) {
    if (!self.loaded || !self.moves.length) { if (onDone) onDone(); return; }
    var total = self.moves.length;
    var pos = 0;
    var chunkCount = 0;
    chunkSize = chunkSize || 500;

    function processChunk() {
      var end = Math.min(pos + chunkSize, total);
      applyMaterialForMoves(pos, end);
      pos = end;
      chunkCount++;
      if (pos < total) {
        setTimeout(processChunk, 0);
      } else {
        // Build sparse mesh only once at the end
        if (callbacks.materialForceUpdate) callbacks.materialForceUpdate(true);
        if (onDone) onDone();
      }
    }
    processChunk();
  };

  self.setMoveTime = function(time) {
    if (!self.loaded || !self.moves.length) return;

    var nextMove = findMoveAtTime(time);
    var move     = self.moves[nextMove];
    var start    = move.start;
    var p        = move.getPositionAt(time);

    if (nextMove < self.lastMove) {
      // --- REWIND: scrubbing backward ---
      for (var i = nextMove; i <= self.lastMove && i < self.moves.length; i++)
        self.moves[i].setDone(false);

      for (var i = 0; i < nextMove; i++)
        self.moves[i].setDone(true);

    } else if (nextMove > self.lastMove) {
      // --- FORWARD ---
      for (var i = self.lastMove; i < nextMove; i++)
        self.moves[i].setDone(true);
    }

    // Current line
    var verts = self.currentLine.geometry.vertices;
    verts[0].fromArray(start);
    verts[1].fromArray(p);
    self.currentLine.geometry.verticesNeedUpdate = true;
    self.currentLine.visible = true;

    move.setStart(p);
    if (self.lastMove != nextMove) {
      var last = self.moves[self.lastMove];
      last.setStart(last.start)
    }

    // Rotary files: the indexer angle at this instant, for turning the work.
    if ((self.rotary || self.fiveAxis) && move.rot0) {
      var frac = move.getDuration() ? (time - move.startTime) / move.getDuration() : 1;
      frac = Math.max(0, Math.min(1, frac));
      var lerp = function (u, v) { return u + (v - u) * frac; };
      // Indexer angle, and all five axis values for the 5-axis head.
      var ri = self.rotary ? self.rotary.ri : 1;
      self.angle = lerp(move.rot0[ri], move.rot1[ri]);
      self.machineState = [lerp(move.m0[0], move.m1[0]), lerp(move.m0[1], move.m1[1]),
                           lerp(move.m0[2], move.m1[2]),
                           lerp(move.rot0[0], move.rot1[0]), lerp(move.rot0[1], move.rot1[1])];
    }

    callbacks.position(p);

    setCurrentLine(move.getLine(), self.hasSourceLines ? move.sourceLine : undefined);

    // Force final material update when simulation completes
    // DO NOT AUTO-RESET - User wants to explore the result!
    if (time >= self.duration && callbacks.materialForceUpdate && !self.rotary && !self.fiveAxis) {
      callbacks.materialForceUpdate();
    }
    
    self.lastMove = nextMove;
    self.moveTime = time;
  }


  self.setMoveLinePosition = function(line, position) {
    if (!self.loaded) return;
    self.pause();

    var move = findMoveAtLine(line);

    if (typeof position == 'undefined') {
      self.setMoveTime(self.moves[move].getStartTime());
      setCurrentLine(line, self.hasSourceLines ? self.moves[move].sourceLine : undefined);
      return;
    }

    var minDist = undefined;
    var minMove = undefined;
    for (var i = move; i < self.moves.length; i++) {
      if (self.moves[i].getLine() != line) break;

      var dist = self.moves[i].distanceTo(position);
      if (typeof minDist == 'undefined' || dist < minDist) {
        minMove = i;
        minDist = dist;
      }
    }

    if (minMove !== undefined)  {
      var time = self.moves[minMove].timeNearest(position);
      self.setMoveTime(time);
    }

    var srcMove = (minMove !== undefined ? self.moves[minMove] : self.moves[move]);
    setCurrentLine(line, self.hasSourceLines ? srcMove.sourceLine : undefined);
  }


  var grey = [0.35, 0.35, 0.35];
  var highlight = [0, 1, 0]; // green

  // Highlight an operation's moves in green and grey out everything else.
  // srcStart/srcEnd are 0-based source line numbers.
  // Pass null to clear highlighting and restore normal colors.
  self.highlightSourceLineRange = function(srcStart, srcEnd) {
    if (!self.loaded) return;
    self.pause();
    for (var i = 0; i < self.moves.length; i++) {
      var m = self.moves[i];
      if (m.hidden) continue;
      if (srcStart !== null && m.sourceLine >= srcStart && m.sourceLine <= srcEnd) {
        m.setColor(highlight);
      } else if (srcStart !== null) {
        m.setColor(grey);
      } else {
        // Restore normal colors
        m.setColor(m.rapid ? red : green);
      }
    }
    // Position tool at start of highlighted range
    if (srcStart !== null) {
      for (var i = 0; i < self.moves.length; i++) {
        if (self.moves[i].sourceLine >= srcStart) {
          self.lastMove = i;
          self.moveTime = self.moves[i].getStartTime();
          var move = self.moves[i];
          var verts = self.currentLine.geometry.vertices;
          verts[0].fromArray(move.start);
          verts[1].fromArray(move.start);
          self.currentLine.geometry.verticesNeedUpdate = true;
          self.currentLine.visible = true;
          callbacks.position(move.start);
          break;
        }
      }
    }
    if (callbacks.update) callbacks.update();
  };

  self.setMoveToEnd = function () {
    if (!self.loaded) return;
    self.pause();
    self.setMoveTime(self.duration);
    var lastMove = self.moves[self.moves.length - 1];
    setCurrentLine(self.lines, self.hasSourceLines && lastMove ? lastMove.sourceLine : undefined);
  }


  function isRunning() {return typeof self.animationFrame != 'undefined'}


  function setRunning(running) {
    if (running) self.preview.addClass('running');
    else self.preview.removeClass('running');
  }


  function animate() {
    var timeDiff = util.now() - self.startTime;
    var time = self.offsetTime + timeDiff * self.speed;

    if (self.duration <= time) time = self.duration;
    self.setMoveTime(time);

    if (time == self.duration) self.pause();
    else self.animationFrame = window.requestAnimationFrame(animate);
  }


  self.play = function () {
    setRunning(true);
    if (self.duration <= self.moveTime) self.reset();
    self.offsetTime = self.moveTime;
    self.startTime  = util.now();
    if (!isRunning()) animate();
  }


  self.pause = function () {
    if (!isRunning()) return;
    setRunning(false);
    window.cancelAnimationFrame(self.animationFrame);
    self.animationFrame = undefined;
  }


  // ---- Where the path starts ------------------------------------------
  // A run of the file starts with the tool wherever it is, so the path
  // starts at the tool's current work location (the viewer hands it in from
  // the machine status), not at 0,0,0. clearPath() starts each load there.
  //
  // Until the file has given an axis an absolute value, that axis of every
  // point depends on the start: a file that opens with a Z-only move makes
  // it at the tool's X/Y. Those are the "lead-in" moves. self.free says
  // which axes are still in that state while the file is processed, and a
  // lead-in move keeps it for each of its ends (free0 / free1).
  //
  // If the tool is moved after the load (Keypad, another job), the lead-in
  // moves are slid over to the new start. That is done only while the path
  // stands at its beginning - otherwise it waits for the next reset() -
  // because every later move's time shifts with the lead-in's length.
  self.setStartPosition = function (p) {
    self.startPosition = [p[0], p[1], p[2]];
    if (!self.loaded) {
      // Nothing processed yet: the coming load starts from here. In the
      // middle of a load it is picked up by the reset() that ends the load.
      if (!self.lines && !self.moves.length) self.position = self.startPosition.slice();
      return;
    }
    if (self.moveTime === 0 && !isRunning() && applyStartPosition())
      self.setMoveTime(0);                   // cone and current line to the new start
  }

  // A lead-in point as it would be had the tool started at work zero.
  function jobPoint(p, free) {
    var q = [];
    for (var i = 0; i < 3; i++) q.push(p[i] - (free[i] ? self.aimedStart[i] : 0));
    return q;
  }

  // Slide the lead-in moves over to startPosition. Not done (the path keeps
  // the start it was loaded with) when the lead-in cuts sideways or holds an arc, or
  // for rotary / 5-axis files - see self.reaimable. The job's extents do
  // not change: they never included the start. Returns true if moves changed.
  function applyStartPosition() {
    if (!self.loaded || !self.moves.length || !self.reaimable) return false;
    var delta = [], moved = false;
    for (var k = 0; k < 3; k++) {
      delta.push(self.startPosition[k] - self.aimedStart[k]);
      if (Math.abs(delta[k]) > 1e-6) moved = true;
    }
    if (!moved || !self.moves[0].free0) return false;

    var dt = 0;                               // how much later moves now start
    var i;
    for (i = 0; i < self.moves.length && self.moves[i].free0; i++) {
      var move = self.moves[i];
      var wasLength = move.getLength();
      var wasDuration = move.getDuration();
      var start = move.start.slice(), end = move.end.slice();
      for (k = 0; k < 3; k++) {
        if (move.free0[k]) start[k] += delta[k];
        if (move.free1[k]) end[k] += delta[k];
      }
      move.start = start;
      move.end = end;
      move.setVector(0, 0, start);
      move.setVector(0, 3, end);
      move.length = util.distance(start, end);
      move.startTime += dt;
      dt += move.getDuration() - wasDuration;
      move.endTime = move.startTime + move.getDuration();
      self.distance += move.getLength() - wasLength;
    }
    for (; i < self.moves.length; i++) {
      self.moves[i].startTime += dt;
      self.moves[i].endTime += dt;
    }
    self.duration += dt;
    self.aimedStart = self.startPosition.slice();
    if (callbacks.duration) callbacks.duration(self.duration);
    return true;
  }


  self.reset = function () {
    self.pause();

    // lastMove is 0 even when the file produced no moves at all - guard so
    // an empty path doesn't throw here and abort the viewer's load flow.
    for (var i = 0; i <= self.lastMove && i < self.moves.length; i++)
      self.moves[i].setDone(false);

    applyStartPosition();                    // the tool may have been moved since
    self.setMoveTime(0);
//    self.currentLine.visible = false;    //  don't hide notes on file unit
//    self.codeLine.text('');
  }


  function setSpeed (speed) {
    self.speed = speed;
    cookie.set('speed', speed);

    if (isRunning()) {
      self.pause();
      self.play();
    }
  }


  self.lastMove    = 0;
  self.speed       = 1;
  self.offsetTime  = 0;
  self.moveTime    = 0;
  self.moves       = [];
  self.buffers     = [];
  self.lines       = 0;
  self.distance    = 0;
  self.duration    = 0;
  self.bounds      = {min: {}, max: {}};
  self.position    = [0, 0, 0];
  self.startPosition = [0, 0, 0];             // see "Where the path starts"
  self.aimedStart  = [0, 0, 0];               // the start the moves are built from
  self.free        = [true, true, true];      // axes the file has not yet fixed
  self.segFree     = null;
  self.reaimable   = true;
  self.plane       = 'xy';
  self.done        = false;
  self.relative    = false;
  self.arcRelative = true;
  self.errors      = [];
  self.commands    = 0;
  self.currentSourceLine = 0;
  self.hasSourceLines = false;
  self.codeLine    = $('#preview .code-line');
  self.preview     = $('#preview');
  self.show        = parseInt(cookie.get('show-toolpath', 1)); // Default to visible

  // Playback speed
  self.speed = parseFloat(cookie.get('speed', 1));
  util.connectSetting('speed', self.speed, setSpeed);

  // THREE.js
  // Everything that belongs to the workpiece hangs off self.work, so the
  // viewer can turn it as one for rotary files.
  self.work = new THREE.Group();
  scene.add(self.work);

  self.obj = new THREE.Object3D();
  self.obj.visible = !!self.show;  // Respect initial setting
  self.work.add(self.obj);

  var material = new THREE.LineBasicMaterial({color: 0xff00ff});
  var geometry = new THREE.Geometry();
  geometry.vertices.push(new THREE.Vector3(0, 0, 0));
  geometry.vertices.push(new THREE.Vector3(0, 0, 0));
  self.currentLine = new THREE.Line(geometry, material);
  self.currentLine.visible = !!self.show;
  self.work.add(self.currentLine);

  // NEW: Add setShow method
  self.setShow = function(show) {
    self.show = show;
    if (self.obj) self.obj.visible = !!show;
    if (self.currentLine) self.currentLine.visible = !!show;
    cookie.set('show-toolpath', show ? 1 : 0);
    if (callbacks.update) callbacks.update();
  };

  util.connectSetting('show-toolpath', self.show, self.setShow);

  // Hide or show all moves whose sourceLine falls within a range
  self.setMovesVisibleBySourceLine = function(startLine, endLine, visible) {
    for (var i = 0; i < self.moves.length; i++) {
      var sl = self.moves[i].sourceLine;
      if (sl >= startLine && sl <= endLine) {
        self.moves[i].setHidden(!visible);
      }
    }
    if (callbacks.update) callbacks.update();
  };

  // Clear existing path data and THREE.js objects so we can reload
  self.clearPath = function() {
    self.pause();
    // Remove LineSegments meshes from the group (but keep self.obj in scene)
    while (self.obj.children.length > 0) {
      var child = self.obj.children[0];
      self.obj.remove(child);
      if (child.geometry) child.geometry.dispose();
      if (child.material) child.material.dispose();
    }
    self.moves       = [];
    self.buffers     = [];
    self.lines       = 0;
    self.distance    = 0;
    self.duration    = 0;
    self.bounds      = {min: {}, max: {}};
    self.position    = self.startPosition.slice();   // where the tool is, not 0,0,0
    self.aimedStart  = self.position.slice();
    self.free        = [true, true, true];
    self.segFree     = null;
    self.reaimable   = true;
    self.plane       = 'xy';
    self.done        = false;
    self.relative    = false;
    self.arcRelative = true;
    self.errors      = [];
    self.commands     = 0;
    self.currentSourceLine = 0;
    self.hasSourceLines = false;
    self.loaded      = false;
    self.lastMove    = 0;
    self.moveTime    = 0;
    self.offsetTime  = 0;
    self.fill        = 0;
    self.positions   = undefined;
    self.colors      = undefined;
    self.liveLines   = null;
    self.rot         = [0, 0];
    self.angle       = 0;
    self.machineState = null;
    self.rotary      = null;
    self.fiveAxis    = null;
    self.machineBounds = {min: {}, max: {}};
    self.work.rotation.set(0, 0, 0);
    self.work.position.set(0, 0, 0);
    self.currentLine.visible = false;
  };

  /**
   * Map a raycaster intersection on a LineSegments child back to a Move.
   * Returns the Move object, or null if not found.
   */
  self.getMoveAtIntersection = function(lineSegmentsObj, vertexIndex) {
    var bufferIndex = self.obj.children.indexOf(lineSegmentsObj);
    if (bufferIndex < 0) return null;
    var segmentIndex = Math.floor(vertexIndex / 2);
    var moveIndex = bufferIndex * buffer_size + segmentIndex;
    if (moveIndex < 0 || moveIndex >= self.moves.length) return null;
    return self.moves[moveIndex];
  };

  /**
   * Remove material along a path (IMPROVED for small arc handling)
   */
  self.removeMaterial = function(start, end, toolType) {
    if (!heightMap) {
      console.warn('Height map not initialized');
      return;
    }
    
    toolType = toolType || 'flat';
    
    // Calculate move distance
    var dx = end[0] - start[0];
    var dy = end[1] - start[1];
    var dz = end[2] - start[2];
    var xyDist = Math.sqrt(dx*dx + dy*dy);
    var totalDist = Math.sqrt(dx*dx + dy*dy + dz*dz);
    
    if (totalDist < 0.001) return;
    
    // DETECT PLUNGE: mostly vertical movement
    var isPlunge = (xyDist < toolDia * 0.1) && (Math.abs(dz) > toolDia * 0.5);
    
    // DETECT AXIS-ALIGNED MOVES (vertical or horizontal lines)
    var isAxisAligned = false;
    var axisAlignedTolerance = 0.001;
    
    if (Math.abs(dx) < axisAlignedTolerance && Math.abs(dy) > axisAlignedTolerance) {
      isAxisAligned = 'vertical';
    } else if (Math.abs(dy) < axisAlignedTolerance && Math.abs(dx) > axisAlignedTolerance) {
      isAxisAligned = 'horizontal';
    }
    
    // DETECT SMALL SEGMENTS that might be part of small arcs
    // If segment is short but not axis-aligned, it's probably part of a curve
    var isSmallArcSegment = (xyDist < toolDia * 2) && !isAxisAligned && !isPlunge;
    
    if (isPlunge) {
      // For plunges, single point update
      var toolX = start[0];
      var toolY = start[1];
      var toolZ = Math.min(start[2], end[2]);
      
      updateGridUnderTool(toolX, toolY, toolZ, toolType);
    } else if (isSmallArcSegment) {
      // NEW: For small arc segments, use VERY fine interpolation
      // This catches small arcs that are broken into few segments
      var steps = Math.max(8, Math.ceil(totalDist / (heightMap.xStep * 0.15))); // 15% of grid spacing
      
      for (var step = 0; step <= steps; step++) {
        var t = step / steps;
        var toolX = start[0] + dx * t;
        var toolY = start[1] + dy * t;
        var toolZ = start[2] + dz * t;
        
        updateGridUnderTool(toolX, toolY, toolZ, toolType);
      }
    } else if (isAxisAligned) {
      // For axis-aligned moves, use finer interpolation
      var steps = Math.max(5, Math.ceil(totalDist / (heightMap.xStep * 0.3)));
      
      for (var step = 0; step <= steps; step++) {
        var t = step / steps;
        var toolX = start[0] + dx * t;
        var toolY = start[1] + dy * t;
        var toolZ = start[2] + dz * t;
        
        updateGridUnderTool(toolX, toolY, toolZ, toolType);
      }
    } else {
      // For normal moves, standard interpolation
      var steps = Math.max(2, Math.ceil(totalDist / (toolDia * 0.5)));
      
      for (var step = 0; step <= steps; step++) {
        var t = step / steps;
        var toolX = start[0] + dx * t;
        var toolY = start[1] + dy * t;
        var toolZ = start[2] + dz * t;
        
        updateGridUnderTool(toolX, toolY, toolZ, toolType);
      }
    }
    
    var now = Date.now();
    if (isDirty && (now - lastUpdateTime) >= UPDATE_INTERVAL_MS) {
      console.log('Material update: ' + pendingUpdates + ' changes since last render');
      self.updateMesh();
      lastUpdateTime = now;
      isDirty = false;
      pendingUpdates = 0;
    }
  };
}
