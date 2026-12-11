/**
 * @author Joseph Coffland <joseph@cauldrondevelopment.com>
 *
 * Adapted from code written by Alex Canales.
 */

'use strict';


var util          = require('./util');
var cookie        = require('./cookie');
var Path          = require('./path');
var Dimensions    = require('./dimensions');
var Axes          = require('./axes');
var Grid          = require('./grid');
var Table         = require('./table');
var Tool          = require('./tool');
var Gui           = require('./gui');
var PointCloud    = require('./pointcloud');
var Material      = require('./material');
var FiveAxis      = require('./fiveaxis');  // ADD THIS

module.exports = function(container) {
  var self = this;

  const tableBounds = {   // Manages pushing and pulling around; Desktop for example
    max: {
        x: 24,
        y: 18,
        z: 1
    },
    min: {
        x: 0,
        y: 0,
        z: 0
    },
    loc: {
        x: 0,
        y: 0,
        z: 0
    },
    offloc: {
        x: 0,
        y: 0,
        z: 0
    }
  }


  // Renders the screen
  function render() {
    self.renderer.render(self.scene, self.camera);
    // Keep the ViewCube's CSS rotation in lockstep with whatever camera
    // is active — every visual update funnels through here.
    if (self._vcSync) self._vcSync();
  }


  self.refresh = function() {
    render();
    // In AR / overhead mode the camera is positioned manually (custom pose
    // from calibration or an explicit top-down ortho) and OrbitControls is
    // disabled. Calling controls.update() here would snap the camera back
    // onto its spherical math against a stale target/up, flipping the
    // render off the AR pose — visible whenever something inside a module
    // (e.g. material.disposeMesh) calls back into refresh during a rebuild.
    if (!self.ar || (!self.ar.enabled && !self.ar.overhead)) {
      self.controls.update();
    }
  }


  self.setTable = function(envelope, xoff, yoff, zoff) {    // getting data for table, grid, and offset from machine 0
      // The physical table spans machine 0..size; envelope min/max are soft
      // limits that include overtravel. Fall back to min..max for configs
      // predating envelope.xsize/ysize.
      var xsize = Number(envelope.xsize), ysize = Number(envelope.ysize);
      tableBounds.max.x = xsize > 0 ? xsize : envelope.xmax;
      tableBounds.min.x = xsize > 0 ? 0 : envelope.xmin;
      tableBounds.max.y = ysize > 0 ? ysize : envelope.ymax;
      tableBounds.min.y = ysize > 0 ? 0 : envelope.ymin;
      tableBounds.loc.x = (tableBounds.max.x - tableBounds.min.x) / 2;
      tableBounds.loc.y = (tableBounds.max.y - tableBounds.min.y) / 2;
      tableBounds.offloc.x = tableBounds.loc.x - xoff;      // keeping it simple by offsetting table not scene
      tableBounds.offloc.y = tableBounds.loc.y - yoff;
      tableBounds.offloc.z = zoff;
  }


  // Which axis the gantry beam spans (machine.gantry_axis), for the machine
  // model that marks the tool position.
  self.setGantryAxis = function (axis) {
      self.tool.setGantryAxis(axis);
  }


  // Soft-limit envelope and active work offsets, supplied by app.js.
  // Used to flag files whose cutting extents would exceed the machine envelope.
  var softLimits = null;

  // zCeiling: true when the Z ceiling is in force (see runtime/bounds.js zCeilingActive)
  self.setSoftLimits = function (envelope, g55x, g55y, g55z, units, zCeiling) {
      softLimits = {
          zCeiling: !!zCeiling,
          envelope: envelope,
          g55: { x: g55x || 0, y: g55y || 0, z: g55z || 0 },
          units: units || ''
      };
      drawKeepoutZones(); // offsets may have changed under existing zones
  }


  // Keep-out zones (machine.keepout.zones, machine coords, drawn in the
  // camera app), supplied by app.js alongside the soft limits. Rendered as
  // translucent red slabs on the table — the visible "why" behind amber
  // (rerouted) jogs. Scene is work coords: workCoord = machineCoord - g55.
  var keepoutZones = [];
  var keepoutGroup = null;

  self.setKeepoutZones = function (zones) {
      keepoutZones = zones || [];
      drawKeepoutZones();
  }

  function drawKeepoutZones() {
      if (keepoutGroup) {
          self.scene.remove(keepoutGroup);
          keepoutGroup = null;
      }
      if (!keepoutZones.length || !softLimits) {
          self.refresh();
          return;
      }
      var g55 = softLimits.g55;
      var defaultHeight = softLimits.units === 'mm' ? 25 : 1;
      keepoutGroup = new THREE.Group();
      var material = new THREE.MeshBasicMaterial({
          color: 0xc0392b,
          opacity: 0.3,
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
      });
      keepoutZones.forEach(function (z) {
          if (!z) return;
          var h = typeof z.z === 'number' && z.z > 0 ? z.z : defaultHeight;
          var mesh = null;
          if (z.type === 'rect') {
              var w = Math.abs(z.x1 - z.x0);
              var d = Math.abs(z.y1 - z.y0);
              if (!(w > 0) || !(d > 0)) return;
              mesh = new THREE.Mesh(new THREE.BoxBufferGeometry(w, d, h), material);
              mesh.position.set(
                  (z.x0 + z.x1) / 2 - g55.x,
                  (z.y0 + z.y1) / 2 - g55.y,
                  h / 2
              );
          } else if (z.type === 'poly' && z.pts && z.pts.length >= 3) {
              var shape = new THREE.Shape();
              shape.moveTo(z.pts[0][0] - g55.x, z.pts[0][1] - g55.y);
              for (var i = 1; i < z.pts.length; i++) {
                  shape.lineTo(z.pts[i][0] - g55.x, z.pts[i][1] - g55.y);
              }
              shape.closePath();
              mesh = new THREE.Mesh(
                  new THREE.ExtrudeBufferGeometry(shape, { depth: h, bevelEnabled: false }),
                  material
              );
          }
          if (mesh) keepoutGroup.add(mesh);
      });
      self.scene.add(keepoutGroup);
      self.refresh();
  }


  // bounds are in work coords; envelope is in machine coords.
  // machineCoord = workCoord + g55Offset
  function checkSoftLimits(bounds) {
      if (!self.gui) return;
      if (!softLimits || !softLimits.envelope || !bounds) {
          self.gui.hideSoftLimitWarning && self.gui.hideSoftLimitWarning();
          return;
      }
      var env = softLimits.envelope;
      var g55 = softLimits.g55;
      var violations = [];
      ['x', 'y'].forEach(function (a) {
          var bMin = bounds.min[a];
          var bMax = bounds.max[a];
          if (typeof bMin !== 'number' || typeof bMax !== 'number') return;
          var machineMin = bMin + g55[a];
          var machineMax = bMax + g55[a];
          var envMin = env[a + 'min'];
          var envMax = env[a + 'max'];
          if (typeof envMax === 'number' && machineMax > envMax) {
              violations.push({ axis: a, direction: 'max', overage: machineMax - envMax });
          }
          if (typeof envMin === 'number' && machineMin < envMin) {
              violations.push({ axis: a, direction: 'min', overage: envMin - machineMin });
          }
      });

      // Z only has a ceiling (table-base Z 0), in force when a Z limit input
      // is defined and table-base Z was set from it. No Z min check.
      var bMaxZ = bounds.max.z;
      if (softLimits.zCeiling && typeof bMaxZ === 'number' && bMaxZ + g55.z > 0.0005) {
          violations.push({ axis: 'z', direction: 'max', overage: bMaxZ + g55.z });
      }
      if (violations.length) {
          self.gui.showSoftLimitWarning(violations, softLimits.units);
      } else {
          self.gui.hideSoftLimitWarning && self.gui.hideSoftLimitWarning();
      }
  }


  // Called when the canvas or container has resized; scaling to available window.
  self.resize = function(width, height) {
    self.renderer.setSize(width, height);
    
    var aspect = width / height;
    
    // Update perspective camera
    self.perspectiveCamera.aspect = aspect;
    self.perspectiveCamera.updateProjectionMatrix();
    
    // Update orthographic camera
    var frustumSize = 100;  // Match the value used in resize()
    self.orthographicCamera.left = frustumSize * aspect / -2;
    self.orthographicCamera.right = frustumSize * aspect / 2;
    self.orthographicCamera.top = frustumSize / 2;
    self.orthographicCamera.bottom = frustumSize / -2;
    self.orthographicCamera.updateProjectionMatrix();
    
    // Update active camera
    self.camera.aspect = aspect;
    self.camera.updateProjectionMatrix();
    
    self.gui.resize(width, height);
    self.refresh();
    if (self.ar && (self.ar.enabled || self.ar.overhead)) {
      if (self._syncAROverlayDims) self._syncAROverlayDims();
      // While entering or animating AR/overhead, skip camera setup so
      // the in-flight transition can interpolate from / to the right
      // poses without being snapped to ortho or AR each resize tick.
      if (!self.ar._entering && !self.ar._animating) {
        if (typeof _setTopDownCamera === 'function') _setTopDownCamera();
        if (self.ar.overhead) {
          if (typeof _applyOverheadWarp === 'function') _applyOverheadWarp();
        } else {
          if (typeof _applyHomography === 'function') _applyHomography();
        }
      }
    }
  }


  function snapPlane(plane) {
    var bounds = self.path.bounds;
    var center = util.getCenter(bounds);
    var camera = util.getCenter(bounds);
    var dims = util.getDims(bounds);
    var zoom = 0.75 * util.maxDim(bounds) / Math.tan(Math.PI / 8);

    if (plane == 'yz') camera[0] += zoom + dims[0] / 2;
    else if (plane == 'xz') camera[1] -= zoom + dims[1] / 2;
    else if (plane == 'xy') camera[2] += zoom + dims[2] / 2;
    else {
      camera[1] -= (zoom + dims[1] / 2) / 1.4;
      camera[2] += (zoom + dims[2] / 2) / 1.4;
    }

    // If a view-axis button is clicked while AR / overhead is active, the user
    // means "get me back to a normal 3D view." Override _savedView with the
    // snap target so the AR exit teardown lands here instead of restoring the
    // pre-AR pose, then trigger the appropriate exit (which fades the overlay
    // and unchecks its toggle).
    if (self.ar && (self.ar.enabled || self.ar.overhead)) {
        var savedCamera = (self.ar._savedView && self.ar._savedView.camera)
            || self.perspectiveCamera || self.camera;
        var savedZoom = (self.ar._savedView && typeof self.ar._savedView.zoom === 'number')
            ? self.ar._savedView.zoom
            : (self.camera.zoom || 1);
        var savedIsOrtho = self.ar._savedView ? self.ar._savedView.isOrtho : self.isOrtho;
        self.ar._savedView = {
            camera: savedCamera,
            isOrtho: savedIsOrtho,
            pos:    { x: camera[0], y: camera[1], z: camera[2] },
            target: { x: center[0], y: center[1], z: center[2] },
            up:     { x: 0, y: 0, z: 1 },
            zoom: savedZoom,
        };
        if (self.ar.enabled)  self.exitAR();
        else                  self.exitOverhead();
        return;
    }

    var pos = self.controls.object.position;
    self.controls.reset();
    pos.set(camera[0], camera[1], camera[2]);
    self.controls.target.set(center[0], center[1], center[2]);
    self.refresh();
  }


  self.showX   = function () {snapPlane('yz')}
  self.showY   = function () {snapPlane('xz')}
  self.showZ   = function () {snapPlane('xy')}
  
  self.toggleView = function () {
    self.toggleOrtho();
  }

  self.toggleOrtho = function() {
    self.isOrtho = !self.isOrtho;
    
    console.log('Toggling ortho mode to:', self.isOrtho); // Debug log
    
    // Update CSS class on preview container - using jQuery for reliability
    if (self.isOrtho) {
      container.addClass('ortho-mode');
      //console.log('Added ortho-mode class'); // Debug log
    } else {
      container.removeClass('ortho-mode');
      //console.log('Removed ortho-mode class'); // Debug log
    }
    
    // Log to verify class was applied
    //console.log('Container has ortho-mode class:', container.hasClass('ortho-mode'));
    
    if (self.isOrtho) {
      // Switch to orthographic
      var currentPos = self.perspectiveCamera.position.clone();
      var currentTarget = self.controls.target.clone();
      
      self.orthographicCamera.position.copy(currentPos);
      self.orthographicCamera.lookAt(currentTarget);
      self.orthographicCamera.zoom = 2.0;
      self.orthographicCamera.near = self.orthoNearClip;
      self.orthographicCamera.updateProjectionMatrix();
      
      self.camera = self.orthographicCamera;
    } else {
      // Switch back to perspective
      var currentPos = self.orthographicCamera.position.clone();
      var currentTarget = self.controls.target.clone();
      
      self.perspectiveCamera.position.copy(currentPos);
      self.perspectiveCamera.lookAt(currentTarget);
      
      self.camera = self.perspectiveCamera;
    }
    
    // Update controls to use new camera
    self.controls.object = self.camera;
    self.controls.update();
    
    self.camera.updateProjectionMatrix();
    
    // Save the current view state
    self.saveViewState();
    
    self.refresh();
  }

  // Lighting direction (degrees). Cookie-persisted; updated from settings dialog.
  // Default azimuth is upper-left, elevation is low-raking so micro-relief
  // (toolpath cuts) casts visible shadows when the scene is viewed top-down.
  self.lightAzimuth = parseFloat(cookie.get('light-azimuth', 135));
  self.lightElevation = parseFloat(cookie.get('light-elevation', 25));

  function updateLights(bounds) {
    if (!bounds) bounds = self._lastLightBounds;
    if (!bounds) return;
    self._lastLightBounds = bounds;

    var center = util.getCenter(bounds);
    var dims = util.getDims(bounds);
    var distance = Math.max(dims[0], dims[1], dims[2]) + 10;

    var azim = self.lightAzimuth * Math.PI / 180;
    var elev = self.lightElevation * Math.PI / 180;
    var cosE = Math.cos(elev);
    var dx = distance * cosE * Math.cos(azim);
    var dy = distance * cosE * Math.sin(azim);
    var dz = distance * Math.sin(elev);

    self.light2.position.set(center[0] + dx, center[1] + dy, center[2] + dz);
    if (self.light2.target) {
      self.light2.target.position.set(center[0], center[1], center[2]);
      self.light2.target.updateMatrixWorld();
    }
  }


  function pathLoaded() {
    if (self.path.errors.length)
      self.gui.showErrors(self.path.errors);

    var bounds = self.path.bounds;

    // On first load, save the full-file bounds so operation filtering
    // doesn't shrink the material/camera to a subset's extents.
    var isFirstLoad = !self.originalBounds;
    if (isFirstLoad) {
      self.originalBounds = {
        min: { x: bounds.min.x, y: bounds.min.y, z: bounds.min.z },
        max: { x: bounds.max.x, y: bounds.max.y, z: bounds.max.z }
      };
    }

    // Likewise the lowest X/Y any cutting move reaches in the full file
    // (see stockExtentsXY).
    if (isFirstLoad) self.originalCutMin = cutMinXY();

    // Check the full-file extents against the machine soft-limit envelope.
    // A rotary file's drawn path is wrapped around the work, so its extents
    // say nothing about axis travel; check what the axes actually do.
    checkSoftLimits(self.path.rotary || self.path.fiveAxis ? self.path.machineBounds : self.originalBounds);

    // Always use original bounds for material, camera, and scene setup
    var sceneBounds = self.originalBounds;
    var size = util.maxDim(sceneBounds);

    updateLights(sceneBounds);
    self.dims.update(sceneBounds, self.isMetric());
    self.axes.update(size);
    self.tool.setBitDiameter(self.defaultTool.toolDiameter);
    self.tool.update(size, self.path.position, self.isMetric());

    // Lift toolpath fractionally so on-surface segments don't z-fight the stock top.
    if (self.path.obj) self.path.obj.position.z = self.isMetric() ? 0.13 : 0.005;

    // Initialize material simulation — values come from the effective accessors
    // (Setup overrides win over file metadata; file metadata wins over defaults).
    var stockThickness = getEffectiveStockThickness();
    var materialTop = getEffectiveZOrigin() === 'table' ? stockThickness : 0;

    // Expand bounds to include material block
    var stockXY = stockExtentsXY(sceneBounds);
    var materialBounds = {
      min: {
        x: stockXY.min.x,
        y: stockXY.min.y,
        z: materialTop - stockThickness  // Bottom of stock
      },
      max: {
        x: stockXY.max.x,
        y: stockXY.max.y,
        z: materialTop  // Top at Z=0
      }
    };

    // Align table surface with the bottom of the material
    var materialBottom = materialTop - stockThickness;
    self.table.setZZoff(materialBottom);
    buildRotaryStock();
    buildFiveAxis();
    self.tool.setBitDiameter(self.defaultTool.toolDiameter);
    self.tool.refresh();

    // Tool info is now per-operation; initial material diameter uses the first
    // operation's tool when available, falling back to the Setup default tool.
    var toolDia = self.defaultTool.toolDiameter || 0.25;
    if (self.operations && self.operations.length > 0 && self.operations[0].toolInfo) {
      toolDia = self.operations[0].toolInfo.toolDiameter || toolDia;
    }

    console.log('Initializing material:');
    console.log('  Top Z:', materialTop);
    console.log('  Bottom Z:', materialTop - stockThickness);
    console.log('  Thickness:', stockThickness);
    console.log('  Tool diameter:', toolDia);
    console.log('Path bounds Z: min=', bounds.min.z, 'max=', bounds.max.z);

    // Material initialization is handled by computeMaterialProgressive() below

    // Only set up camera on first load
    if (isFirstLoad && self.ar && (self.ar.enabled || self.ar.overhead)) {
      // A content reload can arrive while AR / overhead is active (Arrange
      // hands back the edited job with originalBounds nulled, making it a
      // "first load"). The current pose is solved from the camera
      // calibration, not the scene bounds — re-apply it instead of letting
      // the first-load framing below clobber the shared camera object.
      if (self.ar.overhead) {
        _setTopDownCamera();
        _applyOverheadWarp();
      } else {
        _applyARCamera();
      }
    } else if (isFirstLoad) {
      // Try to restore saved view state first
      var restored = self.restoreViewState();

      // If no saved state, position camera in ISO orientation
      if (!restored) frameISO(sceneBounds);
    }
    loadFrame = null;

    // Tag each move with tool info so the material simulation can switch
    // bit size/type per operation; with no parsed ops, every move inherits
    // the Setup default tool.
    if (self.path.moves.length) {
      tagMovesWithToolInfo();
    }

    // Save material params for progressive re-rendering
    self._materialParams = {
      bounds: materialBounds,
      thickness: stockThickness,
      toolDia: toolDia,
      materialTop: materialTop
    };

    // Compute material with progress bar
    computeMaterial(function() {
      buildNLineMap();
      self.gui.hideLoading();
      self.gui.setTimelineDuration(self.path.duration);
      self.refresh();
    });
  }

  // ---- Rotary (indexer) files ----------------------------------------
  // path.js draws the toolpath wrapped onto the workpiece. Here: a simple
  // round blank and chuck that turn with it, a fixed headstock, and the
  // turning of the whole work group to the indexer angle being played.
  var rotaryParts = [];

  function clearRotaryStock() {
    rotaryParts.forEach(function (o) {
      if (o.parent) o.parent.remove(o);
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    });
    rotaryParts = [];
  }

  function buildRotaryStock() {
    clearRotaryStock();
    var r = self.path.rotary;
    if (!r || !r.centre) return;

    var d = self.isMetric() ? 25.4 : 1;
    var along = r.axis;                         // 'x' or 'y'
    var mb = self.path.machineBounds;
    var lo = mb.min[along] - 1 * d, hi = mb.max[along] + 1 * d;
    var length = hi - lo;
    // The deepest cut is the largest round that is certainly still there.
    var radius = r.minRadius > 0 ? r.minRadius * 0.99 : 0;
    var outer = Math.max(r.maxRadius || 0, radius, 0.5 * d);

    function place(mesh, centreAlong, parent) {
      if (along === 'x') mesh.rotation.z = Math.PI / 2;   // cylinder axis Y -> X
      mesh.position.set(r.centre[0], r.centre[1], r.centre[2]);
      mesh.position[along] = centreAlong;
      parent.add(mesh);
      rotaryParts.push(mesh);
    }

    if (radius > 0) {
      place(new THREE.Mesh(
        new THREE.CylinderBufferGeometry(radius, radius, length, 48),
        new THREE.MeshPhongMaterial({color: 0xd4b585, shininess: 10})),
        (lo + hi) / 2, self.path.work);
    }

    // Chuck turns with the work; the headstock behind it does not.
    var chuckLen = 1 * d, chuckR = outer * 0.6 + 0.5 * d;
    place(new THREE.Mesh(
      new THREE.CylinderBufferGeometry(chuckR, chuckR, chuckLen, 6),
      new THREE.MeshPhongMaterial({color: 0x4a4a4a, shininess: 30})),
      lo - chuckLen / 2, self.path.work);

    var headLen = 3 * d, headSize = 2 * chuckR + 1 * d;
    var head = new THREE.Mesh(
      new THREE.BoxBufferGeometry(headSize, headLen, headSize),
      new THREE.MeshPhongMaterial({color: 0x1f3a6e, shininess: 30}));
    place(head, lo - chuckLen - headLen / 2, self.scene);

    // The table sits under the indexer, not through the middle of the work.
    self.table.setZZoff(r.centre[2] - headSize / 2);
  }

  // Turn the work to the angle being played and return where the tool is
  // on the machine for a path position given on the workpiece.
  function placeRotaryWork(position) {
    var r = self.path.rotary;
    if (!r || !r.centre) return position;
    var work = self.path.work;
    var c = new THREE.Vector3(r.centre[0], r.centre[1], r.centre[2]);
    work.quaternion.setFromAxisAngle(r.axisVector, self.path.workAngle(self.path.angle));
    // Rotation about the axis through c, not through the origin.
    work.position.copy(c).sub(c.clone().applyQuaternion(work.quaternion));
    return self.path.unwrapPoint(position, self.path.angle);
  }


  // ---- 5-axis files ---------------------------------------------------
  // Ported from the ShopBot Labs 5-axis visualizer: the path is the trail
  // of the tool tip, a second trail follows the A/B pivot, and the machine
  // is drawn with its turret and tilting spindle.
  var fiveModel = null;
  var pivotTrail = null;
  var fiveSettings = null;

  // What the A and B axes are fitted with (machine.a_axis_use / b_axis_use):
  // decides whether a file that turns them is drawn as indexer work, as
  // 5-axis work, or flat (a tangential knife). See path.js rotaryKind.
  self.setAxisUse = function (a, b) {
    self.path.setAxisUse(a, b);
  }

  self.setFiveAxis = function (config, units) {
    var k = FiveAxis.settings(config, units === 'mm' ? 25.4 : 1);
    // The Z column is as long as the machine's Z travel unless told otherwise.
    var env = softLimits && softLimits.envelope;
    if (!(config && config.zTravel) && env && isFinite(env.zmax - env.zmin) && env.zmax > env.zmin)
      k.zTravel = env.zmax - env.zmin;
    fiveSettings = k;
    self.path.fiveAxisSettings = k;
  }

  function machineStyle() { return cookie.get('machine-style', 'outlined'); }

  function clearFiveAxis() {
    if (fiveModel) FiveAxis.dispose(fiveModel);
    fiveModel = null;
    if (pivotTrail) {
      self.scene.remove(pivotTrail);
      pivotTrail.geometry.dispose();
      pivotTrail.material.dispose();
    }
    pivotTrail = null;
  }

  function buildFiveAxis() {
    clearFiveAxis();
    var k = self.path.fiveAxis;
    self.tool.setHidden(!!k);
    if (!k) return;

    // Gantry posts stand at the table's Y edges; the tip is on the table
    // at height zero.
    self.table.setZZoff(0);
    var table = self.table.table;
    var half = table.geometry.parameters.height / 2;
    fiveModel = FiveAxis.buildMachine(k, table.position.y - half, table.position.y + half);
    FiveAxis.setStyle(fiveModel, machineStyle());
    fiveModel.root.visible = !!parseInt(cookie.get('show-machine', 1));
    self.scene.add(fiveModel.root);

    // Pivot trail, set slightly aside so it does not hide the tip trail
    // where the two coincide.
    var moves = self.path.moves, pts = [];
    for (var i = 0; i < moves.length; i++) {
      var mv = moves[i];
      if (!mv.m0 || mv.rapid) continue;
      [[mv.m0, mv.rot0], [mv.m1, mv.rot1]].forEach(function (e) {
        var p = FiveAxis.pivot(FiveAxis.tune([e[0][0], e[0][1], e[0][2], e[1][0], e[1][1]], k), k);
        pts.push(p[0] + 0.15 * k.unit, p[1], p[2]);
      });
    }
    var geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    pivotTrail = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({color: 0x4488ff}));
    pivotTrail.frustumCulled = false;
    pivotTrail.visible = !!parseInt(cookie.get('show-pivot', 1));
    self.scene.add(pivotTrail);

    placeFiveAxis();
  }

  function placeFiveAxis() {
    var k = self.path.fiveAxis;
    if (!k || !fiveModel) return;
    var m = self.path.machineState || [0, 0, 0, 0, 0];
    FiveAxis.updateMachine(fiveModel, FiveAxis.tune(m, k), k);
  }

  util.connectSetting('machine-style', machineStyle(), function (style) {
    cookie.set('machine-style', style);
    if (fiveModel) FiveAxis.setStyle(fiveModel, style);
    self.refresh();
  });

  // The bottom-bar Machine toggle hides the 5-axis machine too (the tool
  // widget owns the setting and its cookie).
  util.connectSetting('show-machine', parseInt(cookie.get('show-machine', 1)), function (show) {
    if (fiveModel) fiveModel.root.visible = !!show;
    self.refresh();
  });

  util.connectSetting('show-pivot', parseInt(cookie.get('show-pivot', 1)), function (show) {
    cookie.set('show-pivot', show ? 1 : 0);
    if (pivotTrail) pivotTrail.visible = !!show;
    self.refresh();
  });


  function computeMaterial(onDone) {
    if (!self.material || !self.path || !self._materialParams) {
      if (onDone) onDone();
      return;
    }
    if (self.path.rotary || self.path.fiveAxis) {
      // The height-map stock cannot represent turned or tilted-tool work.
      self.material.clear();
      if (onDone) onDone();
      return;
    }
    var p = self._materialParams;
    // Show the loading message immediately so the user gets feedback while
    // the worker builds the initial uncut mesh (previously the UI froze with
    // no indication). initialize is now async; chain the rest in its callback.
    self.gui.showLoading('Preparing material\u2026');
    self.material.initialize(p.bounds, p.thickness, p.toolDia, p.materialTop, function () {
      // Sync the current light direction into the freshly-built mesh's hillshade.
      applyLightDirectionToMaterial();
      self.gui.showLoading('Computing material\u2026');
      self.path.applyAllMaterial(
        function(progress) {
          var pct = Math.round(progress * 100);
          self.gui.showLoading('Computing material\u2026 <progress max="100" value="' + pct + '"></progress>');
        },
        function() {
          if (onDone) onDone();
        }
      );
    });
  }

  // Lowest X and Y reached by any cutting (non-rapid) move in the loaded
  // path, or null if nothing cuts.
  function cutMinXY() {
    var moves = self.path && self.path.moves;
    if (!moves || !moves.length) return null;
    var minX = Infinity, minY = Infinity;
    for (var i = 0; i < moves.length; i++) {
      var m = moves[i];
      if (m.rapid) continue;
      if (m.start[0] < minX) minX = m.start[0];
      if (m.end[0]   < minX) minX = m.end[0];
      if (m.start[1] < minY) minY = m.start[1];
      if (m.end[1]   < minY) minY = m.end[1];
    }
    if (!isFinite(minX) || !isFinite(minY)) return null;
    return { x: minX, y: minY };
  }

  // X/Y extents of the stock drawn for the material preview.
  //
  // The previewer does not know the real sheet, so the stock is the path's
  // extents plus a margin, there to show the full width of cuts that run
  // along the edge of the path and a little material around them.
  //
  // On the low side that margin used to push the stock past work zero. With
  // X/Y zeroed at the corner of the sheet (the usual case) that made the
  // stock hang off the edge of the table and look off-centre. So: on an axis
  // where no cutting move goes below zero, the stock stops at zero. Where a
  // cut does go negative (work zero in the middle of the part), the margin
  // is kept so nothing is lopped off.
  var STOCK_MARGIN = 0.5;
  function stockExtentsXY(sceneBounds) {
    var out = {
      min: { x: sceneBounds.min.x - STOCK_MARGIN, y: sceneBounds.min.y - STOCK_MARGIN },
      max: { x: sceneBounds.max.x + STOCK_MARGIN, y: sceneBounds.max.y + STOCK_MARGIN }
    };
    var cutMin = self.originalCutMin;
    ['x', 'y'].forEach(function (a) {
      // No cutting moves at all: go by every move, rapids included.
      var lowest = cutMin ? cutMin[a] : sceneBounds.min[a];
      if (lowest >= -1e-6 && out.min[a] < 0 && out.max[a] > 0) out.min[a] = 0;
    });
    return out;
  }

  // Assign toolInfo from operations to each move based on sourceLine ranges.
  // Moves with no matching op (or all moves when there are no parsed ops)
  // fall back to the Setup default tool so the material simulation reflects
  // user-set bit type/diameter even when the file has no operation metadata.
  function tagMovesWithToolInfo() {
    var moves = self.path && self.path.moves;
    if (!moves || !moves.length) return;
    var fallback = {
      toolType: self.defaultTool.toolType,
      toolDiameter: self.defaultTool.toolDiameter,
      vbitAngle: self.defaultTool.vbitAngle
    };
    var ops = self.operations || [];
    if (ops.length === 0 || !self.path.hasSourceLines) {
      for (var i = 0; i < moves.length; i++) moves[i].toolInfo = fallback;
      return;
    }
    // Build sorted list of operation ranges (0-based source lines)
    var ranges = [];
    for (var i = 0; i < ops.length; i++) {
      ranges.push({
        start: ops[i].startLine - 1,
        end: ops[i].endLine - 1,
        toolInfo: ops[i].toolInfo
      });
    }
    for (var i = 0; i < moves.length; i++) {
      var sl = moves[i].sourceLine;
      var matched = false;
      for (var r = 0; r < ranges.length; r++) {
        if (sl >= ranges[r].start && sl <= ranges[r].end) {
          moves[i].toolInfo = ranges[r].toolInfo;
          matched = true;
          break;
        }
      }
      if (!matched) moves[i].toolInfo = fallback;
    }
  }


  // Point the camera at `b` in the default ISO orientation.
  function frameISO(b) {
    var size = util.maxDim(b);
    var center = util.getCenter(b);
    var dims = util.getDims(b);
    var zoom = 0.75 * size / Math.tan(Math.PI / 8);

    var camera = [center[0], center[1], center[2]];
    camera[1] -= (zoom + dims[1] / 2) / 1.4;
    camera[2] += (zoom + dims[2] / 2) / 1.4;

    self.controls.reset();
    self.camera.position.set(camera[0], camera[1], camera[2]);
    self.controls.target.set(center[0], center[1], center[2]);

    // Apply zoom and near plane if in ortho mode
    if (self.isOrtho) {
      self.orthographicCamera.zoom = 2.0;
      self.orthographicCamera.near = self.orthoNearClip;
      self.orthographicCamera.updateProjectionMatrix();
    }

    self.controls.update();
  }

  // ---- Painting the path while the file is still being processed ----
  //
  // The path's line buffers are in the scene as they fill (path.js), so all
  // this has to do is aim the camera and redraw now and then.

  // Extents the engine recorded for the job when it was queued (set by the
  // app before the g-code arrives). Lets the camera be aimed at the whole
  // job from the first paint instead of chasing the path as it grows.
  var expectedBounds = null;
  self.setExpectedBounds = function (b) {
    expectedBounds = usableBox(b) ? b : null;
  };

  // What the camera was last aimed at during this load: a box, or
  // 'restored' when a saved view was put back. Cleared when the load ends.
  var loadFrame = null;
  var lastLoadPaint = 0;
  // Redraws get more expensive as the path grows; a few a second is plenty
  // to watch it arrive and keeps a weak GPU from slowing the load.
  var LOAD_PAINT_MS = 200;

  function usableBox(b) {
    if (!b || !b.min || !b.max) return false;
    return ['x', 'y', 'z'].every(function (a) {
      return typeof b.min[a] === 'number' && isFinite(b.min[a]) &&
             typeof b.max[a] === 'number' && isFinite(b.max[a]);
    }) && (b.max.x > b.min.x || b.max.y > b.min.y || b.max.z > b.min.z);
  }

  // Is box `inner` inside box `outer`, give or take `slack` of outer's size?
  function boxContains(outer, inner, slack) {
    return ['x', 'y', 'z'].every(function (a) {
      var pad = slack * Math.max(outer.max[a] - outer.min[a], 1e-6) + 1e-6;
      return inner.min[a] >= outer.min[a] - pad && inner.max[a] <= outer.max[a] + pad;
    });
  }

  function copyBox(b) {
    return { min: { x: b.min.x, y: b.min.y, z: b.min.z }, max: { x: b.max.x, y: b.max.y, z: b.max.z } };
  }

  function frameWhileLoading() {
    // Only the first load of a file aims the camera (as in pathLoaded); a
    // reload for operation filtering keeps the view. AR / overhead poses
    // come from the camera calibration and must not be touched.
    if (self.originalBounds) return;
    if (self.ar && (self.ar.enabled || self.ar.overhead)) return;
    if (loadFrame === 'restored') return;

    var sofar = self.path.bounds;
    if (!usableBox(sofar)) return;

    if (loadFrame === null && self.restoreViewState()) {
      loadFrame = 'restored';
      return;
    }

    // Prefer the job's recorded extents, unless the path has already left
    // them (different units, or a file changed since it was queued).
    var want = expectedBounds && boxContains(expectedBounds, sofar, 0.1) ? expectedBounds : sofar;
    if (loadFrame && boxContains(loadFrame, want, 0.02)) return;
    loadFrame = copyBox(want);
    frameISO(loadFrame);
  }

  function pathPartial() {
    var now = performance.now();
    if (now - lastLoadPaint < LOAD_PAINT_MS) return;
    lastLoadPaint = now;
    try {
      self.path.showProgress();
      frameWhileLoading();
      self.refresh();
    } catch (e) {
      // Painting early is a nicety; the load itself must carry on.
      console.warn('Progressive path paint failed:', e);
    }
  }

  function pathProgress(progress) {
    self.gui.showLoadingProgress(progress);
    self.refresh();
  }


  // Build N-number → first move index lookup table after gcode is loaded.
  //
  // Two different N-numbering schemes in use depending on file type:
  //   SBP files:   emit_gcode() embeds N = (SBP_pc + 20), so loaded gcode has
  //                N-numbers that map to SBP source commands (N20=cmd0, N21=cmd1 ...)
  //   GCode files: loaded gcode has NO N-numbers; LineNumberer adds N21 for file
  //                line 0, N22 for line 1, etc. during actual execution
  //
  // In both cases status.line = last N-number accepted by G2 planner, so a
  // single backward search through this table works for both file types.
  function buildNLineMap() {
    self.nLineMap = {};
    var gcode = self.path.gcode;
    var moves = self.path.moves;
    var hasNNumbers = false;

    // Map each 1-based gcode array index to the first move index from that line
    var lineToMoveIdx = {};
    for (var m = 0; m < moves.length; m++) {
      var gl = moves[m].getLine(); // move.getLine() == gcode_array_index + 1
      if (!(gl in lineToMoveIdx)) lineToMoveIdx[gl] = m;
    }

    // SBP files: N-numbers already present in loaded gcode (N = SBP pc + 20)
    for (var k = 0; k < gcode.length; k++) {
      var match = gcode[k].match(/^N(\d+)/);
      if (match) {
        hasNNumbers = true;
        var n = parseInt(match[1]);
        var gcLine = k + 1;
        if (!(n in self.nLineMap) && (gcLine in lineToMoveIdx)) {
          self.nLineMap[n] = lineToMoveIdx[gcLine];
        }
      }
    }

    // GCode files: no N-numbers in loaded gcode; LineNumberer will assign
    // N21 to gcode[0], N22 to gcode[1], etc. during actual streaming to G2
    if (!hasNNumbers) {
      for (var k = 0; k < gcode.length; k++) {
        var n = k + 21;
        var gcLine = k + 1;
        if (gcLine in lineToMoveIdx) {
          self.nLineMap[n] = lineToMoveIdx[gcLine];
        }
      }
    }
    self.isSBP = hasNNumbers;  
  }



  // VCarve/ShopBot file metadata (Z origin mode, material thickness)
  self.fileMetadata = null;

  // Session-only Setup overrides (null = follow file metadata / defaults).
  // Populated when the user edits the Setup section in the operations panel.
  self.setupOverrides = {
    materialThickness: null,
    zOrigin: null
  };

  // Default tool used by ops with no parsed toolInfo. User-editable in the
  // Setup section. Per-op edits detach an op from this default; further
  // changes here only update ops still tracking the default.
  self.defaultTool = {
    toolType: 'flat',
    toolDiameter: 0.25,
    vbitAngle: 90
  };

  function getEffectiveStockThickness() {
    if (self.setupOverrides.materialThickness != null)
      return self.setupOverrides.materialThickness;
    if (self.fileMetadata && self.fileMetadata.materialThickness)
      return self.fileMetadata.materialThickness;
    return 0.75;
  }

  function getEffectiveZOrigin() {
    if (self.setupOverrides.zOrigin != null) return self.setupOverrides.zOrigin;
    if (self.fileMetadata && self.fileMetadata.zOrigin) {
      return self.fileMetadata.zOrigin.indexOf('table') !== -1 ? 'table' : 'material';
    }
    return 'material';
  }

  self.setFileMetadata = function(metadata) {
    self.fileMetadata = metadata;
    console.log('File metadata set:', JSON.stringify(metadata));
    // Seed default tool from file-level toolInfo (used when there are 0 ops
    // or to give Setup section a sensible starting value).
    if (metadata && metadata.toolInfo) {
      if (metadata.toolInfo.toolType) self.defaultTool.toolType = metadata.toolInfo.toolType;
      if (metadata.toolInfo.toolDiameter) self.defaultTool.toolDiameter = metadata.toolInfo.toolDiameter;
      if (metadata.toolInfo.vbitAngle) self.defaultTool.vbitAngle = metadata.toolInfo.vbitAngle;
    }
  };

  // Operations list parsed from 'New Path blocks
  self.operations = null;

  // Helper: rebuild move tags and reload material after a tool override
  function applyToolChange() {
    if (self.path && self.path.moves && self.path.moves.length) {
      tagMovesWithToolInfo();
      computeMaterial(function() {
        self.gui.hideLoading();
        self.refresh();
      });
    }
  }

  // Helper: rebuild material after a Setup change (thickness / Z origin /
  // default tool when there are no ops). Updates material params from the
  // current effective values; doesn't disturb camera or path geometry.
  function applySetupChange() {
    if (!self._materialParams || !self.path || !self.path.bounds) return;
    var sceneBounds = self.originalBounds || self.path.bounds;
    var stockThickness = getEffectiveStockThickness();
    var materialTop = getEffectiveZOrigin() === 'table' ? stockThickness : 0;
    var materialBottom = materialTop - stockThickness;
    self._materialParams.thickness = stockThickness;
    self._materialParams.materialTop = materialTop;
    var stockXY = stockExtentsXY(sceneBounds);
    self._materialParams.bounds = {
      min: { x: stockXY.min.x, y: stockXY.min.y, z: materialBottom },
      max: { x: stockXY.max.x, y: stockXY.max.y, z: materialTop }
    };
    if (!self.operations || self.operations.length === 0) {
      self._materialParams.toolDia = self.defaultTool.toolDiameter || 0.25;
    }
    self.table.setZZoff(materialBottom);
    self.tool.setBitDiameter(self.defaultTool.toolDiameter);
    self.tool.refresh();
    if (self.path.moves && self.path.moves.length) {
      tagMovesWithToolInfo();
      computeMaterial(function() {
        self.gui.hideLoading();
        self.refresh();
      });
    }
  }

  // One-time wiring of the always-visible Setup section. Pre-fills inputs
  // from current effective values and persists user edits to setupOverrides
  // / defaultTool, re-rendering the material on each change.
  var setupSectionInitialized = false;
  function initSetupSection() {
    if (setupSectionInitialized) return;
    setupSectionInitialized = true;

    var $setup = $('#ops-setup');
    var $thickness = $setup.find('.setup-material-thickness');
    var $zOrigin = $setup.find('.setup-z-origin');
    var $toolType = $setup.find('.setup-tool-type');
    var $toolDia = $setup.find('.setup-tool-dia');
    var $toolAngle = $setup.find('.setup-tool-angle');
    var $vbitWrap = $setup.find('.setup-vbit-wrap');

    $thickness.val(getEffectiveStockThickness());
    $zOrigin.val(getEffectiveZOrigin());
    $toolType.val(self.defaultTool.toolType);
    $toolDia.val(self.defaultTool.toolDiameter);
    $toolAngle.val(self.defaultTool.vbitAngle);
    $vbitWrap.toggle(self.defaultTool.toolType === 'vbit');

    $thickness.on('change', function() {
      var v = parseFloat($(this).val());
      if (!isNaN(v) && v > 0) {
        self.setupOverrides.materialThickness = v;
        applySetupChange();
      }
    });

    $zOrigin.on('change', function() {
      self.setupOverrides.zOrigin = $(this).val();
      applySetupChange();
    });

    $toolType.on('change', function() {
      self.defaultTool.toolType = $(this).val();
      $vbitWrap.toggle(self.defaultTool.toolType === 'vbit');
      propagateDefaultToolToOps();
      applySetupChange();
    });

    $toolDia.on('change', function() {
      var v = parseFloat($(this).val());
      if (!isNaN(v) && v > 0) {
        self.defaultTool.toolDiameter = v;
        propagateDefaultToolToOps();
        applySetupChange();
      }
    });

    $toolAngle.on('change', function() {
      var v = parseFloat($(this).val());
      if (!isNaN(v) && v > 0) {
        self.defaultTool.vbitAngle = v;
        propagateDefaultToolToOps();
        applySetupChange();
      }
    });
  }

  // Update toolInfo on ops still tracking the Setup default, refreshing
  // their per-op rows. Ops the user has explicitly edited keep their values.
  function propagateDefaultToolToOps() {
    if (!self.operations) return;
    for (var i = 0; i < self.operations.length; i++) {
      var op = self.operations[i];
      if (!op._fromDefault) continue;
      op.toolInfo = {
        toolType: self.defaultTool.toolType,
        toolDiameter: self.defaultTool.toolDiameter,
        vbitAngle: self.defaultTool.vbitAngle
      };
      var $row = $('#ops-list .op-entry').eq(i);
      $row.find('.op-tool-type').val(op.toolInfo.toolType);
      $row.find('.op-tool-dia').val(op.toolInfo.toolDiameter);
      $row.find('.op-tool-angle').val(op.toolInfo.vbitAngle);
      $row.find('.op-angle-wrap').toggle(op.toolInfo.toolType === 'vbit');
    }
  }

  self.setOperations = function(ops) {
    // The ops list is built with direct t() strings (operation-name
    // fallback, Flat/Ball/V-Bit options) and is only rebuilt by another
    // setOperations call, so a render that beats the /i18n/dict fetch at
    // startup bakes raw keys in. Gate the build; the promise is already
    // resolved on every later call.
    (window.i18nReady || Promise.resolve()).then(function () {
    ops = ops || [];
    self.operations = ops;
    initSetupSection();

    var list = $('#ops-list');
    list.empty();

    var $panel = $('#operations-panel');
    var $empty = $('#ops-empty');
    var $header = $panel.find('.ops-header');
    var $toggleAll = $panel.find('.ops-toggle-all');
    var $runSelected = $panel.find('.run-selected-ops');
    var $submitSelected = $panel.find('.submit-selected-ops');

    // Always show panel + Run Full Job; gate ops-only UI on whether ops exist.
    $panel.show();
    $empty.toggle(ops.length === 0);
    $header.toggle(ops.length > 0);
    $toggleAll.toggle(ops.length > 0);
    // Visibility is class-driven (CSS): shown only when ops exist AND a cut
    // start/stop (in/out) selection is set on #preview (has-selection).
    $runSelected.toggleClass('has-ops', ops.length > 0);
    $submitSelected.toggleClass('has-ops', ops.length > 0);

    if (ops.length === 0) {
      console.log('Operations panel: no operations parsed — showing Setup-only fallback');
      return;
    }

    for (var i = 0; i < ops.length; i++) {
      (function(idx) {
        var op = ops[idx];
        // Inherit default tool when the file didn't supply one.
        if (!op.toolInfo) {
          op.toolInfo = {
            toolType: self.defaultTool.toolType,
            toolDiameter: self.defaultTool.toolDiameter,
            vbitAngle: self.defaultTool.vbitAngle
          };
          op._fromDefault = true;
        }
        var ti = op.toolInfo;
        var entry = $('<div class="op-entry">');
        var topRow = $('<div class="op-top-row">');
        var checkbox = $('<input type="checkbox" checked>').attr('data-op-index', idx);
        var nameSpan = $('<span class="op-name">').text(op.name || window.t('previewer.ops.operation_n', {n: idx + 1}));
        topRow.append(checkbox).append(nameSpan);
        entry.append(topRow);

        // Per-operation tool controls
        var toolRow = $('<div class="op-tool-row">');

        var typeSelect = $('<select class="op-tool-type">')
          .append($('<option value="flat">').text(window.t('previewer.tool.flat')))
          .append($('<option value="ball">').text(window.t('previewer.tool.ball')))
          .append($('<option value="vbit">').text(window.t('previewer.tool.vbit')))
          .val(ti.toolType || 'flat');

        var diaInput = $('<input class="op-tool-dia" type="number" min="0.01" step="any">')
          .attr('max', self.isMetric() ? 76 : 3)
          .val(ti.toolDiameter || 0.25);

        var diaLabel = $('<span class="op-tool-dia-label">').text(self.isMetric() ? 'mm' : 'in');

        var angleInput = $('<input class="op-tool-angle" type="number" min="10" max="180" step="1">')
          .val(ti.vbitAngle || 90);
        var angleLabel = $('<span class="op-tool-angle-label">').text('°');
        var angleWrap = $('<span class="op-angle-wrap">').append(angleInput).append(angleLabel);
        if ((ti.toolType || 'flat') !== 'vbit') angleWrap.hide();

        typeSelect.on('change', function() {
          var type = $(this).val();
          op.toolInfo.toolType = type;
          op._fromDefault = false;
          angleWrap.toggle(type === 'vbit');
          applyToolChange();
        });

        diaInput.on('change', function() {
          var dia = parseFloat($(this).val());
          if (dia > 0) {
            op.toolInfo.toolDiameter = dia;
            op._fromDefault = false;
            applyToolChange();
          }
        });

        angleInput.on('change', function() {
          var angle = parseFloat($(this).val());
          if (angle > 0) {
            op.toolInfo.vbitAngle = angle;
            op._fromDefault = false;
            applyToolChange();
          }
        });

        toolRow.append(typeSelect).append(diaInput).append(diaLabel).append(angleWrap);
        entry.append(toolRow);

        // Click on name to highlight this operation green, grey out the rest.
        // Click again to clear highlighting.
        nameSpan.on('click', function(e) {
          e.preventDefault();
          var wasActive = entry.hasClass('active');
          list.find('.op-entry').removeClass('active');

          if (wasActive) {
            if (self.path && self.path.highlightSourceLineRange) {
              self.path.highlightSourceLineRange(null, null);
            }
          } else {
            entry.addClass('active');
            if (self.path && self.path.highlightSourceLineRange) {
              self.path.highlightSourceLineRange(op.startLine - 1, op.endLine - 1);
              if (self.path.moveTime !== undefined) {
                self.gui.updateTimeline(self.path.moveTime);
              }
            }
          }
        });

        // Toggle toolpath visibility — reload path with only selected operations' GCode
        checkbox.on('change', function() {
          self.reloadForSelectedOperations(self.getSelectedOperationIndices());
        });

        list.append(entry);
      })(i);
    }

    // Toggle all / none
    $toggleAll.off('click').on('click', function() {
      var checkboxes = list.find('input[type="checkbox"]');
      var allChecked = checkboxes.length === checkboxes.filter(':checked').length;
      checkboxes.prop('checked', !allChecked);
      // Single reload instead of triggering each checkbox individually
      self.reloadForSelectedOperations(self.getSelectedOperationIndices());
    });

    console.log('Operations panel: ' + ops.length + ' operations');
    });
  };

  self.getSelectedOperationIndices = function() {
    var indices = [];
    $('#ops-list input[type="checkbox"]:checked').each(function() {
      indices.push(parseInt($(this).attr('data-op-index')));
    });
    return indices.sort(function(a, b) { return a - b; });
  };

  // Get the file path that will be displayed; "bounds" comes from this work
  self.setGCode = function(gcode) {
    self.originalGCode = gcode;  // Store for operation filtering
    self.reloadGCode(gcode);
  }

  // Reload the path from GCode text (used for initial load and operation filtering)
  self.reloadGCode = function(gcode) {
    // No material.reset() here: pathLoaded -> computeMaterial ->
    // material.initialize() disposes and rebuilds the stock anyway.
    // Resetting first queued a SECOND full worker build of the old
    // stock, and whichever build finished last left an orphan uncut
    // mesh in the scene hiding the real cuts.
    // Clear existing path geometry
    if (self.path.clearPath) {
      self.path.clearPath();
    }

    // Used only for rotary files zeroed on the surface: Setup's material
    // thickness is taken as the blank's diameter.
    self.path.rotaryStockRadius = getEffectiveStockThickness() / 2;
    self.path.load(gcode, pathLoaded);
  }

  // Filter GCode to only lines whose N-word source line falls within
  // the selected operation ranges, then reload the path.
  // Ranges are 0-based source lines (matching move.sourceLine = pc).
  self.reloadForSelectedOperations = function(selectedOps) {
    if (!self.originalGCode || !self.operations) return;

    // If all operations selected, just reload the original
    if (!selectedOps || selectedOps.length === self.operations.length) {
      self.reloadGCode(self.originalGCode);
      return;
    }

    if (selectedOps.length === 0) {
      // Nothing selected — clear the path
      if (self.path.clearPath) self.path.clearPath();
      return;
    }

    // Build list of 0-based source line ranges for selected operations
    var ranges = [];
    for (var i = 0; i < selectedOps.length; i++) {
      var op = self.operations[selectedOps[i]];
      ranges.push({ start: op.startLine - 1, end: op.endLine - 1 });
    }

    // Filter GCode lines: keep lines with no N-word (setup/units) or
    // with N-word mapping to a selected operation's source line range
    var gcodeLines = self.originalGCode.split('\n');
    var filtered = [];
    for (var i = 0; i < gcodeLines.length; i++) {
      var line = gcodeLines[i];
      // Extract N-word value
      var nMatch = line.match(/^N(\d+)\s/);
      if (!nMatch) {
        // Lines without N-word (shouldn't happen in SBP-compiled GCode, but keep them)
        filtered.push(line);
        continue;
      }
      var sourceLine = parseInt(nMatch[1]) - 20;  // N = pc + 20
      // Check if this source line is in any selected operation range
      var inRange = false;
      for (var r = 0; r < ranges.length; r++) {
        if (sourceLine >= ranges[r].start && sourceLine <= ranges[r].end) {
          inRange = true;
          break;
        }
      }
      if (inRange) {
        filtered.push(line);
      }
    }

    console.log('Filtered GCode: ' + filtered.length + ' of ' + gcodeLines.length + ' lines for ' + selectedOps.length + ' operations');
    self.reloadGCode(filtered.join('\n'));
  };


  self.isMetric = function () {
    switch (self.units) {
    case 'mm': return true;
    case 'in': return false;
    default: return self.path.metric;
    }
  }

  function updateUnitLabels() {
    var metric = self.isMetric();
    if (self._diaUnitsMetric !== undefined && self._diaUnitsMetric !== metric) {
      convertToolDiameters(metric);
    }
    self._diaUnitsMetric = metric;
    $('.setup-tool-dia-label, .op-tool-dia-label').text(metric ? 'mm' : 'in');
  }

  // Convert stored tool diameters between inches and mm so the values keep
  // describing the same physical tool when the unit labels flip, and refresh
  // the visible fields to match.
  function convertToolDiameters(toMetric) {
    var factor = toMetric ? 25.4 : 1 / 25.4;
    var convert = function(v) { return Math.round(v * factor * 10000) / 10000; };
    if (self.defaultTool.toolDiameter) {
      self.defaultTool.toolDiameter = convert(self.defaultTool.toolDiameter);
    }
    $('#ops-setup .setup-tool-dia').val(self.defaultTool.toolDiameter);
    if (!self.operations) return;
    for (var i = 0; i < self.operations.length; i++) {
      var ti = self.operations[i].toolInfo;
      if (ti && ti.toolDiameter) ti.toolDiameter = convert(ti.toolDiameter);
      var $dia = $('#ops-list .op-entry').eq(i).find('.op-tool-dia');
      $dia.attr('max', toMetric ? 76 : 3);
      if (ti && ti.toolDiameter) $dia.val(ti.toolDiameter);
    }
  }


  self.setMetric = function (metric) {
    if (self.path && self.path.bounds) {
      self.dims.update(self.path.bounds, metric);
      self.grid.update(tableBounds, metric);
      self.table.update(tableBounds, metric);
      if (self.tool) self.tool.refresh();
    }
  }

  // Setting from within file here
  self.setPathMetric = function (metric) {
    self.setMetric(metric);
    updateUnitLabels();
  }


  // Initially set Units and Location to current machine values 
  self.setUnits = function (units, status) {
    self.units = units;
    self.setMetric(self.isMetric());
    self.path.metric = (self.isMetric());
    updateUnitLabels();
    if (status) {self.setStartPosition([status.posx, status.posy, status.posz])};
  }

  // The tool's current work location: where the path (and the cone) starts.
  // Given at start-up and again whenever the machine is idle, so a move made
  // with the Keypad after the preview was opened is picked up. See path.js.
  self.setStartPosition = function (position) {
    if (!position || !self.path) return;
    var p = [];
    for (var i = 0; i < 3; i++) {
      if (typeof position[i] !== 'number' || !isFinite(position[i])) return;
      p.push(position[i]);
    }
    var was = self.path.startPosition;
    if (was && was[0] === p[0] && was[1] === p[1] && was[2] === p[2]) return;
    self.path.setStartPosition(p);
  }


  // ── Live cut tracking ────────────────────────────────────────────────
  //
  // status.line is the N-number most recently ACCEPTED BY THE G2 PLANNER,
  // which runs ahead of the tool by however many moves fit in the planner
  // buffer — a depth that varies constantly with move length and curvature.
  // The reported position, by contrast, is the tool's actual location. So:
  // the position is the ground truth, and the line is only useful as an
  // upper bound ("the tool cannot be past this move yet").
  //
  // Three rules keep the display smooth and honest:
  //  1. Coalesce: status reports are folded to at most one visual update
  //     per animation frame (there is no continuous render loop — every
  //     update renders synchronously, and processing each report during a
  //     fast cut backlogs the socket queue until the preview replays stale
  //     history).
  //  2. Anchor to position: pick the move nearest the reported position
  //     within the window [last live move .. planner-line move] instead of
  //     subtracting a fixed "lookahead" constant from the planner line.
  //  3. Monotonic: within a run the displayed progress never steps
  //     backwards — a projection that lands slightly behind freezes the
  //     cone briefly instead of visibly running in reverse.
  var liveStatus = null;   // newest unprocessed {line, position}
  var liveRAF = null;      // pending coalescing frame, if any
  var liveMoveIdx = 0;     // last live move index (monotonic lower bound)
  var liveTime = 0;        // last displayed path time (monotonic)

  function resetLiveTracking() {
    liveStatus = null;
    if (liveRAF !== null) {
      window.cancelAnimationFrame(liveRAF);
      liveRAF = null;
    }
    liveMoveIdx = 0;
    liveTime = 0;
  }

  self.updateStatus = function(line, position) {
    if (!self.path || !self.path.loaded || !self.path.gcode || !self.path.gcode.length) return;
    if (!self.nLineMap || !line) return;
    liveStatus = { line: line, position: position };
    if (liveRAF === null) {
      liveRAF = window.requestAnimationFrame(function () {
        liveRAF = null;
        var s = liveStatus;
        liveStatus = null;
        if (s) applyLiveStatus(s.line, s.position);
      });
    }
  }

  function applyLiveStatus(line, position) {
    if (!self.path || !self.path.loaded || !self.path.moves.length) return;
    var moves = self.path.moves;
    // Rotary files: the path is drawn on the workpiece, so the reported
    // machine position is carried there by the reported indexer (B) angle.
    var machinePosition = position;
    // (position is [x, y, z, a, b]; the indexer is A or B, path.rotary.ri)
    var ri = self.path.rotary ? 3 + self.path.rotary.ri : 4;
    if (self.path.rotary && position && typeof position[ri] === 'number')
      position = self.path.wrapPoint(position, position[ri]);
    // 5-axis files are drawn by the tool tip, so match on that.
    if (self.path.fiveAxis && position && typeof position[4] === 'number')
      position = FiveAxis.tipOf([position[0], position[1], position[2],
                                 position[3] || 0, position[4]], self.path.fiveAxis);

    // Upper bound: backward search for the largest mapped N <= the planner
    // line. Handles gaps from preamble lines, non-motion commands, etc.
    var upperIdx;
    var limit = 200;
    for (var n = line; n >= 0 && limit-- > 0; n--) {
      if (n in self.nLineMap) {
        upperIdx = self.nLineMap[n];
        break;
      }
    }
    if (upperIdx === undefined) upperIdx = 0;
    if (upperIdx >= moves.length) upperIdx = moves.length - 1;

    // nLineMap points at the FIRST move of the mapped line, but arcs are
    // linearized into hundreds of little moves that all share one gcode
    // line - extend the bound through the whole same-line run, or progress
    // along an arc falls outside the window and the cone pins to the arc's
    // first segment until the next line arrives.
    var upperLine = moves[upperIdx].getLine();
    while (upperIdx + 1 < moves.length && moves[upperIdx + 1].getLine() === upperLine)
      upperIdx++;

    if (upperIdx < liveMoveIdx) upperIdx = liveMoveIdx;

    // Anchor: the move nearest the reported position inside the window.
    // The window is normally the planner depth (tens of moves) plus the
    // current line's segment run; cap the scan so opening the previewer
    // mid-job doesn't walk the whole file (the first update then snaps
    // into the right neighborhood).
    var first = liveMoveIdx;
    if (upperIdx - first > 2000) first = upperIdx - 2000;
    var best = upperIdx;
    var bestDist;
    var t;
    if (position && typeof position[0] === 'number') {
      for (var i = first; i <= upperIdx; i++) {
        var d = moves[i].distanceTo(position);
        if (bestDist === undefined || d < bestDist) {
          best = i;
          bestDist = d;
        }
      }
      t = moves[best].timeNearest(position);

      // Off-path motion: an entry jog from somewhere other than where
      // the preview's path starts (the path starts where the tool was
      // when last seen idle, which is normally right, but another job or
      // a first move that could not be re-aimed can leave it out of date)
      // or a keypad reposition during a feedhold. There is nothing on
      // the path to project onto, so track reality: park the path state
      // where it is and put the cone on the reported position. As the
      // tool converges on the path the distance drops under the
      // tolerance and tracking snaps back on seamlessly. The tolerance
      // leaves room for small real deviations (e.g. Z leveling).
      var offPathTol = self.isMetric() ? 6 : 0.25;
      if (bestDist > offPathTol) {
        self.path.pause();
        self.tool.setPosition(machinePosition);
        self.refresh();
        return;
      }
    } else {
      t = moves[best].getStartTime();
    }
    if (t < liveTime) t = liveTime;

    liveMoveIdx = best;
    liveTime = t;

    self.path.pause();
    self.path.setMoveTime(t);
  }

  // Follow the physical tool outside of job tracking (manual keypad /
  // pendant jogs): move only the cone, leaving path/progress state alone.
  // Coalesced to one render per animation frame, like the live updates.
  var trackPos = null;
  var trackRAF = null;
  self.trackPosition = function (position) {
    if (!position || typeof position[0] !== 'number') return;
    trackPos = position;
    if (trackRAF === null) {
      trackRAF = window.requestAnimationFrame(function () {
        trackRAF = null;
        var p = trackPos;
        trackPos = null;
        if (p) {
          self.tool.setPosition(p);
          self.refresh();
        }
      });
    }
  }

  // Called when G2 finishes streaming (state leaves 'running' while job exists).
  // Animates the remaining moves in the planner buffer before any modal appears.
  self.finishLive = function() {
    // Drop any coalesced status still pending — applying it after play()
    // starts would pause() the finishing animation.
    liveStatus = null;
    if (liveRAF !== null) {
      window.cancelAnimationFrame(liveRAF);
      liveRAF = null;
    }
    self.path.play();
  }

  self.jobStarted = function () {
    resetLiveTracking();
    container.addClass('live');
  }

  self.jobEnded = function () {
    resetLiveTracking();
    // If finishLive() animation is still running, let it finish naturally.
    // If not (e.g. direct-to-idle with no pause), jump to end instantly.
    if (typeof self.path.animationFrame === 'undefined') {
      self.path.setMoveToEnd();
    }
    container.removeClass('live');
  }

  function updatePosition (position) {
    placeFiveAxis();
    self.tool.setPosition(placeRotaryWork(position));
    if (self.gui) self.gui.updateTimeline(self.path.moveTime);
    self.refresh();
  }

  // Renderer
  self.renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
  self.renderer.domElement.style.zIndex = 1;
  // tell iOS the canvas owns all its touch input so it doesn't try to
  // share them with the parent frame
  self.renderer.domElement.style.touchAction = 'none';
  container.append(self.renderer.domElement);

  self.renderer.setClearColor(0xebebeb);
  // Cap pixel ratio at 1 on iOS — Retina 2× doubles GPU surface area and
  // compounds the memory pressure that causes the iOS UI-freeze bug.
  var _rendererIsIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
                       (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  self.renderer.setPixelRatio(_rendererIsIOS ? 1 : window.devicePixelRatio);

  self.scene = new THREE.Scene();

  // Camera
  self.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10000);  // 3rd param is near plane
  self.camera.up.set(0, 0, 1);

  // Store reference to perspective camera
  self.perspectiveCamera = self.camera;

  // Create orthographic camera
  var frustumSize = 100;
  self.orthoNearClip = -100;  // Make it a property of self so it's accessible everywhere
  self.orthographicCamera = new THREE.OrthographicCamera(
    -frustumSize / 2,
    frustumSize / 2,
    frustumSize / 2,
    -frustumSize / 2,
    self.orthoNearClip,    // Near plane (can be negative)
    10000             // Far plane
  );
  self.orthographicCamera.up.set(0, 0, 1);
  self.orthographicCamera.position.set(100, 100, 100);
  
  // Initialize view mode from saved preference (default to perspective)
  var savedView = sessionStorage.getItem('preview-view-mode') || 'perspective';
  self.isOrtho = (savedView === 'ortho');
  
  // Set initial camera based on saved preference
  if (self.isOrtho) {
    self.camera = self.orthographicCamera;
    self.orthographicCamera.zoom = 2.0;
    self.orthographicCamera.near = self.orthoNearClip;
    self.orthographicCamera.updateProjectionMatrix();
    container.addClass('ortho-mode');
  } else {
    self.camera = self.perspectiveCamera;
    container.removeClass('ortho-mode');
  }

  // Controls
  self.controls =
    new THREE.OrbitControls(self.camera, self.renderer.domElement);
  self.controls.damping = 0.2;
  self.controls.enableKeys = false;
  self.controls.addEventListener('change', render);
  
  // Save view state when controls change (with debounce)
  var saveTimer = null;
  self.controls.addEventListener('end', function() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function() {
      self.saveViewState();
    }, 500); // Save 500ms after user stops moving
  });

  // ── ViewCube ─────────────────────────────────────────────────────────
  // CSS 3D orientation cube (ported from labs ui_testbed, adapted to this
  // viewer's Z-up world and render-on-demand loop). Faces/edges/corners
  // snap the camera about the current orbit target at the current
  // distance; dragging the cube orbits. Rotation sync happens in render()
  // via self._vcSync.
  (function initViewCube() {
    var cubeEl = document.getElementById('vc-cube');
    if (!cubeEl) return;

    // World-space snap targets, indexed by data-face. Z-up: TOP looks
    // down -Z, FRONT is the -Y side of the table.
    var VC_FACES = [
      { dir: [ 1,  0,  0] },  // 0: RIGHT
      { dir: [-1,  0,  0] },  // 1: LEFT
      { dir: [ 0,  0,  1] },  // 2: TOP
      { dir: [ 0,  0, -1] },  // 3: BOTTOM
      { dir: [ 0, -1,  0] },  // 4: FRONT
      { dir: [ 0,  1,  0] },  // 5: BACK
    ];

    // Face normals in the cube's CSS space (Y-down screen space), same
    // indexing. Used only to build the chamfer geometry.
    var CSS_N = [
      [1, 0, 0], [-1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1],
    ];

    var CH = 12;  // chamfer depth px
    var HS = 45;  // half cube size px

    function v3cross(a, b) { return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]; }
    function v3dot(a, b) { return a[0]*b[0]+a[1]*b[1]+a[2]*b[2]; }
    function v3norm(a) { var l = Math.sqrt(v3dot(a, a)); return l > 0 ? [a[0]/l, a[1]/l, a[2]/l] : [0, 0, 1]; }
    function v3add(a, b) { return [a[0]+b[0], a[1]+b[1], a[2]+b[2]]; }
    function v3scale(a, s) { return [a[0]*s, a[1]*s, a[2]*s]; }

    function makeChamfer(cls, snap, pos, xB, yB, zB, w, h, extra) {
      var el = document.createElement('div');
      el.className = cls;
      el.dataset.snap = snap.join(',');
      el.style.cssText = 'position:absolute;width:' + w + 'px;height:' + h + 'px;' +
        'left:50%;top:50%;margin-left:' + (-w / 2) + 'px;margin-top:' + (-h / 2) + 'px;' +
        'transform:translate3d(' + pos[0].toFixed(2) + 'px,' + pos[1].toFixed(2) + 'px,' + pos[2].toFixed(2) + 'px) ' +
        'matrix3d(' + xB[0] + ',' + xB[1] + ',' + xB[2] + ',0,' + yB[0] + ',' + yB[1] + ',' + yB[2] + ',0,' +
        zB[0] + ',' + zB[1] + ',' + zB[2] + ',0,0,0,0,1);' + (extra || '');
      cubeEl.appendChild(el);
    }

    // 12 edge chamfers
    var EDGE_PAIRS = [
      [4,2],[4,3],[4,0],[4,1], [5,2],[5,3],[5,0],[5,1], [2,0],[2,1],[3,0],[3,1],
    ];
    var edgeLen = 90 - 2 * CH;
    var edgeW = Math.round(CH * Math.SQRT2);
    EDGE_PAIRS.forEach(function (pair) {
      var nA = CSS_N[pair[0]], nB = CSS_N[pair[1]];
      var zB = v3norm(v3add(nA, nB));
      var xB = v3norm(v3cross(nA, nB));
      var yB = v3cross(zB, xB);
      makeChamfer('vc-edge', pair, v3scale(v3add(nA, nB), HS - CH / 2), xB, yB, zB, edgeLen, edgeW);
    });

    // 8 corner chamfers
    var CORNER_TRIPLES = [
      [4,2,0],[4,2,1],[4,3,0],[4,3,1], [5,2,0],[5,2,1],[5,3,0],[5,3,1],
    ];
    var cornerSize = Math.round(CH * 1.5);
    CORNER_TRIPLES.forEach(function (tri) {
      var sum = v3add(v3add(CSS_N[tri[0]], CSS_N[tri[1]]), CSS_N[tri[2]]);
      var zB = v3norm(sum);
      var xB = v3norm(v3cross([0, 1, 0], zB));
      if (v3dot(xB, xB) < 0.5) xB = v3norm(v3cross([1, 0, 0], zB));
      var yB = v3cross(zB, xB);
      makeChamfer('vc-corner', tri, v3scale(sum, HS - CH * 0.6), xB, yB, zB, cornerSize, cornerSize,
        'border-radius:50%;');
    });

    // Camera → cube rotation. m = R(q)^-1 maps world → camera space; the
    // basis-change below re-labels axes for this Z-up world into the
    // cube's CSS space (screen Y down, TOP face on CSS -Y).
    var _vcQ = new THREE.Quaternion();
    self._vcSync = function () {
      _vcQ.copy(self.camera.quaternion).inverse();
      var x = _vcQ.x, y = _vcQ.y, z = _vcQ.z, w = _vcQ.w;
      var m00 = 1 - 2*(y*y + z*z), m01 = 2*(x*y - z*w), m02 = 2*(x*z + y*w);
      var m10 = 2*(x*y + z*w),     m11 = 1 - 2*(x*x + z*z), m12 = 2*(y*z - x*w);
      var m20 = 2*(x*z - y*w),     m21 = 2*(y*z + x*w),     m22 = 1 - 2*(x*x + y*y);
      cubeEl.style.transform =
        'matrix3d(' + m00 + ',' + (-m10) + ',' + m20 + ',0,' +
        (-m02) + ',' + m12 + ',' + (-m22) + ',0,' +
        (-m01) + ',' + m11 + ',' + (-m21) + ',0,0,0,0,1)';
    };

    // Snap: keep the orbit target and distance, move the camera to the
    // picked direction with an eased flight. camera.up stays (0,0,1) —
    // same convention as the old view-preset buttons — with an epsilon
    // nudge so straight-down/up views aren't degenerate for lookAt.
    var snapId = null;
    function vcSnapTo(dir) {
      if (self.ar && (self.ar.enabled || self.ar.overhead)) {
        // In AR, "reorient" means "give me a normal 3D view back" —
        // route through the existing exit path.
        self.showZ();
        return;
      }
      var d = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize();
      if (Math.abs(d.z) > 0.999) d.y = d.z > 0 ? -0.001 : 0.001;
      d.normalize();
      var target = self.controls.target.clone();
      var dist = self.camera.position.distanceTo(target);
      var endPos = d.multiplyScalar(dist).add(target);
      var startPos = self.camera.position.clone();
      var t0 = performance.now();
      if (snapId) cancelAnimationFrame(snapId);
      (function step() {
        var t = Math.min((performance.now() - t0) / 400, 1);
        var ease = 1 - (1 - t) * (1 - t) * (1 - t);
        self.camera.position.lerpVectors(startPos, endPos, ease);
        self.camera.lookAt(target);
        render();
        if (t < 1) {
          snapId = requestAnimationFrame(step);
        } else {
          snapId = null;
          self.controls.update();
          self.saveViewState();
        }
      })();
    }

    // Click to snap / drag to orbit. The cube rebuilds nothing on move,
    // so listeners live on the window like the viewer's own controls.
    var drag = false, moved = false, sx, sy, lx, ly;

    cubeEl.addEventListener('pointerdown', function (e) {
      drag = true; moved = false;
      sx = lx = e.clientX;
      sy = ly = e.clientY;
      e.preventDefault();
    });

    window.addEventListener('pointermove', function (e) {
      if (!drag) return;
      if (Math.abs(e.clientX - sx) > 3 || Math.abs(e.clientY - sy) > 3) moved = true;
      if (moved && !(self.ar && (self.ar.enabled || self.ar.overhead))) {
        var dx = (e.clientX - lx) * 0.008;
        var dy = (e.clientY - ly) * 0.008;
        // Z-up orbit: rotate the offset in a Y-up frame (the same trick
        // OrbitControls uses internally), then rotate back.
        var quat = new THREE.Quaternion().setFromUnitVectors(
          self.camera.up, new THREE.Vector3(0, 1, 0));
        var quatInv = quat.clone().inverse();
        var offset = self.camera.position.clone().sub(self.controls.target);
        offset.applyQuaternion(quat);
        var sph = new THREE.Spherical().setFromVector3(offset);
        sph.theta -= dx;
        sph.phi -= dy;
        sph.phi = Math.max(0.05, Math.min(Math.PI - 0.05, sph.phi));
        offset.setFromSpherical(sph);
        offset.applyQuaternion(quatInv);
        self.camera.position.copy(self.controls.target).add(offset);
        self.camera.lookAt(self.controls.target);
        self.controls.update();
        render();
      }
      lx = e.clientX; ly = e.clientY;
    });

    window.addEventListener('pointerup', function (e) {
      if (!drag) return;
      drag = false;
      if (moved) { self.saveViewState(); return; }
      var el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el) return;
      var snapEl = el.closest('.vc-edge') || el.closest('.vc-corner');
      if (snapEl && snapEl.dataset.snap) {
        var dir = [0, 0, 0];
        snapEl.dataset.snap.split(',').forEach(function (fi) {
          dir = v3add(dir, VC_FACES[Number(fi)].dir);
        });
        vcSnapTo(v3norm(dir));
        return;
      }
      var face = el.closest('.vc-face');
      if (face) vcSnapTo(VC_FACES[parseInt(face.dataset.face, 10)].dir);
    });
  })();

  // Method to save current view state
  // A camera pose is only worth keeping (or restoring) if every number is
  // finite and the camera isn't sitting on its own orbit target — at radius
  // ~0 OrbitControls scales every rotate/pan/zoom to nothing and the view
  // is frozen. NaN poses additionally stringify to null, so one bad save
  // used to freeze every later previewer load in the tab.
  function viewPoseUsable(pos, target) {
    var vals = [pos.x, pos.y, pos.z, target.x, target.y, target.z];
    for (var i = 0; i < vals.length; i++) {
      if (typeof vals[i] !== 'number' || !isFinite(vals[i])) return false;
    }
    var dx = pos.x - target.x, dy = pos.y - target.y, dz = pos.z - target.z;
    return (dx * dx + dy * dy + dz * dz) > 1e-12;
  }

  self.saveViewState = function() {
    if (!viewPoseUsable(self.camera.position, self.controls.target)) return;
    var viewState = {
      mode: self.isOrtho ? 'ortho' : 'perspective',
      position: {
        x: self.camera.position.x,
        y: self.camera.position.y,
        z: self.camera.position.z
      },
      target: {
        x: self.controls.target.x,
        y: self.controls.target.y,
        z: self.controls.target.z
      },
      zoom: self.camera.zoom
    };
    sessionStorage.setItem('preview-view-state', JSON.stringify(viewState));
    sessionStorage.setItem('preview-view-mode', viewState.mode);
  };

  // Method to restore saved view state
  self.restoreViewState = function() {
    try {
      var viewStateStr = sessionStorage.getItem('preview-view-state');
      if (!viewStateStr) return false;
      
      var viewState = JSON.parse(viewStateStr);

      // Make sure we're using the right camera before restoring
      if (viewState.mode !== (self.isOrtho ? 'ortho' : 'perspective')) {
        return false;
      }

      // Refuse a degenerate saved pose (older builds could persist a
      // NaN-poisoned camera as nulls) — drop it and let the caller fall
      // back to default framing instead of restoring a frozen view.
      if (!viewState.position || !viewState.target ||
          !viewPoseUsable(viewState.position, viewState.target)) {
        sessionStorage.removeItem('preview-view-state');
        return false;
      }

      if (viewState.position) {
        self.camera.position.set(
          viewState.position.x,
          viewState.position.y,
          viewState.position.z
        );
      }
      
      if (viewState.target) {
        self.controls.target.set(
          viewState.target.x,
          viewState.target.y,
          viewState.target.z
        );
      }
      
      if (viewState.zoom && self.isOrtho) {
        self.orthographicCamera.zoom = viewState.zoom;
        self.orthographicCamera.updateProjectionMatrix();
      }
      
      self.controls.update();
      return true;
    } catch (e) {
      return false;
    }
  };

  // Lights
  self.light2 = new THREE.DirectionalLight(0xffffff, 0.4);
  self.scene.add(self.light2);
  // The DirectionalLight target must be in the scene for its world matrix
  // to update — required so lightAzimuth/lightElevation correctly control
  // the direction relative to the scene center (not just origin).
  self.scene.add(self.light2.target);
  // Dedicated top-down key light. Drives the wall-vs-top contrast on the
  // material mesh: tops face it, walls don't.
  var topLight = new THREE.DirectionalLight(0xffffff, 0.9);
  topLight.position.set(0, 0, 1);
  self.scene.add(topLight);
  self.scene.add(new THREE.AmbientLight(0x404040));

  function applyLightDirectionToMaterial() {
    if (self.material && self.material.setLightDirection) {
      self.material.setLightDirection(self.lightAzimuth, self.lightElevation);
    }
  }

  util.connectSetting('light-azimuth', self.lightAzimuth, function (v) {
    self.lightAzimuth = parseFloat(v);
    cookie.set('light-azimuth', self.lightAzimuth);
    updateLights();
    applyLightDirectionToMaterial();
    self.refresh();
  });
  util.connectSetting('light-elevation', self.lightElevation, function (v) {
    self.lightElevation = parseFloat(v);
    cookie.set('light-elevation', self.lightElevation);
    updateLights();
    applyLightDirectionToMaterial();
    self.refresh();
  });

  // Widgets
  self.dims = new Dimensions(self.scene, self.refresh);
  self.grid = new Grid(self.scene, self.refresh);
  self.table = new Table(self.scene, self.refresh);
  self.axes = new Axes(self.scene, self.refresh);
  self.tool = new Tool(self.scene, self.refresh, function () { return self.table.table; });
  self.pointcloud = new PointCloud(self.scene, self.refresh);
  self.material = new Material(self.scene, self.refresh);

  // Path - Create WITH material callbacks
  self.path = new Path(self.scene, {
    metric: self.setPathMetric,
    progress: pathProgress,
    partial: pathPartial,
    position: updatePosition,
    duration: function (duration) {
      // The first move was re-aimed at the tool's location (path.js); the
      // timeline's length follows. Not setTimelineDuration(): that would
      // also drop the slider's zoom.
      if (self.gui) self.gui.timelineDuration = duration;
    },
    update: self.refresh,
    materialUpdate: function(start, end, isArcSegment) {
      if (!self.material) return;

      self.material.removeMaterial(start, end, 'flat', isArcSegment);
    },
    materialToolChange: function(toolInfo) {
      if (!self.material || !toolInfo) return;
      if (toolInfo.toolDiameter) self.material.setSimToolDiameter(toolInfo.toolDiameter);
      if (toolInfo.toolType) self.material.setSimToolType(toolInfo.toolType);
      if (toolInfo.vbitAngle) self.material.setSimVbitAngle(toolInfo.vbitAngle);
    },
    materialComputeFromSegments: function(segments, onProgress, onDone) {
      if (self.material) {
        if (onProgress || onDone) {
          self.material.computeFromSegmentsAsync(segments, onProgress, onDone);
        } else {
          self.material.computeFromSegments(segments);
        }
      }
    },
    materialForceUpdate: function(useSparse) {
      if (self.material) {
        self.material.forceUpdate(useSparse);
      }
    },
    materialResetHeights: function() {
      if (self.material) {
        self.material.resetHeights();
      }
    }
  });

  // Initialize camera position BEFORE path loads
  var initialViewState = sessionStorage.getItem('preview-view-state');
  if (initialViewState) {
    try {
      var parsed = JSON.parse(initialViewState);
      if (parsed.position) {
        self.camera.position.set(parsed.position.x, parsed.position.y, parsed.position.z);
      }
      if (parsed.target) {
        self.controls.target.set(parsed.target.x, parsed.target.y, parsed.target.z);
      }
      if (parsed.zoom && self.isOrtho) {
        self.orthographicCamera.zoom = parsed.zoom;
        self.orthographicCamera.updateProjectionMatrix();
      }
      self.controls.update();
    } catch (e) {
      console.warn('Could not apply initial view state:', e);
    }
  }

  self.refresh();

  // Add the GUI
  var callbacks = {
    showX: function() {snapPlane('yz')},
    showY: function() {snapPlane('xz')},
    showZ: function() {snapPlane('xy')},
    showISO: function() {snapPlane()},
    toggleView: self.toggleView,  // ADD THIS LINE
    play: function() {self.path.play()},
    pause: function() {self.path.pause()},
    reset: function() {self.path.reset()},
    scrub: function(time) {
      self.path.pause();
      self.path.setMoveTime(time);
    },
    getZoomRange: function() {
      if (!self.path || !self.path.moves.length) return null;
      var moves = self.path.moves;
      var idx = self.path.lastMove;
      if (idx < 0 || idx >= moves.length) return null;
      var currentLine = moves[idx].sourceLine;
      var lineRange = 100;
      var minLine = currentLine - lineRange;
      var maxLine = currentLine + lineRange;

      var startTime = null;
      var endTime = null;
      for (var i = 0; i < moves.length; i++) {
        var line = moves[i].sourceLine;
        if (line >= minLine && line <= maxLine) {
          var t0 = moves[i].getStartTime();
          var t1 = moves[i].getEndTime();
          if (startTime === null || t0 < startTime) startTime = t0;
          if (endTime === null || t1 > endTime) endTime = t1;
        }
      }
      if (startTime === null) return null;
      return { startTime: startTime, endTime: endTime };
    },
    showGrid: self.grid.setShow,
    showDims: self.dims.setShow,
    showAxes: self.axes.setShow,
    showTool: self.tool.setShow,
    showPointCloud: self.pointcloud.setShow,
    showMaterial: self.material.setShow,
    showToolpath: self.path.setShow,
    setMaterialOpacity: self.material.setOpacity,
    setMaterialResolution: self.material.setResolution,
    resetMaterial: self.material.reset,
    setInPoint: function() {
      if (!self.path || !self.path.loaded) return;
      var time = self.path.moveTime;
      var moveIdx = self.path.lastMove;
      var move = self.path.moves[moveIdx];
      if (!move) return;
      // 1-based: SBP source line = pc+1; GCode line is already 1-based.
      var srcLine = self.path.hasSourceLines ? (move.sourceLine + 1) : move.getLine();
      self.gui.setInPoint(time, srcLine, moveIdx);
    },
    setOutPoint: function() {
      if (!self.path || !self.path.loaded) return;
      var time = self.path.moveTime;
      var moveIdx = self.path.lastMove;
      var move = self.path.moves[moveIdx];
      if (!move) return;
      var srcLine = self.path.hasSourceLines ? (move.sourceLine + 1) : move.getLine();
      self.gui.setOutPoint(time, srcLine, moveIdx);
    },
    stepForward: function() {
      if (!self.path || !self.path.loaded || !self.path.moves.length) return;
      var moves = self.path.moves;
      var idx = self.path.lastMove;
      var currentLine = moves[idx].sourceLine;

      // Find next move with a different sourceLine
      for (var i = idx + 1; i < moves.length; i++) {
        if (moves[i].sourceLine !== currentLine) {
          self.path.pause();
          self.path.setMoveTime(moves[i].startTime);
          if (self.gui) self.gui.updateTimeline(moves[i].startTime);
          self.refresh();
          return;
        }
      }
    },

    stepBackward: function() {
      if (!self.path || !self.path.loaded || !self.path.moves.length) return;
      var moves = self.path.moves;
      var idx = self.path.lastMove;
      var currentLine = moves[idx].sourceLine;

      // Skip back to start of current line group
      var i = idx;
      while (i > 0 && moves[i - 1].sourceLine === currentLine) i--;

      // Now go to the previous line group
      if (i > 0) {
        var prevLine = moves[i - 1].sourceLine;
        // Find start of that previous line group
        while (i > 1 && moves[i - 2].sourceLine === prevLine) i--;
        i--;
        self.path.pause();
        self.path.setMoveTime(moves[i].startTime);
        if (self.gui) self.gui.updateTimeline(moves[i].startTime);
        self.refresh();
      }
    },

    skipToCutStart: function() {
      if (!self.path || !self.path.loaded || !self.path.moves.length) return;
      var moves = self.path.moves;
      var idx = self.path.lastMove;
      var Z_THRESHOLD = 0.01;

      // Search backward for a plunge move (Z decreasing significantly, into material)
      for (var i = idx - 1; i >= 0; i--) {
        var zDelta = moves[i].end[2] - moves[i].start[2];
        if (zDelta < -Z_THRESHOLD) {
          self.path.pause();
          self.path.setMoveTime(moves[i].startTime);
          if (self.gui) self.gui.updateTimeline(moves[i].startTime);
          self.refresh();
          return;
        }
      }
    },

    skipToCutEnd: function() {
      if (!self.path || !self.path.loaded || !self.path.moves.length) return;
      var moves = self.path.moves;
      var idx = self.path.lastMove;
      var Z_THRESHOLD = 0.01;

      // Search forward for a retract move (Z increasing significantly, out of material)
      for (var i = idx + 1; i < moves.length; i++) {
        var zDelta = moves[i].end[2] - moves[i].start[2];
        if (zDelta > Z_THRESHOLD) {
          self.path.pause();
          self.path.setMoveTime(moves[i].startTime);
          if (self.gui) self.gui.updateTimeline(moves[i].startTime);
          self.refresh();
          return;
        }
      }
    },

    inOutChanged: function(inPt, outPt) {
      // Toggle submit-trimmed button visibility
      if (inPt || outPt) {
        container.addClass('has-selection');
      } else {
        container.removeClass('has-selection');
      }
      // Dim toolpath segments outside the in/out range
      if (!self.path || !self.path.moves.length) return;
      var moves = self.path.moves;
      for (var i = 0; i < moves.length; i++) {
        var inside = true;
        if (inPt && i < inPt.moveIndex) inside = false;
        if (outPt && i > outPt.moveIndex) inside = false;
        if (inPt || outPt) {
          // Dim outside segments, normal inside
          var m = moves[i];
          if (!inside) {
            m.setColor([0.3, 0.3, 0.3]);  // dim gray
          } else {
            // Restore original color based on done/rapid state
            m.setDone(false);  // reset to default color
          }
        } else {
          // No in/out set — restore all
          moves[i].setDone(false);
        }
      }
      self.refresh();
    }
  };

  self.gui = new Gui(callbacks);

  // Bottom-bar Ortho quick-toggle drives the projection swap (replaces
  // the old floating ortho/perspective buttons). Seed it from the
  // restored view mode; gui.js's generic checkbox sync handles the
  // .active styling on change.
  var $orthoToggle = $('#preview input[name="show-ortho"]');
  $orthoToggle.prop('checked', self.isOrtho)
      .closest('.quick-toggle').toggleClass('active', self.isOrtho);
  $orthoToggle.on('change', function () { self.toggleView(); });

  // ── 2D / 3D view mode ─────────────────────────────────────────────
  // 2D = top-down orthographic plan view of the path on the table:
  // rotation locked, left-drag pans, wheel zooms. The orientation cube
  // and camera-mode buttons hide (orientation is meaningless flat).
  self.viewMode2D = false;
  var _saved3D = null;

  function _applyDimButtons() {
    container.find('#btn-2d').toggleClass('active', self.viewMode2D);
    container.find('#btn-3d').toggleClass('active', !self.viewMode2D);
  }

  // Frame the loaded path in the ortho frustum (toggleOrtho's fixed
  // zoom is tuned for 3D orbiting, not a plan fit).
  function _fit2DZoom() {
    if (!self.path || !self.path.bounds) return;
    var dims = util.getDims(self.path.bounds);
    var cam = self.orthographicCamera;
    var fw = cam.right - cam.left;
    var fh = cam.top - cam.bottom;
    var zx = fw / Math.max(dims[0], 0.001);
    var zy = fh / Math.max(dims[1], 0.001);
    cam.zoom = Math.max(0.1, Math.min(zx, zy) * 0.85);
    cam.updateProjectionMatrix();
  }

  self.enter2D = function () {
    if (self.viewMode2D) return;
    self.viewMode2D = true;
    _saved3D = {
      isOrtho: self.isOrtho,
      pos: self.camera.position.clone(),
      target: self.controls.target.clone(),
    };
    snapPlane('xy'); // top-down over the path (also routes out of AR)
    if (!self.isOrtho) self.toggleOrtho();
    _fit2DZoom();
    self.controls.enableRotate = false;
    self.controls.screenSpacePanning = true;
    self.controls.mouseButtons.LEFT = THREE.MOUSE.PAN;
    self.controls.update();
    container.addClass('mode-2d');
    _applyDimButtons();
    self.refresh();
  };

  self.exit2D = function () {
    if (!self.viewMode2D) return;
    self.viewMode2D = false;
    self.controls.enableRotate = true;
    self.controls.screenSpacePanning = false;
    self.controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
    container.removeClass('mode-2d');
    if (_saved3D) {
      if (self.isOrtho !== _saved3D.isOrtho) self.toggleOrtho();
      self.controls.object.position.copy(_saved3D.pos);
      self.controls.target.copy(_saved3D.target);
      self.controls.update();
      _saved3D = null;
    }
    _applyDimButtons();
    self.refresh();
  };

  container.on('click', '#btn-2d', function () { self.enter2D(); });
  container.on('click', '#btn-3d', function () { self.exit2D(); });

  // Public accessor for in/out points (used by app.js for job submission)
  self.getInOutPoints = function() {
    return self.gui.getInOut();
  };

  // --- Toolpath hover/click interaction ---
  var raycaster = new THREE.Raycaster();
  // Line.threshold is recomputed per pick in findMoveUnderMouse to stay
  // at ~6 px regardless of zoom; the default value is unused.
  var mouse = new THREE.Vector2();
  var hoveredMove = null;
  // Color the hovered move had before the white glow — restored on
  // un-hover. Can't assume green: simulated moves are magenta, and
  // operation-highlight mode greys/greens them.
  var hoveredMoveColor = null;
  var hoverThrottle = null;
  var mouseDownPos = null;
  var canvas = self.renderer.domElement;

  function getMouseNDC(event) {
    var rect = canvas.getBoundingClientRect();
    mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  }

  function findMoveUnderMouse(event) {
    if (!self.path || !self.path.obj || !self.path.obj.visible) return null;
    if (!self.path.loaded) return null;
    getMouseNDC(event);
    raycaster.setFromCamera(mouse, self.camera);
    // Scale the line-pick tolerance to a constant screen radius (~6 px),
    // otherwise zoomed-out views miss most segments and zoomed-in views
    // grab many at once. For perspective use camera→target distance;
    // for ortho use the visible frustum height.
    var pixelRadius = 6;
    var canvasH = canvas.clientHeight || 1;
    var worldPerPixel;
    if (self.camera.isOrthographicCamera) {
      var visH = (self.camera.top - self.camera.bottom) / (self.camera.zoom || 1);
      worldPerPixel = visH / canvasH;
    } else {
      var dist = self.camera.position.distanceTo(self.controls.target);
      worldPerPixel = 2 * dist * Math.tan((self.camera.fov * Math.PI / 180) / 2) / canvasH;
    }
    // This bundled three.js still consults the legacy `linePrecision` field
    // for Line.raycast (default 1 world unit), so set it alongside the
    // modern params.Line.threshold to cover both code paths.
    var threshold = pixelRadius * worldPerPixel;
    raycaster.params.Line.threshold = threshold;
    raycaster.linePrecision = threshold;
    var intersects = raycaster.intersectObject(self.path.obj, true);
    if (intersects.length === 0) return null;
    // Only pick cuts. Rapids draw above the material and visually block
    // the cut segments below, so including them in hover/click would
    // surface the wrong move whenever a jog passes over a cut.
    for (var i = 0; i < intersects.length; i++) {
      var m = self.path.getMoveAtIntersection(intersects[i].object, intersects[i].index);
      if (m && !m.rapid) return m;
    }
    return null;
  }

  canvas.addEventListener('mousemove', function(event) {
    // Don't show hover during playback (it flickers with the playback line display)
    if (container.hasClass('running')) return;

    // Throttle to ~15fps to avoid bogging down the Pi
    if (hoverThrottle) return;
    hoverThrottle = setTimeout(function() { hoverThrottle = null; }, 66);

    var move = findMoveUnderMouse(event);
    if (move) {
      if (hoveredMove !== move) {
        if (hoveredMove) hoveredMove.setColor(hoveredMoveColor);
        hoveredMove = move;
        hoveredMoveColor = move.getColor();
        move.setColor([1, 1, 1]);  // glow
        var lineNum = self.path.hasSourceLines
          ? (move.sourceLine + 1)
          : move.getLine();
        self.path.codeLine.text(lineNum.toLocaleString());
        canvas.style.cursor = 'pointer';
        self.refresh();
      }
    } else if (hoveredMove) {
      hoveredMove.setColor(hoveredMoveColor);
      hoveredMove = null;
      hoveredMoveColor = null;
      self.refresh();
      self.path.codeLine.text('');
      canvas.style.cursor = '';
    }
  });

  // Track mousedown to distinguish clicks from drags
  canvas.addEventListener('mousedown', function(event) {
    mouseDownPos = { x: event.clientX, y: event.clientY };
  });

  canvas.addEventListener('click', function(event) {
    // Ignore if user dragged (was rotating/panning, not clicking)
    if (mouseDownPos) {
      var dx = event.clientX - mouseDownPos.x;
      var dy = event.clientY - mouseDownPos.y;
      if (dx * dx + dy * dy > 25) return;  // 5px threshold
    }

    var move = findMoveUnderMouse(event);
    if (!move) return;

    // Jump timeline to this move's start time
    var time = move.getStartTime();
    self.path.pause();
    self.path.setMoveTime(time);
    if (self.gui) {
      self.gui.updateTimeline(time);
    }
    // setMoveTime recolored the path (including this move, overwriting
    // the hover glow) — recapture the fresh color and re-glow so the
    // eventual un-hover restores the post-scrub color.
    if (hoveredMove === move) {
      hoveredMoveColor = move.getColor();
      move.setColor([1, 1, 1]);
    }
    self.refresh();
  });

  // Units
  util.connectSetting('units', self.units, self.setUnits);

  // Add method to load point cloud from config
  self.loadPointCloud = function(config) {
    if (config && config.opensbp && config.opensbp.transforms &&
        config.opensbp.transforms.level && config.opensbp.transforms.level.apply) {
      var filePath = config.opensbp.transforms.level.ptDataFile;
      self.pointcloud.loadFromFile(filePath);
    }
  };
  
  // ---------- AR overlay ----------------------------------------------------
  //
  // Stage 1 (CSS matrix3d homography on a top-down render):
  //  - Lock the camera to top-down ortho framing the envelope.
  //  - Render with a transparent background; show the live MJPEG behind.
  //  - Compute a 2D homography from where the envelope corners actually project
  //    on the canvas → where the user clicked the same corners on the video,
  //    and apply it to the canvas as `transform: matrix3d(...)`.
  //  - Calibration is saved as fractions of the preview container (resize-safe
  //    since the video and canvas both fill the container at all times).
  //
  // Z-elevated motion is approximated as if it were on the table plane in this
  // stage; Stage 2 will replace the CSS warp with a proper 3D camera pose.

  self.ar = {
      enabled: false,          // perspective AR (3D camera pose)
      overhead: false,         // un-warped top-down view (matrix3d on the video)
      calibrating: false,
      cameraPort: null,
      corners: null,           // persisted {tl, tr, br, bl} as {x,y} fractions [0..1]
      edges: null,             // persisted barrel-correction midpoints: subset of
                               // {tm, rm, bm, lm} as {x,y} fractions — only the
                               // handles the user actually moved are stored;
                               // absent keys mean "projective default" (no bow)
      _draftCorners: null,     // working copy during drag-to-calibrate
      _draftEdges: null,       // working edge midpoints during calibration
      _edgeTouched: null,      // {tm:bool,...} - which edges the user has moved
      _backupCorners: null,    // pre-calibration snapshot for Cancel
      _backupEdges: null,
      _dragging: null,
      _savedView: null,
      // 2D zoom/pan applied as CSS transform on top of the AR composite
      // (canvas + video + calibration overlay). Doesn't change the 3D
      // camera or homography — just scales the rendered output.
      viewZoom: 1,
      viewPanX: 0,
      viewPanY: 0,
  };

  // 4-point homography from src quad → dst quad (both as [[x,y], ...] in TL,TR,BR,BL order).
  // Decomposes via the unit-square: H = H_dst * H_src^-1 where each H_* maps
  // the unit square (0,0)→(1,0)→(1,1)→(0,1) to its quad. Closed-form, no SVD.
  function _h_squareToQuad(p) {
      var dx1 = p[1][0] - p[2][0],  dx2 = p[3][0] - p[2][0],  sx = p[0][0] - p[1][0] + p[2][0] - p[3][0];
      var dy1 = p[1][1] - p[2][1],  dy2 = p[3][1] - p[2][1],  sy = p[0][1] - p[1][1] + p[2][1] - p[3][1];
      var det = dx1 * dy2 - dx2 * dy1;
      var g = (sx * dy2 - dx2 * sy) / det;
      var h = (dx1 * sy - sx * dy1) / det;
      return [
          [p[1][0] - p[0][0] + g * p[1][0], p[3][0] - p[0][0] + h * p[3][0], p[0][0]],
          [p[1][1] - p[0][1] + g * p[1][1], p[3][1] - p[0][1] + h * p[3][1], p[0][1]],
          [g, h, 1],
      ];
  }
  function _h_inverse3(m) {
      var a = m[0][0], b = m[0][1], c = m[0][2];
      var d = m[1][0], e = m[1][1], f = m[1][2];
      var g = m[2][0], h = m[2][1], i = m[2][2];
      var det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
      return [
          [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
          [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
          [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
      ];
  }
  function _h_mul3(a, b) {
      var r = [[0,0,0],[0,0,0],[0,0,0]];
      for (var i = 0; i < 3; i++)
          for (var j = 0; j < 3; j++)
              r[i][j] = a[i][0]*b[0][j] + a[i][1]*b[1][j] + a[i][2]*b[2][j];
      return r;
  }
  function _h_quadToQuad(src, dst) {
      return _h_mul3(_h_squareToQuad(dst), _h_inverse3(_h_squareToQuad(src)));
  }
  // 3x3 H → 4x4 column-major for CSS matrix3d.
  function _h_toMatrix3d(H) {
      return 'matrix3d(' + [
          H[0][0], H[1][0], 0, H[2][0],
          H[0][1], H[1][1], 0, H[2][1],
          0,       0,       1, 0,
          H[0][2], H[1][2], 0, H[2][2],
      ].map(function (n) { return n.toFixed(8); }).join(',') + ')';
  }

  // Apply a 3x3 homography to a 2D point.
  function _h_apply(H, p) {
      var w = H[2][0] * p[0] + H[2][1] * p[1] + H[2][2];
      return [(H[0][0] * p[0] + H[0][1] * p[1] + H[0][2]) / w,
              (H[1][0] * p[0] + H[1][1] * p[1] + H[1][2]) / w];
  }

  // ---- Barrel-distortion edge handles ------------------------------------
  //
  // A single 4-corner homography keeps straight lines straight, but lens
  // (barrel) distortion bows the table's edges in the raw video — so the
  // overlay aligns at the corners and drifts at mid-edge. The edge-midpoint
  // handles (tm/rm/bm/lm) let the user mark where each table edge's midpoint
  // ACTUALLY appears. Until touched they track the projective midpoint
  // (below), which carries zero correction; once dragged, the warp switches
  // to four piecewise homography patches over the 3x3 lattice of corners,
  // edge midpoints and a Coons-interpolated center.

  var EDGE_KEYS = ['tm', 'rm', 'bm', 'lm'];
  // Edge key → [cornerA, cornerB] index into TL,TR,BR,BL order.
  var EDGE_PAIRS = { tm: [0, 1], rm: [1, 2], bm: [2, 3], lm: [3, 0] };

  // Where the midpoints of the table edges land in the raw video if the lens
  // had no distortion: map the canvas-space envelope edge midpoints back
  // through the inverse of the 4-corner homography. Returns fractions, or
  // null if the canvas has no size yet. Framing-independent (the same dst
  // frame builds the homography and the midpoints, so it cancels).
  function _projectiveEdgeDefaults(corners) {
      var size = _previewSize();
      if (!size.w || !size.h) return null;
      var src = [
          [corners.tl.x * size.w, corners.tl.y * size.h],
          [corners.tr.x * size.w, corners.tr.y * size.h],
          [corners.br.x * size.w, corners.br.y * size.h],
          [corners.bl.x * size.w, corners.bl.y * size.h],
      ];
      var dst = _envelopeCornersInCanvasPx();
      var Hinv = _h_quadToQuad(dst, src);  // canvas → video px
      var out = {};
      EDGE_KEYS.forEach(function (k) {
          var pair = EDGE_PAIRS[k];
          var mid = [(dst[pair[0]][0] + dst[pair[1]][0]) / 2,
                     (dst[pair[0]][1] + dst[pair[1]][1]) / 2];
          var v = _h_apply(Hinv, mid);
          out[k] = { x: v[0] / size.w, y: v[1] / size.h };
      });
      return out;
  }

  // Return the canvas pixel positions of the 4 grid corners by projecting
  // them through the current camera. With aspect-preserving framing the
  // corners are inside the canvas (letterboxed), not at the edges — but
  // that's fine: matrix3d uses these as the homography source and the
  // transparent letterbox regions warp to invisible extrapolations.
  function _envelopeCornersInCanvasPx() {
      var w = self.renderer.domElement.clientWidth;
      var h = self.renderer.domElement.clientHeight;
      var halfX = (tableBounds.max.x - tableBounds.min.x) / 2;
      var halfY = (tableBounds.max.y - tableBounds.min.y) / 2;
      var cx = tableBounds.loc.x;
      var cy = tableBounds.loc.y;
      var corners = [
          [cx - halfX, cy + halfY, 0],  // TL
          [cx + halfX, cy + halfY, 0],  // TR
          [cx + halfX, cy - halfY, 0],  // BR
          [cx - halfX, cy - halfY, 0],  // BL
      ];
      return corners.map(function (c) {
          var v = new THREE.Vector3(c[0], c[1], c[2]);
          v.project(self.camera);
          return [(v.x + 1) * 0.5 * w, (1 - v.y) * 0.5 * h];
      });
  }

  function _previewSize() {
      var c = self.renderer.domElement;
      return { w: c.clientWidth, h: c.clientHeight };
  }

  // The video/calibration overlays use `position: absolute` inside #preview,
  // but #preview has no explicit height — `height: 100%` resolves unpredictably.
  // Pin them to the renderer canvas's bounding box instead.
  function _syncAROverlayDims() {
      if (!self.ar.enabled && !self.ar.overhead) return;
      var c = self.renderer.domElement;
      var pRect = container[0].getBoundingClientRect();
      // Measure the canvas's layout box, not its zoomed/panned one:
      // getBoundingClientRect includes the AR view transform, and the
      // overlays get that same transform applied on top of these
      // dimensions. Sizing them from the transformed rect zoomed the video
      // twice, so it no longer lined up with the toolpath.
      var prevTransform = c.style.transform;
      c.style.transform = '';
      var rect = c.getBoundingClientRect();
      c.style.transform = prevTransform;
      var css = {
          left:   (rect.left - pRect.left) + 'px',
          top:    (rect.top  - pRect.top)  + 'px',
          width:  rect.width  + 'px',
          height: rect.height + 'px',
      };
      container.find('.ar-video, .ar-video-bg, .ar-calibration').css(css);
  }
  self._syncAROverlayDims = _syncAROverlayDims;

  function _detectCamera(callback) {
      if (!window.FabMoVideo) return callback(null);
      window.FabMoVideo.detectCamera(1).then(function (ok) {
          if (ok) return callback(1);
          window.FabMoVideo.detectCamera(2).then(function (ok2) {
              callback(ok2 ? 2 : null);
          });
      });
  }

  function _videoUrl(port) {
      return 'http://' + window.location.hostname + ':' + (port === 2 ? 3142 : 3141) + '/?t=' + Date.now();
  }

  function _setTopDownCamera() {
      // Aspect-preserving top-down framing. Whichever axis fits the canvas
      // tightly determines scale; the other axis gets extra frustum (and the
      // canvas has transparent letterbox bands on that axis). The homography
      // warp uses the projected grid corners (inside the canvas, not at its
      // edges), so letterbox regions warp to invisible extrapolations and the
      // rendered grid stays at the correct aspect during calibration.
      var ex = tableBounds.max.x - tableBounds.min.x;
      var ey = tableBounds.max.y - tableBounds.min.y;
      // Grid is positioned at tableBounds.loc (see grid.js).
      var cx = tableBounds.loc.x;
      var cy = tableBounds.loc.y;
      var w = self.renderer.domElement.clientWidth || 1;
      var h = self.renderer.domElement.clientHeight || 1;
      // Pad the framing 10% in overhead mode so a bit of the area beyond
      // the table edges shows in the warped live video — useful context
      // for clamps/fixtures right at the table edge. Both the camera
      // framing AND the overhead warp use this so toolpath and live
      // video stay aligned. Calibration keeps the tighter framing.
      var pad = self.ar && self.ar.overhead ? 1.10 : 1.0;
      var spanX = ex * pad;
      var spanY = ey * pad;
      if (spanX / spanY > w / h) spanY = spanX * h / w;
      else                       spanX = spanY * w / h;
      // Shift the envelope leftward in overhead so the operations-panel
      // (top-right setup controls) doesn't sit on top of it. We bias the
      // camera frustum rightward in world coords by half the panel
      // width, which moves rendered world content (envelope + warped
      // video) left on the canvas by the same amount. Toolpath and video
      // share the camera so they shift together.
      var shiftWorld = 0;
      if (self.ar && self.ar.overhead) {
          var $panel = container.find('.operations-panel');
          if ($panel.length && $panel.is(':visible') && !$panel.hasClass('collapsed')) {
              var shiftPx = $panel.outerWidth() / 2;
              shiftWorld = shiftPx * (spanX / w);
          }
      }
      var cam = self.orthographicCamera;
      cam.left   = -spanX / 2 + shiftWorld;
      cam.right  =  spanX / 2 + shiftWorld;
      cam.top    =  spanY / 2;
      cam.bottom = -spanY / 2;
      cam.zoom = 1;
      cam.position.set(cx, cy, 100);
      cam.up.set(0, 1, 0);          // screen-up = +Y world
      cam.lookAt(new THREE.Vector3(cx, cy, 0));
      cam.near = -1000;
      cam.far  = 10000;
      cam.updateProjectionMatrix();
      self.camera = cam;
      self.controls.object = cam;
      self.controls.target.set(cx, cy, 0);
      self.controls.update();
  }

  // Stage 2: solve for a true 3D camera pose from the 4 world↔image corner
  // correspondences. The previous Stage 1 implementation warped a top-down
  // render with CSS matrix3d — correct for points on the z=0 plane but ignored
  // depth. Now we recover (R, t, f) so toolpath points above the table project
  // with the right perspective and the bit visibly lifts off the surface.
  //
  // Math (Zhang-style decomposition for coplanar points):
  //   • Compute 3x3 homography H from world (X, Y) → image (u, v).
  //   • Shift principal point to image center (subtract cx, cy in image rows).
  //   • For K = diag(f, f, 1) the columns r1 = K⁻¹h1 and r2 = K⁻¹h2 must be
  //     orthonormal. The orthogonality constraint r1·r2 = 0 gives one equation
  //     in one unknown (f), solvable in closed form.
  //   • Scale to enforce |r1| = 1 (rotation column unit length).
  //   • r3 = r1 × r2; Gram-Schmidt-orthogonalize r2 against r1 for numerical
  //     stability. Flip sign if t_z < 0 (table must be in front of camera).
  //   • Convert OpenCV pose to three.js: same +X axis, but +Y and +Z flip
  //     (three.js camera has +Y up and looks down -Z; OpenCV is +Y down,
  //     looking +Z).
  //
  // The solve must run in the CAMERA's own pixel shape, not the canvas's.
  // The video is stretched to fill the canvas (and was stretched to fill
  // the Camera app's window when the corners were marked), and the corners
  // are stored as fractions of the frame — so they are stretch-proof, but
  // the canvas is generally not the camera's aspect ratio. Solving in
  // canvas pixels treats that stretch as if the lens had square pixels of
  // that shape; no single focal length fits, and the recovered pose lays
  // the grid visibly off the table (the Camera app's flat homography is
  // immune, which is why the two disagreed). So: image points are laid out
  // on a frame of the camera's native aspect, and _applyARCamera gives the
  // three.js camera that same native aspect — rendering it into the
  // stretched canvas then stretches the scene exactly as the video is.
  function _arNativeAspect() {
      var img = container.find('.ar-video')[0];
      if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
          self.ar._nativeAspect = img.naturalWidth / img.naturalHeight;
      }
      return self.ar._nativeAspect || null;
  }

  function _solveCameraPose() {
      var c = self.ar.calibrating ? self.ar._draftCorners : self.ar.corners;
      if (!c) return null;
      var w = self.renderer.domElement.clientWidth;
      var h = self.renderer.domElement.clientHeight;
      if (!w || !h) return null;
      // Frame of the camera's native shape, canvas-height tall. Until the
      // first video frame reports its size, fall back to the canvas shape
      // (the pose is re-solved when the frame arrives — see enterAR).
      var nativeAspect = _arNativeAspect();
      if (nativeAspect) w = h * nativeAspect;
      var halfX = (tableBounds.max.x - tableBounds.min.x) / 2;
      var halfY = (tableBounds.max.y - tableBounds.min.y) / 2;
      var cwx = tableBounds.loc.x;
      var cwy = tableBounds.loc.y;
      // World corners (z=0), TL/TR/BR/BL with "top" = +Y world.
      var worldPts = [
          [cwx - halfX, cwy + halfY],
          [cwx + halfX, cwy + halfY],
          [cwx + halfX, cwy - halfY],
          [cwx - halfX, cwy - halfY],
      ];
      // Image corners in canvas pixels (y down).
      var imgPts = [
          [c.tl.x * w, c.tl.y * h],
          [c.tr.x * w, c.tr.y * h],
          [c.br.x * w, c.br.y * h],
          [c.bl.x * w, c.bl.y * h],
      ];

      var H = _h_quadToQuad(worldPts, imgPts);
      // Fix the homography's free sign so the table centre has positive
      // depth (w) — everything below reads w as "in front of the camera".
      if (H[2][0] * cwx + H[2][1] * cwy + H[2][2] < 0) {
          H = H.map(function (row) { return row.map(function (v) { return -v; }); });
      }
      // Shift principal point: H' = T·H with T translating image origin to center.
      var pcx = w / 2, pcy = h / 2;
      var Hp = [
          [H[0][0] - pcx * H[2][0], H[0][1] - pcx * H[2][1], H[0][2] - pcx * H[2][2]],
          [H[1][0] - pcy * H[2][0], H[1][1] - pcy * H[2][1], H[1][2] - pcy * H[2][2]],
          [H[2][0],                 H[2][1],                 H[2][2]],
      ];
      var h1 = [Hp[0][0], Hp[1][0], Hp[2][0]];
      var h2 = [Hp[0][1], Hp[1][1], Hp[2][1]];
      var h3 = [Hp[0][2], Hp[1][2], Hp[2][2]];

      // f² from orthogonality: (h1x*h2x + h1y*h2y)/f² + h1z*h2z = 0.
      var num = -(h1[0]*h2[0] + h1[1]*h2[1]);
      var den = h1[2]*h2[2];
      var f;
      if (Math.abs(den) < 1e-9 || num / den <= 0) {
          // Near-degenerate (top-down ortho-like). Pick a sensible default.
          f = 2 * w;
      } else {
          f = Math.sqrt(num / den);
      }

      var m1 = [h1[0]/f, h1[1]/f, h1[2]];
      var m2 = [h2[0]/f, h2[1]/f, h2[2]];
      var m3 = [h3[0]/f, h3[1]/f, h3[2]];
      var len1 = Math.sqrt(m1[0]*m1[0] + m1[1]*m1[1] + m1[2]*m1[2]);
      if (len1 < 1e-9) return null;
      var lambda = 1 / len1;
      var r1 = [m1[0]*lambda, m1[1]*lambda, m1[2]*lambda];
      var r2 = [m2[0]*lambda, m2[1]*lambda, m2[2]*lambda];
      var t  = [m3[0]*lambda, m3[1]*lambda, m3[2]*lambda];

      var dot = r1[0]*r2[0] + r1[1]*r2[1] + r1[2]*r2[2];
      r2 = [r2[0] - dot*r1[0], r2[1] - dot*r1[1], r2[2] - dot*r1[2]];
      var r2len = Math.sqrt(r2[0]*r2[0] + r2[1]*r2[1] + r2[2]*r2[2]);
      if (r2len < 1e-9) return null;
      r2 = [r2[0]/r2len, r2[1]/r2len, r2[2]/r2len];

      var r3 = [
          r1[1]*r2[2] - r1[2]*r2[1],
          r1[2]*r2[0] - r1[0]*r2[2],
          r1[0]*r2[1] - r1[1]*r2[0],
      ];

      if (t[2] < 0) {
          r1 = [-r1[0], -r1[1], -r1[2]];
          r2 = [-r2[0], -r2[1], -r2[2]];
          r3 = [-r3[0], -r3[1], -r3[2]];
          t  = [-t[0],  -t[1],  -t[2]];
      }

      // Camera position C = -R⁻¹t = -Rᵀt. R col i = r_(i+1).
      var C = [
          -(r1[0]*t[0] + r1[1]*t[1] + r1[2]*t[2]),
          -(r2[0]*t[0] + r2[1]*t[1] + r2[2]*t[2]),
          -(r3[0]*t[0] + r3[1]*t[1] + r3[2]*t[2]),
      ];
      // three.js camera local axes in world. OpenCV→three.js flips Y and Z.
      var ex = [ r1[0],  r2[0],  r3[0]];
      var ey = [-r1[1], -r2[1], -r3[1]];
      var ez = [-r1[2], -r2[2], -r3[2]];

      // Hybrid projection P (3x4, world [X,Y,Z,1] -> image [u,v,w] in this
      // frame's pixels, w = depth along the view axis).
      //
      // The pose above is an ESTIMATE: it assumes an ideal lens centred on
      // the frame, and any departure from that shows up as the grid sitting
      // off the table. The Camera app has no such problem because it never
      // estimates anything — it warps the table plane straight through the
      // 4-corner homography H. So do the same here for the plane: the X, Y
      // and offset columns of P are H itself (scaled by lambda so w is true
      // depth), which puts every z=0 point exactly where the Camera app's
      // grid puts it. Only the Z column — which way "up off the table"
      // leans in the picture — comes from the estimated pose (K·r3).
      // If the estimate is perfect this P equals the estimated camera's
      // own projection; where it isn't, the table plane stays exact and
      // only the height direction carries the error.
      var r3c = [                       // world +Z in camera axes (pre any flip: t_z > 0 here)
          r1[1]*r2[2] - r1[2]*r2[1],
          r1[2]*r2[0] - r1[0]*r2[2],
          r1[0]*r2[1] - r1[1]*r2[0],
      ];
      var Zc = [f * r3c[0] + pcx * r3c[2], f * r3c[1] + pcy * r3c[2], r3c[2]];
      var P = [0, 1, 2].map(function (i) {
          return [lambda * H[i][0], lambda * H[i][1], Zc[i], lambda * H[i][2]];
      });

      return { ex: ex, ey: ey, ez: ez, C: C, f: f, w: w, h: h, P: P };
  }

  // Turn the hybrid image projection into the three.js camera's projection
  // matrix. World -> clip is M (image px -> NDC, plus a standard depth row
  // from w); the renderer applies projectionMatrix x matrixWorldInverse, so
  // projectionMatrix = M x matrixWorld makes the product exactly M while
  // the camera keeps its estimated position/orientation for everything
  // else that reads them (lighting, sorting, billboards).
  function _applyHybridProjection(cam, pose) {
      var P = pose.P;
      if (!P) return;
      var n = cam.near, fr = cam.far;
      var A = (fr + n) / (fr - n), B = -2 * fr * n / (fr - n);
      var sx = 2 / pose.w, sy = 2 / pose.h;
      var r0 = [], r1 = [], r2 = [], r3 = [];
      for (var j = 0; j < 4; j++) {
          r0[j] = sx * P[0][j] - P[2][j];          // x_ndc = 2u/W - 1
          r1[j] = P[2][j] - sy * P[1][j];          // y_ndc = 1 - 2v/H  (image y runs down)
          r2[j] = A * P[2][j] + (j === 3 ? B : 0); // z_ndc = A + B/w
          r3[j] = P[2][j];                         // w = depth
      }
      for (var k = 0; k < 4; k++) {
          if (!isFinite(r0[k]) || !isFinite(r1[k]) || !isFinite(r2[k]) || !isFinite(r3[k])) return;
      }
      var M = new THREE.Matrix4();
      M.set(r0[0], r0[1], r0[2], r0[3],
            r1[0], r1[1], r1[2], r1[3],
            r2[0], r2[1], r2[2], r2[3],
            r3[0], r3[1], r3[2], r3[3]);
      cam.projectionMatrix.multiplyMatrices(M, cam.matrixWorld);
      if (cam.projectionMatrixInverse) {
          cam.projectionMatrixInverse.getInverse(cam.projectionMatrix);
      }
  }

  function _applyARCamera() {
      var pose = _solveCameraPose();
      if (!pose) {
          _setTopDownCamera();
          self.refresh();
          return;
      }
      var cam = self.perspectiveCamera;
      var rotMat = new THREE.Matrix4();
      rotMat.set(
          pose.ex[0], pose.ey[0], pose.ez[0], 0,
          pose.ex[1], pose.ey[1], pose.ez[1], 0,
          pose.ex[2], pose.ey[2], pose.ez[2], 0,
          0,          0,          0,          1
      );
      // Use lookAt + explicit up vector instead of quaternion. Equivalent
      // mathematically but avoids any subtle quaternion-extraction bugs in
      // bundled three.js r112. The homography solver treats world points
      // at z=0 as the calibration plane, which in the previewer is the
      // material top / cut surface — exactly what the user marked corners
      // against, so no z-shift is needed.
      cam.position.set(pose.C[0], pose.C[1], pose.C[2]);
      cam.up.set(pose.ey[0], pose.ey[1], pose.ey[2]);
      var fwd = [-pose.ez[0], -pose.ez[1], -pose.ez[2]];
      cam.lookAt(new THREE.Vector3(
          pose.C[0] + fwd[0],
          pose.C[1] + fwd[1],
          pose.C[2] + fwd[2]
      ));
      cam.fov = 2 * Math.atan(pose.h / (2 * pose.f)) * 180 / Math.PI;
      cam.aspect = pose.w / pose.h;
      // Fit the depth range to the scene. A fixed 0.01..100000 range spends
      // nearly all of the depth buffer's precision in the first fraction of
      // a unit in front of the lens: at table distance two surfaces a few
      // hundredths apart got the same depth value and z-fought, which showed
      // as stripes and patches across the material in AR. Bracketing the
      // camera-to-table distance keeps sub-thousandth resolution there.
      var tdx = pose.C[0] - tableBounds.loc.x;
      var tdy = pose.C[1] - tableBounds.loc.y;
      var tableDist = Math.sqrt(tdx * tdx + tdy * tdy + pose.C[2] * pose.C[2]);
      if (!isFinite(tableDist) || tableDist <= 0) tableDist = 100;
      cam.near = Math.max(0.01, tableDist / 50);
      cam.far = tableDist * 50;
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();
      // Replace the estimated camera's projection with the hybrid one, so
      // the table plane matches the Camera app's grid exactly. (Anything
      // that calls updateProjectionMatrix() later resets it; the resize
      // path re-enters here, which puts it back.)
      _applyHybridProjection(cam, pose);
      self.camera = cam;
      self.controls.object = cam;
      // Re-apply the 2D view transform (zoom/pan) to the canvas; AR
      // perspective doesn't have a matrix3d on the video so this is
      // sufficient to keep zoom/pan applied to the composite output.
      _applyARViewTransform();
      self.renderer.render(self.scene, self.camera);
  }

  // Backwards-compat alias used by existing call sites in this module.
  function _applyHomography() { _applyARCamera(); }
  function _clearHomography() {
      self.renderer.domElement.style.transform = '';
      self.renderer.domElement.style.transformOrigin = '';
  }

  // Calibration is authored in the Camera app now (single source of truth
  // for machine.cameraCalibration); this module only consumes it.

  function _loadCalibration(config) {
      var cal = config && config.machine && config.machine.cameraCalibration;
      if (cal && cal.calibrated && cal.corners && cal.corners.tl && cal.corners.tr && cal.corners.br && cal.corners.bl) {
          self.ar.corners = cal.corners;
          self.ar.edges = cal.edges || null;
          if (cal.port) self.ar.cameraPort = cal.port;
          if (typeof _refreshOverheadToggleVisibility === 'function') _refreshOverheadToggleVisibility();
      }
  }
  self.loadARCalibration = _loadCalibration;

  // The drag-to-calibrate editor (corner/edge handles, loupe, save/cancel)
  // moved to the Camera app, which owns machine.cameraCalibration. The warp
  // machinery below still consumes corners + barrel-correction edges.

  self.enterAR = function () {
      if (self.ar.enabled) return;
      if (!self.ar.cameraPort) return;
      if (!self.ar.corners) {
          // No saved calibration — it's authored in the Camera app now.
          container.find('input[name="show-ar"]').prop('checked', false);
          self.recalibrateAR();
          return;
      }

      var fromOverhead = !!self.ar.overhead;

      // Mode swap from overhead — simple fade-out, snap, fade-in. Keep the
      // saved view; tear down only overhead-specific bits (material hidden,
      // overhead-mode class, bg blur, video matrix3d).
      if (fromOverhead) {
          self.ar.overhead = false;
          container.removeClass('overhead-mode');
          container.find('input[name="show-overhead"]').prop('checked', false);
          if (self.material) {
              if (self.material.mesh && typeof self.ar._materialMeshWasVisible !== 'undefined') {
                  self.material.mesh.visible = self.ar._materialMeshWasVisible;
                  delete self.ar._materialMeshWasVisible;
              }
              if (self.material.wireMesh && typeof self.ar._materialWireWasVisible !== 'undefined') {
                  self.material.wireMesh.visible = self.ar._materialWireWasVisible;
                  delete self.ar._materialWireWasVisible;
              }
          }
      }

      container.find('#ar-recalibrate').show();
      self.ar.enabled = true;
      _refreshOverheadToggleVisibility();

      if (!fromOverhead) {
          _resetARView();
          // Capture saved view, unless an exit animation is still in flight
          // (in which case _savedView lingers — reuse it instead of
          // overwriting with the mid-animation pose). self.refresh is
          // AR-aware (skips controls.update while ar.enabled), so no
          // refresh override is needed.
          if (!self.ar._savedView) {
              self.ar._savedView = {
                  isOrtho: self.isOrtho,
                  camera: self.camera,
                  target: { x: self.controls.target.x, y: self.controls.target.y, z: self.controls.target.z },
                  pos:    { x: self.camera.position.x, y: self.camera.position.y, z: self.camera.position.z },
                  // AR's _applyARCamera overwrites camera.up with the pose's
                  // ey vector. OrbitControls uses object.up as world-up for
                  // its spherical math, so we must restore the original on
                  // exit or rotation rolls/twists.
                  up:     { x: self.camera.up.x, y: self.camera.up.y, z: self.camera.up.z },
                  zoom: self.camera.zoom,
              };
              _applyARStyling();
          }
          var $video0 = container.find('.ar-video');
          // The pose needs the camera's native frame shape, known only once
          // a frame has arrived: re-solve then if it is news.
          $video0.off('load.arAspect').on('load.arAspect', function () {
              var before = self.ar._nativeAspect || null;
              var now = _arNativeAspect();
              if (now && now !== before && self.ar.enabled && !self.ar._animating && !self.ar._entering && !self.ar._flyingToAR) {
                  _applyARCamera();
              }
          });
          $video0.attr('src', _videoUrl(self.ar.cameraPort)).css('opacity', 0).show();
          self.controls.enabled = false;
      }
      container.addClass('ar-mode');

      // Shrink the canvas to leave room for the bottom-bar; suppress the
      // resize branch's camera setup so _animateToAR can capture the user's
      // current view as the start pose.
      self.ar._entering = true;
      $(window).trigger('resize');
      self.ar._entering = false;

      if (fromOverhead) {
          // Simple fade between modes: dim out the warped overhead view,
          // snap to AR pose, fade back in.
          _fadeAR({ videoTo: 0, bgTo: 0, clearTo: 1, durationMs: 200,
              onComplete: function () {
                  container.find('.ar-video').css('transform', '');
                  container.find('.ar-video-bg').hide().css('opacity', '');
                  _applyARCamera();
                  self.renderer.setClearAlpha(0);
                  _fadeAR({ videoTo: 1, bgTo: 0, clearTo: 0, durationMs: 200 });
              }
          });
          return;
      }

      // Regular → AR: the cool camera-tilt animation. Corners are
      // guaranteed by the entry gate above.
      _animateToAR(1200);
  };

  // Snap the scene's AR styling — table mesh hidden, grid moved to table z and
  // brightened. Idempotent: only stashes original values once.
  function _applyARStyling() {
      if (self.table && self.table.table && typeof self.ar._tableWasVisible === 'undefined') {
          self.ar._tableWasVisible = self.table.table.visible;
          self.table.table.visible = false;
      }
      // The camera shows the real gantry; fall back to the cone marker.
      if (self.tool) self.tool.setSuppressMachine(true);
      if (self.grid && self.grid.grid && typeof self.ar._gridZ === 'undefined') {
          self.ar._gridZ = self.grid.grid.position.z;
          // Sit the grid at the calibration plane (scene z=0), where the user
          // marked the table edges. Tiny lift to avoid z-fighting with anything
          // else exactly at z=0.
          self.grid.grid.position.z = 0.01;
          if (self.grid.grid.material) {
              self.ar._gridOpacity = self.grid.grid.material.opacity;
              self.ar._gridColor = self.grid.grid.material.color.getHex();
              self.grid.grid.material.opacity = 0.65;
              self.grid.grid.material.color = new THREE.Color(0xffffff);
              self.grid.grid.material.needsUpdate = true;
          }
      }
  }

  // Simple opacity / clear-alpha crossfade. Used for all transitions
  // except regular → AR (which has the cooler camera-tilt animation in
  // _animateToAR). The 3D scene keeps rendering each frame so the user
  // sees the underlying preview behind the fading video.
  function _fadeAR(opts) {
      var durationMs = opts.durationMs || 250;
      var $video = container.find('.ar-video');
      var $videoBg = container.find('.ar-video-bg');
      var fromVideo = parseFloat($video.css('opacity'));
      var fromBg    = parseFloat($videoBg.css('opacity'));
      if (isNaN(fromVideo)) fromVideo = 0;
      if (isNaN(fromBg))    fromBg = 0;
      var fromClear = self.renderer.getClearAlpha();

      var startTime = Date.now();
      var animId = (self.ar._animId = (self.ar._animId || 0) + 1);
      self.ar._animating = true;

      function tick() {
          if (self.ar._animId !== animId) return;
          var t = Math.min(1, (Date.now() - startTime) / durationMs);
          var ease = t * t * (3 - 2 * t);
          $video.css(  'opacity', fromVideo + (opts.videoTo - fromVideo) * ease);
          $videoBg.css('opacity', fromBg    + (opts.bgTo    - fromBg)    * ease);
          self.renderer.setClearColor(0xebebeb, fromClear + (opts.clearTo - fromClear) * ease);
          self.renderer.render(self.scene, self.camera);
          if (t < 1) requestAnimationFrame(tick);
          else {
              self.ar._animating = false;
              if (opts.onComplete) opts.onComplete();
          }
      }
      requestAnimationFrame(tick);
  }

  // Cool transition for the regular → AR entry path: pull/tilt the camera
  // onto the calibrated AR pose while fading the live video in and the
  // canvas clear color out. Slerp + lerp on a perspective camera.
  function _animateToAR(durationMs) {
      durationMs = durationMs || 1200;
      var pose = _solveCameraPose();
      if (!pose) {
          // Calibration is degenerate — skip animation, fall back.
          self.renderer.setClearAlpha(0);
          container.find('.ar-video').css('opacity', 1);
          _applyARCamera();
          return;
      }

      // If the scene is currently in ortho, copy its position+target onto the
      // perspective camera so the animation has a sensible perspective start.
      if (self.camera !== self.perspectiveCamera) {
          self.perspectiveCamera.position.copy(self.camera.position);
          self.perspectiveCamera.up.set(0, 0, 1);
          self.perspectiveCamera.lookAt(self.controls.target);
          self.perspectiveCamera.fov = 45;
          var w0 = self.renderer.domElement.clientWidth || 1;
          var h0 = self.renderer.domElement.clientHeight || 1;
          self.perspectiveCamera.aspect = w0 / h0;
          self.perspectiveCamera.updateProjectionMatrix();
          self.camera = self.perspectiveCamera;
          self.controls.object = self.camera;
      }

      var startPos  = self.camera.position.clone();
      var startQuat = self.camera.quaternion.clone();
      var startFov  = self.camera.fov;

      var endPos = new THREE.Vector3(pose.C[0], pose.C[1], pose.C[2]);
      var endFov = 2 * Math.atan(pose.h / (2 * pose.f)) * 180 / Math.PI;
      var canvasAspect = (self.renderer.domElement.clientWidth || pose.w) /
                         (self.renderer.domElement.clientHeight || pose.h);
      // The AR pose renders at the camera's native aspect (see
      // _solveCameraPose); ease into it so the final snap doesn't jump.
      var endAspect = pose.w / pose.h;

      var endCam = new THREE.PerspectiveCamera();
      endCam.position.copy(endPos);
      endCam.up.set(pose.ey[0], pose.ey[1], pose.ey[2]);
      var fwd = [-pose.ez[0], -pose.ez[1], -pose.ez[2]];
      endCam.lookAt(endPos.x + fwd[0], endPos.y + fwd[1], endPos.z + fwd[2]);
      var endQuat = endCam.quaternion.clone();

      var $video = container.find('.ar-video');
      // Start with the scene fully opaque (so the 3D preview is solid) and
      // fade out the canvas's own clear background as we fade the video in.
      self.renderer.setClearColor(0xebebeb, 1);

      var startTime = Date.now();
      var animId = (self.ar._animId = (self.ar._animId || 0) + 1);
      self.ar._flyingToAR = true;   // cleared by the final snap below

      function tick() {
          if (!self.ar.enabled || self.ar._animId !== animId) {
              if (self.ar._animId === animId) self.ar._flyingToAR = false;
              return;
          }
          var t = Math.min(1, (Date.now() - startTime) / durationMs);
          var ease = t * t * (3 - 2 * t);  // smoothstep

          self.camera.position.lerpVectors(startPos, endPos, ease);
          THREE.Quaternion.slerp(startQuat, endQuat, self.camera.quaternion, ease);
          self.camera.fov = startFov + (endFov - startFov) * ease;
          self.camera.aspect = canvasAspect + (endAspect - canvasAspect) * ease;
          self.camera.updateProjectionMatrix();

          $video.css('opacity', ease);
          self.renderer.setClearColor(0xebebeb, 1 - ease);

          self.renderer.render(self.scene, self.camera);

          if (t < 1) {
              requestAnimationFrame(tick);
          } else {
              // Final snap to ensure exact pose + transparent canvas.
              self.ar._flyingToAR = false;
              self.renderer.setClearAlpha(0);
              _applyARCamera();
          }
      }
      requestAnimationFrame(tick);
  }

  self.exitAR = function () {
      if (!self.ar.enabled) return;
      self.ar.enabled = false;
      self.ar.calibrating = false;
      // Sync the toggle in case exitAR was called programmatically (e.g. from
      // a view-axis button) rather than via the user clicking the checkbox.
      container.find('input[name="show-ar"]').prop('checked', false);
      container.find('.ar-calibration').hide();
      container.find('#ar-recalibrate').hide();
      _refreshOverheadToggleVisibility();
      _fadeAR({ videoTo: 0, bgTo: 0, clearTo: 1, durationMs: 250,
          onComplete: _exitARTeardown });
  };

  // Tear down all AR/overhead-specific state and restore the prior 3D view.
  // Used by both exitAR and exitOverhead at the tail end of their animations.
  function _exitARTeardown() {
      container.removeClass('ar-mode overhead-mode');
      _clearHomography();
      _ensureVideoPatches(false);
      container.find('.ar-video').hide().attr('src', '').css({ transform: '', opacity: '' });
      container.find('.ar-video-bg').hide().attr('src', '').css('opacity', '');
      self.renderer.setClearColor(0xebebeb, 1);
      self.controls.enabled = true;
      if (self.ar._debugSphere) self.scene.remove(self.ar._debugSphere);
      if (self.table && self.table.table && typeof self.ar._tableWasVisible !== 'undefined') {
          self.table.table.visible = self.ar._tableWasVisible;
          delete self.ar._tableWasVisible;
      }
      if (self.tool) self.tool.setSuppressMachine(false);
      if (self.grid && self.grid.grid && typeof self.ar._gridZ !== 'undefined') {
          self.grid.grid.position.z = self.ar._gridZ;
          if (self.grid.grid.material && typeof self.ar._gridOpacity !== 'undefined') {
              self.grid.grid.material.opacity = self.ar._gridOpacity;
              self.grid.grid.material.color = new THREE.Color(self.ar._gridColor || 0x000000);
              self.grid.grid.material.needsUpdate = true;
          }
          delete self.ar._gridZ;
          delete self.ar._gridOpacity;
          delete self.ar._gridColor;
      }
      if (self.material) {
          if (self.material.mesh && typeof self.ar._materialMeshWasVisible !== 'undefined') {
              self.material.mesh.visible = self.ar._materialMeshWasVisible;
              delete self.ar._materialMeshWasVisible;
          }
          if (self.material.wireMesh && typeof self.ar._materialWireWasVisible !== 'undefined') {
              self.material.wireMesh.visible = self.ar._materialWireWasVisible;
              delete self.ar._materialWireWasVisible;
          }
      }
      if (self.ar._savedView) {
          self.camera = self.ar._savedView.camera;
          self.controls.object = self.camera;
          self.camera.position.set(self.ar._savedView.pos.x, self.ar._savedView.pos.y, self.ar._savedView.pos.z);
          self.controls.target.set(self.ar._savedView.target.x, self.ar._savedView.target.y, self.ar._savedView.target.z);
          // Restore up before update() so OrbitControls' spherical math sees
          // the right world-up; otherwise rotation rolls/twists after exit.
          if (self.ar._savedView.up) {
              self.camera.up.set(self.ar._savedView.up.x, self.ar._savedView.up.y, self.ar._savedView.up.z);
          }
          self.camera.zoom = self.ar._savedView.zoom;
          self.camera.updateProjectionMatrix();
          self.controls.update();
          self.ar._savedView = null;
      }
      $(window).trigger('resize');
      self.refresh();
  }

  self.recalibrateAR = function () {
      // Calibration lives in the Camera app; take the user there. The
      // previewer reloads on return and picks up the fresh calibration.
      if (window.fabmo && window.fabmo.notify) {
          window.fabmo.notify('info',
              'Camera calibration is set up in the Camera app — use "Calibrate AR" there, then return to the Previewer.');
      }
      if (window.fabmo && window.fabmo.launchApp) {
          window.fabmo.launchApp('video');
      }
  };

  self.isARAvailable = function () {
      return !!self.ar.cameraPort;
  };

  // ---------- Overhead (un-warped top-down) ---------------------------------
  //
  // Re-uses the AR table-corner calibration to compute the inverse homography
  // (camera-pixels → table-coords) and applies it to the live MJPEG <img>
  // via CSS matrix3d. The 3D scene renders in top-down ortho with the same
  // envelope framing, so the warped video corners land exactly on the canvas
  // envelope corners. Material and table mesh are hidden so the toolpath
  // appears over the actual table surface — useful for spotting clamps or
  // fixtures the path would collide with.
  // Apply the current 2D view (zoom + pan) plus the overhead warp (when
  // applicable) to the canvas, video, and calibration overlay. Single
  // source of truth for transforms on those elements while AR is active.
  function _applyARViewTransform() {
      var $video = container.find('.ar-video');
      var $cal   = container.find('.ar-calibration');
      var canvas = self.renderer.domElement;

      // During calibration the user marks corners against the raw video,
      // so wipe all transforms (including any overhead warp + zoom/pan)
      // and let CSS-driven defaults apply.
      if (self.ar.calibrating) {
          _ensureVideoPatches(false);
          if (canvas) canvas.style.transform = '';
          $video.css({ 'transform-origin': '', transform: '' });
          $cal.css({ 'transform-origin': '', transform: '' });
          return;
      }

      var z  = self.ar.viewZoom  || 1;
      var px = self.ar.viewPanX  || 0;
      var py = self.ar.viewPanY  || 0;
      var view = (z === 1 && px === 0 && py === 0)
          ? '' : 'translate(' + px + 'px,' + py + 'px) scale(' + z + ')';

      if (canvas) {
          canvas.style.transformOrigin = '0 0';
          canvas.style.transform = view;
      }
      $cal.css({ 'transform-origin': '0 0', transform: view });

      // Compose with the overhead matrix3d homography when applicable.
      // Order: matrix3d (warps the raw camera frame onto the envelope),
      // then scale (zoom), then translate (pan) — read right-to-left.
      //
      // With barrel-correction edges placed, the single homography becomes
      // four piecewise homography patches over the 3x3 lattice (corners,
      // edge midpoints, Coons center): each patch is a clone of the video
      // element clipped to its source sub-quad and warped by its own
      // matrix3d. Pure CSS - no per-frame drawing.
      if (self.ar.overhead && self.ar.corners && self.ar.edges) {
          var lat = _overheadLattice();
          if (lat) {
              var els = _ensureVideoPatches(true);
              // Patch sub-quads in TL,TR,BR,BL order over the lattice.
              var S = lat.src, D = lat.dst;
              var quads = [
                  [[S.c[0], S.e.tm, S.ctr, S.e.lm], [D.c[0], D.e.tm, D.ctr, D.e.lm]],
                  [[S.e.tm, S.c[1], S.e.rm, S.ctr], [D.e.tm, D.c[1], D.e.rm, D.ctr]],
                  [[S.ctr, S.e.rm, S.c[2], S.e.bm], [D.ctr, D.e.rm, D.c[2], D.e.bm]],
                  [[S.e.lm, S.ctr, S.e.bm, S.c[3]], [D.e.lm, D.ctr, D.e.bm, D.c[3]]],
              ];
              for (var qi = 0; qi < 4 && qi < els.length; qi++) {
                  var sq = quads[qi][0], dq = quads[qi][1];
                  var m3d = _h_toMatrix3d(_h_quadToQuad(sq, dq));
                  els[qi].css({
                      'transform-origin': '0 0',
                      'transform': view ? (view + ' ' + m3d) : m3d,
                      'clip-path': _clipPolygon(sq),
                  });
              }
              return;
          }
      }

      _ensureVideoPatches(false);
      var warp = '';
      if (self.ar.overhead && self.ar.corners) {
          var size = _previewSize();
          if (size.w && size.h) {
              var c = self.ar.corners;
              var src = [
                  [c.tl.x * size.w, c.tl.y * size.h],
                  [c.tr.x * size.w, c.tr.y * size.h],
                  [c.br.x * size.w, c.br.y * size.h],
                  [c.bl.x * size.w, c.bl.y * size.h],
              ];
              var dst = _envelopeCornersInCanvasPx();
              warp = _h_toMatrix3d(_h_quadToQuad(src, dst));
          }
      }
      $video.css({
          'transform-origin': '0 0',
          'transform': (view && warp) ? (view + ' ' + warp) : (view || warp || '')
      });
  }

  // The 3x3 overhead warp lattice in pixels: video-space (src) and
  // canvas-space (dst) corners, edge midpoints, and center. Canvas-side
  // midpoints are exact (ortho projection is affine); video-side edges are
  // the user's handles (or the projective default) and the video-side
  // center is the projective center shifted by a Coons blend of the edge
  // corrections (corner corrections are zero by construction).
  function _overheadLattice() {
      var size = _previewSize();
      if (!size.w || !size.h) return null;
      var c = self.ar.corners;
      var src = [
          [c.tl.x * size.w, c.tl.y * size.h],
          [c.tr.x * size.w, c.tr.y * size.h],
          [c.br.x * size.w, c.br.y * size.h],
          [c.bl.x * size.w, c.bl.y * size.h],
      ];
      var dst = _envelopeCornersInCanvasPx();
      var dstE = {}, dstCtr = [0, 0];
      EDGE_KEYS.forEach(function (k) {
          var pair = EDGE_PAIRS[k];
          dstE[k] = [(dst[pair[0]][0] + dst[pair[1]][0]) / 2,
                     (dst[pair[0]][1] + dst[pair[1]][1]) / 2];
      });
      for (var i = 0; i < 4; i++) {
          dstCtr[0] += dst[i][0] / 4;
          dstCtr[1] += dst[i][1] / 4;
      }
      var defaults = _projectiveEdgeDefaults(c);
      if (!defaults) return null;
      var srcE = {}, dSum = [0, 0];
      EDGE_KEYS.forEach(function (k) {
          var e = (self.ar.edges && self.ar.edges[k]) || defaults[k];
          srcE[k] = [e.x * size.w, e.y * size.h];
          dSum[0] += srcE[k][0] - defaults[k].x * size.w;
          dSum[1] += srcE[k][1] - defaults[k].y * size.h;
      });
      var Hinv = _h_quadToQuad(dst, src);
      var ctr0 = _h_apply(Hinv, dstCtr);
      var srcCtr = [ctr0[0] + dSum[0] / 2, ctr0[1] + dSum[1] / 2];
      return {
          src: { c: src, e: srcE, ctr: srcCtr },
          dst: { c: dst, e: dstE, ctr: dstCtr },
      };
  }

  // clip-path polygon for a source sub-quad, inflated ~1.5px from its
  // centroid so adjacent patches overlap slightly instead of showing a
  // hairline seam (the overlapping content is identical video, so the
  // overlap itself is invisible).
  function _clipPolygon(quad) {
      var cx = 0, cy = 0;
      for (var i = 0; i < 4; i++) { cx += quad[i][0] / 4; cy += quad[i][1] / 4; }
      var pts = quad.map(function (p) {
          var dx = p[0] - cx, dy = p[1] - cy;
          var len = Math.sqrt(dx * dx + dy * dy) || 1;
          return (p[0] + dx / len * 1.5).toFixed(2) + 'px ' +
                 (p[1] + dy / len * 1.5).toFixed(2) + 'px';
      });
      return 'polygon(' + pts.join(',') + ')';
  }

  // Create (or tear down) the three extra video elements used as warp
  // patches. Returns the four patch elements in quadrant order, the
  // original .ar-video serving as patch 0. Clones share the MJPEG src -
  // on-tool that's localhost, and mjpg-streamer encodes each frame once
  // regardless of client count.
  function _ensureVideoPatches(active) {
      var $v = container.find('.ar-video').first();
      if (!active) {
          container.find('.ar-video-patch').remove();
          $v.css('clip-path', '');
          return [$v];
      }
      while (container.find('.ar-video-patch').length < 3) {
          $v.clone(false)
            .removeAttr('id')
            .addClass('ar-video-patch')
            .insertAfter(container.find('.ar-video').last());
      }
      var els = [$v];
      container.find('.ar-video-patch').each(function () { els.push($(this)); });
      return els;
  }

  // Reset view to identity. Called on entry/exit and at calibration start.
  function _resetARView() {
      self.ar.viewZoom = 1;
      self.ar.viewPanX = 0;
      self.ar.viewPanY = 0;
  }

  // Backwards-compat alias — many existing call sites just want the warp.
  function _applyOverheadWarp() { _applyARViewTransform(); }

  self.enterOverhead = function () {
      if (self.ar.overhead) return;
      if (!self.ar.cameraPort || !self.ar.corners) return;

      var fromAR = !!self.ar.enabled;
      if (fromAR) {
          self.ar.enabled = false;
          container.find('input[name="show-ar"]').prop('checked', false);
      } else if (!self.ar._savedView) {
          _resetARView();
          // Fresh entry — capture saved view. self.refresh is AR-aware
          // (skips controls.update while ar.overhead), so no refresh
          // override is needed.
          self.ar._savedView = {
              camera: self.camera,
              target: { x: self.controls.target.x, y: self.controls.target.y, z: self.controls.target.z },
              pos:    { x: self.camera.position.x, y: self.camera.position.y, z: self.camera.position.z },
              // See enterAR for why up must be captured/restored.
              up:     { x: self.camera.up.x, y: self.camera.up.y, z: self.camera.up.z },
              zoom: self.camera.zoom,
          };
          _applyARStyling();
          self.controls.enabled = false;
      }

      self.ar.overhead = true;
      _refreshOverheadToggleVisibility();
      container.addClass('ar-mode overhead-mode');
      container.find('#ar-recalibrate').show();

      // Hide material so the live table shows through (overhead-only).
      if (self.material) {
          if (self.material.mesh && typeof self.ar._materialMeshWasVisible === 'undefined') {
              self.ar._materialMeshWasVisible = self.material.mesh.visible;
              self.material.mesh.visible = false;
          }
          if (self.material.wireMesh && typeof self.ar._materialWireWasVisible === 'undefined') {
              self.ar._materialWireWasVisible = self.material.wireMesh.visible;
              self.material.wireMesh.visible = false;
          }
      }

      var videoSrc = _videoUrl(self.ar.cameraPort);
      var $video = container.find('.ar-video');
      var $videoBg = container.find('.ar-video-bg');
      if (!fromAR) {
          $video.attr('src', videoSrc).css('opacity', 0).show();
      }
      $videoBg.attr('src', videoSrc + '&bg=1').css('opacity', 0).show();

      self.ar._entering = true;
      $(window).trigger('resize');
      self.ar._entering = false;
      self.renderer.domElement.style.transform = '';

      // Snap-then-fade. From AR, dim out the unwarped video first so the
      // matrix3d swap-on isn't visible; from regular the video is already
      // hidden so we go straight to the fade-in.
      var snapAndFadeIn = function () {
          _setTopDownCamera();
          _applyOverheadWarp();
          self.renderer.setClearColor(0xebebeb, 1);
          _fadeAR({ videoTo: 1, bgTo: 0.45, clearTo: 0, durationMs: 250,
              onComplete: function () {
                  // Let CSS-driven bg opacity take over after fade-in completes.
                  container.find('.ar-video-bg').css('opacity', '');
                  self.renderer.setClearAlpha(0);
                  self.refresh();
              }
          });
      };
      if (fromAR) {
          _fadeAR({ videoTo: 0, bgTo: 0, clearTo: 1, durationMs: 200,
              onComplete: snapAndFadeIn });
      } else {
          snapAndFadeIn();
      }
  };

  self.exitOverhead = function () {
      if (!self.ar.overhead) return;
      self.ar.overhead = false;
      // Sync the toggle in case exitOverhead was called programmatically.
      container.find('input[name="show-overhead"]').prop('checked', false);
      _refreshOverheadToggleVisibility();
      container.find('#ar-recalibrate').hide();
      _fadeAR({ videoTo: 0, bgTo: 0, clearTo: 1, durationMs: 250,
          onComplete: _exitARTeardown });
  };

  // Camera-mode button states. Top is only offered from within a camera
  // mode (AR or overhead itself) AND once a calibration exists; the AR
  // button lights up while its mode is on.
  function _refreshOverheadToggleVisibility() {
      var arOn = !!self.ar.enabled;
      var ovOn = !!self.ar.overhead;
      container.find('#ar-btn').toggleClass('active', arOn || ovOn);
      container.find('#overhead-btn')
          .toggleClass('active', ovOn)
          .toggle(!!((arOn || ovOn) && self.ar.cameraPort && self.ar.corners));
  }
  // ---------- end Overhead --------------------------------------------------

  // Detect a camera and surface the toggles if found. Top toggle additionally
  // requires that calibration corners exist (loaded from machine config).
  _detectCamera(function (port) {
      self.ar.cameraPort = port;
      if (port) {
          container.find('#ar-btn').show();
          _refreshOverheadToggleVisibility();
      }
  });

  // Toolpath drawer: the tab (and the Toolpath Details header) slide the
  // panel into the right frame edge instead of rolling it up. Delegated
  // so re-renders of the panel contents can't double-bind.
  //
  // The operator's choice is remembered across reloads (localStorage, so it
  // also survives closing the dashboard). Only an explicit click on the tab
  // is saved: the places that force the drawer out (Arrange mode, a
  // soft-limit warning) open it for that session without changing the
  // preference.
  var OPS_COLLAPSED_KEY = 'preview-ops-collapsed';
  try {
      if (localStorage.getItem(OPS_COLLAPSED_KEY) === '1') {
          container.find('#operations-panel').addClass('collapsed');
      }
  } catch (e) { /* storage unavailable: start expanded */ }
  container.on('click', '.ops-drawer-tab, .ops-setup-header', function () {
      var $panel = container.find('#operations-panel');
      $panel.toggleClass('collapsed');
      try {
          localStorage.setItem(OPS_COLLAPSED_KEY, $panel.hasClass('collapsed') ? '1' : '0');
      } catch (e) { /* not remembered, still toggles */ }
  });

  // Wire UI: AR toggle, Top toggle, recalibrate, calibration click capture, cancel.
  container.on('change', 'input[name="show-ar"]', function () {
      if (this.checked) self.enterAR();
      else              self.exitAR();
      _refreshOverheadToggleVisibility();
  });
  container.on('change', 'input[name="show-overhead"]', function () {
      if (this.checked) self.enterOverhead();
      else              self.exitOverhead();
      _refreshOverheadToggleVisibility();
  });
  container.on('click', '#ar-btn', function () {
      var cb = this.querySelector('input[name="show-ar"]');
      cb.checked = !cb.checked;
      $(cb).trigger('change');
  });
  container.on('click', '#overhead-btn', function () {
      var cb = this.querySelector('input[name="show-overhead"]');
      cb.checked = !cb.checked;
      $(cb).trigger('change');
  });
  container.on('click', '#ar-recalibrate', function () {
      self.recalibrateAR();
  });

  // 2D zoom/pan on the AR composite (canvas + warped video). Wheel zooms
  // around the cursor; left-drag pans. Active only in AR or overhead, and
  // skipped during calibration so handles stay 1:1 with the raw video.
  self.renderer.domElement.addEventListener('wheel', function (e) {
      if (!self.ar.enabled && !self.ar.overhead) return;
      if (self.ar.calibrating) return;
      e.preventDefault();
      var rect = self.renderer.domElement.getBoundingClientRect();
      var mx = e.clientX - rect.left;
      var my = e.clientY - rect.top;
      var step = e.deltaY < 0 ? 1.10 : 1 / 1.10;
      var z0 = self.ar.viewZoom || 1;
      var z1 = Math.max(0.5, Math.min(8, z0 * step));
      if (z1 === z0) return;
      var f = z1 / z0;
      // Keep the cursor's underlying world point fixed while zooming.
      self.ar.viewPanX = mx - (mx - (self.ar.viewPanX || 0)) * f;
      self.ar.viewPanY = my - (my - (self.ar.viewPanY || 0)) * f;
      self.ar.viewZoom = z1;
      _applyARViewTransform();
  }, { passive: false });

  self.renderer.domElement.addEventListener('mousedown', function (e) {
      if (!self.ar.enabled && !self.ar.overhead) return;
      if (self.ar.calibrating) return;
      if (e.button !== 0) return;
      e.preventDefault();
      var startX = e.clientX, startY = e.clientY;
      var sx = self.ar.viewPanX || 0;
      var sy = self.ar.viewPanY || 0;
      function move(ev) {
          self.ar.viewPanX = sx + (ev.clientX - startX);
          self.ar.viewPanY = sy + (ev.clientY - startY);
          _applyARViewTransform();
      }
      function up() {
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
  });

  // ---------- end AR overlay ------------------------------------------------

  /**
   * Cleanup entire viewer when app exits
   */
  self.cleanup = function() {
    
    // 1. Cleanup material first
    if (self.material && self.material.destroy) {
      self.material.destroy();
    }
    
    // 2. Cleanup path (most complex - has many geometries)
    if (self.path && self.path.obj) {
      self.scene.remove(self.path.obj); // FIXED: was 'scene', now 'self.scene'
      
      // Dispose all path geometries and materials
      self.path.obj.traverse(function(child) {
        if (child.geometry) {
          child.geometry.dispose();
        }
        if (child.material) {
          if (Array.isArray(child.material)) {
            child.material.forEach(mat => {
              if (mat.map) mat.map.dispose();
              mat.dispose();
            });
          } else {
            if (child.material.map) child.material.map.dispose();
            child.material.dispose();
          }
        }
      });
      
      // Clear path buffers
      if (self.path.buffers) {
        self.path.buffers.forEach(function(buffer) {
          if (buffer[0] && buffer[0].dispose) buffer[0].dispose();
          if (buffer[1] && buffer[1].dispose) buffer[1].dispose();
        });
        self.path.buffers = [];
      }
    }
    
    // 3. Cleanup other scene objects
    var objectsToRemove = [
      self.dims && self.dims.group,
      self.grid && self.grid.grid,
      self.table && self.table.table,
      self.axes && self.axes.mesh,
      self.tool && self.tool.mesh,
      self.pointcloud && self.pointcloud.mesh,
      self.path && self.path.currentLine
    ];
    
    objectsToRemove.forEach(function(obj) {
      if (obj) {
        self.scene.remove(obj); // FIXED: was 'scene'
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          if (Array.isArray(obj.material)) {
            obj.material.forEach(mat => mat.dispose());
          } else {
            obj.material.dispose();
          }
        }
      }
    });
    
    // 4. Clear the entire scene recursively
    while(self.scene.children.length > 0) { // FIXED: was 'scene'
      var obj = self.scene.children[0]; // FIXED: was 'scene'
      self.scene.remove(obj); // FIXED: was 'scene'
      
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) {
          obj.material.forEach(mat => {
            if (mat.map) mat.map.dispose();
            mat.dispose();
          });
        } else {
          if (obj.material.map) obj.material.map.dispose();
          obj.material.dispose();
        }
      }
      
      // Recursively dispose children
      if (obj.children) {
        obj.traverse(function(child) {
          if (child.geometry) child.geometry.dispose();
          if (child.material) {
            if (Array.isArray(child.material)) {
              child.material.forEach(mat => mat.dispose());
            } else {
              child.material.dispose();
            }
          }
        });
      }
    }
    
    // 5. Remove event listeners FIRST so iOS releases native gesture recognisers
    // while the canvas is still in the document (iOS ignores removeEventListener
    // on already-detached elements, leaving orphaned gesture recognisers that
    // corrupt touch routing in the parent frame on every subsequent app load).
    if (self.controls) {
      self.controls.dispose();
      self.controls = null;
    }

    // 6. Force WebGL context loss and dispose renderer
    if (self.renderer) {
      var gl = self.renderer.getContext();
      self.renderer.renderLists.dispose();
      if (self.renderer.info && self.renderer.info.programs) {
        self.renderer.info.programs.length = 0;
      }
      self.renderer.dispose();
      if (gl) {
        var loseContext = gl.getExtension('WEBGL_lose_context');
        if (loseContext) loseContext.loseContext();
      }
      if (self.renderer.domElement && self.renderer.domElement.parentNode) {
        self.renderer.domElement.parentNode.removeChild(self.renderer.domElement);
      }
      self.renderer = null;
    }
    
    // 7. Null out all references
    self.camera = null;
    self.scene = null;
    self.path = null;
    self.material = null;
    self.dims = null;
    self.grid = null;
    self.table = null;
    self.axes = null;
    if (self.tool && self.tool.dispose) self.tool.dispose();
    self.tool = null;
    self.pointcloud = null;
    self.gui = null;
    
    console.log('=== VIEWER CLEANUP COMPLETE ===');
    
    // 8. FORCE garbage collection hint (non-standard but helps in some browsers)
    if (window.gc) {
      console.log('Suggesting garbage collection...');
      window.gc();
    }
  };

  // Material update callback - processes path moves and updates material
  function materialUpdate(start, end, isArc) {
    if (!self.material) return;
    
    // CHANGED: Handle arcs differently from lines
    if (isArc) {
      var currentMove = self.path.moves[self.path.lastMove];
      
      console.log('Arc detected! Move type:', currentMove ? currentMove.type : 'undefined');
      console.log('Arc center:', currentMove ? currentMove.arcCenter : 'undefined');
      console.log('Arc radius:', currentMove ? currentMove.arcRadius : 'undefined');
      
      if (currentMove && currentMove.type === 'arc') {
        var arcLength = currentMove.getLength();
        var samplesPerInch = 20;
        var numSamples = Math.max(10, Math.ceil(arcLength * samplesPerInch));
        
        console.log('Sampling arc with', numSamples, 'samples');
        
        var prevPos = start;
        
        for (var i = 1; i <= numSamples; i++) {
          var t = i / numSamples;
          var segTime = currentMove.startTime + t * currentMove.getDuration();
          var currentPos = currentMove.getPositionAt(segTime);
          
          if (!currentPos) {
            console.error('getPositionAt returned undefined at t=', t);
            continue;
          }
          
          self.material.removeMaterial(prevPos, currentPos, 'flat');
          prevPos = currentPos;
        }
      } else {
        console.warn('Arc flagged but no arc metadata found, using fallback');
        self.material.removeMaterial(start, end, 'flat');
      }
    } else {
      // Linear move: process normally
      self.material.removeMaterial(start, end, 'flat');
    }
  }

};
