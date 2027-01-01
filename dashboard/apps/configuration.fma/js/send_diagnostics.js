/*
 * send_diagnostics.js
 *
 * "Send Logs to ShopBot Support" in the Logging section of the General tab.
 *
 * Three tries, in order, so the customer never has to work out which applies:
 *   1. the tool uploads its diagnostic zip to the support inbox on labs
 *      (POST /log/bundle/send), which emails it to support;
 *   2. if the tool has no internet, this page fetches the zip from the tool
 *      and uploads it from the browser, which often does (direct cable to a
 *      PC that is also on wifi);
 *   3. if that fails too, the zip is downloaded for the customer to email.
 */
var SUPPORT_ADDRESS = "support@shopbottools.com";

module.exports = function (fabmo) {
    function tr(key, english) {
        var full = "config.logging." + key;
        var text = typeof window.t === "function" ? window.t(full) : "";
        return text && text !== full ? text : english;
    }

    function say(text, isError) {
        $("#diag-msg")
            .text(text || "")
            .css("color", isError ? "#b3261e" : "#1d6b35");
    }

    function busy(on) {
        $("#btn-diag-send-go, #btn-diag-cancel, #btn-send-diagnostics").toggleClass("disabled", !!on);
        sending = !!on;
    }

    var sending = false;

    // remembered so a second report does not need retyping; a convenience only
    function remember(name, email) {
        try {
            localStorage.setItem("diag-contact", JSON.stringify({ name: name, email: email }));
        } catch (e) {
            /* fine */
        }
    }
    function recall() {
        try {
            return JSON.parse(localStorage.getItem("diag-contact") || "{}") || {};
        } catch (e) {
            return {};
        }
    }

    function download() {
        // via the parent window: the sandboxed app iframe cannot trigger downloads
        fabmo.navigate("/log/bundle", { target: "_blank" });
    }

    // Step 2: fetch the zip from the tool and upload it from this browser.
    function relay(relayUrl) {
        return fetch("/log/bundle", { credentials: "same-origin" })
            .then(function (r) {
                if (!r.ok) {
                    throw new Error("bundle");
                }
                return r.blob();
            })
            .then(function (blob) {
                return fetch(relayUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/zip" },
                    body: blob,
                });
            })
            .then(function (r) {
                return r.json();
            })
            .then(function (j) {
                if (!j || j.status !== "success") {
                    throw new Error((j && j.message) || "inbox");
                }
            });
    }

    function done() {
        busy(false);
        $("#diag-form").hide();
        $("#diag-note").val("");
        say(tr("send_ok", "Sent to ShopBot support."));
    }

    function send() {
        if (sending) {
            return;
        }
        var name = $.trim($("#diag-name").val());
        var email = $.trim($("#diag-email").val());
        var note = $.trim($("#diag-note").val());
        remember(name, email);
        busy(true);
        say(tr("sending", "Sending…"));

        fetch("/log/bundle/send", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: name, email: email, note: note }),
        })
            .then(function (r) {
                return r.json();
            })
            .then(function (j) {
                if (!j || j.status !== "success" || !j.data) {
                    throw new Error((j && j.message) || "send");
                }
                if (j.data.sent) {
                    return done();
                }
                // the tool could not reach labs; try from here
                return relay(j.data.relay_url).then(done);
            })
            .catch(function () {
                busy(false);
                $("#diag-form").hide();
                download();
                say(
                    tr(
                        "send_failed",
                        "Could not send from here. The file has been downloaded instead: please email it to {address}."
                    ).replace("{address}", SUPPORT_ADDRESS),
                    true
                );
            });
    }

    $("#btn-send-diagnostics").click(function (evt) {
        evt.preventDefault();
        if (sending) {
            return;
        }
        var saved = recall();
        if (!$("#diag-name").val()) {
            $("#diag-name").val(saved.name || "");
        }
        if (!$("#diag-email").val()) {
            $("#diag-email").val(saved.email || "");
        }
        say("");
        $("#diag-form").show();
        $("#diag-note").focus();
    });

    $("#btn-diag-cancel").click(function (evt) {
        evt.preventDefault();
        if (!sending) {
            $("#diag-form").hide();
        }
    });

    $("#btn-diag-send-go").click(function (evt) {
        evt.preventDefault();
        send();
    });

    $("#btn-download-diagnostics").click(function (evt) {
        evt.preventDefault();
        download();
    });
};
