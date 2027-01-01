/*
 * The card the chat shows for a verified design: a rendering of the piece, an
 * overhead layout of the cuts on the stock, the facts, and the buttons to
 * approve it, change it or drop it.
 *
 * Both pictures are drawn here from what the engine sends (the "design"
 * event): the layout from the cut paths of the program that would run, the
 * rendering from the design service's own picture of the piece (its outline;
 * shades, when it has them, are depths) with the program's pockets cut into
 * it.
 *
 * window.DesignCard.build(ev, handlers) -> the card's element.
 * handlers: { approve(ev), change(ev), drop(ev), open(url) }
 */
(function (root) {
    "use strict";

    var COLOURS = ["#c0392b", "#2a6fb0", "#2e8b57", "#8e44ad", "#d98200", "#16a085", "#7f8c8d"];

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) {
            node.className = className;
        }
        if (text !== undefined) {
            node.textContent = text;
        }
        return node;
    }

    function canvas(w, h) {
        var c = document.createElement("canvas");
        var ratio = Math.min(root.devicePixelRatio || 1, 2);
        c.width = Math.round(w * ratio);
        c.height = Math.round(h * ratio);
        c.style.width = "100%";
        c.style.maxWidth = w + "px";
        c.style.aspectRatio = w + " / " + h;
        var ctx = c.getContext("2d");
        ctx.scale(ratio, ratio);
        return { node: c, ctx: ctx, w: w, h: h };
    }

    function num(n) {
        return String(Math.round(n * 1000) / 1000);
    }

    // ---- what the cuts are, in a few words ----------------------------------

    // The cuts by what they do: through the stock, or to a depth. One entry
    // per kind, through cuts first, then deepest first; a program with a
    // dozen depths keeps the first few and calls the rest "other depths".
    var MAX_KINDS = 5;
    function kindsOfCut(ev) {
        var t = ev.stock ? ev.stock.t : Infinity;
        var kinds = [];
        var byKey = {};
        (ev.operations || []).forEach(function (op, i) {
            var through = op.depth >= t - 1e-3;
            var key = through ? "through" : String(Math.round(op.depth * 1000) / 1000);
            if (!byKey[key]) {
                byKey[key] = { through: through, depth: through ? t : op.depth, count: 0, ops: [] };
                kinds.push(byKey[key]);
            }
            byKey[key].count++;
            byKey[key].ops.push(i);
        });
        kinds.sort(function (a, b) {
            return a.through !== b.through ? (a.through ? -1 : 1) : b.depth - a.depth;
        });
        if (kinds.length > MAX_KINDS) {
            var rest = kinds.splice(MAX_KINDS - 1);
            var other = { through: false, depth: null, count: 0, ops: [] };
            rest.forEach(function (k) {
                other.count += k.count;
                other.ops = other.ops.concat(k.ops);
            });
            kinds.push(other);
        }
        var u = ev.units === "mm" ? " mm" : '"';
        kinds.forEach(function (k, i) {
            k.colour = COLOURS[i % COLOURS.length];
            k.label =
                (k.through ? "Cut through" : k.depth === null ? "Other depths" : num(k.depth) + u + " deep") +
                (k.count > 1 ? " (" + k.count + ")" : "");
        });
        return kinds;
    }

    // How wide a bit cuts, from its name ('1/4" endmill', "6mm ball"), in the
    // program's units. A name with no size is taken as a quarter inch.
    function bitWidth(name, units) {
        var text = String(name || "");
        var mm = units === "mm";
        var m;
        if ((m = /(\d+)\s*\/\s*(\d+)\s*(?:"|in\b|inch)/i.exec(text))) {
            return (parseInt(m[1], 10) / parseInt(m[2], 10)) * (mm ? 25.4 : 1);
        }
        if ((m = /(\d*\.?\d+)\s*mm\b/i.exec(text))) {
            return parseFloat(m[1]) / (mm ? 1 : 25.4);
        }
        if ((m = /(\d*\.?\d+)\s*(?:"|in\b|inch)/i.exec(text))) {
            return parseFloat(m[1]) * (mm ? 25.4 : 1);
        }
        return mm ? 6.35 : 0.25;
    }

    // ---- the piece as heights ------------------------------------------------

    // The service's picture (rgba, w x h) and the program's cuts -> a grid N
    // across of how high the material stands (1 = the surface, 0 = nothing)
    // and where there is material at all. Null when the picture shows nothing.
    //
    // The picture is an outline: material in a shade, nothing in white or
    // clear. Its edge pixels are mixtures of the two, and so is every pixel
    // once the picture is resized - a mixture is how much of the cell is
    // material, never a height. (Reading it as a height stood a fence of
    // spikes along every curved edge.) So the shades that count are the ones
    // the picture has plenty of; an edge is placed where the cell is half
    // covered; and pockets come from the program itself, cut into the grid
    // with the width of the bit.
    function pieceHeights(rgba, w, h, ev, N) {
        var n = w * h;
        var counts = new Uint32Array(256);
        var total = 0;
        var i;
        var value = new Uint8Array(n);
        for (i = 0; i < n; i++) {
            value[i] = Math.round((rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3);
        }
        // A real shade fills an area: a pixel counts when the four around it
        // are the same. A mixture at an edge changes from pixel to pixel.
        for (var y = 1; y < h - 1; y++) {
            for (var x = 1; x < w - 1; x++) {
                i = y * w + x;
                var v = value[i];
                if (
                    rgba[i * 4 + 3] >= 200 &&
                    v <= 246 &&
                    Math.abs(value[i - 1] - v) <= 1 &&
                    Math.abs(value[i + 1] - v) <= 1 &&
                    Math.abs(value[i - w] - v) <= 1 &&
                    Math.abs(value[i + w] - v) <= 1
                ) {
                    counts[v]++;
                    total++;
                }
            }
        }
        if (!total) {
            return null;
        }
        var enough = Math.max(4, total * 0.002);
        var top = -1;
        var low = 256;
        for (i = 0; i < 256; i++) {
            if (counts[i] >= enough) {
                top = Math.max(top, i);
                low = Math.min(low, i);
            }
        }
        if (top < 0) {
            return null;
        }
        // per pixel: how much of it is material, and its shade among the real ones
        var cover = new Float32Array(n);
        var shade = new Float32Array(n);
        var box = { x0: w, x1: -1, y0: h, y1: -1 };
        for (i = 0; i < n; i++) {
            var c = (rgba[i * 4 + 3] / 255) * Math.max(0, Math.min(1, (255 - value[i]) / (255 - top)));
            cover[i] = c;
            shade[i] = Math.max(low, Math.min(top, value[i]));
            if (c >= 0.5) {
                var px = i % w;
                var py = (i - px) / w;
                box.x0 = Math.min(box.x0, px);
                box.x1 = Math.max(box.x1, px);
                box.y0 = Math.min(box.y0, py);
                box.y1 = Math.max(box.y1, py);
            }
        }
        if (box.x1 < 0) {
            return null;
        }

        var M = Math.max(1, Math.round((N * h) / w));
        var solid = new Uint8Array(N * M);
        var height = new Float32Array(N * M);
        var thickness = (ev.stock && ev.stock.t) || 0.5;
        var deepest = 0;
        (ev.operations || []).forEach(function (op) {
            if (op.depth < thickness - 1e-3 && op.depth > deepest) {
                deepest = op.depth;
            }
        });
        var shaded = top - low > 4;
        var recessShare = shaded ? (deepest > 0 ? deepest / thickness : 0.35) : 0;
        var at = function (x, y) {
            return Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x));
        };
        for (var row = 0; row < M; row++) {
            for (var col = 0; col < N; col++) {
                var sumC = 0;
                var sumS = 0;
                for (var k = 0; k < 9; k++) {
                    // nine points in the cell, each between the four pixels around it
                    var fx = ((col + ((k % 3) + 0.5) / 3) * w) / N - 0.5;
                    var fy = ((row + (Math.floor(k / 3) + 0.5) / 3) * h) / M - 0.5;
                    var ix = Math.floor(fx);
                    var iy = Math.floor(fy);
                    var tx = fx - ix;
                    var ty = fy - iy;
                    var a = at(ix, iy);
                    var b = at(ix + 1, iy);
                    var d = at(ix, iy + 1);
                    var e = at(ix + 1, iy + 1);
                    var wa = (1 - tx) * (1 - ty) * cover[a];
                    var wb = tx * (1 - ty) * cover[b];
                    var wd = (1 - tx) * ty * cover[d];
                    var we = tx * ty * cover[e];
                    sumC += wa + wb + wd + we;
                    sumS += wa * shade[a] + wb * shade[b] + wd * shade[d] + we * shade[e];
                }
                if (sumC / 9 >= 0.5) {
                    var idx = row * N + col;
                    solid[idx] = 1;
                    height[idx] = 1 - (shaded ? ((top - sumS / sumC) / (top - low)) * recessShare : 0);
                }
            }
        }

        var place = placeCuts(ev, box, w, h, thickness);
        if (place) {
            cutPockets(ev, place, solid, height, N, M, w, thickness);
        }
        return { N: N, M: M, solid: solid, height: height, placed: !!place };
    }

    // Where the program's X and Y fall in the picture: the outline's box is
    // the through cuts' box less half a bit all round (or, with no through
    // cut, the stock). Only when across and up give the same scale; a picture
    // that does not line up gets no pockets rather than pockets in the wrong
    // place.
    function placeCuts(ev, box, w, h, thickness) {
        var widths = {};
        (ev.tools || []).forEach(function (t) {
            widths[t.number] = bitWidth(t.name, ev.units);
        });
        var b = null;
        (ev.operations || []).forEach(function (op) {
            if (op.depth < thickness - 1e-3) {
                return;
            }
            var r = (widths[op.tool] || bitWidth("", ev.units)) / 2;
            op.paths.forEach(function (p) {
                for (var j = 0; j < p.length; j += 2) {
                    b = b || { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
                    b.x0 = Math.min(b.x0, p[j] + r);
                    b.x1 = Math.max(b.x1, p[j] - r);
                    b.y0 = Math.min(b.y0, p[j + 1] + r);
                    b.y1 = Math.max(b.y1, p[j + 1] - r);
                }
            });
        });
        if (!b && ev.stock) {
            b = { x0: 0, x1: ev.stock.w, y0: 0, y1: ev.stock.h };
        }
        if (!b || !(b.x1 > b.x0) || !(b.y1 > b.y0)) {
            return null;
        }
        var kx = (box.x1 + 1 - box.x0) / (b.x1 - b.x0);
        var ky = (box.y1 + 1 - box.y0) / (b.y1 - b.y0);
        if (Math.abs(kx / ky - 1) > 0.03) {
            return null;
        }
        var k = (kx + ky) / 2;
        return {
            k: k, // picture pixels per unit
            widths: widths,
            x: function (x) {
                return box.x0 + (x - b.x0) * k;
            },
            y: function (y) {
                return box.y1 + 1 - (y - b.y0) * k; // the machine's Y runs up the picture
            },
        };
    }

    // The cuts that stop short of the table, deepest last, each lowering the
    // cells its bit passes over. The rim of a pass is a part-covered cell.
    function cutPockets(ev, place, solid, height, N, M, w, thickness) {
        var cells = N / w; // grid cells per picture pixel
        (ev.operations || [])
            .filter(function (op) {
                return op.depth > 1e-3 && op.depth < thickness - 1e-3;
            })
            .sort(function (a, b) {
                return a.depth - b.depth;
            })
            .forEach(function (op) {
                var floor = 1 - op.depth / thickness;
                var r = ((place.widths[op.tool] || bitWidth("", ev.units)) / 2) * place.k * cells;
                var reach = r + 0.5;
                op.paths.forEach(function (p) {
                    for (var j = 0; j + 1 < p.length; j += 2) {
                        var ax = place.x(p[j]) * cells;
                        var ay = place.y(p[j + 1]) * cells;
                        var last = j + 3 >= p.length;
                        var bx = last ? ax : place.x(p[j + 2]) * cells;
                        var by = last ? ay : place.y(p[j + 3]) * cells;
                        var dx = bx - ax;
                        var dy = by - ay;
                        var len2 = dx * dx + dy * dy;
                        var c0 = Math.max(0, Math.floor(Math.min(ax, bx) - reach));
                        var c1 = Math.min(N - 1, Math.ceil(Math.max(ax, bx) + reach));
                        var r0 = Math.max(0, Math.floor(Math.min(ay, by) - reach));
                        var r1 = Math.min(M - 1, Math.ceil(Math.max(ay, by) + reach));
                        for (var row = r0; row <= r1; row++) {
                            for (var col = c0; col <= c1; col++) {
                                var qx = col + 0.5 - ax;
                                var qy = row + 0.5 - ay;
                                var t = len2 > 0 ? Math.max(0, Math.min(1, (qx * dx + qy * dy) / len2)) : 0;
                                var dist = Math.hypot(qx - t * dx, qy - t * dy);
                                var share = Math.max(0, Math.min(1, reach - dist));
                                if (share <= 0) {
                                    continue;
                                }
                                var idx = row * N + col;
                                if (!solid[idx]) {
                                    if (share < 0.5) {
                                        continue;
                                    }
                                    solid[idx] = 1; // the outline left the pocket out: its floor is material
                                    height[idx] = floor;
                                } else if (height[idx] > floor) {
                                    height[idx] = Math.max(floor, height[idx] - share * (1 - floor));
                                }
                            }
                        }
                    }
                });
            });
    }

    // ---- the cuts, from above ----------------------------------------------

    function drawLayout(ev) {
        var W = 400;
        var H = 300;
        var c = canvas(W, H);
        var ctx = c.ctx;
        var b = ev.bounds || { xmin: 0, xmax: 1, ymin: 0, ymax: 1 };
        // The stock when the program names it; otherwise the extent of the cuts.
        var area = ev.stock
            ? {
                  x0: Math.min(0, b.xmin),
                  y0: Math.min(0, b.ymin),
                  x1: Math.max(ev.stock.w, b.xmax),
                  y1: Math.max(ev.stock.h, b.ymax),
              }
            : { x0: b.xmin, y0: b.ymin, x1: b.xmax, y1: b.ymax };
        var margin = { l: 34, r: 14, t: 14, b: 30 };
        var spanX = Math.max(area.x1 - area.x0, 1e-6);
        var spanY = Math.max(area.y1 - area.y0, 1e-6);
        var k = Math.min((W - margin.l - margin.r) / spanX, (H - margin.t - margin.b) / spanY);
        var ox = margin.l + (W - margin.l - margin.r - spanX * k) / 2;
        var oy = margin.t + (H - margin.t - margin.b - spanY * k) / 2;
        var X = function (x) {
            return ox + (x - area.x0) * k;
        };
        var Y = function (y) {
            return oy + (area.y1 - y) * k; // the machine's Y runs up the screen
        };

        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, W, H);
        if (ev.stock) {
            ctx.fillStyle = "#f4ead8";
            ctx.strokeStyle = "#b9a37c";
            ctx.lineWidth = 1;
            ctx.fillRect(X(0), Y(ev.stock.h), ev.stock.w * k, ev.stock.h * k);
            ctx.strokeRect(X(0) + 0.5, Y(ev.stock.h) + 0.5, ev.stock.w * k, ev.stock.h * k);
        }

        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        kindsOfCut(ev).forEach(function (kind) {
            ctx.strokeStyle = kind.colour;
            ctx.lineWidth = 1.3;
            ctx.beginPath();
            kind.ops.forEach(function (i) {
                ev.operations[i].paths.forEach(function (p) {
                    for (var j = 0; j < p.length; j += 2) {
                        if (j === 0) {
                            ctx.moveTo(X(p[j]), Y(p[j + 1]));
                        } else {
                            ctx.lineTo(X(p[j]), Y(p[j + 1]));
                        }
                    }
                });
            });
            ctx.stroke();
        });

        // where zero is, and how big it is
        ctx.fillStyle = "#2b2f33";
        ctx.strokeStyle = "#2b2f33";
        ctx.lineWidth = 1;
        var zx = X(0);
        var zy = Y(0);
        ctx.beginPath();
        ctx.arc(zx, zy, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = "11px Helvetica, Arial, sans-serif";
        ctx.textBaseline = "top";
        ctx.textAlign = "left";
        ctx.fillText("X0 Y0", Math.max(2, zx - 14), Math.min(H - 13, zy + 6));
        var u = ev.units === "mm" ? " mm" : '"';
        if (ev.stock) {
            ctx.textAlign = "center";
            ctx.fillText(num(ev.stock.w) + u, X(ev.stock.w / 2), Math.min(H - 13, Y(0) + 6));
            ctx.save();
            ctx.translate(Math.max(11, X(0) - 20), Y(ev.stock.h / 2));
            ctx.rotate(-Math.PI / 2);
            ctx.fillText(num(ev.stock.h) + u, 0, 0);
            ctx.restore();
        }
        return c.node;
    }

    // ---- the piece, rendered -------------------------------------------------

    // Draws into `c` once the picture has loaded. The picture is a map of
    // depths, so the piece is drawn as a solid standing on the table, seen
    // from the front and above: each column of material from the table up to
    // its surface, far rows first.
    function drawPiece(ev, c, done) {
        var img = new Image();
        img.onload = function () {
            // the picture as it came, pixel for pixel
            var probe = document.createElement("canvas");
            probe.width = img.naturalWidth || img.width;
            probe.height = img.naturalHeight || img.height;
            var pctx = probe.getContext("2d");
            pctx.drawImage(img, 0, 0);
            var field;
            try {
                // a column for every screen pixel of the drawing, near enough
                field = pieceHeights(
                    pctx.getImageData(0, 0, probe.width, probe.height).data,
                    probe.width,
                    probe.height,
                    ev,
                    400,
                );
            } catch (e) {
                field = null;
            }
            if (!field) {
                return done(false);
            }
            var N = field.N;
            var M = field.M;
            var solid = field.solid;
            var height = field.height;
            var thickness = (ev.stock && ev.stock.t) || 0.5;

            var ctx = c.ctx;
            var W = c.w;
            var H = c.h;
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, W, H);
            var tilt = 0.52; // how far the far edge is squashed
            var size = Math.min((W - 30) / N, (H - 40) / (M * tilt + N * 0.12));
            // true thickness, but never so thin that it reads as paper
            var pieceWidth = (ev.stock && ev.stock.w) || 1;
            var tall = Math.max((thickness / pieceWidth) * N * size, N * size * 0.035);
            var x0 = (W - N * size) / 2;
            var y0 = (H - (M * size * tilt + tall)) / 2 + tall;
            var cell = Math.ceil(size) + 0.6;

            // a soft shadow on the table
            ctx.fillStyle = "rgba(0,0,0,0.07)";
            for (var row = 0; row < M; row++) {
                for (var col = 0; col < N; col++) {
                    if (solid[row * N + col]) {
                        ctx.fillRect(x0 + col * size + 5, y0 + row * size * tilt + 4, cell, cell * tilt + 0.6);
                    }
                }
            }
            var idx;
            var h;
            for (row = 0; row < M; row++) {
                var yBase = y0 + row * size * tilt;
                for (col = 0; col < N; col++) {
                    idx = row * N + col;
                    if (!solid[idx]) {
                        continue;
                    }
                    h = height[idx];
                    var yTop = yBase - h * tall;
                    // the wall facing us shows wherever the next row toward us is lower
                    var front = row + 1 < M && solid[idx + N] ? height[idx + N] : 0;
                    if (front < h - 0.01) {
                        ctx.fillStyle = front > 0 ? "#b58f5c" : "#a9814f";
                        ctx.fillRect(x0 + col * size, yTop, cell, (h - front) * tall + size * tilt + 0.6);
                    }
                    // the surface: lit from the upper left, darker the deeper it sits
                    var left = col > 0 && solid[idx - 1] ? height[idx - 1] : h;
                    var back = row > 0 && solid[idx - N] ? height[idx - N] : h;
                    var slope = (h - left + (h - back)) * 6;
                    var light = Math.max(-0.22, Math.min(0.16, slope)) - (1 - h) * 0.28;
                    var base = [226, 196, 150];
                    ctx.fillStyle =
                        "rgb(" +
                        Math.round(base[0] * (1 + light)) +
                        "," +
                        Math.round(base[1] * (1 + light)) +
                        "," +
                        Math.round(base[2] * (1 + light)) +
                        ")";
                    ctx.fillRect(x0 + col * size, yTop, cell, cell * tilt + 0.6);
                }
            }
            done(true);
        };
        img.onerror = function () {
            done(false);
        };
        img.src = ev.picture;
    }

    // ---- the card ------------------------------------------------------------

    function build(ev, handlers) {
        var card = el("div", "design");
        var title = ev.name || "Design";
        if (ev.sheets) {
            title += " - sheet " + ev.sheet + " of " + ev.sheets;
        }
        var head = el("div", "design-head");
        head.appendChild(el("span", "design-name", title));
        head.appendChild(el("span", "design-badge", "Verified" + (ev.revision ? " - revision " + ev.revision : "")));
        card.appendChild(head);

        var views = el("div", "design-views");
        var hasPicture = typeof ev.picture === "string" && /^data:image\/(png|jpeg|webp|gif);base64,/.test(ev.picture);
        if (hasPicture) {
            var pieceBox = el("figure", "design-view");
            var pc = canvas(400, 300);
            pieceBox.appendChild(pc.node);
            var caption = el("figcaption", "", "The piece");
            pieceBox.appendChild(caption);
            views.appendChild(pieceBox);
            drawPiece(ev, pc, function (ok) {
                if (!ok) {
                    // fall back to the service's own picture, as it came
                    var img = document.createElement("img");
                    img.src = ev.picture;
                    img.alt = "The piece";
                    pieceBox.replaceChild(img, pc.node);
                }
            });
        }
        var layoutBox = el("figure", "design-view");
        layoutBox.appendChild(drawLayout(ev));
        layoutBox.appendChild(el("figcaption", "", "The cuts, from above"));
        views.appendChild(layoutBox);
        card.appendChild(views);

        // which line is which kind of cut (not every pocket by name)
        var legend = el("div", "design-legend");
        var u = ev.units === "mm" ? " mm" : '"';
        kindsOfCut(ev).forEach(function (kind) {
            var item = el("span", "design-op");
            var swatch = el("i");
            swatch.style.background = kind.colour;
            item.appendChild(swatch);
            item.appendChild(document.createTextNode(kind.label));
            legend.appendChild(item);
        });
        card.appendChild(legend);

        var facts = [];
        if (ev.stock) {
            facts.push("Stock " + num(ev.stock.w) + " x " + num(ev.stock.h) + " x " + num(ev.stock.t) + u.trim());
        }
        if (ev.minutes) {
            facts.push("about " + ev.minutes + " min");
        }
        if ((ev.tools || []).length > 1) {
            facts.push(ev.tools.length + " bits (a bit change)");
        } else if ((ev.tools || []).length === 1 && ev.tools[0].name) {
            facts.push(ev.tools[0].name);
        }
        if (ev.not_drawn) {
            facts.push(ev.not_drawn + " curved moves not drawn");
        }
        if (facts.length) {
            card.appendChild(el("div", "design-facts", facts.join("  -  ")));
        }

        // the design's own controls: change a value, get the piece again
        var message = el("div", "design-message");
        if (ev.controls && ev.controls.length && handlers.update) {
            card.appendChild(buildControls(ev, handlers, message));
        }

        var buttons = el("div", "design-buttons");
        var addButton = function (text, className, onClick) {
            var b = el("button", className, text);
            b.type = "button";
            b.addEventListener("click", function () {
                onClick(b);
            });
            buttons.appendChild(b);
            return b;
        };
        if (handlers.approve) {
            addButton("Looks good - queue it", "", function () {
                handlers.approve(ev, card);
            });
        }
        if (handlers.queue) {
            addButton("Add to the job queue", "", function (b) {
                b.disabled = true;
                message.textContent = "";
                handlers.queue(ev, function (err, text) {
                    b.disabled = false;
                    message.className = "design-message" + (err ? " bad" : " good");
                    message.textContent = err ? err.message : text || "In the job queue.";
                });
            });
        }
        if (handlers.change) {
            addButton(handlers.changeLabel || "Change something", "quiet", function () {
                handlers.change(ev, card);
            });
        }
        if (handlers.drop) {
            addButton("Drop it", "quiet", function () {
                handlers.drop(ev, card);
            });
        }
        if (handlers.install && ev.service === "loom" && ev.design) {
            var installButton = addButton(
                ev.installed ? "Update the installed app" : "Install as an app",
                "quiet",
                function (b) {
                    b.disabled = true;
                    message.className = "design-message";
                    message.textContent = "Installing...";
                    handlers.install(ev, function (err) {
                        b.disabled = false;
                        message.className = "design-message" + (err ? " bad" : " good");
                        message.textContent = err
                            ? err.message
                            : "Installed. It is on the dashboard's home screen as \u201c" +
                              (ev.name || "Loom design") +
                              "\u201d.";
                        if (!err) {
                            b.textContent = "Update the installed app";
                        }
                    });
                },
            );
            installButton.title = "Puts this design on the dashboard as an app of its own, with these controls";
        }
        var more = ev.app || ev.page;
        if (more) {
            var link = el("a", "design-more", ev.app ? "Open in Loom (3D view)" : "Open its page");
            link.href = more;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            if (handlers.open) {
                link.addEventListener("click", function (e) {
                    if (handlers.open(more)) {
                        e.preventDefault();
                    }
                });
            }
            buttons.appendChild(link);
        }
        card.appendChild(buttons);
        card.appendChild(message);
        card.appendChild(el("div", "design-outcome"));
        return card;
    }

    // One row per control: a slider and a box for a number, a list for a
    // choice, a box for text. Nothing is rebuilt until Update is pressed, so
    // dragging a slider does not start a build for every step.
    function buildControls(ev, handlers, message) {
        var panel = el("div", "design-controls");
        var values = {};
        var update = el("button", "", "Update");
        update.type = "button";
        update.disabled = true;
        var changed = function () {
            var any = ev.controls.some(function (c) {
                return values[c.id] !== undefined && String(values[c.id]) !== String(c.value);
            });
            update.disabled = !any;
        };
        ev.controls.forEach(function (c) {
            var row = el("label", "design-control");
            row.appendChild(el("span", "design-control-label", c.label));
            var set = function (v) {
                values[c.id] = v;
                changed();
            };
            if (c.type === "number") {
                var box = document.createElement("input");
                box.type = "number";
                box.className = "compact";
                box.value = c.value;
                ["min", "max", "step"].forEach(function (k) {
                    if (c[k] !== undefined) {
                        box[k] = c[k];
                    }
                });
                if (c.min !== undefined && c.max !== undefined) {
                    var slider = document.createElement("input");
                    slider.type = "range";
                    slider.min = c.min;
                    slider.max = c.max;
                    slider.step = c.step !== undefined ? c.step : "any";
                    slider.value = c.value;
                    slider.addEventListener("input", function () {
                        box.value = slider.value;
                        set(parseFloat(slider.value));
                    });
                    box.addEventListener("input", function () {
                        slider.value = box.value;
                    });
                    row.appendChild(slider);
                }
                box.addEventListener("input", function () {
                    var v = parseFloat(box.value);
                    if (isFinite(v)) {
                        set(v);
                    }
                });
                row.appendChild(box);
            } else if (c.type === "choice") {
                var select = document.createElement("select");
                select.className = "compact";
                (c.options || []).forEach(function (o) {
                    var option = document.createElement("option");
                    option.value = o.value;
                    option.textContent = o.label;
                    select.appendChild(option);
                });
                select.value = c.value;
                select.addEventListener("change", function () {
                    set(select.value);
                });
                row.appendChild(select);
            } else {
                var text = document.createElement("input");
                text.type = "text";
                text.className = "compact";
                text.value = c.value;
                text.addEventListener("input", function () {
                    set(text.value);
                });
                row.appendChild(text);
            }
            panel.appendChild(row);
        });
        var foot = el("div", "design-controls-foot");
        foot.appendChild(update);
        panel.appendChild(foot);
        update.addEventListener("click", function () {
            var send = {};
            ev.controls.forEach(function (c) {
                if (values[c.id] !== undefined && String(values[c.id]) !== String(c.value)) {
                    send[c.id] = values[c.id];
                }
            });
            update.disabled = true;
            update.textContent = "Rebuilding...";
            panel.classList.add("busy");
            message.className = "design-message";
            message.textContent = "";
            handlers.update(ev, send, function (err) {
                // on success a new card takes this one's place
                panel.classList.remove("busy");
                update.textContent = "Update";
                if (err) {
                    update.disabled = false;
                    message.className = "design-message bad";
                    message.textContent = err.message;
                }
            });
        });
        return panel;
    }

    root.DesignCard = { build: build, _pieceHeights: pieceHeights, _kindsOfCut: kindsOfCut, _bitWidth: bitWidth };
})(typeof window !== "undefined" ? window : this);
