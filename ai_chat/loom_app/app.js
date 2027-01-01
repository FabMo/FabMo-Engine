/*
 * An installed Loom app: one Loom design, put on the dashboard from the
 * Assistant. It shows the design's card - the piece, the cuts, its controls -
 * and adds the program to the job queue.
 *
 * The design lives with Loom (labs.shopbottools.com); design.json only names
 * it. So the app needs the internet, and a change made to the design later
 * (in the Assistant) shows up here the next time it opens.
 *
 * This file is the same in every Loom app; the engine's copy is
 * ai_chat/loom_app/app.js.
 */
(function () {
    "use strict";

    var status = document.getElementById("status");
    var holder = document.getElementById("card");
    var fabmo = null;
    try {
        fabmo = new window.FabMoDashboard();
    } catch (e) {
        // opened outside the dashboard: it can show, but not queue
    }
    var app = null;

    function say(text, bad, retry) {
        status.className = "loom-status" + (bad ? " bad" : "");
        status.textContent = text || "";
        status.hidden = !text;
        if (retry) {
            var b = document.createElement("button");
            b.type = "button";
            b.className = "quiet";
            b.textContent = "Try again";
            b.addEventListener("click", retry);
            status.appendChild(b);
        }
    }

    function post(route, body) {
        return fetch(route, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        })
            .then(function (r) {
                return r.json();
            })
            .then(function (j) {
                if (j.status !== "success") {
                    throw new Error(j.message || "The machine refused that.");
                }
                return j.data;
            });
    }

    function openOutside(url) {
        var from = window;
        try {
            if (window.top && window.top !== window && window.top.location.host === window.location.host) {
                from = window.top;
            }
        } catch (e) {
            // not ours to use
        }
        try {
            return !!from.open(url, "_blank");
        } catch (e) {
            return false;
        }
    }

    function show(card) {
        holder.innerHTML = "";
        var handlers = {
            // a control changed: the piece again, in this card's place
            update: function (ev, values, done) {
                build(values, done);
            },
            queue: function (ev, done) {
                if (!fabmo) {
                    return done(new Error("Open this app from the FabMo dashboard to add it to the queue."));
                }
                post("/loomapp/program", { design: app.design, program: ev.program })
                    .then(function (program) {
                        fabmo.submitJob(
                            {
                                file: program.text,
                                filename: program.filename,
                                name: ev.name || app.name,
                                description: "From the app “" + app.name + "” (FabMo Loom)",
                            },
                            { stayHere: true },
                            function (err) {
                                done(err ? new Error(String(err.message || err)) : null, "In the job queue. Nothing has run.");
                            }
                        );
                    })
                    .catch(done);
            },
            open: openOutside,
        };
        if (fabmo) {
            handlers.changeLabel = "Change this app with the assistant";
            handlers.change = function () {
                fabmo.launchApp("ai-chat", { design: app.design, name: app.name });
            };
        }
        holder.appendChild(window.DesignCard.build(card, handlers));
    }

    function build(values, done) {
        return post("/loomapp/build", { design: app.design, values: values || {} })
            .then(function (data) {
                say("");
                show(data.card);
                if (done) {
                    done();
                }
            })
            .catch(function (err) {
                if (done) {
                    done(err);
                } else {
                    say(err.message, true, open);
                }
            });
    }

    function open() {
        say("Getting the piece from Loom...");
        build({});
    }

    fetch("design.json")
        .then(function (r) {
            return r.json();
        })
        .then(function (d) {
            app = d;
            document.title = d.name || "Loom app";
            open();
        })
        .catch(function () {
            say("This app's design file is missing. Install it again from the Assistant.", true);
        });
})();
