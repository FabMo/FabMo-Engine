/*
 * The card the chat shows for a verified design: a rendering of the piece, an
 * overhead layout of the cuts on the stock, the facts, and the buttons to
 * approve it, change it or drop it.
 *
 * Both pictures are drawn here from what the engine sends (the "design"
 * event): the layout from the cut paths of the program that would run, the
 * rendering from the design service's own depth picture of the piece
 * (lighter = surface, darker = deeper, nothing = cut away).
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

    // ---- the cuts, from above ----------------------------------------------

    function drawLayout(ev) {
        var W = 400;
        var H = 300;
        var c = canvas(W, H);
        var ctx = c.ctx;
        var b = ev.bounds || { xmin: 0, xmax: 1, ymin: 0, ymax: 1 };
        // The stock when the program names it; otherwise the extent of the cuts.
        var area = ev.stock
            ? { x0: Math.min(0, b.xmin), y0: Math.min(0, b.ymin), x1: Math.max(ev.stock.w, b.xmax), y1: Math.max(ev.stock.h, b.ymax) }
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
        (ev.operations || []).forEach(function (op, i) {
            ctx.strokeStyle = COLOURS[i % COLOURS.length];
            ctx.lineWidth = 1.3;
            ctx.beginPath();
            op.paths.forEach(function (p) {
                for (var j = 0; j < p.length; j += 2) {
                    if (j === 0) {
                        ctx.moveTo(X(p[j]), Y(p[j + 1]));
                    } else {
                        ctx.lineTo(X(p[j]), Y(p[j + 1]));
                    }
                }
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
            var N = 280; // columns across
            var M = Math.max(1, Math.round((N * img.height) / img.width));
            var probe = document.createElement("canvas");
            probe.width = N;
            probe.height = M;
            var pctx = probe.getContext("2d");
            pctx.drawImage(img, 0, 0, N, M);
            var data;
            try {
                data = pctx.getImageData(0, 0, N, M).data;
            } catch (e) {
                return done(false);
            }

            // shade -> height. Nothing there: fully transparent or pure white.
            var solid = new Uint8Array(N * M);
            var gray = new Float32Array(N * M);
            var top = 0;
            var low = 255;
            for (var i = 0; i < N * M; i++) {
                var r = data[i * 4];
                var g = data[i * 4 + 1];
                var b = data[i * 4 + 2];
                var a = data[i * 4 + 3];
                var v = (r + g + b) / 3;
                if (a < 40 || v > 246) {
                    continue;
                }
                solid[i] = 1;
                gray[i] = v;
                if (v > top) {
                    top = v;
                }
                if (v < low) {
                    low = v;
                }
            }
            if (top === 0) {
                return done(false);
            }
            // The deepest shade is the deepest cut that does not go through.
            var thickness = (ev.stock && ev.stock.t) || 0.5;
            var deepest = 0;
            (ev.operations || []).forEach(function (op) {
                if (op.depth < thickness - 1e-3 && op.depth > deepest) {
                    deepest = op.depth;
                }
            });
            var recessShare = top - low > 4 ? (deepest > 0 ? deepest / thickness : 0.35) : 0;
            var height = new Float32Array(N * M);
            for (i = 0; i < N * M; i++) {
                if (solid[i]) {
                    height[i] = 1 - (top - low > 4 ? ((top - gray[i]) / (top - low)) * recessShare : 0);
                }
            }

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
            for (row = 0; row < M; row++) {
                var yBase = y0 + row * size * tilt;
                for (col = 0; col < N; col++) {
                    var idx = row * N + col;
                    if (!solid[idx]) {
                        continue;
                    }
                    var h = height[idx];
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

        // which line is which cut
        var legend = el("div", "design-legend");
        var u = ev.units === "mm" ? " mm" : '"';
        var toolName = {};
        (ev.tools || []).forEach(function (t) {
            toolName[t.number] = t.name;
        });
        (ev.operations || []).forEach(function (op, i) {
            var item = el("span", "design-op");
            var swatch = el("i");
            swatch.style.background = COLOURS[i % COLOURS.length];
            item.appendChild(swatch);
            var through = ev.stock && op.depth >= ev.stock.t - 1e-3;
            var text = op.name + ": " + (through ? "through" : num(op.depth) + u + " deep");
            if (toolName[op.tool]) {
                text += ", " + toolName[op.tool];
            }
            item.appendChild(document.createTextNode(text));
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
            var installButton = addButton(ev.installed ? "Update the installed app" : "Install as an app", "quiet", function (b) {
                b.disabled = true;
                message.className = "design-message";
                message.textContent = "Installing...";
                handlers.install(ev, function (err) {
                    b.disabled = false;
                    message.className = "design-message" + (err ? " bad" : " good");
                    message.textContent = err
                        ? err.message
                        : "Installed. It is on the dashboard's home screen as \u201c" + (ev.name || "Loom design") + "\u201d.";
                    if (!err) {
                        b.textContent = "Update the installed app";
                    }
                });
            });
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

    root.DesignCard = { build: build };
})(typeof window !== "undefined" ? window : this);
