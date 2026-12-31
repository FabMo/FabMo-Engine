/*
 * The AI chat app. It draws what the engine's /ai routes say (ai_chat.js) and
 * sends back what the person types and which buttons they press. Everything
 * the assistant says arrives over one event stream; nothing is polled.
 */
(function () {
    "use strict";

    var $ = function (id) {
        return document.getElementById(id);
    };
    var scroll = $("scroll");
    var messages = $("messages");
    var input = $("input");
    var sendButton = $("send");
    var stopButton = $("stop");
    var modeSelect = $("mode");

    var lastSeq = 0;
    var busy = false;
    var mode = "guided";
    var usable = false;
    var live = null; // the bubble being typed into
    var liveText = "";
    var steps = {}; // tool call id -> its line in the conversation
    var asks = {}; // question id -> its card
    var source = null;
    var pendingMode = null;

    // ---- talking to the engine ------------------------------------------

    function post(route, body) {
        return fetch(route, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body || {}),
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

    function showError(text) {
        var box = $("error");
        box.textContent = text || "";
        box.hidden = !text;
    }

    // ---- drawing ----------------------------------------------------------

    function nearBottom() {
        return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
    }

    function add(node) {
        var stick = nearBottom();
        messages.appendChild(node);
        $("welcome").hidden = true;
        if (stick) {
            scroll.scrollTop = scroll.scrollHeight;
        }
        return node;
    }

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

    function bubble(who) {
        var row = el("div", "msg " + who);
        var b = el("div", "bubble");
        row.appendChild(b);
        add(row);
        return b;
    }

    function endLive() {
        live = null;
        liveText = "";
    }

    function setWorking(text) {
        $("working").hidden = !busy;
        $("working-text").textContent = text || "";
        if (busy && nearBottom()) {
            scroll.scrollTop = scroll.scrollHeight;
        }
    }

    function setBusy(now) {
        busy = now;
        if (!busy) {
            openQuestion = null;
        }
        refreshComposer();
        refreshDesigns();
        stopButton.hidden = !busy;
        modeSelect.disabled = busy || !usable;
        $("dot").className = "dot " + (!usable ? "off" : busy ? "busy" : "ready");
        setWorking(busy ? "" : "");
    }

    function divider(text, bad) {
        add(el("div", "divider" + (bad ? " bad" : ""), text));
    }

    // A verified design to approve, change or drop. Only the newest card of a
    // design can be acted on; an older revision's buttons are retired when a
    // newer one arrives, and all of them wait while the assistant is working.
    var designCards = []; // { ev, card, settled }

    function sameDesign(a, b) {
        return a.design ? a.design === b.design && (a.sheet || 0) === (b.sheet || 0) : a.program === b.program;
    }

    function settleDesign(entry, text) {
        entry.settled = true;
        entry.card.classList.add("done");
        entry.card.querySelector(".design-outcome").textContent = text;
    }

    function refreshDesigns() {
        designCards.forEach(function (entry) {
            entry.card.querySelectorAll(".design-buttons button").forEach(function (b) {
                b.disabled = busy || entry.settled;
            });
        });
    }

    function drawDesign(ev) {
        designCards.forEach(function (entry) {
            if (!entry.settled && sameDesign(entry.ev, ev)) {
                settleDesign(entry, "Replaced by the newer version below.");
            }
        });
        var label = "\u201c" + (ev.name || "the design") + "\u201d" + (ev.revision ? ", revision " + ev.revision : "");
        if (ev.sheets) {
            label += ", sheet " + ev.sheet;
        }
        var entry = { ev: ev, card: null, settled: false };
        entry.card = window.DesignCard.build(ev, {
            approve: function () {
                settleDesign(entry, "You approved it.");
                send("Approved: queue " + label + "." + (ev.program ? " Its program: " + ev.program : ""));
            },
            change: function () {
                input.placeholder = "What should change?";
                input.focus();
            },
            drop: function () {
                settleDesign(entry, "You dropped it.");
                send("Drop " + label + ". Do not queue it.");
            },
            // A control changed: the engine asks Loom for the piece again and
            // the new card arrives on the event stream, retiring this one.
            update: function (card, values, done) {
                post("/ai/design/build", { design: card.design, values: values })
                    .then(function () {
                        done();
                    })
                    .catch(done);
            },
            install: function (card, done) {
                post("/ai/apps/install", { design: card.design, name: card.name, picture: card.picture })
                    .then(function () {
                        done();
                    })
                    .catch(done);
            },
            open: openOutside,
        });
        designCards.push(entry);
        add(entry.card);
        refreshDesigns();
        scroll.scrollTop = scroll.scrollHeight;
    }

    // A question from the assistant with its obvious answers as buttons.
    // One question with one answer goes on the press; anything more gets a
    // Send button. Typing in the box below answers it in the person's words.
    var openQuestion = null; // { id, questions } while one is waiting

    function drawQuestion(ev) {
        var card = el("div", "ask question");
        var picked = {};
        var simple = ev.questions.length === 1 && !ev.questions[0].multi;
        var submit = function () {
            var answers = {};
            ev.questions.forEach(function (q) {
                if (picked[q.question] && picked[q.question].length) {
                    answers[q.question] = picked[q.question];
                }
            });
            if (!Object.keys(answers).length) {
                return;
            }
            card.querySelectorAll("button").forEach(function (x) {
                x.disabled = true;
            });
            post("/ai/answer", { id: ev.id, answers: answers }).catch(function (e) {
                showError(e.message);
                card.querySelectorAll("button").forEach(function (x) {
                    x.disabled = false;
                });
            });
        };
        ev.questions.forEach(function (q) {
            card.appendChild(el("div", "ask-title", q.question));
            var row = el("div", "ask-buttons choices");
            q.options.forEach(function (o) {
                var b = el("button", "choice", o.label);
                b.type = "button";
                if (o.description) {
                    b.title = o.description;
                }
                b.addEventListener("click", function () {
                    if (simple) {
                        picked[q.question] = [o.label];
                        submit();
                        return;
                    }
                    var list = picked[q.question] || [];
                    var at = list.indexOf(o.label);
                    if (!q.multi) {
                        list = at === -1 ? [o.label] : [];
                        row.querySelectorAll("button").forEach(function (x) {
                            x.classList.remove("on");
                        });
                    } else if (at === -1) {
                        list.push(o.label);
                    } else {
                        list.splice(at, 1);
                    }
                    picked[q.question] = list;
                    b.classList.toggle("on", list.indexOf(o.label) !== -1);
                });
                row.appendChild(b);
            });
            card.appendChild(row);
        });
        if (!simple) {
            var sendRow = el("div", "ask-buttons");
            var go = el("button", "", "Send");
            go.type = "button";
            go.addEventListener("click", submit);
            sendRow.appendChild(go);
            card.appendChild(sendRow);
        }
        card.appendChild(el("div", "ask-outcome"));
        asks[ev.id] = card;
        openQuestion = { id: ev.id, questions: ev.questions };
        add(card);
        setWorking("waiting for your answer");
        refreshComposer();
        scroll.scrollTop = scroll.scrollHeight;
    }

    function closeQuestion(card, ev) {
        card.className += " done";
        var said = Object.keys(ev.answers || {}).map(function (k) {
            return ev.answers[k];
        });
        card.querySelector(".ask-outcome").textContent = "You said: " + said.join("; ");
        if (openQuestion && openQuestion.id === ev.id) {
            openQuestion = null;
        }
        refreshComposer();
    }

    // While a question is waiting the box below answers it, so Send is there
    // even though the assistant is mid-turn.
    function refreshComposer() {
        sendButton.hidden = busy && !openQuestion;
        input.placeholder = openQuestion ? "Or type your own answer" : "Tell the assistant what you want";
    }

    var MODE_SAID = {
        guided: "The assistant may use the machine, and asks first.",
        full: "Full control is on: the assistant may run commands and change files, and asks first.",
        full_noask: "Full control without asking is on.",
    };

    function draw(ev) {
        switch (ev.t) {
            case "state":
                mode = ev.mode || mode;
                modeSelect.value = mode;
                setBusy(!!ev.busy);
                return;

            case "user":
                endLive();
                bubble("user").textContent = ev.text;
                scroll.scrollTop = scroll.scrollHeight;
                return;

            case "thinking":
                setWorking("thinking");
                return;

            case "delta": {
                if (!live) {
                    live = bubble("ai");
                }
                liveText += ev.text;
                var stick = nearBottom();
                live.innerHTML = window.renderMarkdown(liveText);
                if (stick) {
                    scroll.scrollTop = scroll.scrollHeight;
                }
                setWorking("");
                return;
            }

            case "text": {
                var target = live || bubble("ai");
                target.innerHTML = window.renderMarkdown(ev.text);
                endLive();
                return;
            }

            case "tool": {
                endLive();
                var step = el("details", "step running" + (ev.moves ? " moves" : ""));
                var summary = el("summary");
                summary.appendChild(el("span", "mark"));
                summary.appendChild(el("span", "step-title", ev.title));
                step.appendChild(summary);
                if (ev.detail) {
                    step.appendChild(el("pre", "", ev.detail));
                }
                steps[ev.id] = step;
                add(step);
                setWorking(ev.title);
                return;
            }

            case "tool_result": {
                var s = steps[ev.id];
                if (s) {
                    s.className = s.className.replace("running", ev.ok ? "ok" : "failed");
                    if (ev.text) {
                        s.appendChild(el("pre", "", ev.text));
                    }
                    // A picture a tool sent back (Loom's picture of the cut)
                    // is shown in the open, under its step.
                    (ev.pictures || []).forEach(function (src) {
                        if (/^data:image\/(png|jpeg|webp|gif);base64,/.test(src)) {
                            var img = document.createElement("img");
                            img.className = "step-picture";
                            img.alt = "Picture from " + (s.querySelector(".step-title") || {}).textContent;
                            img.src = src;
                            var stick = nearBottom();
                            s.parentNode.insertBefore(img, s.nextSibling);
                            if (stick) {
                                img.onload = function () {
                                    scroll.scrollTop = scroll.scrollHeight;
                                };
                            }
                        }
                    });
                }
                setWorking("");
                return;
            }

            case "ask": {
                endLive();
                var card = el("div", "ask" + (ev.moves ? " moves" : ""));
                card.appendChild(
                    el("div", "ask-kicker", ev.moves ? "The machine will move - OK?" : "The assistant wants to")
                );
                card.appendChild(el("div", "ask-title", ev.title));
                if (ev.detail) {
                    card.appendChild(el("pre", "", ev.detail));
                }
                var buttons = el("div", "ask-buttons");
                var choices = [
                    ["allow", ev.moves ? "Yes, go ahead" : ev.once ? "Yes, send it" : "Allow", ""],
                    ["always", "Always allow this", "quiet"],
                    ["deny", "No", "quiet"],
                ];
                if (ev.once) {
                    choices.splice(1, 1); // asked every time: there is no "always"
                }
                choices.forEach(function (b) {
                    var button = el("button", b[2], b[1]);
                    button.type = "button";
                    button.addEventListener("click", function () {
                        buttons.querySelectorAll("button").forEach(function (x) {
                            x.disabled = true;
                        });
                        post("/ai/answer", { id: ev.id, decision: b[0] }).catch(function (e) {
                            showError(e.message);
                        });
                    });
                    buttons.appendChild(button);
                });
                card.appendChild(buttons);
                card.appendChild(el("div", "ask-outcome"));
                asks[ev.id] = card;
                add(card);
                setWorking("waiting for your answer");
                scroll.scrollTop = scroll.scrollHeight;
                return;
            }

            case "question":
                endLive();
                drawQuestion(ev);
                return;

            case "design":
                endLive();
                drawDesign(ev);
                return;

            case "notice": {
                endLive();
                var note = el("div", "ask notice");
                note.appendChild(el("div", "ask-kicker", "From the machine"));
                note.appendChild(el("div", "ask-title", ev.title));
                if (ev.detail) {
                    note.appendChild(el("div", "notice-detail", ev.detail));
                }
                if (ev.question) {
                    note.appendChild(el("div", "notice-question", ev.question));
                }
                var noteButtons = el("div", "ask-buttons");
                (ev.buttons || []).forEach(function (b, i) {
                    var nb = el("button", i === 0 ? "" : "quiet", b.label);
                    nb.type = "button";
                    nb.addEventListener("click", function () {
                        post("/ai/notice", { id: ev.id, choice: b.choice }).catch(function (e) {
                            showError(e.message);
                        });
                    });
                    noteButtons.appendChild(nb);
                });
                note.appendChild(noteButtons);
                note.appendChild(el("div", "ask-outcome"));
                asks[ev.id] = note;
                add(note);
                scroll.scrollTop = scroll.scrollHeight;
                return;
            }

            case "notice_done": {
                var n = asks[ev.id];
                if (n) {
                    n.className += " done";
                    n.querySelector(".ask-outcome").textContent = {
                        look: "You asked the assistant to look into it.",
                        dismiss: "Not now.",
                        expired: "",
                    }[ev.choice];
                }
                return;
            }

            case "answered": {
                var c = asks[ev.id];
                if (c && ev.decision === "picked") {
                    closeQuestion(c, ev);
                } else if (c) {
                    c.className += " done";
                    if (openQuestion && openQuestion.id === ev.id) {
                        openQuestion = null; // stopped, or it ran out
                        refreshComposer();
                    }
                    c.querySelector(".ask-outcome").textContent = {
                        allow: "You said yes.",
                        always: "You said yes, always for this chat.",
                        deny: "You said no.",
                        expired: "Not answered.",
                    }[ev.decision];
                }
                setWorking("");
                return;
            }

            case "turn_end":
                endLive();
                if (ev.interrupted) {
                    divider("You stopped the assistant.");
                } else if (!ev.ok) {
                    divider(ev.error || "The assistant stopped.", true);
                }
                return;

            case "mode":
                divider(MODE_SAID[ev.mode] || "");
                return;

            case "install":
                if (installProgress) {
                    installProgress(ev);
                }
                return;

            case "cleared":
                designCards = [];
                openQuestion = null;
                refreshComposer();
                messages.innerHTML = "";
                steps = {};
                asks = {};
                endLive();
                $("welcome").hidden = !usable;
                return;
        }
    }

    // ---- the event stream -----------------------------------------------

    function listen() {
        if (source) {
            source.close();
        }
        source = new EventSource("/ai/events?after=" + lastSeq);
        source.onmessage = function (message) {
            var ev;
            try {
                ev = JSON.parse(message.data);
            } catch (e) {
                return;
            }
            if (ev.seq) {
                if (ev.seq <= lastSeq) {
                    return;
                }
                lastSeq = ev.seq;
            }
            if (ev.t === "caught_up") {
                $("welcome").hidden = !usable || messages.children.length > 0;
                scroll.scrollTop = scroll.scrollHeight;
                return;
            }
            draw(ev);
        };
        source.onerror = function () {
            // The engine restarted, or the network blinked. Pick up where we were.
            source.close();
            source = null;
            endLive();
            setTimeout(start, 2500);
        };
    }

    // ---- setup: is there an assistant to talk to? -------------------------

    function showSetup(html) {
        var box = $("setup");
        box.innerHTML = html;
        box.hidden = !html;
    }

    // Signing in without the terminal: the engine starts the program's own
    // sign-in and gives us the address of its page; the person signs in
    // there, in their own browser tab, and pastes back the code it shows.
    // Installing the program, for a machine that has this app and nothing
    // else: one button, and the installer's own progress under it.
    var installProgress = null;

    function showInstall(alreadyRunning) {
        showSetup(
            "<h2>Set up your assistant</h2>" +
                "<p>This is a chat window for <b>Claude Code</b>, an AI program from Anthropic that runs on this machine and that you sign in to with your own Claude account. It is not part of FabMo, so it has to be installed first.</p>" +
                '<div class="signin">' +
                '<button type="button" id="install-start">Install Claude Code</button>' +
                '<p class="signin-small">Downloads Anthropic\'s installer from claude.ai and runs it on this machine. The machine must be on the internet; allow a few minutes.</p>' +
                '<p class="install-line" id="install-line"></p>' +
                '<p class="signin-message" id="install-message"></p>' +
                "</div>"
        );
        var button = $("install-start");
        var line = $("install-line");
        var message = $("install-message");
        var running = function (text) {
            button.disabled = true;
            button.textContent = "Installing...";
            line.textContent = text || "";
            message.textContent = "";
        };
        installProgress = function (ev) {
            if (ev.state === "running") {
                running(ev.line);
            } else if (ev.state === "done") {
                installProgress = null;
                start(); // installed: on to signing in
            } else {
                button.disabled = false;
                button.textContent = "Try again";
                line.textContent = "";
                message.textContent = "The install did not finish: " + (ev.message || "no reason given") + "";
            }
        };
        if (alreadyRunning) {
            running("Still installing...");
        }
        button.addEventListener("click", function () {
            running("Starting the installer...");
            post("/ai/install").catch(function (e) {
                installProgress({ state: "failed", message: e.message });
            });
        });
    }

    // Open a page outside FabMo in a new browser tab. An app runs in a
    // restricted frame, and a tab opened from it inherits the restrictions
    // (no forms - no sign-in). The dashboard's own window has none, so the
    // tab is opened from there when we are inside the dashboard.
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

    function showSignIn() {
        showSetup(
            "<h2>Sign in to your assistant</h2>" +
                "<p>Claude Code is installed on this machine, but nobody is signed in. You sign in with your own Claude account; FabMo does not see your password.</p>" +
                '<div class="signin">' +
                '<button type="button" id="signin-start">Sign in</button>' +
                '<div id="signin-steps" hidden>' +
                '<p><b>1.</b> <a id="signin-link" target="_blank" rel="noopener noreferrer">Open the Claude sign-in page</a> and sign in there.</p>' +
                '<p class="signin-small">If no tab opens, copy this address into a new one: <input id="signin-address" class="compact" type="text" readonly></p>' +
                "<p><b>2.</b> It will show you a code. Paste it here:</p>" +
                '<div class="signin-row"><input id="signin-code" class="compact" type="text" autocomplete="off" spellcheck="false" placeholder="Code from the sign-in page">' +
                '<button type="button" id="signin-finish">Finish</button>' +
                '<button type="button" id="signin-cancel" class="quiet">Cancel</button></div>' +
                "</div>" +
                '<p class="signin-message" id="signin-message"></p>' +
                "</div>"
        );
        var message = $("signin-message");
        var startButton = $("signin-start");
        var steps = $("signin-steps");
        var say = function (text) {
            message.textContent = text || "";
        };
        startButton.addEventListener("click", function () {
            say("Getting the sign-in page ready...");
            startButton.disabled = true;
            post("/ai/login")
                .then(function (data) {
                    var link = $("signin-link");
                    link.href = data.url;
                    link.onclick = function (e) {
                        if (openOutside(data.url)) {
                            e.preventDefault();
                        }
                    };
                    $("signin-address").value = data.url;
                    startButton.hidden = true;
                    steps.hidden = false;
                    say(openOutside(data.url) ? "" : "Your browser did not open a new tab. Use the link above.");
                    $("signin-code").focus();
                })
                .catch(function (e) {
                    startButton.disabled = false;
                    say(e.message);
                });
        });
        $("signin-address").addEventListener("focus", function () {
            this.select();
        });
        var finish = function () {
            var code = $("signin-code").value.trim();
            if (!code) {
                return;
            }
            $("signin-finish").disabled = true;
            say("Finishing the sign-in...");
            post("/ai/login/code", { code: code })
                .then(function () {
                    start(); // signed in: the chat opens
                })
                .catch(function (e) {
                    // A code works once; a failed one needs a new sign-in.
                    say(e.message);
                    steps.hidden = true;
                    $("signin-code").value = "";
                    $("signin-finish").disabled = false;
                    startButton.hidden = false;
                    startButton.disabled = false;
                });
        };
        $("signin-finish").addEventListener("click", finish);
        $("signin-code").addEventListener("keydown", function (e) {
            if (e.key === "Enter") {
                finish();
            }
        });
        $("signin-cancel").addEventListener("click", function () {
            post("/ai/login/cancel").catch(function () {});
            steps.hidden = true;
            startButton.hidden = false;
            startButton.disabled = false;
            say("");
        });
    }

    function start() {
        fetch("/ai/status", { credentials: "same-origin" })
            .then(function (r) {
                return r.json();
            })
            .then(function (j) {
                if (j.status !== "success") {
                    usable = false;
                    showSetup("<h2>The assistant is not available here</h2><p></p>");
                    $("setup").querySelector("p").textContent = j.message || "";
                    setBusy(false);
                    input.disabled = true;
                    sendButton.disabled = true;
                    return;
                }
                var s = j.data;
                mode = s.mode;
                modeSelect.value = mode;
                if (!s.installed) {
                    usable = false;
                    if (!$("install-start")) {
                        showInstall(!!s.installing);
                    }
                } else if (!s.signed_in) {
                    usable = false;
                    if (!$("signin-start")) {
                        showSignIn(); // not redrawn over a sign-in under way
                    }
                } else {
                    usable = true;
                    showSetup("");
                }
                input.disabled = !usable;
                sendButton.disabled = !usable;
                setBusy(!!s.busy);
                listen(); // also while setting up: the install reports through it
                if (usable) {
                    input.focus();
                }
            })
            .catch(function () {
                usable = false;
                setBusy(false);
                setTimeout(start, 3000); // the engine is restarting
            });
    }

    // ---- what the person does --------------------------------------------

    function send(text) {
        text = (text === undefined ? input.value : text).trim();
        if (!text || !usable) {
            return;
        }
        if (openQuestion) {
            // typed instead of pressing a button: their words are the answer
            var answers = {};
            openQuestion.questions.forEach(function (q) {
                answers[q.question] = text;
            });
            showError("");
            input.value = "";
            grow();
            post("/ai/answer", { id: openQuestion.id, answers: answers }).catch(function (e) {
                showError(e.message);
            });
            return;
        }
        if (busy) {
            return;
        }
        showError("");
        input.value = "";
        grow();
        post("/ai/say", { text: text }).catch(function (e) {
            showError(e.message);
            if (!input.value) {
                input.value = text;
                grow();
            }
        });
    }

    function grow() {
        input.style.height = "auto";
        input.style.height = Math.min(input.scrollHeight + 2, 160) + "px";
    }

    // Links in the conversation (a design page, a download) open in a real
    // browser tab, from the dashboard's window - see openOutside.
    messages.addEventListener("click", function (e) {
        var link = e.target && e.target.closest ? e.target.closest("a[href]") : null;
        if (link && /^https?:/i.test(link.getAttribute("href")) && openOutside(link.href)) {
            e.preventDefault();
        }
    });

    sendButton.addEventListener("click", function () {
        send();
    });
    input.addEventListener("input", grow);
    input.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            send();
        }
    });
    stopButton.addEventListener("click", function () {
        post("/ai/interrupt").catch(function (e) {
            showError(e.message);
        });
    });
    document.querySelectorAll(".starter").forEach(function (b) {
        b.addEventListener("click", function () {
            send(b.textContent);
        });
    });

    function applyMode(next) {
        post("/ai/mode", { mode: next }).catch(function (e) {
            showError(e.message);
            modeSelect.value = mode;
        });
    }

    var FULL_TEXT = {
        full:
            "Full control gives the assistant what a terminal on this machine gives you: it can run any command and " +
            "change any file, including FabMo itself. It will still ask before each thing it does.",
        full_noask:
            "Full control without asking gives the assistant what a terminal on this machine gives you, and it will " +
            "not ask first - including before it moves the machine. Use it only while you are standing at the machine.",
    };

    modeSelect.addEventListener("change", function () {
        var next = modeSelect.value;
        if (next === "guided") {
            $("confirm-full").hidden = true;
            applyMode(next);
            return;
        }
        pendingMode = next;
        modeSelect.value = mode; // not until they say so
        $("confirm-full-text").textContent = FULL_TEXT[next];
        $("confirm-full").hidden = false;
    });
    $("confirm-full-yes").addEventListener("click", function () {
        $("confirm-full").hidden = true;
        if (pendingMode) {
            applyMode(pendingMode);
        }
        pendingMode = null;
    });
    $("confirm-full-no").addEventListener("click", function () {
        $("confirm-full").hidden = true;
        pendingMode = null;
    });

    $("new").addEventListener("click", function () {
        if (!messages.children.length) {
            return;
        }
        $("confirm-new").hidden = false;
    });
    $("confirm-new-yes").addEventListener("click", function () {
        $("confirm-new").hidden = true;
        post("/ai/new").catch(function (e) {
            showError(e.message);
        });
    });
    $("confirm-new-no").addEventListener("click", function () {
        $("confirm-new").hidden = true;
    });

    // Opened from an installed Loom app ("Change this app with the
    // assistant"): start the request for them, naming the design.
    try {
        if (window.FabMoDashboard) {
            new window.FabMoDashboard().getAppArgs(function (err, args) {
                if (!err && args && args.design && /^ld_[A-Za-z0-9_-]+$/.test(args.design)) {
                    input.value =
                        "Change the app \u201c" + String(args.name || "").slice(0, 60) + "\u201d (Loom design " + args.design + "): ";
                    grow();
                    input.focus();
                }
            });
        }
    } catch (e) {
        // not inside the dashboard
    }

    start();
})();
