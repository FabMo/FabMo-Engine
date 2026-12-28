/* ScanViewer — three.js preview of a sweep scan (points or height surface).
 *
 * Data (from scand, all mm, machine axes, Z levelled to the table):
 *   points.bin   float32 x,y,z triples
 *   surface.bin  float32 height grid, rows = Y, cols = X, NaN = no data;
 *                geometry in scan.json "surface" {cell_mm, origin_mm, width, height}
 *
 * Z is up (camera.up = +Z). Uses the global THREE (r112) + THREE.OrbitControls.
 */
/* global THREE */
/* exported ScanViewer */

var ScanViewer = (function () {
    "use strict";

    // Turbo colormap (Google, polynomial approximation), t in [0,1]
    function turbo(t, out, o) {
        t = Math.max(0, Math.min(1, t));
        var t2 = t * t, t3 = t2 * t, t4 = t3 * t, t5 = t4 * t;
        out[o] = Math.max(0, Math.min(1, 0.13572138 + 4.61539260 * t - 42.66032258 * t2 +
            132.13108234 * t3 - 152.94239396 * t4 + 59.28637943 * t5));
        out[o + 1] = Math.max(0, Math.min(1, 0.09140261 + 2.19418839 * t + 4.84296658 * t2 -
            14.18503333 * t3 + 4.27729857 * t4 + 2.82956604 * t5));
        out[o + 2] = Math.max(0, Math.min(1, 0.10667330 + 12.64194608 * t - 60.58204836 * t2 +
            110.36276771 * t3 - 89.90310912 * t4 + 27.34824973 * t5));
    }

    function ScanViewer(container, opts) {
        this.el = container;
        this.opts = opts || {};
        this.mode = "surface";            // "surface" | "points"
        this.pointSize = 1.5;
        this.zRange = [0, 1];
        this.colorMode = "photo";         // "photo" (when the scan has a texture) | "height"
        this.photo = null;                // {url, info, image, texture, pixels} of the loaded scan
        this.data = null;                 // {points, surface, meta, texture}
        this.picks = [];
        this.trimZ = null;                // "discard below" height (mm), null = show everything
        this._init();
    }

    ScanViewer.prototype._init = function () {
        var w = this.el.clientWidth || 600, h = this.el.clientHeight || 400;
        this.renderer = new THREE.WebGLRenderer({ antialias: true });
        this.renderer.setPixelRatio(window.devicePixelRatio || 1);
        this.renderer.setSize(w, h);
        this.renderer.setClearColor(0x1e2126);
        this.el.appendChild(this.renderer.domElement);

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(40, w / h, 1, 20000);
        this.camera.up.set(0, 0, 1);
        this.camera.position.set(0, -300, 250);

        this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.15;
        this.controls.screenSpacePanning = true;

        this.scene.add(new THREE.HemisphereLight(0xffffff, 0x404040, 0.55));
        var key = new THREE.DirectionalLight(0xffffff, 0.75);
        key.position.set(-0.5, -1, 1.6);
        this.scene.add(key);
        var fill = new THREE.DirectionalLight(0xffffff, 0.25);
        fill.position.set(1, 0.6, 0.8);
        this.scene.add(fill);

        this.group = new THREE.Group();          // scan content
        this.orientGroup = new THREE.Group();    // turns the scan about its pivot (setOrient)
        this.orientGroup.add(this.group);
        this.scene.add(this.orientGroup);
        this.refGroup = new THREE.Group();       // reference grid of the reorient / trim tools
        this.scene.add(this.refGroup);
        this.orient = { rot: 0, pitch: 0 };
        this.refGridOn = false;
        this.helpers = new THREE.Group();        // grid, markers
        this.scene.add(this.helpers);
        this.pathGroup = new THREE.Group();      // cut-file toolpath (setToolpath)
        this.scene.add(this.pathGroup);
        this.trimGroup = new THREE.Group();      // the "discard below" plane while it is being placed
        this.scene.add(this.trimGroup);
        this.sectionGroup = new THREE.Group();   // cross-section lines and plane (setSection)
        this.scene.add(this.sectionGroup);
        this.maxPicks = 2;                       // the section tool's 3-point plane takes 3
        this.brush = null;                       // retouch brush (setBrush)
        this.brushGroup = new THREE.Group();     // its cursor, source mark and stroke trail
        this.orientGroup.add(this.brushGroup);   // (scan coordinates, turned with the model)
        this.clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);   // keeps z >= -constant

        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();
        var self = this, down = null;
        this.renderer.domElement.addEventListener("pointerdown", function (e) {
            down = [e.clientX, e.clientY];
            if (self.brush && e.button === 0) { self._brushDown(e); }
        });
        this.renderer.domElement.addEventListener("pointermove", function (e) {
            if (self.brush) { self._brushMove(e); }
        });
        this.renderer.domElement.addEventListener("pointerleave", function () {
            if (self.brush && !self.brush.stroke) { self._brushDraw(null); }
        });
        this.renderer.domElement.addEventListener("pointerup", function (e) {
            if (self.brush) {
                if (e.button === 0) { self._brushUp(e); }
            } else if (down && Math.abs(e.clientX - down[0]) + Math.abs(e.clientY - down[1]) < 5) {
                self._pick(e);
            }
            down = null;
        });

        window.addEventListener("resize", function () { self.resize(); });
        (function loop() {
            requestAnimationFrame(loop);
            self.controls.update();
            self.renderer.render(self.scene, self.camera);
        })();
    };

    ScanViewer.prototype.resize = function () {
        var w = this.el.clientWidth, h = this.el.clientHeight;
        if (!w || !h) { return; }
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(w, h);
    };

    ScanViewer.prototype._clear = function (grp) {
        while (grp.children.length) {
            var o = grp.children.pop();
            if (o.geometry) { o.geometry.dispose(); }
            if (o.material) { o.material.dispose(); }
        }
    };

    /* data: {points: Float32Array, surface: Float32Array|null, meta: scan.json,
              texture: {url, info: scan.json.texture} | null} */
    ScanViewer.prototype.load = function (data) {
        this.live = null;
        this.data = data;
        this._loadPhoto(data.texture);
        this._loadRotary(data.rotary);
        this.picks = [];
        this._clear(this.pathGroup);
        this._clear(this.sectionGroup);
        this.zRange = zRangeOf(data.surface || data.points, data.surface ? 1 : 3);
        this._build();
        this.setOrient(0, 0);                    // a new scan starts as it was scanned
        this.view("iso");
        if (this.opts.onPick) { this.opts.onPick([]); }
    };

    /* The cloud, when it arrives after the surface (scanner.js shows the
       surface first): drawn now if the points view is showing. */
    ScanViewer.prototype.setPoints = function (points) {
        if (!this.data || this.live) { return; }
        this.data.points = points;
        if (this.mode === "points" || !this.data.surface) { this._build(); }
    };

    /* Colour range: the table (0) up to the 99.5th percentile height, of
       the surface grid (stride 1, NaN = no data) or of the cloud (stride 3). */
    function zRangeOf(a, stride) {
        if (!a) { return [0, 1]; }
        var n = Math.floor(a.length / stride), zs = new Float32Array(n), m = 0;
        for (var i = 0; i < n; i++) {
            var z = a[stride * i + stride - 1];
            if (z === z) { zs[m++] = z; }
        }
        if (!m) { return [0, 1]; }
        zs = zs.subarray(0, m).sort();
        return [Math.min(0, zs[Math.floor(m * 0.005)]), Math.max(1, zs[Math.floor(m * 0.995)])];
    }

    /* The scan's overhead photo-mosaic (texture.jpg): one image, used as a
       texture map on the surface mesh and sampled per point for the cloud.
       Its pixels are plan positions: column = (x - origin) / texel, and the
       TOP row is the largest y. */
    ScanViewer.prototype._loadPhoto = function (t) {
        var self = this;
        if (this.photo && this.photo.texture) { this.photo.texture.dispose(); }
        if (this.photo && this.photo.walls) { this.photo.walls.texture.dispose(); }
        this.photo = null;
        if (!t) { return; }
        var ph = { url: t.url, info: t.info, image: null, texture: null, pixels: null, walls: null };
        this.photo = ph;
        if (t.walls) { this._loadWalls(ph, t.walls); }
        var img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = function () {
            if (self.photo !== ph) { return; }          // another scan was selected meanwhile
            ph.image = img;
            var tex = new THREE.Texture(img);
            tex.minFilter = THREE.LinearFilter;         // not a power-of-two image
            tex.generateMipmaps = false;
            tex.needsUpdate = true;
            ph.texture = tex;
            try {
                var c = document.createElement("canvas");
                c.width = img.width;
                c.height = img.height;
                var ctx = c.getContext("2d");
                ctx.drawImage(img, 0, 0);
                ph.pixels = ctx.getImageData(0, 0, img.width, img.height);
            } catch (e) { ph.pixels = null; }           // points then stay height-coloured
            if (self.colorMode === "photo" && !self.live) { self._build(); }
        };
        img.src = t.url;
    };

    /* The photo texture of the steep faces (walltex.py): walls.jpg, an
       atlas of small patches, and walls.bin, which says for each steep
       triangle of the surface where its corners are in the atlas (36-byte
       records: 3 x uint32 grid node, 6 x float32 u, v). */
    ScanViewer.prototype._loadWalls = function (ph, w) {
        var self = this, rec = null, tex = null;
        function done() {
            if (!rec || !tex || self.photo !== ph) { return; }
            ph.walls = { rec: rec, texture: tex, step: w.step || 1 };
            if (self.colorMode === "photo" && !self.live && ph.texture) { self._build(); }
        }
        var x = new XMLHttpRequest();
        x.open("GET", w.bin);
        x.responseType = "arraybuffer";
        x.onload = function () {
            if (x.status === 200 && x.response && x.response.byteLength % 36 === 0) {
                rec = x.response;
                done();
            }
        };
        x.send();
        var img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = function () {
            tex = new THREE.Texture(img);
            tex.minFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
            tex.needsUpdate = true;
            done();
        };
        img.src = w.jpg;
    };

    /* Key of a surface triangle from its nodes in winding order: the node
       it starts at and which of the four triangle shapes it is. */
    function triKey(i, j, k, W) {
        var a = j - i, b = k - i;
        return i * 4 + (a === 1 ? (b === W + 1 ? 0 : 2) : (a === W + 1 ? 1 : 3));
    }

    /* The surface's triangles split into those walls.bin has a photo patch
       for, and the rest. -> {idx: the rest, pos, uv, n: the wall mesh's
       own corners (3 per triangle)} */
    ScanViewer.prototype._photoWalls = function (grid, W, cell, ox, oy, idx) {
        var dv = new DataView(this.photo.walls.rec), n = dv.byteLength / 36, i, j;
        var k = this.photo.walls.step;
        if (k > 1) {
            // walls made on every k-th node (walltex.wall_tris_coarse): the
            // records are the wall mesh itself - both triangles of each
            // k x k block of cells - and the surface's own triangles inside
            // those blocks are left out
            var Wc = Math.ceil(W / k), blocks = new Set(), P = [], U = [], R = [];
            for (i = 0; i < n; i++) {
                var rmin = 1e9, cmin = 1e9;
                for (j = 0; j < 3; j++) {
                    var q = dv.getUint32(36 * i + 4 * j, true);
                    var qr = (q / W) | 0, qc = q - qr * W;
                    if (qr < rmin) { rmin = qr; }
                    if (qc < cmin) { cmin = qc; }
                    P.push(ox + qc * cell, oy + qr * cell, grid[q]);
                    U.push(dv.getFloat32(36 * i + 12 + 8 * j, true),
                        dv.getFloat32(36 * i + 16 + 8 * j, true));
                }
                blocks.add(((rmin / k) | 0) * Wc + ((cmin / k) | 0));
            }
            for (i = 0; i < idx.length; i += 3) {
                var m = Math.min(idx[i], idx[i + 1], idx[i + 2]);      // the cell's lowest node...
                var mr = (m / W) | 0, mc = Math.min(idx[i] % W, idx[i + 1] % W, idx[i + 2] % W);
                if (!blocks.has(((mr / k) | 0) * Wc + ((mc / k) | 0))) {
                    R.push(idx[i], idx[i + 1], idx[i + 2]);
                }
            }
            return { idx: R, pos: P, uv: U };
        }
        var at = new Map();
        for (i = 0; i < n; i++) {
            at.set(triKey(dv.getUint32(36 * i, true), dv.getUint32(36 * i + 4, true),
                dv.getUint32(36 * i + 8, true), W), i);
        }
        var rest = [], pos = [], uv = [];
        for (i = 0; i < idx.length; i += 3) {
            var r = at.get(triKey(idx[i], idx[i + 1], idx[i + 2], W));
            if (r === undefined) { rest.push(idx[i], idx[i + 1], idx[i + 2]); continue; }
            for (j = 0; j < 3; j++) {
                var v = idx[i + j];
                pos.push(ox + (v % W) * cell, oy + ((v / W) | 0) * cell, grid[v]);
                uv.push(dv.getFloat32(36 * r + 12 + 8 * j, true),
                    dv.getFloat32(36 * r + 16 + 8 * j, true));
            }
        }
        return { idx: rest, pos: pos, uv: uv };
    };

    ScanViewer.prototype.hasPhoto = function () {
        return !!this.photo || !!(this.data && this.data.rotary && this.data.rotary.texUrl);
    };

    /* A rotary scan (rotary.py): the part turned on the indexer under a
       parked head. Its surface is a grid of radius over angle (rows) and
       length along the axis (columns), wrapped round the axis here; the
       photo texture is the same grid unrolled (row 0 = angle 0 at the top). */
    ScanViewer.prototype._loadRotary = function (r) {
        var self = this;
        if (this.rotaryTex) { this.rotaryTex.dispose(); }
        this.rotaryTex = null;
        if (!r || !r.texUrl) { return; }
        var img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = function () {
            if (!self.data || self.data.rotary !== r) { return; }
            var tex = new THREE.Texture(img);
            tex.minFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
            tex.wrapT = THREE.RepeatWrapping;
            tex.needsUpdate = true;
            self.rotaryTex = tex;
            if (!self.live) { self._build(); }
        };
        img.src = r.texUrl;
    };

    ScanViewer.prototype._rotaryMesh = function () {
        var r = this.data.rotary, m = r.info, G = r.grid, na = m.na, ns = m.ns;
        var n = (na + 1) * ns, pos = new Float32Array(n * 3), uv = new Float32Array(n * 2);
        var ok = new Uint8Array(n), i, j, k;
        for (i = 0; i <= na; i++) {                  // the first row again at the end: its own uv
            var a = ((i % na) + 0.5) * m.ang_step_deg * Math.PI / 180, sa = Math.sin(a), ca = Math.cos(a);
            for (j = 0; j < ns; j++) {
                k = i * ns + j;
                var rad = G[(i % na) * ns + j];
                if (rad === rad) {
                    ok[k] = 1;
                    pos[3 * k] = rad * sa;
                    pos[3 * k + 1] = m.y0_mm + (j + 0.5) * m.len_step_mm;
                    pos[3 * k + 2] = rad * ca + m.lift_mm;
                }
                uv[2 * k] = (j + 0.5) / ns;
                uv[2 * k + 1] = 1 - (i + 0.5) / na;
            }
        }
        var idx = [];
        for (i = 0; i < na; i++) {
            for (j = 0; j < ns - 1; j++) {
                var p = i * ns + j, q = p + 1, t = p + ns, u = t + 1;
                if (ok[p] && ok[q] && ok[t] && ok[u]) { idx.push(p, t, q, q, t, u); }
            }
        }
        var g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
        g.setIndex(new THREE.Uint32BufferAttribute(idx, 1));
        g.computeVertexNormals();
        g.computeBoundingSphere();
        var mat;
        if (this.colorMode === "photo" && this.rotaryTex) {
            g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
            mat = new THREE.MeshBasicMaterial({ map: this.rotaryTex, side: THREE.DoubleSide });
        } else {
            var col = new Float32Array(pos.length), lo = this.zRange[0], span = this.zRange[1] - lo;
            for (k = 0; k < n; k++) { turbo(0.05 + 0.9 * (pos[3 * k + 2] - lo) / span, col, 3 * k); }
            g.setAttribute("color", new THREE.BufferAttribute(col, 3));
            mat = new THREE.MeshStandardMaterial({ vertexColors: THREE.VertexColors,
                roughness: 0.75, metalness: 0.0, side: THREE.DoubleSide });
        }
        return new THREE.Mesh(g, mat);
    };

    ScanViewer.prototype._usePhoto = function () {
        return this.colorMode === "photo" && this.photo && this.photo.texture;
    };

    ScanViewer.prototype.setColorMode = function (mode) {
        this.colorMode = mode;
        if (!this.live) { this._build(); }
    };

    ScanViewer.prototype._colors = function (pos, nverts, out) {
        var i;
        if (this._usePhoto() && this.photo.pixels) {
            var t = this.photo.info, px = this.photo.pixels, d = px.data;
            var W = px.width, H = px.height, ox = t.origin_mm[0], oy = t.origin_mm[1];
            var sx = W / (t.width * t.texel_mm), sy = H / (t.height * t.texel_mm);
            for (i = 0; i < nverts; i++) {
                var c = Math.floor((pos[3 * i] - ox) * sx);
                var r = H - 1 - Math.floor((pos[3 * i + 1] - oy) * sy);
                if (c < 0 || r < 0 || c >= W || r >= H) {
                    out[3 * i] = out[3 * i + 1] = out[3 * i + 2] = 0.25;
                } else {
                    var k = 4 * (r * W + c);
                    out[3 * i] = d[k] / 255;
                    out[3 * i + 1] = d[k + 1] / 255;
                    out[3 * i + 2] = d[k + 2] / 255;
                }
            }
            return;
        }
        var lo = this.zRange[0], span = this.zRange[1] - lo;
        for (i = 0; i < nverts; i++) {
            turbo(0.05 + 0.9 * (pos[3 * i + 2] - lo) / span, out, 3 * i);
        }
    };

    ScanViewer.prototype._build = function () {
        this._clear(this.group);
        this._clear(this.helpers);
        if (!this.data) { return; }
        // the points view falls back to the surface until the cloud is here
        if (this.data.rotary && (this.mode === "surface" || !this.data.points)) {
            this.group.add(this._rotaryMesh());
        } else if (this.data.surface && (this.mode === "surface" || !this.data.points)) {
            var self = this;
            this._surfaceMesh().forEach(function (o) { self.group.add(o); });
        } else {
            this.group.add(this._pointCloud());
        }
        this._grid();
        this._markers();
    };

    ScanViewer.prototype._pointCloud = function () {
        var p = this.data.points || new Float32Array(0), n = p.length / 3;
        var g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(p, 3));
        var col = new Float32Array(p.length);
        this._colors(p, n, col);
        g.setAttribute("color", new THREE.BufferAttribute(col, 3));
        g.computeBoundingSphere();
        var m = new THREE.PointsMaterial({ size: this.pointSize, sizeAttenuation: false,
            vertexColors: THREE.VertexColors });
        return new THREE.Points(g, m);
    };

    ScanViewer.prototype._surfaceMesh = function () {
        var s = this.data.meta.surface, grid = this.data.surface;
        var W = s.width, H = s.height, cell = s.cell_mm;
        var ox = s.origin_mm[0] + cell / 2, oy = s.origin_mm[1] + cell / 2;
        var pos = new Float32Array(W * H * 3);
        for (var r = 0; r < H; r++) {
            for (var c = 0; c < W; c++) {
                var k = r * W + c, z = grid[k];
                pos[3 * k] = ox + c * cell;
                pos[3 * k + 1] = oy + r * cell;
                pos[3 * k + 2] = isNaN(z) ? 0 : z;
            }
        }
        var idx = [];
        for (r = 0; r < H - 1; r++) {
            for (c = 0; c < W - 1; c++) {
                var a = r * W + c, b = a + 1, d = a + W, e = d + 1;
                var va = !isNaN(grid[a]), vb = !isNaN(grid[b]),
                    vd = !isNaN(grid[d]), ve = !isNaN(grid[e]);
                if (va && vb && ve) { idx.push(a, b, e); }
                if (va && ve && vd) { idx.push(a, e, d); }
                else if (!ve && va && vb && vd) { idx.push(a, b, d); }
                else if (!va && vb && ve && vd) { idx.push(b, e, d); }
            }
        }
        var photo = this._usePhoto(), uv = null, n = W * H, extra = [];
        if (photo && this.photo.walls) {
            // steep faces with a photo of their own: a second mesh on the wall atlas
            var pw = this._photoWalls(grid, W, cell, ox, oy, idx);
            idx = pw.idx;
            if (pw.pos.length) {
                var wg = new THREE.BufferGeometry();
                wg.setAttribute("position", new THREE.Float32BufferAttribute(pw.pos, 3));
                wg.setAttribute("uv", new THREE.Float32BufferAttribute(pw.uv, 2));
                wg.computeBoundingSphere();
                extra.push(new THREE.Mesh(wg, new THREE.MeshBasicMaterial({
                    map: this.photo.walls.texture, side: THREE.DoubleSide })));
            }
        }
        if (photo) {
            // the photo draped on the surface: texture coordinates are plan
            // positions; unlit, so the colours are the photo's own
            var t = this.photo.info;
            var tw = t.width * t.texel_mm, th = t.height * t.texel_mm;
            var wall = this._wallFaces(grid, W, H, cell, idx);
            var nw = wall.vert.length;
            if (nw) {
                var p2 = new Float32Array((n + nw) * 3);
                p2.set(pos);
                pos = p2;
            }
            uv = new Float32Array((n + nw) * 2);
            for (k = 0; k < n; k++) {
                uv[2 * k] = (pos[3 * k] - t.origin_mm[0]) / tw;
                uv[2 * k + 1] = (pos[3 * k + 1] - t.origin_mm[1]) / th;
            }
            for (k = 0; k < nw; k++) {             // a wall corner: its own place, the top edge's colour
                var v = wall.vert[k], src = wall.src[k], q = n + k;
                pos[3 * q] = pos[3 * v];
                pos[3 * q + 1] = pos[3 * v + 1];
                pos[3 * q + 2] = pos[3 * v + 2];
                uv[2 * q] = uv[2 * src];
                uv[2 * q + 1] = uv[2 * src + 1];
            }
            idx = wall.idx;
            n += nw;
        }
        var g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
        g.setIndex(n > 65535 ? new THREE.Uint32BufferAttribute(idx, 1)
            : new THREE.Uint16BufferAttribute(idx, 1));
        g.computeVertexNormals();
        g.computeBoundingSphere();
        var m;
        if (photo) {
            g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
            m = new THREE.MeshBasicMaterial({ map: this.photo.texture, side: THREE.DoubleSide });
        } else {
            var col = new Float32Array(pos.length);
            this._colors(pos, W * H, col);
            g.setAttribute("color", new THREE.BufferAttribute(col, 3));
            m = new THREE.MeshStandardMaterial({ vertexColors: THREE.VertexColors,
                roughness: 0.75, metalness: 0.0, side: THREE.DoubleSide });
        }
        return [new THREE.Mesh(g, m)].concat(extra);
    };

    /* Photo colours for vertical faces. The photo is an overhead view, so a
       face that drops more than WALL_RISE cells per cell has no colour of
       its own: stretched between its corners it blends the top surface
       into whatever lies at its foot. Things mostly sit on top of one
       another, so a wall belongs to the thing above it: every corner of
       such a face takes the colour found at the top edge straight above it
       (followed uphill if the wall spans several cells). The corners are
       copies, so the surfaces above and below keep their own colours.
       -> {idx: triangles with the wall faces re-pointed at the copies,
           vert: grid vertex each copy stands on, src: vertex it is coloured from} */
    var WALL_RISE = 1.5, WALL_MIN_MM = 0.4, WALL_CLIMB = 16;
    var NB = [0, 1, 0, -1, 1, 0, -1, 0, 1, 1, 1, -1, -1, 1, -1, -1];

    ScanViewer.prototype._wallFaces = function (grid, W, H, cell, idx) {
        var thr = Math.max(WALL_RISE * cell, WALL_MIN_MM), n = W * H;
        var vert = [], src = [], out = new Array(idx.length), up = null, i, j;
        function uphill(v) {                 // highest neighbour well above v, or v
            var r = (v / W) | 0, c = v - r * W, best = v, zb = grid[v] + thr;
            for (var k = 0; k < 16; k += 2) {   // straight neighbours first: the first of equals wins
                var rr = r + NB[k], cc = c + NB[k + 1];
                if (rr < 0 || cc < 0 || rr >= H || cc >= W) { continue; }
                var z = grid[rr * W + cc];
                if (z > zb) { zb = z; best = rr * W + cc; }
            }
            return best;
        }
        function top(v) {                    // climb to the edge the wall hangs from
            for (var s = 0; s < WALL_CLIMB; s++) {
                var u = up[v];
                if (u < 0) { u = up[v] = uphill(v); }
                if (u === v) { break; }
                v = u;
            }
            return v;
        }
        var tri = [0, 0, 0];
        for (i = 0; i < idx.length; i += 3) {
            tri[0] = idx[i]; tri[1] = idx[i + 1]; tri[2] = idx[i + 2];
            var z0 = grid[tri[0]], z1 = grid[tri[1]], z2 = grid[tri[2]];
            var zmax = Math.max(z0, z1, z2);
            if (zmax - Math.min(z0, z1, z2) <= thr) {
                out[i] = tri[0]; out[i + 1] = tri[1]; out[i + 2] = tri[2];
                continue;
            }
            if (!up) { up = new Int32Array(n).fill(-1); }
            for (j = 0; j < 3; j++) {
                var v = tri[j], h = v;
                if (grid[v] < zmax - thr) {  // a low corner: the nearest high one is above it
                    var dbest = 1e9;
                    for (var m = 0; m < 3; m++) {
                        var w = tri[m];
                        if (grid[w] < zmax - thr) { continue; }
                        var dx = (w % W) - (v % W), dy = ((w / W) | 0) - ((v / W) | 0);
                        if (dx * dx + dy * dy < dbest) { dbest = dx * dx + dy * dy; h = w; }
                    }
                }
                out[i + j] = n + vert.length;
                vert.push(v);
                src.push(top(h));
            }
        }
        return { idx: out, vert: vert, src: src };
    };

    ScanViewer.prototype._bounds = function () {
        var b = this.data.meta.bounds_mm;
        return { min: new THREE.Vector3(b.min[0], b.min[1], b.min[2]),
            max: new THREE.Vector3(b.max[0], b.max[1], b.max[2]) };
    };

    ScanViewer.prototype._grid = function () {
        var b = this._bounds();
        var size = Math.ceil(Math.max(b.max.x - b.min.x, b.max.y - b.min.y) / 50) * 50 + 50;
        var gh = new THREE.GridHelper(size, size / 10, 0x50565f, 0x33373d);
        gh.rotation.x = Math.PI / 2;                    // XZ -> XY plane
        gh.position.set((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, -0.2);
        this.helpers.add(gh);
        var axes = new THREE.AxesHelper(25);
        axes.position.set(b.min.x, b.min.y, 0);
        this.helpers.add(axes);
    };

    ScanViewer.prototype._markers = function () {
        var self = this;
        this.picks.forEach(function (p, i) {
            var s = new THREE.Mesh(new THREE.SphereBufferGeometry(1.2, 12, 8),
                new THREE.MeshBasicMaterial({ color: i ? 0xff4fd8 : 0xffffff,
                    depthTest: false }));
            s.renderOrder = 10;
            s.position.copy(p);
            self.helpers.add(s);
        });
        if (this.picks.length === 2) {
            var g = new THREE.BufferGeometry().setFromPoints(this.picks);
            var l = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xff4fd8,
                depthTest: false }));
            l.renderOrder = 10;
            this.helpers.add(l);
        }
    };

    ScanViewer.prototype._pick = function (e) {
        if (!this.data) { return; }
        var rect = this.renderer.domElement.getBoundingClientRect();
        this.mouse.set(((e.clientX - rect.left) / rect.width) * 2 - 1,
            -((e.clientY - rect.top) / rect.height) * 2 + 1);
        this.raycaster.setFromCamera(this.mouse, this.camera);
        var dist = this.camera.position.distanceTo(this.controls.target);
        this.raycaster.params.Points.threshold = Math.max(0.3, dist * 0.004);
        var hits = this.raycaster.intersectObjects(this.group.children);
        if (this.trimZ !== null) {                 // not what the trim plane hides
            var tz = this.trimZ;
            hits = hits.filter(function (h) { return h.point.z >= tz - 1e-3; });
        }
        if (!hits.length) { return; }
        var p = hits[0].point.clone();
        if (hits[0].object.isPoints && hits[0].index !== undefined) {
            var a = this.live ? this.live.pos : this.data.points, k = hits[0].index;
            // the point itself, where it is shown (the scan may be reoriented)
            p.set(a[3 * k], a[3 * k + 1], a[3 * k + 2]).applyMatrix4(hits[0].object.matrixWorld);
            // ...and where it is in the scan's own cloud (the camera-frame lookup)
            if (!this.live) { p.cloud = [a[3 * k], a[3 * k + 1], a[3 * k + 2]]; }
        } else if (!this.live && hits[0].object.matrixWorld.equals(new THREE.Matrix4())) {
            p.cloud = [p.x, p.y, p.z];             // on the surface of a scan that is not reoriented
        }
        if (this.picks.length >= this.maxPicks) { this.picks = []; }
        this.picks.push(p);
        this._clear(this.helpers);
        this._grid();
        this._markers();
        if (this.opts.onPick) { this.opts.onPick(this.picks); }
    };

    /* "Discard below": hide everything under a horizontal plane at height z
       (mm above the table; null = show everything). With showPlane the
       plane itself is drawn, for placing it. One clipping plane on the
       renderer, so it also covers what is added later (photo walls, a
       re-built mesh, the cut path) and the table grid under the plane. */
    ScanViewer.prototype.setTrim = function (z, showPlane) {
        this.trimZ = (z === null || z === undefined || isNaN(z)) ? null : z;
        this._clear(this.trimGroup);
        if (this.trimZ === null) {
            this.renderer.clippingPlanes = [];
            this._refGrid();
            return;
        }
        this.clipPlane.constant = -this.trimZ;
        this.renderer.clippingPlanes = [this.clipPlane];
        this._refGrid();
        if (!showPlane || !this.data) { return; }
        var e = this._extent(), w = 2 * e.r + 16;
        var sheet = new THREE.Mesh(new THREE.PlaneBufferGeometry(w, w),
            new THREE.MeshBasicMaterial({ color: 0x3fb5b8, transparent: true, opacity: 0.28,
                side: THREE.DoubleSide, depthWrite: false }));
        sheet.position.set(e.cx, e.cy, this.trimZ + 0.02);
        this.trimGroup.add(sheet);
        var edge = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneBufferGeometry(w, w)),
            new THREE.LineBasicMaterial({ color: 0x6fe3e6 }));
        edge.position.copy(sheet.position);
        this.trimGroup.add(edge);
    };

    /* Middle of the scan in plan and the radius of its plan outline: what
       stays in view however the scan is turned about its pivot. */
    ScanViewer.prototype._extent = function () {
        var b = this._bounds();
        return { cx: (b.min.x + b.max.x) / 2, cy: (b.min.y + b.max.y) / 2,
            r: Math.hypot(b.max.x - b.min.x, b.max.y - b.min.y) / 2 };
    };

    /* Reorient the model: turn it by rot degrees about the vertical, then
       tilt it by pitch degrees about machine X, both about the middle of
       the scan at table level (the daemon's STL export does the same:
       sweep.orientation_matrix / orientation_pivot). The "discard below"
       plane stays horizontal, so it cuts the model as it is turned. */
    ScanViewer.prototype.setOrient = function (rot, pitch) {
        this.orient = { rot: rot || 0, pitch: pitch || 0 };
        if (this.data && this.data.meta && this.data.meta.bounds_mm) {
            var e = this._extent();
            this.orientGroup.position.set(e.cx, e.cy, 0);
            this.group.position.set(-e.cx, -e.cy, 0);
        } else {
            this.orientGroup.position.set(0, 0, 0);
            this.group.position.set(0, 0, 0);
        }
        var d = Math.PI / 180;
        this.orientGroup.rotation.set(this.orient.pitch * d, 0, this.orient.rot * d);   // Rx * Rz
        this.orientGroup.updateMatrixWorld(true);
        if (this.picks.length) { this.clearPicks(); }        // measured on the model as it was
        this._refGrid();
    };

    /* Heights the "discard below" plane can usefully be put at: the range
       the scan covers as it is turned now. */
    ScanViewer.prototype.heightRange = function () {
        var b = this._bounds(), lo = Infinity, hi = -Infinity, p = new THREE.Vector3();
        this.orientGroup.updateMatrixWorld(true);
        [b.min.x, b.max.x].forEach(function (x) {
            [b.min.y, b.max.y].forEach(function (y) {
                [b.min.z, b.max.z].forEach(function (z) {
                    p.set(x, y, z).applyMatrix4(this.group.matrixWorld);
                    lo = Math.min(lo, p.z); hi = Math.max(hi, p.z);
                }, this);
            }, this);
        }, this);
        return [Math.min(0, lo), hi];
    };

    /* The reference grid of the reorient / trim tools: a 10 mm grid on the
       table (or on the "discard below" plane when there is one) and two
       upright ones behind and beside the scan, heavier lines every 50 mm,
       to judge by eye when a face is level or square. */
    ScanViewer.prototype.showRefGrid = function (on) {
        this.refGridOn = !!on;
        this._refGrid();
    };

    ScanViewer.prototype._refGrid = function () {
        this._clear(this.refGroup);
        if (!this.refGridOn || !this.data || !this.data.meta || !this.data.meta.bounds_mm) { return; }
        var e = this._extent(), b = this._bounds(), step = 10;
        var half = Math.ceil((e.r + 10) / step) * step;
        var zTop = Math.ceil((Math.max(b.max.z, e.r * 0.6) + 10) / step) * step;
        var z0 = this.trimZ !== null ? this.trimZ + 0.05 : 0.05;
        var self = this;
        // lines of a w x h rectangle grid in a local u,v plane, placed by `at(u, v)`
        function grid(u0, u1, v0, v1, at) {
            var fine = [], bold = [];
            function line(a, c, k) { (k % 5 === 0 ? bold : fine).push(a[0], a[1], a[2], c[0], c[1], c[2]); }
            for (var u = u0, i = 0; u <= u1 + 1e-6; u += step, i++) { line(at(u, v0), at(u, v1), i); }
            for (var w = v0, j = 0; w <= v1 + 1e-6; w += step, j++) { line(at(u0, w), at(u1, w), j); }
            [[fine, 0x2f8d90, 0.55], [bold, 0x6fe3e6, 0.9]].forEach(function (s) {
                var g = new THREE.BufferGeometry();
                g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(s[0]), 3));
                self.refGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({
                    color: s[1], transparent: true, opacity: s[2] })));
            });
        }
        grid(-half, half, -half, half, function (u, w) { return [e.cx + u, e.cy + w, z0]; });      // floor
        grid(-half, half, 0, zTop, function (u, w) { return [e.cx + u, e.cy + half, w]; });        // behind (+Y)
        grid(-half, half, 0, zTop, function (u, w) { return [e.cx - half, e.cy + u, w]; });        // beside (-X)
    };

    ScanViewer.prototype.clearPicks = function () {
        this.picks = [];
        if (this.data) { this._clear(this.helpers); this._grid(); }
        if (this.opts.onPick) { this.opts.onPick([]); }
    };

    ScanViewer.prototype.setMode = function (mode) {
        this.mode = mode;
        if (this.live) { return; }          // live view is always points; applies on load()
        this._build();
    };

    /* Tool-tip path of the cut file over the scan: Float32Array of x, y, z
       (scan mm) in cutting order, or null to remove it. Drawn a little
       above its true height so it is not hidden in the surface it touches. */
    ScanViewer.prototype.setToolpath = function (pts) {
        this._clear(this.pathGroup);
        if (!pts || pts.length < 6) { return; }
        var p = new Float32Array(pts.length);
        for (var i = 0; i < pts.length; i += 3) {
            p[i] = pts[i]; p[i + 1] = pts[i + 1]; p[i + 2] = pts[i + 2] + 0.15;
        }
        var g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(p, 3));
        this.pathGroup.add(new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xffffff })));
    };

    /* Cross-section (section tool): lines = [[[x, y, z], ...], ...] in the
       model as it is shown (turned), drawn over everything; plane = {n, p}
       or null, a see-through square showing where the plane is. */
    ScanViewer.prototype.setSection = function (lines, plane) {
        this._clear(this.sectionGroup);
        var self = this;
        (lines || []).forEach(function (l) {
            var g = new THREE.BufferGeometry();
            g.setAttribute("position", new THREE.Float32BufferAttribute([].concat.apply([], l), 3));
            var m = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0x00e5ff, depthTest: false }));
            m.renderOrder = 11;
            self.sectionGroup.add(m);
        });
        if (plane && this.data) {
            var e = this._extent(), size = 2.2 * e.r;
            var n = new THREE.Vector3(plane.n[0], plane.n[1], plane.n[2]).normalize();
            var p = new THREE.Vector3(plane.p[0], plane.p[1], plane.p[2]);
            // centre the square over the scan: the point of the plane nearest its middle
            var c = new THREE.Vector3(e.cx, e.cy, Math.max(0, p.z));
            c.sub(n.clone().multiplyScalar(n.dot(c.clone().sub(p))));
            var q = new THREE.Mesh(new THREE.PlaneBufferGeometry(size, size),
                new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.18,
                    side: THREE.DoubleSide, depthWrite: false }));
            q.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
            q.position.copy(c);
            this.sectionGroup.add(q);
        }
    };

    /* The scan's extent as shown: {min: [x, y, z], max: [...]} (for the
       section tool's sliders). */
    ScanViewer.prototype.shownBounds = function () {
        var b = this._bounds(), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
        var p = new THREE.Vector3();
        this.orientGroup.updateMatrixWorld(true);
        [b.min.x, b.max.x].forEach(function (x) {
            [b.min.y, b.max.y].forEach(function (y) {
                [b.min.z, b.max.z].forEach(function (z) {
                    p.set(x, y, z).applyMatrix4(this.group.matrixWorld);
                    lo = [Math.min(lo[0], p.x), Math.min(lo[1], p.y), Math.min(lo[2], p.z)];
                    hi = [Math.max(hi[0], p.x), Math.max(hi[1], p.y), Math.max(hi[2], p.z)];
                }, this);
            }, this);
        }, this);
        return { min: lo, max: hi };
    };

    /* ---- retouch brush (scanner.js retouch tool)
       setBrush({radius: mm, source: {x, y} | null, needsSource: bool,
                 onStroke(pts [[x, y], ...]), onSource({x, y})}) or null.
       While it is on, the left button paints (Alt-click sets the source),
       the right button turns the view, left + right together (or Shift +
       right) pan, the wheel zooms. Positions are the
       scan's own (before reorientation): where the mouse ray meets the
       height surface. */
    ScanViewer.prototype.setBrush = function (b) {
        var c = this.controls;
        if (b && !this.brush) {
            this._mouseButtons = c.mouseButtons;
            c.mouseButtons = { LEFT: -1, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
        } else if (!b && this.brush) {
            c.mouseButtons = this._mouseButtons;
        }
        this.brush = b ? Object.assign(this.brush || {}, b) : null;
        if (!b) { this._clear(this.brushGroup); return; }
        this._brushDraw(this.brush.hover || null);
    };

    /* Where the mouse ray meets the height surface, in scan coordinates
       (Vector3), or null: marched along the ray in half-cell steps, then
       narrowed down. No-data cells count as the table (0). */
    ScanViewer.prototype._surfaceHit = function (e) {
        if (!this.data || !this.data.surface) { return null; }
        var rect = this.renderer.domElement.getBoundingClientRect();
        this.mouse.set(((e.clientX - rect.left) / rect.width) * 2 - 1,
            -((e.clientY - rect.top) / rect.height) * 2 + 1);
        this.raycaster.setFromCamera(this.mouse, this.camera);
        this.orientGroup.updateMatrixWorld(true);
        var inv = new THREE.Matrix4().getInverse(this.group.matrixWorld);
        var ray = this.raycaster.ray.clone().applyMatrix4(inv);
        var m = this.data.meta.surface, g = this.data.surface, W = m.width, H = m.height, cell = m.cell_mm;
        var ox = m.origin_mm[0] + cell / 2, oy = m.origin_mm[1] + cell / 2;
        var hAt = function (x, y) {
            var c = Math.round((x - ox) / cell), r = Math.round((y - oy) / cell);
            if (c < 0 || r < 0 || c >= W || r >= H) { return null; }
            var z = g[r * W + c];
            return z === z ? z : 0;
        };
        var zr = this.zRange, box = new THREE.Box3(
            new THREE.Vector3(ox, oy, Math.min(0, zr[0]) - 5),
            new THREE.Vector3(ox + W * cell, oy + H * cell, zr[1] * 1.3 + 10));
        // where the ray is inside the box (slab test): from the camera itself
        // when it is in the box - THREE's intersectBox then gives the EXIT
        // point, and the brush landed on far faces when looking low and close
        var t0 = 0, t1 = Infinity, o = ray.origin, dv = ray.direction;
        var axes = [["x", box.min.x, box.max.x], ["y", box.min.y, box.max.y], ["z", box.min.z, box.max.z]];
        for (var ai = 0; ai < 3; ai++) {
            var k = axes[ai][0], lo_ = axes[ai][1], hi_ = axes[ai][2];
            if (Math.abs(dv[k]) < 1e-12) {
                if (o[k] < lo_ || o[k] > hi_) { return null; }
                continue;
            }
            var ta = (lo_ - o[k]) / dv[k], tb = (hi_ - o[k]) / dv[k];
            t0 = Math.max(t0, Math.min(ta, tb));
            t1 = Math.min(t1, Math.max(ta, tb));
        }
        if (!(t1 > t0)) { return null; }
        var step = cell * 0.5, p = new THREE.Vector3(), prev = t0;
        for (var t = t0; t <= t1; t += step) {
            ray.at(t, p);
            var h = hAt(p.x, p.y);
            if (h !== null && p.z <= h) {
                var a = prev, b = t;                       // narrow down
                for (var i = 0; i < 8; i++) {
                    var mid = (a + b) / 2;
                    ray.at(mid, p);
                    var hm = hAt(p.x, p.y);
                    if (hm !== null && p.z <= hm) { b = mid; } else { a = mid; }
                }
                ray.at(b, p);
                var hz = hAt(p.x, p.y);
                return new THREE.Vector3(p.x, p.y, hz === null ? p.z : hz);
            }
            prev = t;
        }
        return null;
    };

    ScanViewer.prototype._brushDown = function (e) {
        if (e.buttons & 2) { return; }                     // with the right button: panning
        var b = this.brush, p = this._surfaceHit(e);
        if (!p) { return; }
        if (e.altKey || b.pickSource) {
            b.pickSource = false;
            b.source = { x: p.x, y: p.y };
            b.offset = null;                                   // fixed again by the next dab
            if (b.onSource) { b.onSource(b.source); }
            b.stroke = null;
        } else {
            if (b.needsSource && !b.source) {
                if (b.onSource) { b.onSource(null); }          // "set the source first"
                return;
            }
            if (b.needsSource && !b.offset) {                  // aligned: the first dab fixes it
                b.offset = [b.source.x - p.x, b.source.y - p.y];
            }
            b.stroke = [[p.x, p.y]];
        }
        this._brushDraw(p);
    };

    ScanViewer.prototype._brushMove = function (e) {
        var b = this.brush;
        if (b.stroke && (e.buttons & 2)) {                 // right button joined in: a pan, not paint
            b.stroke = null;
            this._brushDraw(null);
            return;
        }
        if (e.buttons & 2) { return; }                     // turning or panning the view
        var p = this._surfaceHit(e);
        b.hover = p;
        if (b.stroke && p) {
            var last = b.stroke[b.stroke.length - 1];
            if (Math.hypot(p.x - last[0], p.y - last[1]) >= Math.max(0.1, b.radius * 0.15)) {
                b.stroke.push([p.x, p.y]);
            }
        }
        this._brushDraw(p);
    };

    ScanViewer.prototype._brushUp = function () {
        var b = this.brush;
        if (!b || !b.stroke) { return; }
        var pts = b.stroke;
        b.stroke = null;
        if (b.onStroke) { b.onStroke(pts, b.offset); }
    };

    /* The brush cursor at p (and where it samples, for heal / clone), the
       source mark, and the stroke so far. */
    ScanViewer.prototype._brushDraw = function (p) {
        var b = this.brush;
        this._clear(this.brushGroup);
        if (!b) { return; }
        this.brushGroup.position.copy(this.group.position);
        var grp = this.brushGroup, zr = this.zRange;
        var lift = 0.3;
        var self = this;
        function ring(x, y, z, r, col) {
            var pts = [];
            for (var i = 0; i <= 48; i++) {
                var a = i / 48 * 2 * Math.PI;
                pts.push(new THREE.Vector3(x + r * Math.cos(a), y + r * Math.sin(a), z + lift));
            }
            var l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
                new THREE.LineBasicMaterial({ color: col, depthTest: false }));
            l.renderOrder = 12;
            grp.add(l);
        }
        function hAt(x, y) {
            var m = self.data.meta.surface, g = self.data.surface, cell = m.cell_mm;
            var c = Math.round((x - m.origin_mm[0] - cell / 2) / cell);
            var r = Math.round((y - m.origin_mm[1] - cell / 2) / cell);
            if (c < 0 || r < 0 || c >= m.width || r >= m.height) { return 0; }
            var z = g[r * m.width + c];
            return z === z ? z : 0;
        }
        if (p) {
            ring(p.x, p.y, p.z, b.radius, 0xffffff);
            if (b.softness > 0.02) { ring(p.x, p.y, p.z, b.radius * (1 - b.softness), 0x888888); }
            if (b.needsSource && (b.offset || b.source)) {
                var ofs = b.offset || null;
                if (ofs) {
                    var sx = p.x + ofs[0], sy = p.y + ofs[1];
                    ring(sx, sy, hAt(sx, sy), b.radius, 0x00e5ff);
                }
            }
        }
        if (b.needsSource && b.source && !b.offset) {          // the source, before the first dab
            var sz = hAt(b.source.x, b.source.y), d = b.radius * 0.6;
            [[[-d, 0], [d, 0]], [[0, -d], [0, d]]].forEach(function (seg) {
                var l = new THREE.Line(new THREE.BufferGeometry().setFromPoints([
                    new THREE.Vector3(b.source.x + seg[0][0], b.source.y + seg[0][1], sz + lift),
                    new THREE.Vector3(b.source.x + seg[1][0], b.source.y + seg[1][1], sz + lift)]),
                    new THREE.LineBasicMaterial({ color: 0x00e5ff, depthTest: false }));
                l.renderOrder = 12;
                grp.add(l);
            });
            ring(b.source.x, b.source.y, sz, b.radius, 0x00e5ff);
        }
        if (b.stroke && b.stroke.length > 1) {
            var tp = b.stroke.map(function (q) { return new THREE.Vector3(q[0], q[1], hAt(q[0], q[1]) + lift); });
            var tl = new THREE.Line(new THREE.BufferGeometry().setFromPoints(tp),
                new THREE.LineBasicMaterial({ color: 0xffd400, depthTest: false }));
            tl.renderOrder = 12;
            grp.add(tl);
        }
        void zr;
    };

    /* A stroke's result from the daemon: heights for the cells [r0:r1, c0:c1]
       of the surface grid, and a piece of the photo at (top, left). */
    ScanViewer.prototype.patchSurface = function (r0, r1, c0, c1, vals) {
        var g = this.data && this.data.surface, W = this.data.meta.surface.width, k = 0;
        if (!g) { return; }
        for (var r = r0; r < r1; r++) {
            for (var c = c0; c < c1; c++) { g[r * W + c] = vals[k++]; }
        }
    };

    ScanViewer.prototype.patchPhoto = function (top, left, img) {
        var ph = this.photo;
        if (!ph || !ph.image) { return; }
        if (!ph.canvas) {                               // draw on a copy of the photo from now on
            var cv = document.createElement("canvas");
            cv.width = ph.image.width;
            cv.height = ph.image.height;
            cv.getContext("2d").drawImage(ph.image, 0, 0);
            ph.canvas = cv;
            ph.texture.image = cv;
        }
        var ctx = ph.canvas.getContext("2d");
        ctx.drawImage(img, left, top);
        ph.texture.needsUpdate = true;
        try {
            ph.pixels = ctx.getImageData(0, 0, ph.canvas.width, ph.canvas.height);
        } catch (e) { /* height colours then */ }
    };

    ScanViewer.prototype.rebuild = function () {
        if (this.data && !this.live) { this._build(); }
        if (this.brush) { this._brushDraw(this.brush.hover || null); }
    };

    ScanViewer.prototype.showToolpath = function (on) {
        this.pathGroup.visible = !!on;
    };

    ScanViewer.prototype.setPointSize = function (s) {
        this.pointSize = s;
        this.group.children.forEach(function (o) {
            if (o.isPoints) { o.material.size = s; }
        });
    };

    ScanViewer.prototype.view = function (which) {
        if (!this.data) { return; }
        var b = this._bounds();
        var c = b.min.clone().add(b.max).multiplyScalar(0.5);
        c.z = (this.zRange[0] + this.zRange[1]) / 2;
        var r = b.max.clone().sub(b.min).length() * 0.5;
        var d = r / Math.tan(THREE.MathUtils ? THREE.MathUtils.degToRad(20) : 0.349) * 1.05;
        var dirs = {
            iso: new THREE.Vector3(-0.55, -1, 0.85),
            top: new THREE.Vector3(0, -0.001, 1),
            front: new THREE.Vector3(0, -1, 0.02),
            side: new THREE.Vector3(1, 0, 0.02),
        };
        var v = (dirs[which] || dirs.iso).normalize().multiplyScalar(d);
        this.controls.target.copy(c);
        this.camera.position.copy(c).add(v);
        this.camera.near = Math.max(0.5, d / 100);
        this.camera.far = d * 20;
        this.camera.updateProjectionMatrix();
        this.controls.update();
    };

    // ------------------------------------------------------------ live
    // A growing point cloud while a sweep runs. Heights are provisional
    // (relative to the first shots' table level). load() replaces it with
    // the processed scan when the sweep finishes.

    ScanViewer.prototype.startLive = function (capacity) {
        this._loadPhoto(null);            // a scan in progress has no photo: height colours
        this._clear(this.group);
        this._clear(this.helpers);
        this.picks = [];
        if (this.opts.onPick) { this.opts.onPick([]); }
        var pos = new Float32Array(capacity * 3), col = new Float32Array(capacity * 3);
        var g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
        g.setAttribute("color", new THREE.BufferAttribute(col, 3));
        g.setDrawRange(0, 0);
        var m = new THREE.PointsMaterial({ size: this.pointSize, sizeAttenuation: false,
            vertexColors: THREE.VertexColors });
        this.live = { geom: g, pos: pos, col: col, n: 0, cap: capacity, fitted: 0,
            min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
        this.zRange = [0, 10];
        this.data = { points: null, surface: null, live: true,
            meta: { bounds_mm: { min: [0, 0, 0], max: [1, 1, 1] } } };
        this.group.add(new THREE.Points(g, m));
        var self = this;
        if (!this._liveHook) {        // user takes the camera: stop auto-fitting
            this._liveHook = true;
            this.controls.addEventListener("start", function () {
                if (self.live) { self.live.userMoved = true; }
            });
        }
    };

    /* pts: x, y, z triples; rgb (optional): one byte triple per point, the
       photo-pass colour (scan made with "Record texture") */
    ScanViewer.prototype.appendLive = function (pts, rgb) {
        var L = this.live;
        if (!L || !pts.length) { return; }
        if (rgb && rgb.length >= pts.length) { L.painted = true; }
        var k = Math.min(pts.length / 3, L.cap - L.n), i, j, a, recolor = false;
        L.pos.set(pts.subarray(0, k * 3), L.n * 3);
        for (i = 0; i < k; i++) {
            for (j = 0; j < 3; j++) {
                a = pts[3 * i + j];
                if (a < L.min[j]) { L.min[j] = a; }
                if (a > L.max[j]) { L.max[j] = a; }
            }
        }
        // colour range follows the tallest thing seen so far
        var top = Math.max(10, L.max[2]);
        if (top > this.zRange[1] * 1.05) { this.zRange = [Math.min(0, L.min[2]), top]; recolor = true; }
        var from = recolor ? 0 : L.n;
        if (L.painted && rgb) {
            for (i = 0; i < k * 3; i++) { L.col[L.n * 3 + i] = rgb[i] / 255; }
            L.n += k;
        } else {
            L.n += k;
            if (!L.painted) {
                this._colors(L.pos.subarray(from * 3, L.n * 3), L.n - from,
                    L.col.subarray(from * 3, L.n * 3));
            }
        }
        var pa = L.geom.attributes.position, ca = L.geom.attributes.color;
        pa.needsUpdate = true;
        ca.needsUpdate = true;
        L.geom.setDrawRange(0, L.n);
        L.geom.computeBoundingSphere();
        this.data.meta.bounds_mm = { min: L.min.slice(), max: L.max.slice() };
        // auto-fit while the cloud grows, until the user moves the camera
        if (!L.userMoved && (L.fitted === 0 || L.n > L.fitted * 1.6)) {
            L.fitted = L.n;
            this._clear(this.helpers);
            this._grid();
            this.view("iso");
        }
    };

    ScanViewer.prototype.legend = function () {
        // CSS gradient + range for the colour legend
        var stops = [], c = [0, 0, 0];
        for (var i = 0; i <= 10; i++) {
            turbo(0.05 + 0.9 * i / 10, c, 0);
            stops.push("rgb(" + c.map(function (v) { return Math.round(v * 255); }).join(",") +
                ") " + (i * 10) + "%");
        }
        return { gradient: "linear-gradient(to right, " + stops.join(", ") + ")",
            min: this.zRange[0], max: this.zRange[1] };
    };

    return ScanViewer;
})();
