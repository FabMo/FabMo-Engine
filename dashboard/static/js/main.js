/* eslint-disable no-undef */
/* eslint-disable no-unused-vars */
/*
 * main.js is the entry point for the application.
 */
require("../css/font-awesome.css");
require("../css/normalize.css");
require("../css/fonts.css");
require("../css/foundation.min.css");
require("../css/style.css");
require("../css/toastr.min.css");
require("../css/tips.css");

// context is the application context
// dashboard is the bridge between the application context and the apps
var context = require("./context.js");
var dashboard = require("./dashboard.js");

// Vendor libraries
var $ = require("jquery");
var Backbone = require("backbone");
var underscore = require("underscore");

// Our libraries
require("./libs/i18n.js");   // installs window.t / window.i18nReady
var a11y = require("./a11y.js");
var FabMoAPI = require("./libs/fabmoapi.js");
var FabMoUI = require("./libs/fabmoui.js");
var Keyboard = require("./libs/keyboard.js");
var Keypad = require("./libs/keypad.js");
var KeypadOrientation = require("./libs/keypad_orientation.js");
var StepLadder = require("./libs/stepladder.js");

var keypad, keyboard;

// API object defines our connection to the tool.
var engine = new FabMoAPI(); // Not sure that "engine" was the name we wanted to use here

var modalIsShown = false;
var daisyIsShown = false;
var authorizeDialog = false;
var interlockDialog = false;
var isRunning = false;
var keyPressed = false;
var isAuth = false;
var lastInfoSeen = null;
var lastOut1Seen = null;
var lastErrorSeen = null;
var lastSoftLimitPromptId = null;
var consent = "";
var disconnected = false;
var calledFromModal = ""; // variable for passing action from Keypad modal to engine
var last_state_seen = null;
var in_goto_flag = false;
var fixedTimeStart = 0; // variable for measuring response latency in keypad fixed moves
var fixedTimeEnd = 0;

// Declare a variable to track the current input being processed
let currentInputName = null;

// move timer cutoff to var so it can be set in settings later
var TIMER_DISPLAY_CUTOFF = 5;
// Detect touch screen
var supportsTouch = "ontouchstart" in window || navigator.msMaxTouchPoints;

// Initial read of engine configuration

// Operator accounts get a locked-down shell: the Console app, the manual
// keypad, the Job Manager and (from the Job Manager) the Previewer. The menu
// entries below are hidden for operators — and the
// server refuses every settings-changing route for their session, so this
// is presentation on top of real enforcement, not the enforcement itself.
var OPERATOR_HIDDEN_MENU = [
    '#left-menu a[href="#/app/editor"]',
    '#left-menu a[href="#/app/macros"]',
    '#left-menu a[href="#/app/apps"]',
    '#left-menu a[href="#/app/video"]',
    '#left-menu a[href="#/app/config"]',
    "#left-menu #icon_calculator",
].join(",");

function applyUserRole(user) {
    var role = user ? user.role || (user.isAdmin ? "admin" : "user") : null;
    window.fabmoUserRole = role;
    var operator = role === "operator";
    $("body").toggleClass("operator-mode", operator);
    $(OPERATOR_HIDDEN_MENU).closest("li").toggle(!operator);
}

// check user
engine.getCurrentUser(function (err, user) {
    if (user === undefined) {
        // Only navigate if we're not already there. iOS Safari treats
        // assigning the URL the page is already on (same hash) as a full
        // page load, not a no-op — so an unguarded assignment here reloaded
        // the logged-out dashboard forever.
        if (window.location.hash !== "#/authentication") {
            window.location.href = "#/authentication";
        }
    } else {
        applyUserRole(user);
        // Offer the browser's clock to the tool only once someone is logged
        // in. This used to run unconditionally at load, so every visit to
        // the login page set the machine's clock.
        engine.sendTime();
    }
});

var setUpManual = function () {
    return new Promise((resolve, reject) => {
        calledFromModal = "";
        
        // Turn off fixed-distance
        $(".drive-button").removeClass("drive-button-fixed");
        $(".slidecontainer").show();
        $(".fixed-input-container").hide();
        $(".fixed-switch input").prop("checked", false);
        $("#action-5").css("background-color", "#ce6402");

        engine.getConfig(function (err, config) {
            if (err) {
                console.log(err);
                reject(err);
            } else {
                var manual_config = config.machine.manual;
                if (manual_config.xy_increment) {
                    $(".xy-fixed").val(manual_config.xy_increment);
                    $(".z-fixed").val(manual_config.z_increment);
                    $(".abc-fixed").val(manual_config.abc_increment);
                } else {
                    $(".xy-fixed").val(0.1);
                    $(".z-fixed").val(0.01);
                }
                $("#manual-move-speed").attr("min", manual_config.xy_min);
                $("#manual-move-speed").attr("max", manual_config.xy_max);
                $("#manual-move-speed").val(manual_config.xy_speed);
                
                // FIXED: Don't call setLocationDisplays here either
                // The status handler will update axis visibility
                // Just update what we need for the modal
                adjustModalHeight();
                setVideoStyle();
                
                // Initialize drag functionality
                setTimeout(() => {
                    initializeKeypadModal();
                }, 100);
                
                resolve();
            }
        });
    });
};

var startManualExit = function () {
    return new Promise((resolve, reject) => {
        // // Turn off fixed-distance if it is on (someone may want remembering to be an option?)
        // $(".drive-button").removeClass("drive-button-fixed");
        // $(".slidecontainer").show();
        // $(".fixed-input-container").hide();
        // $(".fixed-switch input").prop("checked", false);
        // // Clean up spindle which will automatically turn off
        // $("#action-5 img").attr("src", "../img/icon_spindle_off.png");
        // $("#action-5").css("background-color", "#ce6402");

        // // Function to set location displays and then set video style
        // function setLocationAndVideoStyle() {
        //     setLocationDisplays();
        //     setVideoStyle();
        //     resolve(); // Resolve the promise after setting location displays and video style
        // }
        // setLocationAndVideoStyle();


        // FIXED: Prevent config updates during exit
        window._manualExitInProgress = true;
        
        // Turn off fixed-distance if on
        $(".drive-button").removeClass("drive-button-fixed");
        $(".slidecontainer").show();
        $(".fixed-input-container").hide();
        $(".fixed-switch input").prop("checked", false);

        // Clean up spindle icon
        $("#action-5 img").attr("src", "../img/icon_spindle_off.png");
        $("#action-5").css("background-color", "#ce6402");

        // FIXED: Don't call setLocationDisplays during exit
        // Just update video style and resolve
        setVideoStyle();
        
        // Clear exit flag after a delay
        setTimeout(() => {
            window._manualExitInProgress = false;
        }, 1000);
        
        resolve();

        
    });
};

// Set the location displays by triggering an enable update
function setLocationDisplays() {
    engine.getConfig(function (err, config) {
        if (err) {
            console.log(err);
        } else {
            ///hack to get extra axes to show up
            var enabledAxes = {};
            var checkEnabled = ["xam", "yam", "zam", "aam", "bam", "cam"];
            checkEnabled.forEach(function (axi) {
                enabledAxes[axi] = config.driver[axi];
            });
            engine.setConfig({ driver: enabledAxes }, function (err, data) {});
            setTimeout(adjustModalHeight, 100); // Small delay to ensure DOM updates
        }
    });
}

// Customize for video
function setVideoStyle() {
    let current_App = localStorage.getItem("currentapp");
    let app_in_video = localStorage.getItem("fabmo_sb4_video_button");
    if (current_App === "video" || (current_App === "fabmo-sb4" && app_in_video == "2")) {
        // just kludged for moment
        $("#keypad-modal").css("opacity", "0.65");
        $(".manual-drive-modal").css("background-color", "rgba(0,0,0,0)");
        $(".modalDim").css("background-color", "rgba(0,0,0,0)");
    } else {
        $("#keypad-modal").css("opacity", "1.00");
        $(".manual-drive-modal").css("background-color", "#ffda29");
        $(".modalDim").css("background-color", "rgba(0,0,0,0.45)");
    }
}

// Check if we're expecting a restart and handle authentication accordingly
$(document).ready(function() {
    const expectingRestart = sessionStorage.getItem('fabmo_expect_restart');
    
    if (expectingRestart) {
        console.log("DEBUG: Detected expected restart: " + expectingRestart);
        sessionStorage.removeItem('fabmo_expect_restart');
        sessionStorage.removeItem('fabmo_authenticated');
        
        // Force auth check after short delay
        setTimeout(function() {
            checkAuthenticationStatus(true);
        }, 1500);
    }

    // // Fix for mobile viewport height issues - only run on very small screens
    // function setVHProperty() {
    //     // Only apply viewport height fix on screens that need it
    //     if (window.innerHeight <= 500 || window.innerWidth <= 400) {
    //         const vh = window.innerHeight * 0.01;
    //         document.documentElement.style.setProperty('--vh', `${vh}px`);
    //     }
    // }

    // for Keypad debugging
    const isTouchDevice = 'ontouchstart' in window;
    const isRealMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

    console.log("Touch device:", isTouchDevice, "Mobile:", isRealMobile);

});

// Show/hide a full-screen blocking overlay while the config-restore question is pending.
// z-index 2999 sits below the modal system (3000/3001) so the question dialog appears on top.
function _showConfigRestoreOverlay() {
    if ($('#config-restore-overlay').length) { return; }
    $('<div id="config-restore-overlay"><div id="config-restore-overlay-msg">Checking configuration&hellip;</div></div>')
        .css({
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            background: 'rgba(0,0,0,0.55)',
            zIndex: 2999,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            pointerEvents: 'all'
        })
        .find('#config-restore-overlay-msg').css({
            color: '#eee', fontSize: '1.1em', padding: '1em 2em',
            background: 'rgba(0,0,0,0.6)', borderRadius: '6px'
        }).end()
        .appendTo('body');
}
function _hideConfigRestoreOverlay() {
    $('#config-restore-overlay').remove();
}

function checkForGlobalBackupRestore() {
    // console.log("DEBUG: Global dashboard backup restore check");

    // Immediately check whether a backup prompt is pending so the overlay can
    // block the UI before the user can interact.  This runs with no delay and
    // without waiting for auth — if it succeeds and a prompt is needed the
    // overlay goes up right away.  The full auth-gated check below handles the
    // actual modal after the normal 3-second stabilisation delay.
    $.ajax({
        url: '/config/backup-restore-status',
        method: 'GET',
        success: function(earlyResponse) {
            if (earlyResponse.status === 'success' &&
                earlyResponse.data.backup_available &&
                earlyResponse.data.should_prompt) {
                _showConfigRestoreOverlay();
            }
        }
    });

    // IMPORTANT: Only check for backup restore AFTER user is authenticated
    // This prevents the modal from appearing during login and stealing focus
    setTimeout(function() {
        // console.log("DEBUG: Checking authentication before backup restore check");
        
        // First verify user is authenticated
        engine.getCurrentUser(function (err, user) {
            if (err || user === undefined || user === null) {
                // console.log("DEBUG: User not authenticated, deferring backup check");
                // User not logged in yet - check again in 2 seconds
                setTimeout(checkForGlobalBackupRestore, 2000);
                return;
            }
            
            // console.log("DEBUG: User authenticated, making API call to check backup status");
            
            $.ajax({
                url: '/config/backup-restore-status',
                method: 'GET',
                success: function(response) {
                    // console.log("DEBUG: Global backup status response:", response);
                    
                    // Check both backup_available AND should_prompt
                    if (response.status === 'success' && 
                        response.data.backup_available && 
                        response.data.should_prompt) {
                        // console.log("DEBUG: Global backup available and should prompt, showing modal");
                        _showConfigRestoreOverlay();
                        showGlobalBackupRestoreModal(response.data.backup_info);
                    } else {
                        // console.log("DEBUG: No global backup available or should not prompt");
                        _hideConfigRestoreOverlay();
                        if (response.data.backup_available && !response.data.should_prompt) {
                        // console.log("DEBUG: Backup exists but not showing modal (not from recent auto-profile)");
                        }
                    }
                },
                error: function(xhr, status, error) {
                    // console.log("DEBUG: Error in global backup status check:", error);
                    _hideConfigRestoreOverlay();
                }
            });
        });
    }, 3000); 
}

function showGlobalBackupRestoreModal(backupInfo) {
    // console.log("DEBUG: Showing global backup restore modal");
    
    var backupDate = new Date(backupInfo.created_at).toLocaleString();
    var message =
        window.t("status.backup.found_message") + '<br>' +
        window.t("status.backup.created_at") + ' ' + backupDate + '<br>' +
        window.t("status.backup.restore_question");

    dashboard.showModal({
        title: window.t("status.backup.title"),
        message: message,
        okText: window.t("status.backup.ok"),
        cancelText: window.t("status.backup.cancel"),
        ok: function() {
            // console.log("DEBUG: User chose to restore global backup");
            _hideConfigRestoreOverlay();
            
            // Show progress message
            dashboard.notification('info', window.t("status.backup.restoring"));
            
            // Use direct API call
            $.ajax({
                url: '/config/restore-backup',
                method: 'POST',
                success: function(response) {
                    // console.log("DEBUG: Restore backup response:", response);
                    if (response.status === 'success') {
                        dashboard.notification('success', window.t("status.backup.restored"));
                        
                        // Set up authentication check for after restart
                        sessionStorage.setItem('fabmo_expect_restart', 'backup_restore');
                        sessionStorage.removeItem('fabmo_authenticated');
                        
                        // Monitor for restart completion
                        monitorRestartAndAuth();
                        
                    } else {
                        dashboard.notification('error', window.t("status.backup.restore_failed") + ' ' + response.message);
                    }
                },
                error: function(xhr, status, error) {
                    // console.log("DEBUG: Error restoring backup:", error);
                    dashboard.notification('error', window.t("status.backup.restore_failed") + ' ' + error);
                }
            });
        },
        cancel: function() {
            // console.log("DEBUG: User chose to keep current config - cleaning up markers");
            _hideConfigRestoreOverlay();
            
            // Clean up the marker files so modal doesn't appear again
            $.ajax({
                url: '/config/dismiss-backup-restore',
                method: 'POST',
                success: function(response) {
                    // console.log("DEBUG: Cleanup response:", response);
                    dashboard.notification('info', window.t("status.backup.keeping"));
                },
                error: function(xhr, status, error) {
                    // console.log("DEBUG: Error during cleanup:", error);
                    dashboard.notification('info', window.t("status.backup.keeping"));
                }
            });
        }
    });
}

// Enhanced authentication checker
function checkAuthenticationStatus(forceCheck = false) {
    // console.log("DEBUG: Checking authentication status (force=" + forceCheck + ")");
    
    // Check current user status
    engine.getCurrentUser(function (err, user) {
        // console.log("DEBUG: Authentication check result - err:", err, "user:", user);
        
        if (err || user === undefined || user === null) {
            // console.log("DEBUG: User not authenticated, showing login");
            applyUserRole(null);

            // Clear any cached authentication state
            sessionStorage.removeItem('fabmo_authenticated');
            localStorage.removeItem('fabmo_authenticated');
            
            // Force redirect to authentication - but only if we're not already there
            // This prevents stealing focus from the login form during periodic checks
            if (window.location.hash !== "#/authentication") {
                setTimeout(function() {
                    // console.log("DEBUG: Redirecting to authentication");
                    window.location.href = "#/authentication";
                }, 100);
            }
        } else {
            // console.log("DEBUG: User authenticated:", user.username);
            applyUserRole(user);
            sessionStorage.setItem('fabmo_authenticated', 'true');
        }
    });
}

// Enhanced startup authentication check
function performStartupAuthCheck() {
    // console.log("DEBUG: Performing startup authentication check");
    
    // Initial check
    checkAuthenticationStatus(true);
    
    // Also check after a short delay in case there are timing issues
    // But skip it if we're already on the auth page to avoid disrupting login
    setTimeout(function() {
        if (window.location.hash !== "#/authentication") {
            checkAuthenticationStatus(true);
        }
    }, 2000);
    
    // Set up periodic checks for the first 30 seconds after startup
    let checkCount = 0;
    const maxChecks = 6; // 6 checks over 30 seconds
    
    const periodicCheck = setInterval(function() {
        checkCount++;
        
        // Stop checking if user is authenticated
        if (sessionStorage.getItem('fabmo_authenticated') === 'true') {
            // console.log("DEBUG: Authentication confirmed, stopping periodic checks");
            clearInterval(periodicCheck);
            return;
        }

        // Don't re-check if we're already on the authentication page to avoid disrupting login
        if (window.location.hash === "#/authentication") {
            // console.log("DEBUG: Already on auth page, skipping check #" + checkCount);
            if (checkCount >= maxChecks) {
                clearInterval(periodicCheck);
            }
            return;
        }

        // console.log("DEBUG: Periodic auth check #" + checkCount);
        checkAuthenticationStatus(false);
        
        if (checkCount >= maxChecks) {
            clearInterval(periodicCheck);
        }
    }, 5000);
}

// Monitor for restart completion and handle authentication
function monitorRestartAndAuth() {
    // console.log("DEBUG: Starting restart monitoring");
    
    let attempts = 0;
    const maxAttempts = 30; // Monitor for up to 3 minutes
    const recheckInterval = 6000; // Check every 6 seconds
    
    const restartMonitor = setInterval(function() {
        attempts++;

        // console.log("DEBUG: Restart monitor attempt #" + attempts);

        // Try to ping the server
        $.ajax({
            url: '/status',
            method: 'GET',
            timeout: 3000,
            success: function(response) {
                // console.log("DEBUG: Server responded after restart");
                clearInterval(restartMonitor);
                
                // Clear restart expectation
                sessionStorage.removeItem('fabmo_expect_restart');
                
                // Force authentication check after restart
                setTimeout(function() {
                    // console.log("DEBUG: Forcing auth check after restart");
                    checkAuthenticationStatus(true);
                }, 1000);
            },
            error: function() {
                if (attempts >= maxAttempts) {
                    // console.log("DEBUG: Restart monitor timeout - stopping");
                    clearInterval(restartMonitor);
                    sessionStorage.removeItem('fabmo_expect_restart');
                    
                    // Force a page reload as fallback
                    setTimeout(function() {
                        // console.log("DEBUG: Forcing page reload due to restart timeout");
                        window.location.reload();
                    }, 2000);
                }
                // Otherwise keep checking
            }
        });
    }, recheckInterval);
}

function adjustModalHeight() {
    const modal = document.getElementById("keypad-modal");
    if (!modal) return;
    
    // Check if we're on mobile first
    const isMobile = window.innerWidth <= 650; // Your mobile breakpoint
    const isVeryShortScreen = window.innerHeight <= 500;
    
    if (isVeryShortScreen) {
        // Let CSS handle very short screens - don't override
        modal.style.height = '';
        modal.style.width = '';
        $(".manual-drive-container").css("margin-top", '');
        return;
    }
    
    if (isMobile) {
        // Let CSS handle mobile - don't override mobile styles
        modal.style.height = '';
        $(".manual-drive-container").css("margin-top", '');
        return;
    }
    
    // For Keypad apply dynamic sizing 
    const visibleAxes = document.querySelectorAll('.axis:not([style*="display: none"])').length;
    
    let marginTop, keypadHeight;
    if (visibleAxes <= 4) {
//        keypadHeight = 450;
        marginTop = '0%';
    } else if (visibleAxes === 5) {
//        keypadHeight = 450;
        marginTop = '3%';
    } else { // 6 or more axes
//        keypadHeight = 450;
        marginTop = '3%';
    }

//    $(".manual-drive-modal").css("height", keypadHeight);
    $(".manual-drive-container").css("margin-top", marginTop);

    // console.log(`Adjusted modal height to ${marginTop} for ${visibleAxes} axes`);
}

function handleResponsiveKeypad() {
    // Debounce the resize handler
    let resizeTimeout;
    window.addEventListener('resize', function() {
        clearTimeout(resizeTimeout);
        resizeTimeout = setTimeout(function() {
            adjustModalHeight();
        }, 250);
    });
}

handleResponsiveKeypad();

// Add mobile cache busting before engine.getVersion call
function handleMobileCaching() {
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    const touchDevice = 'ontouchstart' in window || navigator.msMaxTouchPoints;
    
    if (isMobile || touchDevice) {
        console.log("MOBILE CACHE BUST: Detected mobile device - version " + Date.now());
        
        // Clear any cached module references
        if (window.Keyboard) {
            console.log("MOBILE CACHE BUST: Clearing Keyboard cache");
            delete window.Keyboard;
        }
        if (window.Keypad) {
            console.log("MOBILE CACHE BUST: Clearing Keypad cache");
            delete window.Keypad;
        }
        
        // Add timestamp to prevent aggressive mobile caching
        window._fabmo_mobile_cache_bust = Date.now();
        
        // Force a small delay before initializing
        setTimeout(() => {
            console.log("MOBILE CACHE BUST: Ready for fresh initialization");
        }, 100);
    }
}

// Then existing engine.getVersion call continues...
engine.getVersion(function (err, version) {
    context.setEngineVersion(version);

    context.apps = new context.models.Apps();
    // Load the apps from the server
    context.apps.fetch({
        success: function () {
            // Create a FabMo object for the dashboard
            dashboard.setEngine(engine);
            console.log("Configuring this FabMo ...");
            dashboard.ui = new FabMoUI(dashboard.engine);
            dashboard.getNetworkIdentity();

            // Load config before setting up keyboard/keypad so manual control settings are available
            engine.getConfig(function (err, cfg) {
                if (!err && cfg) {
                    engine.config = cfg;
                }
                keyboard = setupKeyboard();
                keypad = setupKeypad();
            });

            // Check authentication status early
            performStartupAuthCheck();

            // BACKUP RESTORE CHECK HERE - BEFORE APP ROUTING STARTS
            checkForGlobalBackupRestore();

            // Start the application
            router = new context.Router();
            router.setContext(context);
            dashboard.setRouter(router);

            // Sort of a hack, but works OK.
            $(".loader").hide();

            // Start backbone routing
            Backbone.history.start();

            // Request a status update from the tool
            engine.getStatus();

            dashboard.engine.on("change", function (topic) {
                if (topic === "apps") {
                    context.apps.fetch();
                }
            });

            // "Remote support is open" marker (see support_banner.js)
            require("./support_banner.js").init(dashboard);

            // Pendant joystick direction indicator (keypad center cell).
            // The pendant adapter publishes post-deadzone deflection on each
            // perceptible change; we just translate it into the dot's SVG
            // position. The ring is unit-radius in the SVG viewBox so the
            // deflection vector maps 1:1 to dot coordinates.
            //
            // The dot is also draggable on PC/tablet — see setupVirtualJoystick
            // below. While a local drag is in flight, remote pendant updates
            // are suppressed so the two inputs don't fight each other.
            var virtualJoystick = { dragging: false };
            dashboard.engine.on("pendant_joystick", function (state) {
                if (virtualJoystick.dragging) return;
                var dot = document.getElementById("joystick-dot");
                if (!dot) return;
                var x = Math.max(-1, Math.min(1, state.x || 0));
                var y = Math.max(-1, Math.min(1, state.y || 0));
                dot.setAttribute("cx", String(x));
                // Invert Y for screen coordinates: stick up (+y) should show
                // dot above center, but SVG y grows downward.
                dot.setAttribute("cy", String(-y));
                if (x === 0 && y === 0) {
                    dot.classList.remove("active");
                } else {
                    dot.classList.add("active");
                }
            });
            setupVirtualJoystick(virtualJoystick);

            // Canned-cut HUD — listens for controller state broadcasts from
            // the pendant and renders the live param panel. No interactivity:
            // input is on the physical pendant.
            setupCannedCutHud(dashboard.engine);

            // PRINT OUTPUT widget — docked in the top bar (detachable later).
            setupPrintWidget(dashboard.engine);

            // setLocationDisplays re-saves the axis-mode config (a nudge to
            // get every enabled axis onto the DRO). Skip it when nobody is
            // logged in: the DRO is hidden behind the login page, and a
            // logged-out page load has no business writing machine config.
            engine.getCurrentUser(function (err, user) {
                if (!err && user) {
                    setLocationDisplays();
                }
            });

            // Status-handler modals can fire on the very first status event,
            // before the i18n dictionaries arrive (two chained fetches) — and
            // a machine that boots into interlock/limit/etc. sends no further
            // status to repaint them, so a too-early t() bakes raw keys into
            // the modal for as long as it is up. Build and show only once the
            // dicts are live (the promise is already resolved on later calls).
            var showModalWhenTranslated = function (build) {
                (window.i18nReady || Promise.resolve()).then(function () {
                    dashboard.showModal(build());
                });
            };

            // ------------------------------------------------------------ STATUS HANDLER
            dashboard.engine.on("status", function (status) {
                fixedTimeEnd = Date.now();
                console.log(status);
                if (status.state == "dead") {
                    showModalWhenTranslated(function () {
                        return {
                            title: window.t("status.error_occurred_title"),
                            message: status.info.error,
                            noButton: true,
                        };
                    });
                    return;
                }
                if (status.currentCmd === "fixed") {
                    // report on keypad response latency
                    console.log(fixedTimeEnd - fixedTimeStart);
                }
                if (status.state === "manual") {
                    if (!status["hideKeypad"]) {
                        $(".modalDim").show();
                        $(".manual-drive-modal").show();
                        adjustModalHeight();
                        console.log("Status: " + status.state + "  Cmd: " + status.currentCmd);
                        if (status.stat === 5 && (status.currentCmd === "goto" || status.currentCmd === "resume")) {
                            // Once the move is underway, drop the go-to entry state so
                            // completion falls through to the default keypad view below
                            in_goto_flag = false;
                            $(".manual-stop").show();
                            $(".go-to, .set-coordinates").hide();
                            keyboard.setEnabled(false);
                            $("#keypad").hide();
                            $(".go-to-container").show();
                        } else {
                            // if an axis input has focus for go-to or set, keep showing the controls
                            if (in_goto_flag) {
                                $(".manual-stop").hide();
                                $(".go-to, .set-coordinates").show();
                                keyboard.setEnabled(false);
                                $("#keypad").hide();
                                $(".go-to-container").show();
                                // Otherwise switch to default manual keypad
                            } else {
                                $(".manual-stop").hide();
                                $(".go-to, .set-coordinates").show();
                                keyboard.setEnabled(true);
                                $("#keypad").show();
                                $(".go-to-container").hide();
                            }
                        }
                    }
                }

                // Hide modal whenever the server isn't reporting "manual".
                // Previously this only fired on a transition (last_state_seen
                // === "manual"), but if the websocket missed an early status
                // update (common right after a page refresh — sometimes the
                // first status arrives before last_state_seen is set, or the
                // socket misses messages during reconnect), the transition
                // condition would never be satisfied and the modal would
                // stay stuck even though the server was idle.
                if (status.state !== "manual" && $(".manual-drive-modal").is(":visible")) {
                    $(".modalDim").hide();
                    $(".manual-drive-modal").hide();
                    keyboard.setEnabled(false);
                    // Kill any live client-side gesture loops (typematic,
                    // refresh keep-alive) — the server has left manual mode,
                    // so anything still ticking here is orphaned.
                    if (typeof keypad !== "undefined" && keypad && keypad.forceStop) {
                        keypad.forceStop("left_manual_state");
                    }
                    if (keyboard && (keyboard.going || keyboard.interval)) {
                        keyboard.stop();
                    }
                    // Every keypad close ends up here (the server has left
                    // manual mode), so this is the one spot that reliably
                    // clears SK dialog mode no matter how the modal was
                    // dismissed (X, ESC, click-outside, iframe blur, or a
                    // server-side exit).
                    resetKeypadDialogUI();
                    refocusAppFrame();
                }

                syncAuthorizeOverlay(status);

                if (
                    (status.state != "armed" && last_state_seen === "armed") ||
                    (status.state != "paused" && last_state_seen === "paused") ||
                    (status.state != "interlock" && last_state_seen === "interlock") ||
                    (status.state != "driverFault" && last_state_seen === "driverFault") ||
                    (status.state != "lock" && last_state_seen === "lock")
                ) {
                    dashboard.hideModal();
                    modalIsShown = false;
                }

                if (last_state_seen != status.state) {
                    last_state_seen = status.state;
                }

                switch (status.state) {
                    case "running":
                    case "probing":
                    case "paused":
                    case "stopped":
                        // Gate on the modal's actual visibility, not the local
                        // modalIsShown flag: dashboard.hideModal() and the
                        // default modal buttons don't clear this module's copy
                        // of the flag, which left the footer suppressed for
                        // the whole run after any dismissed info modal.
                        if (!$(".newModal").is(":visible")) {
                            dashboard.handlers.showFooter();
                        }
                        break;
                    default:
                        // Keep the footer up while a bounds pre-check is in
                        // flight — the machine reports idle during the check
                        // and would otherwise close it immediately.
                        if (!dashboard.boundsCheckInProgress) {
                            dashboard.handlers.hideFooter();
                        }
                        break;
                }

                if (status.state != "idle") {
                    $("#position input").attr("disabled", true);
                    // authenticate.setIsRunning(true);
                } else {
                    // NOW IN IDLE
                    // Send a requested ACTION from KEYPAD modal when we get back to "idle"
                    // Might be able to add a return to Keypad if that becomes a desired feature
                    engine.getStatus();
                    if (status.currentCmd === "exit" && calledFromModal && status.stat === 4) {
                        // Institute a 0.5 second delay to allow G2 to get back to idle
                        setTimeout(function () {
                            // Sort out the type of action requested
                            console.log("Action called From Modal: " + calledFromModal);
                            var match = calledFromModal.match(/(\d{1,2})$|([a-zA-Z]{2})$/);
                            if (match) {
                                if (match[1]) {
                                    calledFromModal = match[1];
                                    dashboard.engine.runMacro(calledFromModal);
                                } else {
                                    calledFromModal = match[2].toUpperCase();
                                    engine.sbp(calledFromModal);
                                    // Had trouble gettgin this to run reliably and added timeout
                                    //   Tried with dashboard.engine., and engine. calls
                                    //   Perhaps runCode might have been better?
                                }
                            }
                            calledFromModal = "";
                        }, 500);
                    } else {
                        $("#position input").attr("disabled", false);
                        //##calledFromModal = "";
                        // authenticate.setIsRunning(false);
                    }
                }
                // Sync soft-limit DRO indicator from persistent status.softLimit
                // (driven by server; survives arm/disarm wiping status.info)
                if (status.state === "manual" && status.softLimit) {
                    var limAxis = String(status.softLimit.axis).toUpperCase();
                    var $limAxis = $("#" + limAxis).closest(".axis");
                    if (!$limAxis.hasClass("at-limit")) {
                        $(".axis.at-limit").not($limAxis).removeClass("at-limit");
                        $limAxis.addClass("at-limit");
                    }
                    // Override prompt — third-step escalation. promptId bumps
                    // each emit so we re-show on a re-prompt but not on every
                    // status frame after a single emit. Rendered inline inside
                    // the keypad modal so Allow/Cancel clicks aren't seen as
                    // click-outside (which would close the keypad).
                    if (status.softLimit.prompt && status.softLimit.promptId !== lastSoftLimitPromptId) {
                        lastSoftLimitPromptId = status.softLimit.promptId;
                        showSoftLimitPrompt(limAxis);
                    }
                } else if ($(".axis.at-limit").length) {
                    $(".axis.at-limit").removeClass("at-limit");
                    lastSoftLimitPromptId = null;
                    hideSoftLimitPrompt();
                }
                // Keep the keypad spindle button synced to the real output
                // state. The click handler flips the icon optimistically, but
                // the server can refuse the start (interlock disengaged), in
                // which case out1 never comes on.
                if (typeof status.out1 !== "undefined" && status.out1 !== lastOut1Seen) {
                    lastOut1Seen = status.out1;
                    if (status.out1) {
                        $("#action-5 img").attr("src", "../img/icon_spindle_on.png");
                        $("#action-5").css("background-color", "orangered");
                    } else {
                        $("#action-5 img").attr("src", "../img/icon_spindle_off.png");
                        $("#action-5").css("background-color", "#ce6402");
                    }
                }
                if (status["info"] && status["info"]["id"] != lastInfoSeen) {
                    lastInfoSeen = status["info"]["id"];
                    if (status.info["message"]) {
                        if (status.state === "manual") {
                            $(".manual-drive-message").show();
                            $("#title_goto").css("visibility", "hidden");
                            $(".manual-drive-message").html(status.info.message);
                            $(".manual-drive-message").addClass("blinking-text");
                            $("#action-1").css("visibility", "hidden");
                            $("#action-2").css("visibility", "hidden");
                            $("#action-3").css("visibility", "hidden");
                            $("#action-4").css("visibility", "hidden");
                            $("#action-5").css("visibility", "hidden");
                            $(".title-container").css("display", "none");
                        } else if (status.info["timer"] && status.info["timer"] <= TIMER_DISPLAY_CUTOFF) {
                            keypad.setEnabled(false);
                            keyboard.setEnabled(false);
                        } else {
                            keypad.setEnabled(false);
                            keyboard.setEnabled(false);
                            console.log(status["info"]);

                            // MODAL DISPLAY SYSTEM:
                            // This system is responsible for displaying modal dialogs with customizable options.
                            // It integrates older modal behavior (e.g., default buttons like "Resume" and "Quit")
                            // with new features such as dynamic input handling, custom titles, and detailed messages.
                            // The modal options allow for flexible configurations, including hiding buttons,
                            // defining custom actions for "OK" and "Cancel" buttons, and handling input variables
                            // for user interaction. This ensures backward compatibility while enabling enhanced functionality.
                            modalOptions = {
                                message: status.info.message,
                            };
                            // Initialize modalOptions
                            modalOptions.ok = null;
                            modalOptions.cancel = null;
                            modalOptions.okText = null;
                            modalOptions.cancelText = null;
                            modalOptions.input = null;
                            // Carry the pause timer (seconds) through to the modal
                            // so it can render a countdown and label the OK button "Skip".
                            if (status.info["timer"]) {
                                modalOptions.timer = status.info["timer"];
                            }

                            // "Resume" and "Cancel" functions are called after a MODAL is shown to offer to different exits
                            // or actions.  The "resume" function is used to resume the engine, while the "cancel" function
                            // is used to quit the engine.  These functions are defined here so that they can be used in the
                            // modalOptions for the "ok" and "cancel" buttons.
                            // The "resume" function is used to resume the engine, while the "cancel" function is used to quit the engine.
                            // If the modal is shown with an "input" request, then the resume function will handle that
                            // request by extracting the value of a varialbe and its type from the modal input and sending it back to the server.
                            var resumeFunction = function (args) {
                                var value = args;
                                console.log("Extracted value: ", value);
                                if (modalOptions.input && modalOptions.input.name) {
                                    console.log("Name: ", modalOptions.input.name);
                                    console.log("Type: ", modalOptions.input.type);
                                    dashboard.engine.resume({
                                        var: modalOptions.input.name,
                                        type: modalOptions.input.type,
                                        val: value || "",
                                    });
                                } else {
                                    dashboard.engine.resume();
                                }
                            };
                            var cancelFunction = function () {
                                dashboard.engine.quit();
                            };
                            var reconnectFunction = function () {
                                dashboard.engine.reconnect(function (err) {
                                    if (err) {
                                        console.error("Reconnect request failed:", err);
                                    }
                                });
                            };
                            var cancelReconnectFunction = function () {
                                dashboard.engine.cancelReconnect(function (err) {
                                    if (err) {
                                        console.error("Cancel reconnect request failed:", err);
                                    }
                                });
                            };

                            // Check for presence of an "input" request in "name"
                            if (status.info["input"] && status.info.input["name"]) {
                                var wrkName = status.info.input["name"];
                                if (typeof wrkName === "object") {
                                    modalOptions.input = {
                                        name: wrkName.name,
                                        type: wrkName.type || "user_variable",
                                    };
                                } else {
                                    modalOptions.input = {
                                        name: wrkName,
                                        type: status.info.input["type"] || "user_variable",
                                    };
                                }
                                console.log("Name: ", modalOptions.input.name);
                                console.log("Type: ", modalOptions.input.type);
                            }

                            if (status.info["custom"]) {
                                // Handle custom title
                                if (status.info.custom["title"]) {
                                    modalOptions["title"] = status.info.custom["title"];
                                }

                                // Handle custom detail
                                if (status.info.custom["detail"]) {
                                    modalOptions["detail"] = status.info.custom["detail"];
                                }

                                // Handle noButton
                                if (status.info.custom["noButton"]) {
                                    modalOptions.noButton = true;
                                }

                                // Handle OK button
                                if (Object.prototype.hasOwnProperty.call(status.info.custom, "ok")) {
                                    if (status.info.custom.ok) {
                                        // OK button should be displayed
                                        modalOptions.okText = status.info.custom.ok["text"];
                                        switch (status.info.custom.ok["func"]) {
                                            case "resume":
                                                modalOptions.ok = resumeFunction;
                                                break;
                                            case "quit":
                                                modalOptions.ok = cancelFunction;
                                                break;
                                            case "reconnect":
                                                modalOptions.ok = reconnectFunction;
                                                break;
                                            case "cancelReconnect":
                                                modalOptions.ok = cancelReconnectFunction;
                                                break;
                                            default:
                                                modalOptions.ok = function () {
                                                    modalIsShown = false;
                                                };
                                        }
                                    } else {
                                        // OK button should be hidden
                                        modalOptions.ok = null;
                                        modalOptions.okText = null;
                                    }
                                }

                                // Handle Cancel button
                                if (Object.prototype.hasOwnProperty.call(status.info.custom, "cancel")) {
                                    if (status.info.custom.cancel) {
                                        // Cancel button should be displayed
                                        modalOptions.cancelText = status.info.custom.cancel["text"];
                                        switch (status.info.custom.cancel["func"]) {
                                            case "resume":
                                                modalOptions.cancel = resumeFunction;
                                                break;
                                            case "quit":
                                                modalOptions.cancel = cancelFunction;
                                                break;
                                            case "reconnect":
                                                modalOptions.cancel = reconnectFunction;
                                                break;
                                            case "cancelReconnect":
                                                modalOptions.cancel = cancelReconnectFunction;
                                                break;
                                            default:
                                                modalOptions.cancel = function () {
                                                    modalIsShown = false;
                                                };
                                        }
                                    } else {
                                        // Cancel button should be hidden
                                        modalOptions.cancel = null;
                                        modalOptions.cancelText = null;
                                    }
                                }

                                //Set defaults if both buttons are still null
                                if (modalOptions.ok === null && modalOptions.cancel === null && !modalOptions.noButton) {
                                    modalOptions._defaultLabels = true;
                                    modalOptions.ok = resumeFunction;
                                    modalOptions.cancel = cancelFunction;
                                }
                            } else {
                                // No custom parameters; use default buttons
                                modalOptions._defaultLabels = true;
                                modalOptions.ok = resumeFunction;
                                modalOptions.cancel = cancelFunction;
                            }

                            // Clear spinners before showing the modal (handles programmed PAUSE case)
                            try {
                                if (dashboard && dashboard.ui && typeof dashboard.ui.clearSpinners === "function") {
                                    dashboard.ui.clearSpinners();
                                } else {
                                    // fallback: best-effort jQuery cleanup if UI object not ready
                                    $(".pauseJob-wrapper .pauseJob div div:first-child").removeClass("spinner red");
                                    $(".resumeJob div:first-child").removeClass("spinner green");
                                    $(".stopJob div:first-child").removeClass("spinner red");
                                }
                            } catch (e) {
                                console.debug("Spinner clear before modal failed", e);
                            }

                            // Show the modal; default labels resolve inside
                            // the gate so t() runs with the dicts loaded
                            showModalWhenTranslated(function () {
                                if (modalOptions._defaultLabels) {
                                    modalOptions.okText = modalOptions.timer ? window.t("actions.skip_button") : window.t("actions.resume_button");
                                    modalOptions.cancelText = window.t("actions.quit_button");
                                    delete modalOptions._defaultLabels;
                                }
                                return modalOptions;
                            });
                            modalIsShown = true;
                            dashboard.handlers.hideFooter();
                        }

                        $("#keypad-modal").focus();
                    } else if (status.info["error"]) {
                        // (The log is saved by the engine when the error is raised — see
                        //  Machine.setState — so nothing to save from here.)
                        showModalWhenTranslated(function () {
                            var detailHTML;
                            if (dashboard.engine.status.job) {
                                detailHTML =
                                    "<p>" +
                                    "<b>" + window.t("status.error.job_name") + "  </b>" +
                                    dashboard.engine.status.job.name +
                                    "<br />" +
                                    "<b>" + window.t("status.error.job_description") + "  </b>" +
                                    dashboard.engine.status.job.description +
                                    "</p>";
                            } else {
                                detailHTML =
                                    '<p>' + window.t("status.error.check_log_prefix") + ' <a href="/log" target="_blank"><span style="color: blue"> ' + window.t("status.error.check_log_link") + '</span>.</a></p>';
                            }
                            return {
                                title: window.t("status.error_occurred_title"),
                                message: status.info.error,
                                detail: detailHTML,
                                cancelText: window.t("status.close_button"),
                                cancel: function () {
                                    modalIsShown = false;
                                    // Closing the error dialog must also clear status.info on the
                                    // server (quit from idle does that), or the same error comes
                                    // back on the next page load — as the message dialog's OK does.
                                    dashboard.engine.quit();
                                },
                            };
                        });
                        modalIsShown = true;
                        dashboard.handlers.hideFooter();
                    }
                    // quitFlag prevents authorize dialog from popping up
                    // after quitting from authorize dialog
                } else if (status.state === "armed" && status.quitFlag === false) {
                    // The soft overlay + disabled keypad/keyboard prevent jog
                    // commands from reaching the server while unauthorized, so
                    // any armed-state transition that reaches here is from a
                    // command that genuinely warrants the strong popup
                    // (file/macro/editor run, or spindle toggle from the
                    // manual pad).
                    authorizeDialog = true;
                    keypad.setEnabled(false);
                    keyboard.setEnabled(false);
                    showModalWhenTranslated(function () {
                        return {
                            title: window.t("status.authorize.title"),
                            message: window.t("status.authorize.message"),
                            cancelText: window.t("actions.quit_button"),
                            cancel: function () {
                                authorizeDialog = false;
                                dashboard.engine.quit(function (err, result) {
                                    if (err) {
                                        console.log("ERRROR: " + err);
                                    }
                                });
                            },
                        };
                    });
                } else if (status.state === "limit" && status.resumeFlag === false) {
                    interlockDialog = true;
                    keypad.setEnabled(false);
                    keyboard.setEnabled(false);
                    showModalWhenTranslated(function () {
                        return {
                            title: window.t("status.limit_alert.title"),
                            message: window.t("status.limit_alert.message"),
                            cancelText: window.t("actions.quit_button"),
                            cancel: function () {
                                interlockDialog = false;
                                dashboard.engine.quit(function (err, result) {
                                    if (err) {
                                        console.log("ERRROR: " + err);
                                    }
                                });
                            },
                        };
                    });
                } else if (status.state === "interlock" && status.resumeFlag === false) {
                    interlockDialog = true;
                    keypad.setEnabled(false);
                    keyboard.setEnabled(false);
                    showModalWhenTranslated(function () {
                        return {
                            title: window.t("status.interlock_alert.title"),
                            message: window.t("status.interlock_alert.message"),
                            cancelText: window.t("actions.quit_button"),
                            cancel: function () {
                                interlockDialog = false;
                                dashboard.engine.quit(function (err, result) {
                                    if (err) {
                                        console.log("ERRROR: " + err);
                                    }
                                });
                            },
                            okText: window.t("actions.resume_button"),
                            ok: function () {
                                dashboard.engine.resume();
                            },
                        };
                    });
                } else if (status.state === "driverFault" && status.resumeFlag === false) {
                    interlockDialog = true;
                    keypad.setEnabled(false);
                    keyboard.setEnabled(false);
                    showModalWhenTranslated(function () {
                        return {
                            title: window.t("status.drive_fault_alert.title"),
                            message:
                                window.t("status.drive_fault_alert.message") +
                                resumeRefusedNote(status, "status.resume_refused.drive_fault"),
                            cancelText: window.t("actions.quit_button"),
                            cancel: function () {
                                interlockDialog = false;
                                dashboard.engine.quit(function (err, result) {
                                    if (err) {
                                        console.log("ERRROR: " + err);
                                    }
                                });
                            },
                            okText: window.t("actions.resume_button"),
                            ok: function () {
                                dashboard.engine.resume();
                            },
                        };
                    });
                } else if (status.state === "lock" && status.resumeFlag === false) {
                    interlockDialog = true;
                    keypad.setEnabled(false);
                    keyboard.setEnabled(false);
                    showModalWhenTranslated(function () {
                        return {
                            title: window.t("status.lock.title"),
                            message:
                                window.t("status.lock.message") +
                                resumeRefusedNote(status, "status.resume_refused.stop_input"),
                            cancelText: window.t("actions.quit_button"),
                            cancel: function () {
                                interlockDialog = false;
                                dashboard.engine.quit(function (err, result) {
                                    if (err) {
                                        console.log("ERRROR: " + err);
                                    }
                                });
                            },
                            okText: window.t("actions.resume_button"),
                            ok: function () {
                                dashboard.engine.resume();
                            },
                        };
                    });
                }
            });
        },
    });
});

// A Resume the engine refused because the input is still active leaves the
// machine in the same fault state, so the dialog just comes back. Add a line
// saying why, or the press looks ignored.
function resumeRefusedNote(status, key) {
    if (!status || !status.resumeRefused) {
        return "";
    }
    return "<br><br><strong>" + window.t(key) + "</strong>";
}

function getManualMoveSpeed(move) {
    var speed_ips = null;
    try {
        switch (move.axis) {
            case "x":
            case "y":
                // Use the slider value for XY axes
                if ($("#manual-move-speed").val()) {
                    speed_ips = $("#manual-move-speed").val();
                }
                break;
            case "z":
                // Z speed is handled separately in the keypad setup
                if ($("#manual-move-speed").val()) {
                    speed_ips = $("#manual-move-speed").val();
                }
                break;
            case "a":
                // Use OpenSBP config for A axis
                speed_ips = engine.config.opensbp.movea_speed;
                break;
            case "b":
                // Use OpenSBP config for B axis
                speed_ips = engine.config.opensbp.moveb_speed;
                break;
            case "c":
                // Use OpenSBP config for C axis
                speed_ips = engine.config.opensbp.movec_speed;
                break;
            default:
                // Fallback to slider value
                if ($("#manual-move-speed").val()) {
                    speed_ips = $("#manual-move-speed").val();
                }
                break;
        }
    } catch (e) {
        console.error("Error getting manual move speed:", e);
        // Fallback to slider value
        if ($("#manual-move-speed").val()) {
            speed_ips = $("#manual-move-speed").val();
        }
    }
    return speed_ips || 1.0; // Default fallback
}

function getManualMoveJerk(move) {
    var jerk = null;
    try {
        switch (move.axis) {
            case "x":
            case "y":
                jerk = engine.config.machine.manual.xy_jerk;
                break;
            case "z":
                jerk = engine.config.machine.manual.z_jerk;
                break;
        }
    } catch (e) {
        console.error(e);
    }
    return jerk;
}

function getManualNudgeIncrement(move) {
    var increment_inches = null;
    try {
        switch (move.axis) {
            case "x":
            case "y":
                increment_inches = engine.config.machine.manual.xy_increment;
                break;
            case "z":
                increment_inches = engine.config.machine.manual.z_increment;
                break;
            case "a":
            case "b":
            case "c":
                increment_inches = engine.config.machine.manual.abc_increment;
                break;
        }
    } catch (e) {
        console.error(e);
    }
    return increment_inches;
}

// Held-Ctrl state for manual moves: holding Ctrl while pressing an arrow
// (on-screen or keyboard) runs the move at the machine's jog (rapid)
// speed instead of the manual speed. Tracked globally because the
// Keypad/Keyboard libs don't forward modifier state on move events.
var ctrlHeld = false;
$(document).on("keydown keyup pointerdown pointerup", function (evt) {
    if (evt.ctrlKey !== undefined) {
        ctrlHeld = evt.ctrlKey;
    }
});
$(window).on("blur", function () {
    ctrlHeld = false;
});

// Jog (rapid) speed for the move's axis — the "max speed" used when Ctrl
// is held. Returns null if unavailable so callers can fall back.
function getManualMaxSpeed(move) {
    try {
        var sbp = engine.config.opensbp;
        switch (move.axis) {
            case "x":
            case "y":
                return sbp.jogxy_speed;
            case "z":
            case "z_fast":
            case "z_slow":
                return sbp.jogz_speed;
            case "a":
            case "a_fast":
            case "a_slow":
                return sbp.joga_speed;
            case "b":
            case "b_fast":
            case "b_slow":
                return sbp.jogb_speed;
            case "c":
                return sbp.jogc_speed;
        }
    } catch (e) {
        console.error("Error getting manual max speed:", e);
    }
    return null;
}

// Speed a manual move should actually run at: the axis jog speed when
// Ctrl is held, otherwise the normal (slider/config) speed.
function manualSpeedFor(move, normalSpeed) {
    if (ctrlHeld) {
        return getManualMaxSpeed(move) || normalSpeed;
    }
    return normalSpeed;
}

// Make the on-screen joystick indicator draggable. Active only while the
// machine is in manual mode — drags outside that state are ignored so the
// dot stays in sync with whatever the (real) pendant is doing.
//
// Coordinate flow:
//   pointer position -> SVG-local (x, y in [-1.1, +1.1])
//   -> clamp magnitude to 1.0 (radial)
//   -> deadzone 0.25 (matches the visible ring)
//   -> unit-vector ratios (x/mag, y/mag) for engine analog jog
//   -> speed = 60 * manual-keypad slider IPS (same units the keypad uses)
//
// A 50 ms ticker (20 Hz) re-issues manualStart while the drag is active,
// matching the F310 pendant's processMotion cadence — well inside the
// firmware velocity-jog watchdog (500 ms) so the cycle stays alive.
// ------------------------------------------------------------ CANNED-CUT HUD
//
// Renders the pendant's canned-cut controller state in a floating panel
// pinned top-right of the dashboard. The pendant publishes canned_cut_state
// over WebSocket on every transition (enter / adjust / commit / done /
// exit); we just translate that into DOM updates.
//
// The "at (X, Y)" row tracks the live machine position so the user can see
// where the cut would land if they committed right now. We subscribe to
// status events for that, gated by the HUD being visible.
//
// No buttons: this is a pure readout. All interaction is on the pendant.
// PRINT OUTPUT panel (bottom of the slide-out DRO). Persistent text lines
// emitted by the SBP PRINT command, delivered over the data_send bus on the
// reserved "print" channel; CLEARPRINT arrives on "print_clear". Newest line
// is prepended at the top. The buffer is mirrored to localStorage so a page
// reload restores it (cleared only by CLEARPRINT or the clear button).
// PRINT OUTPUT widget. Docked in the top bar as a single latest-line readout
// between the machine name and the mini-DRO; (Phase B) an expand control opens
// a stream dropdown; (Phase C) it can be dragged off into a floating modal.
// Fed by the SBP PRINT command over the data_send 'print'/'print_clear' bus.
// Absent from the UI until a file prints something; the X dismisses it
// completely (persisted) until the next PRINT arrives.
function setupPrintWidget(engine) {
    var STORAGE_KEY = "fabmo_print_output";
    var MAX_LINES = 200; // hard cap on retained lines

    var widget = document.getElementById("print-widget");
    var latestEl = document.getElementById("print-widget-latest");
    var streamEl = document.getElementById("print-widget-stream");
    var docklineEl = document.getElementById("print-widget-dockline");
    var expandBtn = document.getElementById("print-widget-expand");
    if (!widget || !latestEl) return;

    var lines = []; // newest first
    try {
        var saved = window.localStorage.getItem(STORAGE_KEY);
        if (saved) lines = JSON.parse(saved) || [];
    } catch (e) {
        lines = [];
    }

    // The widget only exists in the UI while a file has printed something and
    // the user hasn't dismissed it. A new PRINT line always brings it back.
    var dismissed = false;

    function updateVisibility() {
        var show = lines.length > 0 && !dismissed;
        widget.classList.toggle("dismissed", !show);
        if (show) layout();
    }

    function persist() {
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(lines));
        } catch (e) {
            // storage full/unavailable — non-fatal, still works in-memory
        }
    }

    function renderStream() {
        if (!streamEl) return;
        if (!lines.length) {
            streamEl.innerHTML = '<div class="print-widget-empty">(no output)</div>';
            return;
        }
        // textContent (not innerHTML) avoids HTML injection from PRINT strings.
        var frag = document.createDocumentFragment();
        for (var i = 0; i < lines.length; i++) {
            var div = document.createElement("div");
            div.className = "print-widget-line";
            div.textContent = lines[i];
            frag.appendChild(div);
        }
        streamEl.innerHTML = "";
        streamEl.appendChild(frag);
        streamEl.scrollTop = 0; // newest (top) in view
    }

    function makeLine(text, isEmpty, incoming) {
        var d = document.createElement("div");
        d.className =
            "print-widget-latest-line" +
            (isEmpty ? " empty" : "") +
            (incoming ? " incoming" : "");
        d.textContent = text;
        return d;
    }

    // Docked single-line "ticker": queue incoming lines and roll them up one at
    // a time so every line in a burst is seen, not just the last. (Collapsing
    // to the most recent line meant intermediate lines were inserted silently.)
    var scrollQueue = [];
    var scrolling = false;
    var SCROLL_MS = 360; // per-line roll duration (>= CSS transition)
    var SCROLL_QUEUE_MAX = 12; // bound lag on huge bursts (the stream has all)

    function setLatestDirect(text, isEmpty) {
        scrollQueue.length = 0;
        scrolling = false;
        latestEl.innerHTML = "";
        latestEl.appendChild(makeLine(text, isEmpty, false));
    }

    function processScrollQueue() {
        if (scrolling || !scrollQueue.length) return;
        if (!isDocked()) {
            // Floating: the modal shows the full stream, so just settle the
            // docked line to the most recent without animating.
            setLatestDirect(scrollQueue[scrollQueue.length - 1], false);
            return;
        }
        scrolling = true;
        var text = scrollQueue.shift();
        // Keep only the current resting line as the outgoing "old" line.
        var all = latestEl.querySelectorAll(".print-widget-latest-line");
        var oldLine = all.length ? all[all.length - 1] : null;
        for (var i = 0; i < all.length - 1; i++) {
            if (all[i].parentNode) all[i].parentNode.removeChild(all[i]);
        }
        var newLine = makeLine(text, false, true);
        latestEl.appendChild(newLine);
        void newLine.offsetWidth; // commit the incoming (below) start position
        if (oldLine) oldLine.classList.add("outgoing");
        newLine.classList.remove("incoming"); // transition up into view
        window.setTimeout(function () {
            if (oldLine && oldLine.parentNode) oldLine.parentNode.removeChild(oldLine);
            scrolling = false;
            processScrollQueue(); // roll the next queued line
        }, SCROLL_MS);
    }

    function updateLatest(text, isEmpty, animate) {
        if (!latestEl) return;
        if (!animate || !isDocked()) {
            setLatestDirect(text, isEmpty);
            return;
        }
        scrollQueue.push(text);
        if (scrollQueue.length > SCROLL_QUEUE_MAX) scrollQueue.shift();
        processScrollQueue();
    }

    function render() {
        updateLatest(
            lines.length ? lines[0] : "(no print output)",
            !lines.length,
            false
        );
        renderStream();
        updateVisibility();
        layout();
    }

    function flash() {
        if (!docklineEl) return;
        docklineEl.style.animation = "none";
        void docklineEl.offsetWidth; // reflow to restart
        docklineEl.style.animation = "print-widget-flash 0.5s ease-in-out 2";
    }

    function addLine(text) {
        var s = String(text);
        lines.unshift(s);
        if (lines.length > MAX_LINES) lines.length = MAX_LINES;
        persist();
        // A file printing output always re-summons a dismissed widget.
        if (dismissed) {
            dismissed = false;
            persistState();
        }
        updateVisibility();
        renderStream();
        updateLatest(s, false, true); // animated scroll-in (docked)
        flash();
        layout();
    }

    function clear() {
        lines = [];
        persist();
        render();
    }

    // ---- Docked placement ---------------------------------------------------
    // The widget sits between the machine-name block (left, in flow) and the
    // mini-DRO (absolute, right). Both have dynamic widths, so measure them and
    // set the widget's left/right to fill the gap.
    var bar = document.querySelector(".tab-bar");
    var leftEl =
        document.querySelector("#left-position-container .svg-container") ||
        document.getElementById("tool-name");
    var miniDro = document.getElementById("right-position-container");
    // The visible yellow keypad button is the #icon_keypad <img>, which is
    // absolutely positioned (right:105%) and rendered to the LEFT of its
    // #man-start container — so measure the icon's own rendered box, not the
    // container, for both the right boundary and the vertical alignment.
    var keypadBtn = document.getElementById("icon_keypad");
    var GAP = 16; // min gap from the machine name
    var RIGHT_PAD = 12; // gap before the keypad button
    var BOTTOM_GAP = 4; // gap above the top bar's bottom edge
    var MAX_WIDTH = 400; // capped docked width

    function layout() {
        if (!widget.classList.contains("docked")) return; // floating: skip
        if (!bar) return;
        var barRect = bar.getBoundingClientRect();
        var leftX = leftEl ? leftEl.getBoundingClientRect().right : barRect.left + 200;
        var rightAnchor = keypadBtn || miniDro;
        var rightRect = rightAnchor ? rightAnchor.getBoundingClientRect() : null;
        var rightX = rightRect ? rightRect.left : barRect.right;
        var rightPx = Math.max(0, barRect.right - rightX + RIGHT_PAD);
        // Pin to the right (against the keypad button) and cap the width, but
        // never run past the machine name on the left.
        var rightEdgeX = barRect.right - rightPx; // widget's right edge
        var available = rightEdgeX - (leftX + GAP); // room before the machine name
        var width = Math.min(MAX_WIDTH, available);
        widget.style.left = "auto";
        widget.style.right = rightPx + "px";
        widget.style.width = Math.max(0, width) + "px";
        // Match the keypad button's visible face vertically. The PNG has
        // transparent padding: the yellow rect starts 55/256 down the image
        // and is 171/256 of its height, so compute that box and size the
        // widget to it (same height, same top edge, same corner treatment).
        var visTop = null;
        var visHeight = null;
        if (keypadBtn && rightRect && rightAnchor === keypadBtn && rightRect.height > 0) {
            visTop = rightRect.top + rightRect.height * (55 / 256);
            visHeight = rightRect.height * (171 / 256);
        }
        if (visTop !== null && visTop >= barRect.top && visTop + visHeight <= barRect.bottom + 2) {
            widget.style.top = Math.round(visTop - barRect.top) + "px";
            widget.style.height = Math.round(visHeight) + "px";
            widget.style.paddingBottom = "0px";
        } else {
            // Keypad missing or off the bar (small screens): fall back to
            // bottom-aligned in the bar as before.
            widget.style.top = "0px";
            widget.style.height = "";
            widget.style.paddingBottom = BOTTOM_GAP + "px";
        }
        // Hide if there isn't enough room to be useful (small screens).
        widget.style.visibility = width < 80 ? "hidden" : "visible";
    }

    window.addEventListener("resize", layout);
    // The keypad button is an <img>; its box isn't final until it loads.
    if (keypadBtn && !keypadBtn.complete) {
        keypadBtn.addEventListener("load", layout);
    }
    if (window.ResizeObserver) {
        var ro = new ResizeObserver(layout);
        if (miniDro) ro.observe(miniDro);
        if (keypadBtn) ro.observe(keypadBtn);
        if (leftEl) ro.observe(leftEl);
    }
    // Recompute after first paint and once more after layout/fonts settle.
    setTimeout(layout, 0);
    setTimeout(layout, 500);

    engine.on("data_send", function (message) {
        if (!message || !message.channel) return;
        if (message.channel === "print") {
            var d = message.data;
            addLine(Array.isArray(d) ? d.join("") : d == null ? "" : d);
        } else if (message.channel === "print_clear") {
            clear();
        }
    });

    // ---- Expand / detach / redock / persistence ----------------------------
    var STATE_KEY = "fabmo_print_widget";
    var gripEl = document.getElementById("print-widget-grip");
    var closeBtn = document.getElementById("print-widget-close");
    // Remember the dock location so the modal can return to the same spot.
    var dockParent = widget.parentNode;
    var dockNext = widget.nextSibling;
    var floatPos = null; // {x, y} of the floating modal

    function isDocked() {
        return widget.classList.contains("docked");
    }

    function persistState() {
        try {
            window.localStorage.setItem(
                STATE_KEY,
                JSON.stringify({
                    floating: widget.classList.contains("floating"),
                    expanded: widget.classList.contains("expanded"),
                    dismissed: dismissed,
                    x: floatPos ? floatPos.x : null,
                    y: floatPos ? floatPos.y : null,
                })
            );
        } catch (e) {
            // non-fatal
        }
    }

    function moveTo(left, top) {
        var w = widget.offsetWidth;
        var h = widget.offsetHeight;
        left = Math.max(4, Math.min(window.innerWidth - w - 4, left));
        top = Math.max(4, Math.min(window.innerHeight - h - 4, top));
        widget.style.left = left + "px";
        widget.style.top = top + "px";
        floatPos = { x: left, y: top };
    }

    // Pull the module off the bar into a floating modal at the given screen
    // position. Re-parents to <body> so it isn't trapped in the bar's stacking
    // context.
    function detach(left, top) {
        widget.classList.remove("docked", "expanded");
        widget.classList.add("floating");
        widget.style.right = "";
        widget.style.width = "";
        widget.style.height = "";
        widget.style.paddingBottom = "";
        widget.style.visibility = "";
        document.body.appendChild(widget);
        renderStream();
        moveTo(left, top);
    }

    // Send the modal back to its original spot in the top bar.
    function redock() {
        widget.classList.remove("floating");
        widget.classList.add("docked");
        widget.style.left = "";
        widget.style.top = "";
        widget.style.width = "";
        if (dockNext && dockNext.parentNode === dockParent) {
            dockParent.insertBefore(widget, dockNext);
        } else {
            dockParent.appendChild(widget);
        }
        floatPos = null;
        layout();
        persistState();
    }

    // Drag the grip: in docked mode, crossing a small threshold detaches into a
    // floating modal; in floating mode it repositions. A plain click (no drag)
    // does nothing, so the grip stays click-safe.
    var GRAB_THRESHOLD = 6;
    var pending = null;
    var dragging = false;

    function onGripDown(e) {
        if (e.button != null && e.button !== 0) return;
        var rect = widget.getBoundingClientRect();
        pending = {
            startX: e.clientX,
            startY: e.clientY,
            offX: e.clientX - rect.left,
            offY: e.clientY - rect.top,
            pointerId: e.pointerId,
        };
        if (gripEl.setPointerCapture) {
            try { gripEl.setPointerCapture(e.pointerId); } catch (err) {}
        }
        e.preventDefault();
    }
    function onGripMove(e) {
        if (!pending) return;
        if (!dragging) {
            if (Math.abs(e.clientX - pending.startX) + Math.abs(e.clientY - pending.startY) < GRAB_THRESHOLD) {
                return;
            }
            dragging = true;
            gripEl.style.cursor = "grabbing";
            document.body.style.userSelect = "none";
            if (isDocked()) {
                var rect = widget.getBoundingClientRect();
                detach(rect.left, rect.top);
                // The floating modal differs in size/parent from the docked
                // module, so re-anchor the drag to the grip's position within
                // it (keeps it under the cursor), and re-acquire pointer
                // capture, which re-parenting to <body> releases.
                var wRect = widget.getBoundingClientRect();
                var gRect = gripEl.getBoundingClientRect();
                pending.offX = gRect.left + gRect.width / 2 - wRect.left;
                pending.offY = gRect.top + gRect.height / 2 - wRect.top;
                if (gripEl.setPointerCapture) {
                    try { gripEl.setPointerCapture(pending.pointerId); } catch (err) {}
                }
            }
        }
        moveTo(e.clientX - pending.offX, e.clientY - pending.offY);
    }
    function onGripUp() {
        if (pending && gripEl.releasePointerCapture) {
            try { gripEl.releasePointerCapture(pending.pointerId); } catch (err) {}
        }
        if (dragging) {
            dragging = false;
            gripEl.style.cursor = "";
            document.body.style.userSelect = "";
            persistState();
        }
        pending = null;
    }
    if (gripEl) {
        gripEl.addEventListener("pointerdown", onGripDown);
        gripEl.addEventListener("pointermove", onGripMove);
        gripEl.addEventListener("pointerup", onGripUp);
        gripEl.addEventListener("pointercancel", onGripUp);
    }

    // Expand caret — toggle the docked dropdown.
    if (expandBtn) {
        expandBtn.addEventListener("click", function () {
            if (!isDocked()) return;
            widget.classList.toggle("expanded");
            persistState();
        });
    }
    // Close (X) — dismiss the widget from the UI entirely. It returns the
    // next time a file prints output. A floating modal is redocked first so
    // it reappears in the bar, not hovering mid-screen.
    if (closeBtn) {
        closeBtn.addEventListener("click", function () {
            if (!isDocked()) redock();
            widget.classList.remove("expanded");
            dismissed = true;
            persistState();
            updateVisibility();
        });
    }
    // Click outside collapses the docked dropdown.
    document.addEventListener("click", function (e) {
        if (
            widget.classList.contains("docked") &&
            widget.classList.contains("expanded") &&
            !widget.contains(e.target)
        ) {
            widget.classList.remove("expanded");
            persistState();
        }
    });
    // Keep a floating modal within the viewport on resize.
    window.addEventListener("resize", function () {
        if (widget.classList.contains("floating") && floatPos) {
            moveTo(floatPos.x, floatPos.y);
        }
    });

    // Restore persisted mode/position/expanded state.
    (function restoreState() {
        var st = null;
        try {
            st = JSON.parse(window.localStorage.getItem(STATE_KEY) || "null");
        } catch (e) {
            st = null;
        }
        if (!st) return;
        dismissed = !!st.dismissed;
        if (st.floating) {
            detach(st.x != null ? st.x : 80, st.y != null ? st.y : 80);
        } else if (st.expanded) {
            widget.classList.add("expanded");
        }
    })();

    render();
}

function setupCannedCutHud(engine) {
    var hud = document.getElementById("canned-cut-hud");
    if (!hud) return;

    var elType     = document.getElementById("canned-cut-hud-type");
    var elDiameter = document.getElementById("canned-cut-hud-diameter");
    var elDepth    = document.getElementById("canned-cut-hud-depth");
    var elCutter   = document.getElementById("canned-cut-hud-cutter");
    var elMode     = document.getElementById("canned-cut-hud-mode");
    var elPosition = document.getElementById("canned-cut-hud-position");
    var elState    = document.getElementById("canned-cut-hud-state");

    var visible = false;

    function show() {
        if (visible) return;
        hud.classList.add("visible");
        hud.setAttribute("aria-hidden", "false");
        visible = true;
    }
    function hide() {
        if (!visible) return;
        hud.classList.remove("visible");
        hud.setAttribute("aria-hidden", "true");
        visible = false;
    }

    function fmtIn(v) {
        if (v == null || isNaN(v)) return "—";
        return Number(v).toFixed(4) + '"';
    }

    function shortCutType(type) {
        if (!type) return "—";
        // "circular_bore" → "BORE", future "rectangular_cut" → "RECT", etc.
        var label = String(type).split("_").pop();
        return label.toUpperCase();
    }

    function renderParams(params) {
        if (!params) return;
        elDiameter.textContent = fmtIn(params.diameter);
        elDepth.textContent    = fmtIn(params.depth);
        elCutter.textContent   = fmtIn(params.cutterDiameter);
        elMode.textContent     = params.mode || "—";
    }

    function setState(label, executing) {
        elState.textContent = label;
        if (executing) {
            elState.classList.add("executing");
        } else {
            elState.classList.remove("executing");
        }
    }

    // Live machine position drives the "at" row when the HUD is open.
    engine.on("status", function (status) {
        if (!visible) return;
        if (!status || status.posx == null || status.posy == null) return;
        elPosition.textContent =
            "(" + Number(status.posx).toFixed(3) +
            ", " + Number(status.posy).toFixed(3) + ")";
    });

    engine.on("canned_cut_state", function (payload) {
        if (!payload) return;
        elType.textContent = shortCutType(payload.cutType);
        renderParams(payload.params);

        var reason = payload.reason || "";
        if (payload.state === "idle") {
            hide();
            return;
        }
        // For all non-idle states, the HUD should be visible.
        show();
        if (payload.state === "executing") {
            setState("cutting…", true);
        } else if (payload.state === "active") {
            // "done" comes through with state=active, reason=done — show
            // a brief "ready" indicator to acknowledge completion; the
            // next param adjust or further activity will overwrite it.
            if (reason === "done") {
                setState("ready", false);
            } else {
                setState("active", false);
            }
        }
    });
}

function setupVirtualJoystick(state) {
    var indicator = document.getElementById("joystick-indicator");
    var svg = indicator ? indicator.querySelector("svg") : null;
    var dot = document.getElementById("joystick-dot");
    if (!indicator || !svg || !dot) return;

    var DEADZONE = 0.25;
    var TICK_MS = 50;

    var currentX = 0;
    var currentY = 0;
    var activePointerId = null;
    var tickTimer = null;

    function inManualMode() {
        return dashboard.engine && dashboard.engine.status && dashboard.engine.status.state === "manual";
    }

    function pointerToSvgCoords(evt) {
        // Use the SVG's own CTM so the math respects any responsive scaling
        // applied by the keypad layout. Fall back to bounding-rect math if
        // getScreenCTM returns null (older browsers / detached node).
        var pt;
        if (svg.createSVGPoint && svg.getScreenCTM()) {
            pt = svg.createSVGPoint();
            pt.x = evt.clientX;
            pt.y = evt.clientY;
            var ctm = svg.getScreenCTM();
            if (ctm) {
                var local = pt.matrixTransform(ctm.inverse());
                return { x: local.x, y: local.y };
            }
        }
        var rect = indicator.getBoundingClientRect();
        var nx = (evt.clientX - rect.left) / rect.width;
        var ny = (evt.clientY - rect.top) / rect.height;
        return { x: nx * 2.2 - 1.1, y: ny * 2.2 - 1.1 };
    }

    function setRatiosFromEvent(evt) {
        var p = pointerToSvgCoords(evt);
        // Clamp to unit circle (radial), then apply deadzone.
        var x = p.x;
        var yScreen = p.y; // SVG y grows downward
        var mag = Math.sqrt(x * x + yScreen * yScreen);
        if (mag > 1) {
            x = x / mag;
            yScreen = yScreen / mag;
            mag = 1;
        }
        if (mag < DEADZONE) {
            currentX = 0;
            currentY = 0;
        } else {
            // Map [DEADZONE, 1] -> [0, 1] so the user gets full range with a
            // proportional deadzone, matching the F310's deflection helper.
            var scaled = (mag - DEADZONE) / (1 - DEADZONE);
            currentX = (x / mag) * scaled;
            currentY = (-yScreen / mag) * scaled; // flip back to stick-up = +Y
        }
        // Update dot visually at the raw pointer position (clamped). Showing
        // the dot inside the deadzone too gives natural drag feedback even
        // when no motion is happening yet.
        dot.setAttribute("cx", String(x));
        dot.setAttribute("cy", String(yScreen));
        dot.classList.add("active");
    }

    function sendMotion() {
        if (!inManualMode()) {
            stopDrag(null, true);
            return;
        }
        // Read the keypad speed slider every tick so the user can re-tune
        // mid-drag if they want. axis 'x' picks up the XY slider value.
        var ips = (typeof getManualMoveSpeed === "function" ? getManualMoveSpeed({ axis: "x" }) : null) || 0.1;
        var speed = 60.0 * ips;
        if (currentX === 0 && currentY === 0) {
            dashboard.engine.manualStop("release", "joystick");
            return;
        }
        // Always emit X primary, Y secondary (matches F310 — keeps the axis
        // pair stable across the cardinal/diagonal boundary so the engine
        // does in-place ratio updates instead of axis-swap restarts).
        dashboard.engine.manualStart("X", speed, "Y", speed, currentX, currentY);
    }

    function startDrag(evt) {
        if (!inManualMode()) return;
        if (activePointerId !== null) return;
        if (evt.button !== undefined && evt.button !== 0) return; // left button / primary only
        if (evt.preventDefault) evt.preventDefault();
        activePointerId = evt.pointerId != null ? evt.pointerId : 1;
        state.dragging = true;
        if (indicator.setPointerCapture && evt.pointerId != null) {
            try { indicator.setPointerCapture(evt.pointerId); } catch (e) { /* ignore */ }
        }
        indicator.classList.add("dragging");
        setRatiosFromEvent(evt);
        sendMotion();
        tickTimer = setInterval(sendMotion, TICK_MS);
    }

    function moveDrag(evt) {
        if (activePointerId === null) return;
        if (evt.pointerId != null && evt.pointerId !== activePointerId) return;
        // Lost-release backstop: the dragging pointer is moving with no
        // button down, so its pointerup never reached us. Stop now — the
        // tick loop would otherwise keep heartbeating a live vector.
        if (evt.buttons === 0) {
            console.warn("Joystick: pointer moving with no button down mid-drag - release was lost, stopping");
            stopDrag(evt, false, "buttons_up");
            return;
        }
        if (evt.preventDefault) evt.preventDefault();
        setRatiosFromEvent(evt);
    }

    // reason: how the drag ended, for the engine's manual-gesture log
    // ("release" for a delivered pointerup; anything else is a backstop).
    function stopDrag(evt, silent, reason) {
        if (activePointerId === null) return;
        if (evt && evt.pointerId != null && evt.pointerId !== activePointerId) return;
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
        if (indicator.releasePointerCapture && evt && evt.pointerId != null) {
            try { indicator.releasePointerCapture(evt.pointerId); } catch (e) { /* ignore */ }
        }
        activePointerId = null;
        currentX = 0;
        currentY = 0;
        indicator.classList.remove("dragging");
        // Snap dot back to center.
        dot.setAttribute("cx", "0");
        dot.setAttribute("cy", "0");
        dot.classList.remove("active");
        if (!silent) dashboard.engine.manualStop(typeof reason === "string" ? reason : "release", "joystick");
        // Defer clearing the dragging flag so the next inbound pendant
        // update doesn't race the snap-to-center.
        setTimeout(function () { state.dragging = false; }, 100);
    }

    indicator.addEventListener("pointerdown", startDrag);
    indicator.addEventListener("pointermove", moveDrag);
    indicator.addEventListener("pointerup", function (evt) { stopDrag(evt); });
    indicator.addEventListener("pointercancel", function (evt) { stopDrag(evt, false, "pointercancel"); });
    // Capture taken away (element hidden, another capture, OS gesture): no
    // further events for this pointer will reach the indicator.
    indicator.addEventListener("lostpointercapture", function (evt) { stopDrag(evt, false, "lost_pointer_capture"); });
    // Belt-and-braces for the rare case the pointer is released without an
    // event reaching us (e.g. context menu interception).
    window.addEventListener("blur", function () { stopDrag(null, false, "window_blur"); });
}

function setupKeyboard() {
    var manual = engine.config.machine ? engine.config.machine.manual : {};
    var keyboard = new Keyboard(null, {
        refreshInterval: manual.refresh_interval || 50,
        nudgeTimeout: manual.press_delay != null ? manual.press_delay : 200,
        nudgeRepeatDelay: manual.nudge_repeat_delay,
        nudgeRepeatInterval: manual.nudge_repeat_interval
    });
    keyboard.on("go", function (move) {
        if (move.second_axis) {
            dashboard.engine.manualStart(
                move.axis,
                move.dir * 60.0 * manualSpeedFor(move, getManualMoveSpeed(move) || 0.1),
                move.second_axis,
                move.second_dir * 60.0 * manualSpeedFor(move, getManualMoveSpeed(move) || 0.1)
            );
        } else if (move.axis === "z") {
            // PgUp/PgDn run at the same speed as the keypad's fast Z buttons
            // (machine.manual.z_fast_speed), not the XY speed slider.
            dashboard.engine.manualStart(
                move.axis,
                move.dir * 60.0 * manualSpeedFor(move, engine.config.machine.manual.z_fast_speed || 0.1)
            );
        } else if (move) {
            dashboard.engine.manualStart(move.axis, move.dir * 60.0 * manualSpeedFor(move, getManualMoveSpeed(move) || 0.1));
        }
    });

    keyboard.on("stop", function (evt) {
        dashboard.engine.manualStop((evt && evt.reason) || "release", "keyboard");
    });

    keyboard.on("nudgeCancel", function () {
        dashboard.engine.manualNudgeCancel();
    });

    keyboard.on("nudge", function (nudge) {
        fixedTimeStart = Date.now(); // for measuring keypad response latency
        var speed = manualSpeedFor(nudge, getManualMoveSpeed(nudge));
        var increment = getManualNudgeIncrement(nudge);
        if (nudge.second_axis) {
            dashboard.engine.manualMoveFixed(
                nudge.axis,
                60 * speed,
                nudge.dir * increment,
                nudge.second_axis,
                nudge.second_dir * increment,
                { typematic: !!nudge.typematic }
            );
        } else {
            dashboard.engine.manualMoveFixed(nudge.axis, 60 * speed, nudge.dir * increment, null, null, {
                typematic: !!nudge.typematic,
            });
        }
    });

    return keyboard;
}

// Tooltips on the directional drive buttons must describe the machine
// motion the button actually produces, which the orientation remap can
// change after the HTML is written — so they are derived from the live
// action classes rather than authored statically in the markup.
function refreshKeypadTooltips() {
    $("#keypad .drive-button").each(function () {
        var motions = [];
        var fast = false;
        this.className.split(/\s+/).forEach(function (c) {
            var m = /^([xyzabc])_(pos|neg)(?:_(fast|slow))?$/.exec(c);
            if (!m) return;
            motions.push(m[1].toUpperCase() + (m[2] === "pos" ? "+" : "-"));
            if (m[3] === "fast") fast = true;
        });
        if (!motions.length) return;
        // Diagonal buttons collect their axes in DOM-class order (Y
        // first); present them in conventional X-then-Y order.
        motions.sort(function (a, b) {
            return "XYZABC".indexOf(a.charAt(0)) - "XYZABC".indexOf(b.charAt(0));
        });
        var motion = motions.join(" ");
        var text = fast ? "Move " + motion + " (fast)" : "Move " + motion;
        var key = fast ? "keypad.move_button_fast_tooltip" : "keypad.move_button_tooltip";
        // t() returns the key itself when no dictionary is loaded yet —
        // keep the built-in English text in that case.
        var translated = window.t ? window.t(key, { motion: motion }) : key;
        this.title = translated === key ? text : translated;
    });
}

function setupKeypad() {
    var manual = engine.config.machine ? engine.config.machine.manual : {};
    var keypad = new Keypad("#keypad", {
        refreshInterval: manual.refresh_interval || 50,
        pressTime: manual.press_delay != null ? manual.press_delay : 150,
        nudgeRepeatDelay: manual.nudge_repeat_delay,
        nudgeRepeatInterval: manual.nudge_repeat_interval
    });
    // Apply the user's manual-control orientation mapping (set in
    // Configuration > Layout). Class-swaps the keypad buttons so the
    // physical layout matches where the operator stands.
    KeypadOrientation.apply("#keypad", manual.layout_mapping);
    refreshKeypadTooltips();
    // Rebuild once the translation dictionary arrives (it usually loads
    // after setup) so non-English tooltips replace the English fallback.
    if (window.i18nReady) {
        window.i18nReady.then(refreshKeypadTooltips);
    }
    // Live updates from the Configuration tab arrive via the storage
    // event — when the Layout tab saves a new mapping, it writes the
    // JSON to localStorage which fires this listener in other tabs.
    window.addEventListener("storage", function (ev) {
        if (ev.key !== "fabmo.layout_mapping") return;
        try {
            var newMapping = ev.newValue ? JSON.parse(ev.newValue) : null;
            KeypadOrientation.apply("#keypad", newMapping);
            refreshKeypadTooltips();
        } catch (e) { /* ignore parse errors */ }
    });
    // Make sure the spindle icon is off when entering manual mode
    keypad.on("go", function (move) {
        if (move.second_axis) {
            dashboard.engine.manualStart(
                move.axis,
                move.dir * 60.0 * manualSpeedFor(move, getManualMoveSpeed(move) || 0.1),
                move.second_axis,
                move.second_dir * 60.0 * manualSpeedFor(move, getManualMoveSpeed(move) || 0.1)
            );
        } else if (move.axis === "z_fast") {
            dashboard.engine.manualStart("z", move.dir * 60.0 * manualSpeedFor(move, engine.config.machine.manual.z_fast_speed));
        } else if (move.axis === "z_slow") {
            dashboard.engine.manualStart("z", move.dir * 60.0 * manualSpeedFor(move, engine.config.machine.manual.z_slow_speed));
        } else if (move.axis === "a_fast" || move.axis === "a_slow" || move.axis === "b_fast" || move.axis === "b_slow") {
            // A/B keypad speeds (machine.manual.a_fast_speed etc.) default
            // to 0, which means: fast = the axis jog (rapid) speed, slow =
            // its normal move speed.
            var abAxis = move.axis.charAt(0);
            var abFast = move.axis.slice(2) === "fast";
            var abSpeed =
                engine.config.machine.manual[abAxis + (abFast ? "_fast_speed" : "_slow_speed")] ||
                engine.config.opensbp[(abFast ? "jog" : "move") + abAxis + "_speed"];
            dashboard.engine.manualStart(abAxis, move.dir * 60.0 * manualSpeedFor(move, abSpeed));
        } else if (move) {
            dashboard.engine.manualStart(move.axis, move.dir * 60.0 * manualSpeedFor(move, getManualMoveSpeed(move) || 0.1));
        }
    });

    keypad.on("stop", function (evt) {
        keyPressed = false;
        dashboard.engine.manualStop((evt && evt.reason) || "release", "keypad");
    });

    keypad.on("nudgeCancel", function () {
        dashboard.engine.manualNudgeCancel();
    });

    keypad.on("nudge", function (nudge) {
        var speed = manualSpeedFor(nudge, getManualMoveSpeed(nudge));
        var increment = getManualNudgeIncrement(nudge);
        // var jerk = getManualMoveJerk(nudge);
        fixedTimeStart = Date.now(); // for measuring keypad response latency
        if (nudge.second_axis) {
            dashboard.engine.manualMoveFixed(
                nudge.axis,
                60 * speed,
                nudge.dir * increment,
                nudge.second_axis,
                nudge.second_dir * increment,
                { typematic: !!nudge.typematic }
            );
        } else {
            dashboard.engine.manualMoveFixed(nudge.axis, 60 * speed, nudge.dir * increment, null, null, {
                typematic: !!nudge.typematic,
            });
        }
    });

    $("#keypad").focus();
    return keypad;
}

$(".action-button").on("click", function (evt) {
    // Stop all event propagation immediately
    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation();
    
    console.log("Action button clicked - preventing other handlers");
    
    // Stop any ongoing motion before action
    if (keypad && keypad.going) {
        keypad.stop();
    }
    
    // Clear any touch state
    if (keypad) {
        keypad.touchStartTime = null;
        keypad.currentTouchElement = null;
        keypad.enabled = false; // Disable keypad immediately
    }
    
    // Add a flag to prevent any delayed events
    window._actionButtonClicked = Date.now();
    
    // Get the action from the generic button
    var exitKeypad = true;
    var action = $(this).attr("id");
    switch (
        action // We'll leave keypad to accomplish most of this stuff
    ) {
        case "action-1":
            calledFromModal = "macro2";
            break;
        case "action-2":
            calledFromModal = "macro3";
            break;
        case "action-3":
            calledFromModal = "JH";
            break;
        case "action-4":
            calledFromModal = "macro79";
            break;
        case "action-5": {
            exitKeypad = false;
            var newValue;
            if (dashboard.engine.status.out1 === 0) {
                $("#action-5 img").attr("src", "../img/icon_spindle_on.png");
                newValue = 1;
                $("#action-5").css("background-color", "orangered");
            } else {
                $("#action-5 img").attr("src", "../img/icon_spindle_off.png");
                newValue = 0;
                $("#action-5").css("background-color", "#ce6402");
            }
            // This approach uses the "raw" system of the Manual Runtime so we don't need to leave keypad
            let out = { output: 1, value: newValue };
            dashboard.engine.output(out);
            setTimeout(function () {}, 50);
            break;
        }
    }
    if (exitKeypad) {
        // for most actions we need to exit the keypad
        startManualExit()
            .then(() => {
                dashboard.engine.manualExit();
            })
            .catch((err) => {
                console.error("Error in ManualExit:", err);
            });
    }
});

// Restore the keypad modal from SK "dialog mode" (message shown, action
// buttons and title hidden — see the status.info.message handler). Must run
// on every close path; the modal DOM persists between opens, so anything
// left here shows again the next time the keypad is opened.
function resetKeypadDialogUI() {
    $("#title_goto").css("visibility", "visible");
    $("#action-1").css("visibility", "visible");
    $("#action-2").css("visibility", "visible");
    $("#action-3").css("visibility", "visible");
    $("#action-4").css("visibility", "visible");
    $("#action-5").css("visibility", "visible");
    $(".title-container").css("display", "block");
    $(".manual-drive-message").html("");
    $(".manual-drive-message").hide();
    $(".manual-drive-message").removeClass("blinking-text");
}

// Hand keyboard focus back to the running app when the keypad closes. The
// click that dismisses the keypad often lands on dashboard chrome (the DRO,
// the top bar, the dimmed margin), which leaves focus on the dashboard
// document — and an app that lives on its keyboard (the Console's command
// line) goes dead until the user clicks back into it. Focusing the iframe's
// window restores whatever element was active inside the app.
function refocusAppFrame() {
    var active = document.activeElement;
    // Leave focus alone if the user is already in a dashboard field, or a
    // dashboard dialog is up and wants the keyboard.
    if (active && $(active).is("input, textarea, select, [contenteditable]") && $(active).is(":visible")) {
        return;
    }
    if ($(".newModal").is(":visible")) {
        return;
    }
    var iframe = document.getElementById("app-iframe");
    if (!iframe || !iframe.contentWindow || !$(iframe).is(":visible")) {
        return;
    }
    try {
        iframe.focus();
        iframe.contentWindow.focus();
    } catch (e) {
        // cross-origin or detached frame: nothing to hand focus to
    }
}

$(".manual-drive-exit").on("click", function (evt) {
    // FIXED: Stop all event propagation immediately
    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation();
    
    console.log("Exit button clicked - preventing other handlers");
    
    // Stop any ongoing motion before exiting
    if (keypad && keypad.going) {
        keypad.stop();
    }
    
    // Clear any touch state
    if (keypad) {
        keypad.touchStartTime = null;
        keypad.currentTouchElement = null;
        keypad.enabled = false; // Disable keypad immediately
    }
    
    // Add a flag to prevent any delayed events
    window._exitButtonClicked = Date.now();
    
    // Remove changes for running manual from within a file
    resetKeypadDialogUI();
    $(".axis.at-limit").removeClass("at-limit");
    $("#soft-limit-prompt").hide();
    lastSoftLimitPromptId = null;

    startManualExit()
        .then(() => {
            dashboard.engine.manualExit();
        })
        .catch((err) => {
            console.error("Error in ManualExit:", err);
        });
});

$(".manual-drive-enter").on("click", function () {
    setUpManual()
        .then(() => {
            dashboard.engine.manualEnter();
        })
        .catch((err) => {
            console.error("Error in setUpManual:", err);
        });
});

function showDaisy(callback) {
    if (daisyIsShown) {
        return;
    } else {
        dashboard.hideModal();
        daisyIsShown = true;
        dashboard.showModal({
            title: window.t("status.waiting_title"),
            message: '<i class="fa fa-cog fa-spin" aria-hidden="true" style="font-size:40px;color:#313366" ></i>',
            noButton: true,
            noLogo: true,
        });
    }
}

function hideDaisy(callback) {
    callback = callback || function () {};
    if (!daisyIsShown) {
        return callback();
    }
    daisyIsShown = false;
    dashboard.hideModal();
}

// Click outside the modal keypad to close it  //th: don't know if i like this now that it is done?
const modalKeyPad = document.getElementById("keypad-modal");

function setupSimpleClickOutside() {
    // For clicks in main window outside modal
    document.addEventListener("click", function (event) {
        // Use jQuery's :visible selector - most reliable
        if ($(modalKeyPad).is(":visible") && !modalKeyPad.contains(event.target) && last_state_seen === "manual") {
            console.log("Click outside modal detected");
            checkAndCloseModal();
        }
    });

    // For iframe clicks (detected as window blur). Only a blur that
    // lands focus on an iframe is a click into a dashboard app — the
    // window also blurs when a tablet's on-screen keyboard is shown or
    // hidden, or when the user switches to another application, and
    // neither of those should close the keypad.
    window.addEventListener("blur", function () {
        if ($(modalKeyPad).is(":visible") && last_state_seen === "manual") {
            setTimeout(function () {
                var ae = document.activeElement;
                if (ae && ae.tagName === "IFRAME") {
                    console.log("Focus moved into app iframe - closing modal");
                    checkAndCloseModal();
                }
            }, 50);
        }
    });

    // Prevent modal clicks from bubbling
    modalKeyPad.addEventListener("click", function (e) {
        e.stopPropagation();
    });
}

function checkAndCloseModal() {
    if (last_state_seen === "manual" && $(modalKeyPad).is(":visible")) {
        startManualExit()
            .then(() => {
                dashboard.engine.manualExit();
            })
            .catch((err) => {
                console.error("Error in ManualExit:", err);
            });
    }
}

setupSimpleClickOutside();

// Access slider for using speed up/dn keys (could not make our jquery work for this, need ui version?)
const slider = document.getElementById("manual-move-speed");
function triggerSliderEvent(value) {
    if (slider) {
        slider.value = value;
        const changeEvent = new Event("change");
        slider.dispatchEvent(changeEvent);
        const inputEvent = new Event("input");
        slider.dispatchEvent(inputEvent);
    }
}
// Ensure the slider loses focus after a key-up event to prevent other keys from moving speed
if (slider) {
    slider.addEventListener("keyup", function () {
        slider.blur(); // Remove focus from the slider
    });
}

// Key action from keyboard in Modal Keypad
$(document).on("keydown", function (e) {
    // Letter hotkeys must not care about case: with Caps Lock on (or Shift
    // held) the browser reports "F", not "f", and the hotkey silently died.
    // Only single characters are folded, so "Escape" etc. are untouched.
    var hotkey = e.key && e.key.length === 1 ? e.key.toLowerCase() : e.key;
    // escape key press to quit the engine
    if (e.key === "Escape") {
        // Trigger exit any time the modal is visible. Checking modal
        // visibility avoids being blocked by a stale last_state_seen, which
        // can happen if the dashboard missed early status updates after a
        // page refresh.
        if ($(".manual-drive-modal").is(":visible")) {
            console.warn("ESC key pressed - quitting manual mode.");
            startManualExit()
                .then(() => {
                    dashboard.engine.manualExit();
                })
                .catch((err) => {
                    console.error("Error in ManualExit:", err);
                });
        }
    } else if (hotkey === "k" && e.altKey) {
        // changed to alt but still not very useful, only working outside iframe
        setUpManual();
        // toggle "Fixed" moves — "d" kept as an alias for SB3 muscle
        // memory (Fixed "D"istance). Only while the keypad is up, nothing is
        // being typed, and no jog gesture is live: flipping the mode
        // mid-gesture used to morph a continuous move into a "fixed" one,
        // whose release path never sends the stop (stuck move).
    } else if (hotkey === "f" || hotkey === "d") {
        var typing =
            document.activeElement &&
            (document.activeElement.tagName === "INPUT" ||
                document.activeElement.tagName === "TEXTAREA");
        var gestureLive =
            (typeof keyboard !== "undefined" && keyboard && (keyboard.going || keyboard.interval)) ||
            (typeof keypad !== "undefined" && keypad && (keypad.going || keypad.target));
        if ($(".manual-drive-modal").is(":visible") && !typing && !gestureLive) {
            $(".fixed-switch").trigger("click");
        }
        // increase or decrease speed
    } else if ((e.key === "," || e.key === ".") && e.altKey) {
        // this is the alt+< and alt+> for speed up/dn
        let newSpeed;
        let adder = 0.1;
        if (dashboard.engine.status.unit === "mm") {
            adder = 1.0;
        }
        switch (e.key) {
            case ".":
                newSpeed = parseFloat($("#manual-move-speed").val()) + adder;
                triggerSliderEvent(newSpeed);
                break;
            case ",":
                newSpeed = parseFloat($("#manual-move-speed").val()) - adder;
                triggerSliderEvent(newSpeed);
                break;
        }
        $(".speed_read_out").show();
        $(".speed_read_out").html($("#manual-move-speed").val());
        setTimeout(function () {
            $(".speed_read_out").hide();
        }, 1500);
    // X, Y, Z, A, B, C keys — focus the axis input to enter goto/set mode
    } else if (last_state_seen === "manual" && !e.altKey && !e.ctrlKey && !e.metaKey) {
        var axisKey = e.key.toUpperCase();
        if ("XYZABC".indexOf(axisKey) >= 0) {
            var activeTag = document.activeElement ? document.activeElement.tagName : "";
            // Only intercept if not already typing in an input
            if (activeTag !== "INPUT" && activeTag !== "TEXTAREA") {
                e.preventDefault();
                var axisInput = $("#" + axisKey);
                if (axisInput.length && axisInput.is(":visible")) {
                    axisInput.focus(); // triggers .axi focus handler → sets in_goto_flag
                    $("#keypad").hide();
                    $(".go-to-container").show();
                }
            }
        }
    }
});

// Goto this location
var axisValues = [];
var getAxis = function () {
    $(".axi").each(function () {
        var strings = this.getAttribute("class").split(" ")[0];
        var axis = strings.slice(-1).toUpperCase();
        axisValues.push({
            className: "." + strings,
            axis: axis,
        });
    });
};

$(".go-to").on("mousedown", function (evt) {
    // FIXED: Stop all event propagation and keypad events
    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation();
    
    console.log("Go To button clicked - preventing other handlers");
    
    // Stop any ongoing motion and disable keypad
    if (keypad && keypad.going) {
        keypad.stop();
    }
    
    if (keypad) {
        keypad.touchStartTime = null;
        keypad.currentTouchElement = null;
        keypad.enabled = false;
    }
    
    // Add protection flag
    window._gotoButtonClicked = Date.now();
    
    var move = {};
    $(".modal-axi:visible").each(function () {
        move[$(this).attr("id")] = parseFloat($(this).val());
    });
    dashboard.engine.goto(move);
});

$(".manual-stop").on("mousedown", function () {
    dashboard.engine.manualStop();
});

$(".set-coordinates").on("mousedown", function (evt) {
    // FIXED: Same protection as goto
    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation();
    
    console.log("Set Coordinates button clicked - preventing other handlers");
    
    if (keypad && keypad.going) {
        keypad.stop();
    }
    
    if (keypad) {
        keypad.touchStartTime = null;
        keypad.currentTouchElement = null;
        keypad.enabled = false;
    }
    
    window._setButtonClicked = Date.now();
    
    var move = {};
    $(".modal-axi:visible").each(function () {
        move[$(this).attr("id")] = parseFloat($(this).val());
    });
    dashboard.engine.set(move);
});

$(".fixed-switch input").on("change", function () {
    if ($(".fixed-switch input").is(":checked")) {
        $(".drive-button").addClass("drive-button-fixed");
        $(".slidecontainer").hide();
        $(".fixed-input-container").show();
        $(".fixed-input-container").css("display", "flex");
    } else {
        $(".drive-button").removeClass("drive-button-fixed");
        $(".slidecontainer").show();
        $(".fixed-input-container").hide();
    }
});

$("#manual-move-speed").on("change", function () {
    newDefault = $("#manual-move-speed").val();
    dashboard.engine.setConfig({ machine: { manual: { xy_speed: newDefault } } }, function (err, data) {
        if (err) {
            console.log(err);
        }
    });
});

$(".xy-fixed").on("change", function () {
    keyboard.setEnabled(false);
    newDefault = $(".xy-fixed").val();
    dashboard.engine.setConfig({ machine: { manual: { xy_increment: newDefault } } }, function (err, data) {
        if (err) {
            console.log(err);
        } else {
            engine.config.machine.manual.xy_increment = newDefault;
        }
    });
});

$(".z-fixed").on("change", function () {
    keyboard.setEnabled(false);
    newDefault = $(".z-fixed").val();
    dashboard.engine.setConfig({ machine: { manual: { z_increment: newDefault } } }, function (err, data) {
        if (err) {
            console.log(err);
        } else {
            engine.config.machine.manual.z_increment = newDefault;
        }
    });
});

$(".abc-fixed").on("change", function () {
    keyboard.setEnabled(false);
    newDefault = $(".abc-fixed").val();
    dashboard.engine.setConfig({ machine: { manual: { abc_increment: newDefault } } }, function (err, data) {
        if (err) {
            console.log(err);
        } else {
            engine.config.machine.manual.abc_increment = newDefault;
        }
    });
});

$(".axi").on("click", function (e) {
    e.stopPropagation();
    $("#keypad").hide();
    $(".go-to-container").show();
});

$(".axi").on("focus", function (e) {
    in_goto_flag = true;
    e.stopPropagation();
    var num = parseFloat($(this).val());
    if (!isNaN(num)) {
        $(this).val(num);
    }
    $(this).select();
    keyboard.setEnabled(false);
});

// Restore position from status if field is empty or invalid on blur
$(".axi").on("blur", function () {
    var val = $(this).val();
    if (val === "" || val === "-" || isNaN(parseFloat(val))) {
        var axis = this.id.toLowerCase(); // "X" → "x"
        var pos = dashboard.engine.status["pos" + axis];
        if (pos !== undefined && !isNaN(pos)) {
            var digits = dashboard.engine.status.unit === "mm" ? 2 : 3;
            $(this).val(pos.toFixed(digits));
        }
    }
});

$(".fixed-step-value").on("focus", function (e) {
    e.stopPropagation();
    $(this).select();
    keyboard.setEnabled(false);
});

// Each fixed-distance field gets a pair of small on-screen arrows that step
// it through a ladder of simple sizes (0.001, 0.005, 0.01, 0.05 ...; see
// libs/stepladder.js). The field stays free entry — the arrows are only a
// shortcut. They are on-screen buttons, not the keyboard arrows, because the
// keyboard arrows belong to jogging: they move the tool even while one of
// these fields has focus.
//
// The buttons never take focus (so keyboard jogging carries on as it was)
// and do not go through the field's "change" handler, which turns keyboard
// jogging off for typing. The new distance takes effect at once — nudges read
// engine.config.machine.manual — and is written to the config a beat after
// the last click, so a run of clicks is one write.
var FIXED_STEP_FIELDS = {
    xy: { selector: ".xy-fixed", key: "xy_increment" },
    z: { selector: ".z-fixed", key: "z_increment" },
    abc: { selector: ".abc-fixed", key: "abc_increment" },
};
var fixedStepSaveTimers = {};
function stepFixedField(name, dir) {
    var field = FIXED_STEP_FIELDS[name];
    var $input = $(field.selector);
    var driver = (engine.config && engine.config.driver) || {};
    var ladder = StepLadder.ladderFor(name, dashboard.engine.status.unit, [driver.aam, driver.bam, driver.cam]);
    var next = StepLadder.step($input.val(), dir, ladder);
    if (String(next) === $input.val()) {
        return; // already at that end of the ladder
    }
    $input.val(next);
    if (engine.config && engine.config.machine && engine.config.machine.manual) {
        engine.config.machine.manual[field.key] = next;
    }
    clearTimeout(fixedStepSaveTimers[name]);
    fixedStepSaveTimers[name] = setTimeout(function () {
        var manual = {};
        manual[field.key] = next;
        dashboard.engine.setConfig({ machine: { manual: manual } }, function (err) {
            if (err) {
                console.log(err);
            }
        });
    }, 300);
}
Object.keys(FIXED_STEP_FIELDS).forEach(function (name) {
    var $input = $(FIXED_STEP_FIELDS[name].selector);
    $input.wrap('<span class="fixed-step-wrap"></span>');
    var $arrows = $('<span class="fixed-step-arrows"></span>');
    [1, -1].forEach(function (dir) {
        $('<button type="button" class="fixed-step-arrow" tabindex="-1"></button>')
            .addClass(dir > 0 ? "fixed-step-up" : "fixed-step-down")
            .on("mousedown pointerdown", function (e) {
                e.preventDefault(); // leave focus where it is
            })
            .on("click", function () {
                stepFixedField(name, dir);
            })
            .appendTo($arrows);
    });
    $input.after($arrows);
});

// manual keypad movement
$(".manual-drive-modal")
    .not(".fixed-step-value")
    .on("click", function (e) {
        // Restore position values — use status if field is empty/invalid
        var digits = dashboard.engine.status.unit === "mm" ? 2 : 3;
        ["x", "y", "z", "a", "b", "c"].forEach(function (axis) {
            var $input = $("input.pos" + axis);
            var val = parseFloat($input.val());
            if (isNaN(val)) {
                var pos = dashboard.engine.status["pos" + axis];
                if (pos !== undefined && !isNaN(pos)) {
                    $input.val(pos.toFixed(digits));
                }
            }
        });
        in_goto_flag = false;
        $("#keypad").show();
        $(".go-to-container").hide();
        if ($(event.target).hasClass("fixed-step-value")) {
            keyboard.setEnabled(false);
        } else {
            keyboard.setEnabled(true);
        }
    });

$(".axi").on("keydown", function (e) {
    // Allow: backspace, delete, tab, escape, enter, decimal point, minus, arrows
    if ([8, 9, 13, 27, 46, 110, 190].indexOf(e.keyCode) >= 0 ||
        e.keyCode === 189 || e.keyCode === 109 || // minus key
        (e.keyCode >= 35 && e.keyCode <= 40) ||    // home, end, arrows
        (e.ctrlKey && ["a", "c", "v", "x"].indexOf((e.key || "").toLowerCase()) >= 0)) {
        return;
    }
    // Allow: digits (top row and numpad)
    if ((e.keyCode >= 48 && e.keyCode <= 57) || (e.keyCode >= 96 && e.keyCode <= 105)) {
        return;
    }
    // Axis letter keys — switch to that axis input instead of typing the letter
    var axisKey = e.key.toUpperCase();
    if ("XYZABC".indexOf(axisKey) >= 0) {
        e.preventDefault();
        var axisInput = $("#" + axisKey);
        if (axisInput.length && axisInput.is(":visible")) {
            axisInput.focus();
        }
        return;
    }
    // Block all other keys
    e.preventDefault();
});

$(".axi").keyup(function (e) {
    keyboard.setEnabled(false);
    if (e.keyCode == 13) {
        var move = {};
        $(".modal-axi:visible").each(function () {
            move[$(this).attr("id")] = parseFloat($(this).val());
        });
        // Enter submits the goto — drop focus so the caret doesn't invite
        // arrow-key editing: the status handler re-enables keyboard jogging
        // once the move is underway, so arrows would edit AND jog.
        this.blur();
        dashboard.engine.goto(move);
    }
});

$(".zero-button").on("click", function (evt) {
    // FIXED: Add protection for zero buttons
    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation();
    
    console.log("Zero button clicked - preventing other handlers");
    
    if (keypad && keypad.going) {
        keypad.stop();
    }
    
    if (keypad) {
        keypad.touchStartTime = null;
        keypad.currentTouchElement = null;
    }
    
    window._zeroButtonClicked = Date.now();
    
    var axi = $(this).parent("div").find("input").attr("id");
    var obj = {};
    obj[axi] = 0;
    console.log("zero- ", axi, obj, obj[axi]);
    dashboard.engine.set(obj);
});

$("#connection-strength-indicator").on("click", function (evt) {
    dashboard.launchApp("network-manager");
});

// RIGHT DRO Actions (OUTPUTS, FEEDRATE, SPINDLE-SPEED) .........................................................

// Toggle Outputs
$(".toggle-out").on("click", function (evt) {
    event.stopPropagation();
    // get switch number and trim spaces at beginning and end
    var output = $(this).text().trim(); // get switch number
    var state = $(this).hasClass("on"); // ... and switchstate
    var base_command = "";
    var mult_cmds = [];
    if (state) {
        base_command = "SO ," + output + ", 0";
        // 1 and 2 need to be made permanent so they don't just turn off when toggeled on
        if (output === "1" || output === "2") {
            mult_cmds = [base_command, "SV"].join("\n"); // SV makes permanent
        } else {
            mult_cmds = [base_command].join("\n");
        }
        dashboard.handlers.runSBP(mult_cmds, function (err, result) {
            if (err) {
                console.error("An error occurred:", err);
            } else {
                console.log("The result is:", result);
            }
        });
    }
    if (!state) {
        base_command = "SO ," + output + ", 1";
        if (output === "1" || output === "2") {
            mult_cmds = [base_command, "SV"].join("\n"); // SV makes permanent
        } else {
            mult_cmds = [base_command].join("\n");
        }
        dashboard.handlers.runSBP(mult_cmds, function (err, result) {
            if (err) {
                console.error("An error occurred:", err);
            } else {
                console.log("The result is:", result);
            }
        });
    }
});

// ... get FOCUS out of OVERRIDE BOX if done
var ovBlurTimer;
function startOvBlurTimer() {
    clearTimeout(ovBlurTimer);
    ovBlurTimer = setTimeout(function () {
        $("#override").blur();
    }, 2500);
}
// Listener for focus on the overide input box
$("#override").on("focus", function (evt) {
    startOvBlurTimer();
});
// Listeners for activity in the override input box to restart the timer
$("#override").on("input keypress mousemove", function (evt) {
    startOvBlurTimer();
});
// -------------------------------------------------------------------------------

// UI for FEEDRATE OVERRIDE (%) -------------------------------------------------
// Requested OVERRIDE Feed Rate via setUix process (see uix.js)
var overrideFeedRate = function (new_override) {
    try {
        console.log("----> fr Override Request: " + new_override);
        engine.setUix("fr_override", new_override);
    } catch (error) {
        console.log("Failed to pass new Override: " + error);
    }
};

$("#override").on("change", function (evt) {
    if (engine.status.state != "idle") {
        var new_override = parseFloat($("#override").val());
        // Check against: feedrate override range (G2 firmware caps at 200%)
        if (new_override > 4 && new_override <= 200) {
            overrideFeedRate(new_override);
        }
    }
});

// Listener for focus on the override input box
$("#override").on("focus", function (evt) {
    startOvBlurTimer();
});
// Listeners for activity in the override input box to restart the timer
$("#override").on("input keypress mousemove", function (evt) {
    startOvBlurTimer();
});
// -------------------------------------------------------------------------------

// UI for Spindle Speed (RPM & AMP) -----------------------------------------------
const debouncedChangeSpindleSpeed = debounce(function (new_RPM) {
    changeSpindleSpeed(new_RPM);
}, 1500);
var changeSpindleSpeed = function (new_RPM) {
    try {
        console.log("----> new speed: " + new_RPM);
        engine.setAcc("spindle_speed", new_RPM);
        
        // Round to nearest 25 and update display
        const rounded = Math.round(new_RPM / 25) * 25;
        $("#sp-speed").val(rounded);
    } catch (error) {
        console.log("Failed to pass new RPM: " + error);
    }
};
function debounce(func, delay) {
    let timer;
    return function (...args) {
        clearTimeout(timer);
        timer = setTimeout(() => func.apply(this, args), delay);
    };
}
$(".spindle-speed input").on("input", function () {
    const latestValue = $(this).val();
    $(".spindle-speed input").css("color", "");
    debouncedChangeSpindleSpeed(latestValue);
});
// ... get FOCUS out of SPINDLE BOX if done
var blurTimer;
function startBlurTimer() {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(function () {
        $("#sp-speed").blur();
    }, 3000);
}
// By listening for update in the spindle input box to clear focus
$("#sp-speed").on("input", function () {
    startBlurTimer();
});
// -------------------------------------------------------------------------

// IFRAME COMMUNICATION =====================================================

// This is an exploratory effort to communicate happenings from the dash to the iframe app
// Function to sanitize the data and ensure only serializable properties are included
function sanitizeData(data) {
    const sanitizedData = {};
    for (const key in data) {
        if (Object.prototype.hasOwnProperty.call(data, key)) {
            const value = data[key];
            if (
                typeof value === "string" ||
                typeof value === "number" ||
                typeof value === "boolean" ||
                value === null
            ) {
                sanitizedData[key] = value;
            }
        }
    }
    return sanitizedData;
}

// Add event listener to capture click events in the parent window
document.addEventListener("mousedown", function (event) {
    //console.log("Mouse down on:", event.target);

    // Sanitize the data before sending it via postMessage
    const sanitizedData = sanitizeData({
        type: "click",
        target: event.target.tagName,
        id: event.target.id,
        className: event.target.className,
    });

    // Send the sanitized data to the current iframe
    var iframe = document.getElementById("app-iframe");
    if (iframe) {
        iframe.contentWindow.postMessage(sanitizedData, "*");
    }
});
// -------------------------------------------------------------------------

// ENGINE INTERACTIONS ========================================================

engine.on("authentication_failed", function (message) {
    if (message === "not authenticated") {
        window.location = "#/authentication?message=not-authenticated";
    } else if (message === "kicked out") {
        window.location = "#/authentication?message=kicked-out";
    }
});

engine.on("disconnect", function () {
    if (!disconnected) {
        disconnected = true;
        setConnectionStrength(null);
        // During a software update the update screen owns the display —
        // the generic "Waiting for FabMo" daisy would just talk over it.
        if (!(window.fabmoUpdateScreen && window.fabmoUpdateScreen.active)) {
            showDaisy();
        }
    }
});

engine.on("connect", function () {
    if (disconnected) {
        disconnected = false;
        setConnectionStrength(5);
    }
    hideDaisy(null);
    if (consent === "none") {
        showConsent();
    }
});

function setConnectionStrength(level) {
    var onclass = "on";
    if (level === null) {
        level = 4;
        onclass = "err";
    }
    for (i = 1; i < 5; i++) {
        var bar = $("#cs" + i);
        if (i <= level) {
            bar.attr("class", onclass);
        } else {
            bar.attr("class", "off");
        }
    }
}

// Put the red X over the connection icon while the tool's wifi is turned off.
// Asked on load, on reconnect, and when the engine says the wifi was turned on
// or off ("change" event, topic "wifi"); it does not poll.
function updateWifiOffMark() {
    engine.isWifiOn(function (err, wifion) {
        if (err) {
            return; // not known; leave the icon as it is
        }
        document.getElementById("connection-strength-indicator").classList.toggle("wifi-off", wifion === false);
    });
}

engine.on("change", function (topic) {
    if (topic === "wifi") {
        updateWifiOffMark();
    }
});
engine.on("connect", updateWifiOffMark);
updateWifiOffMark();

var signal_window = [];
signal_window = [3, 3, 3, 3, 3]; // preload circular buffer with 4s
var err_count = 0;

function ping() {
    engine.ping(function (err, time) {
        // 5-point Moving average
        signal_window.push(time);
        if (signal_window.length > 5) {
            signal_window.shift(0);
        }
        var sum = 0;
        for (var i = 0; i < signal_window.length; i++) {
            sum += signal_window[i];
        }
        var avg = sum / signal_window.length;

        if (err) {
            console.error(err);
        } else {
            if (avg < 100) {
                setConnectionStrength(4);
            } else if (avg < 200) {
                setConnectionStrength(3);
            } else if (avg < 400) {
                setConnectionStrength(2);
            } else if (avg < 800) {
                setConnectionStrength(1);
            } else {
                setConnectionStrength(0);
            }
        }
        setTimeout(ping, 2000);
    });
}

ping();

function touchScreen() {
    // Removed: applying overflow-y:scroll + -webkit-overflow-scrolling:touch to
    // #app-client-container on narrow touch screens created a UIScrollView whose
    // gesture recogniser competed with the WebGL canvas's non-passive touchstart
    // listener on iOS. The competition caused iOS to cancel pending tap recognisers
    // for fixed-position elements (nav bar, keypad icon, DRO) — touchstart still
    // fired (elements went :active) but click/focus was never synthesised. The
    // container is overflow:hidden in CSS; the scroll override was fighting that.
}
touchScreen();

$(".icon_sign_out").on("click", function (e) {
    e.preventDefault();
    dashboard.showModal({
        title: window.t("status.logout.title"),
        message: window.t("status.logout.message"),
        okText: window.t("status.yes"),
        cancelText: window.t("status.no"),
        ok: function () {
            // Log out here, explicitly. The login page used to do it as a
            // side effect of being shown, which meant merely opening a link
            // ending in #/authentication ended the session.
            $.ajax({
                url: "/authentication/logout",
                complete: function () {
                    window.location.href = "#/authentication";
                },
            });
        },
        cancel: function () {},
    });
});

// ========================================================================================= CALCULATOR
// Lightweight calculator modal driven by the sidebar Calculator icon, and by
// the single-key "U" shortcut (events.js), which clicks that icon. Backed
// by POST /eval, which uses the OpenSBP parser + evaluator — so expressions
// can include the full math library (SIN, SQRT, ROUND, ...), constants (PI),
// MOD, and references to live variables ($persistent, &temp, %(N), %config.path).
(function () {
    function openCalculator() {
        $(".calc-modal-dim").show();
        $(".calc-modal").show();
        $("#calc-error").hide().text("");
        // Focus expression input, place caret at end of any existing text
        var el = document.getElementById("calc-expr");
        if (el) {
            el.focus();
            var v = el.value;
            el.setSelectionRange(v.length, v.length);
        }
    }
    function closeCalculator() {
        $(".calc-modal").hide();
        $(".calc-modal-dim").hide();
        // Hand the keyboard back to the app, so that after the "U" shortcut
        // typing carries on where it was (the Console's command line, ...).
        try {
            var appFrame = document.getElementById("app-iframe");
            if (appFrame && appFrame.contentWindow) {
                appFrame.contentWindow.focus();
            }
        } catch (e) {
            // no app loaded: nothing to hand back to
        }
    }
    function insertAtCursor(textarea, insertion) {
        var start = textarea.selectionStart, end = textarea.selectionEnd;
        var v = textarea.value;
        textarea.value = v.slice(0, start) + insertion + v.slice(end);
        // Place caret. For things like "POW(,)" / "ATAN2(,)" land between the
        // parens so the user can start typing the first argument.
        var landing = start + insertion.length;
        var m = insertion.match(/\(,/);
        if (m) landing = start + insertion.indexOf("(") + 1;
        textarea.focus();
        textarea.setSelectionRange(landing, landing);
    }
    function calculate() {
        var expr = $("#calc-expr").val();
        $("#calc-error").hide().text("");
        if (!expr || !expr.trim()) {
            $("#calc-result").val("");
            return;
        }
        engine.evalExpression(expr, function (err, data) {
            if (err || !data) {
                $("#calc-result").val("");
                $("#calc-error").text(typeof err === "string" ? err : "Could not evaluate.").show();
                return;
            }
            var v = data.value;
            var rendered;
            if (v === null || v === undefined) {
                rendered = "(undefined)";
            } else if (typeof v === "number") {
                rendered = (Math.abs(v) >= 1e6 || (v !== 0 && Math.abs(v) < 1e-4))
                    ? String(v)
                    : String(Math.round(v * 1e6) / 1e6);
            } else if (typeof v === "object") {
                try { rendered = JSON.stringify(v); } catch (e) { rendered = String(v); }
            } else {
                rendered = String(v);
            }
            $("#calc-result").val(rendered);
        });
    }

    $("#icon_calculator").on("click", function (e) {
        e.preventDefault();
        openCalculator();
    });

    // Accessibility mode: toggled from the nav-bar "aA" button or the
    // sidebar entry (both carry .icon_a11y). Restore stored state now
    // so the chrome class and button indicators are right from the
    // start (the app iframe gets its injection on its own load event).
    $(".icon_a11y").on("click", function (e) {
        e.preventDefault();
        a11y.toggle();
    });
    a11y.apply();
    $(".calc-close").on("click", closeCalculator);
    $(".calc-modal-dim").on("click", closeCalculator);
    $("#calc-button").on("click", calculate);
    $("#calc-expr").on("keydown", function (e) {
        // Enter (without shift) calculates; Shift+Enter inserts newline.
        if ((e.key === "Enter" || e.keyCode === 13) && !e.shiftKey) {
            e.preventDefault();
            calculate();
        } else if (e.key === "Escape") {
            closeCalculator();
        }
    });
    $("#calc-helper").on("change", function () {
        var v = this.value;
        if (!v) return;
        var ta = document.getElementById("calc-expr");
        insertAtCursor(ta, v);
        // Reset dropdown so picking the same item twice still fires.
        this.selectedIndex = 0;
    });
})();

// ========================================================================================= KEYPAD DRAGABILITY
// Keypad Modal Drag Functionality
function makeKeypadDraggable() {
    const modal = document.getElementById("keypad-modal");
    const dragHandle = modal.querySelector(".drag-handle");

    if (!dragHandle) {
        console.warn("Drag handle not found - modal not draggable");
        return;
    }

    let isDragging = false;
    let startX, startY, startLeft, startTop;

    // Constrain modal to stay within viewport
    function constrainToViewport(left, top) {
        const modalRect = modal.getBoundingClientRect();
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;

        left = Math.max(0, Math.min(left, viewportWidth - modalRect.width));
        top = Math.max(0, Math.min(top, viewportHeight - modalRect.height));

        return { left, top };
    }

    // SINGLE drag handle - no conflicts
    dragHandle.addEventListener("mousedown", function (e) {
        if (e.button !== 0) return; // Only left click

        e.preventDefault();
        e.stopPropagation();

        isDragging = true;
        modal.classList.add("dragging");

        const modalRect = modal.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        startLeft = modalRect.left;
        startTop = modalRect.top;

        console.log("Drag start - Modal rect:", modalRect, "Mouse:", { x: startX, y: startY });

        document.addEventListener("mousemove", handleMouseMove);
        document.addEventListener("mouseup", handleMouseUp);
    });

    function handleMouseMove(e) {
        if (!isDragging) return;

        e.preventDefault();

        const deltaX = e.clientX - startX;
        const deltaY = e.clientY - startY;

        let newLeft = startLeft + deltaX;
        let newTop = startTop + deltaY;

        const constrained = constrainToViewport(newLeft, newTop);

        modal.style.left = constrained.left + "px";
        modal.style.top = constrained.top + "px";
        modal.style.right = "auto";
        modal.style.bottom = "auto";
        modal.style.transform = "none";
        modal.style.margin = "0";
    }

    function handleMouseUp(e) {
        if (!isDragging) return;

        console.log("Drag end");
        isDragging = false;
        modal.classList.remove("dragging");

        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
    }

    // Touch support
    dragHandle.addEventListener("touchstart", function (e) {
        e.preventDefault();
        const touch = e.touches[0];
        const mouseEvent = new MouseEvent("mousedown", {
            clientX: touch.clientX,
            clientY: touch.clientY,
            button: 0,
        });
        dragHandle.dispatchEvent(mouseEvent);
    });

    document.addEventListener("touchmove", function (e) {
        if (!isDragging) return;
        e.preventDefault();
        const touch = e.touches[0];
        const mouseEvent = new MouseEvent("mousemove", {
            clientX: touch.clientX,
            clientY: touch.clientY,
        });
        document.dispatchEvent(mouseEvent);
    });

    document.addEventListener("touchend", function (e) {
        if (!isDragging) return;
        e.preventDefault();
        const mouseEvent = new MouseEvent("mouseup", {
            button: 0,
        });
        document.dispatchEvent(mouseEvent);
    });
}

// Initialize drag functionality when modal is shown
function initializeKeypadModal() {
    const modal = document.getElementById("keypad-modal");
    if (modal && !modal.hasAttribute("data-draggable-initialized")) {
        makeKeypadDraggable();
        modal.setAttribute("data-draggable-initialized", "true");
    }
}

// Helper functions to manage the top content
function showSpeedReadout(speed) {
    const speedElement = document.querySelector(".speed_read_out");
    speedElement.textContent = speed;
    speedElement.style.display = "block";
}

function hideSpeedReadout() {
    document.querySelector(".speed_read_out").style.display = "none";
}

function showKeypadMessage(message) {
    const messageElement = document.querySelector(".manual-drive-message");
    messageElement.textContent = message;
    messageElement.style.display = "block";
    // Hide title when showing message
    document.getElementById("title_goto").style.display = "none";
}

function hideKeypadMessage() {
    document.querySelector(".manual-drive-message").style.display = "none";
    // Show title when hiding message
    document.getElementById("title_goto").style.display = "block";
}

// Show/hide the soft authorize overlay over the manual control modal.
// Trigger condition: the manual drawer is visible AND auth_required is on
// AND auth_scope includes manual ("all") AND the machine is not currently
// authorized. While the overlay is up we also disable keypad and keyboard
// jog input so a key press can't slip past pointer-events.
function syncAuthorizeOverlay(status) {
    var $overlay = $(".authorize-overlay");
    var cfg = engine && engine.config && engine.config.machine;
    var scope = (cfg && cfg.auth_scope) || "all";
    var shouldShow =
        $(".manual-drive-modal").is(":visible") &&
        cfg && cfg.auth_required &&
        scope !== "file_only" &&
        !(status && status.auth);
    if (shouldShow) {
        $overlay.show();
        if (typeof keypad !== "undefined" && keypad) keypad.setEnabled(false);
        if (typeof keyboard !== "undefined" && keyboard) keyboard.setEnabled(false);
    } else {
        $overlay.hide();
    }
}

function showSoftLimitPrompt(axis) {
    var $prompt = $("#soft-limit-prompt");
    $prompt.find(".prompt-axis").text(axis);
    $prompt.data("axis", axis);
    $prompt.show();
}

function hideSoftLimitPrompt() {
    $("#soft-limit-prompt").hide();
}

// Bind directly on the prompt — the keypad-modal stops click propagation
// before it reaches `document`, so a delegated handler at the document level
// never fires.
$("#soft-limit-prompt").on("click", ".prompt-allow", function (e) {
    e.stopPropagation();
    var axis = $("#soft-limit-prompt").data("axis");
    if (axis) dashboard.engine.manualSoftLimitOverride(axis);
    hideSoftLimitPrompt();
});

$("#soft-limit-prompt").on("click", ".prompt-cancel", function (e) {
    e.stopPropagation();
    hideSoftLimitPrompt();
});

function showTitle() {
    document.getElementById("title_goto").style.display = "block";
}

function hideTitle() {
    document.getElementById("title_goto").style.display = "none";
}

// ========================================================================================
setUpManual(); // occasionally not getting keypad set from apps, this helps

// ----- Update-available badge -----------------------------------------------
// Mirrors the configuration app's browser-side manifest check (see
// dashboard/apps/configuration.fma/js/configuration.js): the BROWSER fetches
// the public package manifest, so a tool with no internet route of its own
// still learns an update exists. When a newer release is found, the
// Configuration entries in both left menus get a green up-arrow badge
// (.update-available, styled in css/style.css). Install itself lives in the
// configuration app's Software section.
(function () {
    var MANIFEST_URL = "https://www.gofabmo.org/manifest/packages.json";

    function parseVer(v) {
        var p = String(v || "")
            .replace(/^v/i, "")
            .split(".")
            .map(function (n) {
                return parseInt(n, 10) || 0;
            });
        while (p.length < 3) {
            p.push(0);
        }
        return p;
    }

    function verCmp(a, b) {
        var va = parseVer(a),
            vb = parseVer(b);
        for (var i = 0; i < 3; i++) {
            if (va[i] !== vb[i]) {
                return va[i] - vb[i];
            }
        }
        return 0;
    }

    function setBadge(found) {
        $('a[href="#/app/config"]').toggleClass("update-available", !!found);
    }

    // Fallback when the manifest is unreachable (no internet anywhere):
    // a newer package on a USB drive plugged into the tool also earns
    // the badge.
    function checkUSB(currentVersion) {
        $.getJSON("/updater/usb/packages")
            .done(function (resp) {
                var pkgs = (resp && resp.data && resp.data.packages) || [];
                var newer = pkgs.filter(function (p) {
                    return p.product === "fabmo-engine" && p.version && verCmp(p.version, currentVersion) > 0;
                });
                setBadge(newer.length > 0);
            })
            .fail(function () {
                setBadge(false);
            });
    }

    var badgeCheckRunning = false;
    function runBadgeCheck() {
        if (badgeCheckRunning) {
            return;
        }
        badgeCheckRunning = true;
        engine.getVersion(function (err, version) {
            if (err || !version || version.type !== "release" || !version.number) {
                badgeCheckRunning = false;
                return; // dev builds: nothing to compare against
            }
            $.getJSON("/updater/config").always(function (resp) {
                var ucfg = (resp && resp.data && (resp.data.config || resp.data)) || {};
                var platform = ucfg.platform || "raspberry-pi";
                fetch(MANIFEST_URL, { cache: "no-store" })
                    .then(function (r) {
                        return r.json();
                    })
                    .then(function (manifest) {
                        badgeCheckRunning = false;
                        var newer = (manifest.packages || []).filter(function (p) {
                            return (
                                p.product === "FabMo-Engine" &&
                                p.os === "linux" &&
                                p.platform === platform &&
                                verCmp(p.version, version.number) > 0
                            );
                        });
                        setBadge(newer.length > 0);
                    })
                    .catch(function () {
                        badgeCheckRunning = false;
                        checkUSB(version.number);
                    });
            });
        });
    }

    runBadgeCheck();

    // Re-check when a USB drive is plugged in or removed (engine-side
    // watcher emits a "usb_packages" change event).
    engine.on("change", function (topic) {
        if (topic === "usb_packages") {
            runBadgeCheck();
        }
    });
})();

// ----- Software-update progress screen ---------------------------------------
// The configuration app reports update progress via repeated
// fabmo.notifyUpdateStarted calls (dashboard.js routes them here): the FIRST
// call takes over the whole screen — importantly this now happens when the
// user commits to the update, BEFORE the download/upload, so they can't
// wander off and be ambushed by the restart minutes later — and subsequent
// calls move it through stages:
//   downloading/uploading/sending (progress bar; engine still up)
//   → installing → (engine stops answering) restarting → (answers) reload.
// The /version poll that detects the restart is only armed in the
// installing stage: a transient poll timeout during a long download must
// not read as "engine went down" and trigger a premature reload (which
// would destroy the configuration-app iframe driving the update). A
// 'failed' stage tears back down to the live dashboard — before the
// install begins, nothing has changed and bailing out is safe.
// The generic disconnect daisy is suppressed while this is active.
window.fabmoUpdateScreen = (function () {
    var POLL_MS = 2000;
    var POLL_TIMEOUT_MS = 1500;
    var LONG_WAIT_MS = 8 * 60 * 1000;
    var screen = { active: false, stage: null };
    var $overlay = null;
    var startedAt = null;
    var sawDown = false;
    var reloading = false;
    var tickTimer = null;
    var pollTimer = null;

    function t(key, vars) {
        return window.t ? window.t(key, vars) : key;
    }

    function fmtElapsed(ms) {
        var s = Math.floor(ms / 1000);
        var m = Math.floor(s / 60);
        s = s % 60;
        return m + ":" + (s < 10 ? "0" : "") + s;
    }

    function build(info) {
        var version = info.version ? String(info.version) : "";
        $overlay = $(
            '<div id="update-screen">' +
                '<div class="update-screen-box">' +
                '<i class="fa fa-cog fa-spin update-screen-spinner" aria-hidden="true"></i>' +
                '<h2 class="update-screen-title"></h2>' +
                '<div class="update-screen-stage"></div>' +
                '<div class="update-screen-bar" style="display:none;"><div class="update-screen-bar-fill"></div></div>' +
                '<a class="button radius small alert update-screen-dismiss" style="display:none;"></a>' +
                '<div class="update-screen-elapsed"></div>' +
                '<div class="update-screen-notes">' +
                '<div class="update-screen-note-duration"></div>' +
                '<div class="update-screen-note-power"></div>' +
                "</div>" +
                '<div class="update-screen-longwait" style="display:none;">' +
                '<div class="update-screen-longwait-text"></div>' +
                '<a class="button radius small update-screen-reload"></a>' +
                "</div>" +
                "</div>" +
                "</div>"
        );
        $overlay.find(".update-screen-title").text(
            version
                ? t("status.update_screen.title_version", { version: version })
                : t("status.update_screen.title")
        );
        $overlay.find(".update-screen-note-duration").text(t("status.update_screen.note_duration"));
        $overlay.find(".update-screen-note-power").text(t("status.update_screen.note_power"));
        $overlay.find(".update-screen-longwait-text").text(t("status.update_screen.long_wait"));
        $overlay
            .find(".update-screen-reload")
            .text(t("status.update_screen.reload_now"))
            .on("click", function (evt) {
                evt.preventDefault();
                doReload();
            });
        $overlay
            .find(".update-screen-dismiss")
            .text(t("status.update_screen.back_to_dashboard"))
            .on("click", function (evt) {
                evt.preventDefault();
                screen.dismiss();
            });
        $("body").append($overlay);
    }

    // Progress bar: a percentage draws a determinate fill; null shows the
    // indeterminate sweep (download size isn't reported by the updater).
    function setBar(pct) {
        if (!$overlay) {
            return;
        }
        var $bar = $overlay.find(".update-screen-bar");
        var $fill = $overlay.find(".update-screen-bar-fill");
        $bar.show();
        if (pct === null || pct === undefined || !isFinite(pct)) {
            $bar.addClass("indeterminate");
            $fill.css("width", "");
        } else {
            $bar.removeClass("indeterminate");
            $fill.css("width", Math.max(0, Math.min(100, pct)) + "%");
        }
    }

    function hideBar() {
        if ($overlay) {
            $overlay.find(".update-screen-bar").hide().removeClass("indeterminate");
        }
    }

    function setStage(key) {
        if ($overlay) {
            $overlay.find(".update-screen-stage").text(t(key));
        }
    }

    function doReload() {
        if (reloading) {
            return;
        }
        reloading = true;
        setStage("status.update_screen.stage_back");
        // A brief grace period lets the engine finish wiring up sockets, so
        // the reloaded dashboard connects cleanly on the first try.
        setTimeout(function () {
            window.location.reload();
        }, 1500);
    }

    function pollVersion() {
        var controller = window.AbortController ? new AbortController() : null;
        var timer = controller
            ? setTimeout(function () {
                  controller.abort();
              }, POLL_TIMEOUT_MS)
            : null;
        fetch("/version", controller ? { signal: controller.signal, cache: "no-store" } : { cache: "no-store" })
            .then(function (r) {
                if (timer) {
                    clearTimeout(timer);
                }
                if (!r.ok) {
                    throw new Error("http " + r.status);
                }
                return r.json();
            })
            .then(function () {
                if (sawDown) {
                    doReload();
                }
            })
            .catch(function () {
                if (!sawDown) {
                    sawDown = true;
                    setStage("status.update_screen.stage_restarting");
                }
            });
    }

    function tick() {
        if (!$overlay) {
            return;
        }
        var elapsed = Date.now() - startedAt;
        $overlay.find(".update-screen-elapsed").text(t("status.update_screen.elapsed", { time: fmtElapsed(elapsed) }));
        // The manual-reload escape hatch only makes sense once the install
        // is underway; reloading during a slow download would destroy the
        // configuration-app iframe that drives the update.
        if (elapsed > LONG_WAIT_MS && screen.stage === "installing") {
            $overlay.find(".update-screen-longwait").show();
        }
    }

    // Move the screen through a stage. Transfer stages keep the engine-up
    // assumption; "installing" arms the restart detection; "failed" offers
    // the way back to the live dashboard.
    function applyStage(info) {
        var stage = (info && info.stage) || "installing";
        screen.stage = stage;
        switch (stage) {
            case "downloading":
                setStage("status.update_screen.stage_downloading");
                setBar(info && isFinite(info.progress) ? info.progress : null);
                break;
            case "uploading":
                setStage("status.update_screen.stage_uploading");
                setBar(info && isFinite(info.progress) ? info.progress : null);
                break;
            case "sending":
                setStage("status.update_screen.stage_sending");
                setBar(null);
                break;
            case "failed":
                if ($overlay) {
                    $overlay
                        .find(".update-screen-stage")
                        .text(
                            (info && info.message)
                                ? t("status.update_screen.stage_failed_message", { message: info.message })
                                : t("status.update_screen.stage_failed")
                        );
                    $overlay.find(".update-screen-spinner").removeClass("fa-cog fa-spin").addClass("fa-exclamation-triangle");
                    $overlay.find(".update-screen-dismiss").show();
                }
                hideBar();
                if (pollTimer) {
                    clearInterval(pollTimer);
                    pollTimer = null;
                }
                break;
            case "installing":
            default:
                setStage("status.update_screen.stage_installing");
                hideBar();
                if (!pollTimer) {
                    pollTimer = setInterval(pollVersion, POLL_MS);
                }
                break;
        }
    }

    screen.begin = function (info) {
        if (screen.active) {
            screen.update(info);
            return;
        }
        screen.active = true;
        startedAt = Date.now();
        sawDown = false;
        reloading = false;
        build(info || {});
        applyStage(info);
        tick();
        tickTimer = setInterval(tick, 1000);
    };

    screen.update = function (info) {
        if (!screen.active) {
            return;
        }
        applyStage(info);
    };

    // Tear the overlay down and hand the live dashboard back — only valid
    // before the install begins (nothing has changed yet).
    screen.dismiss = function () {
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        if ($overlay) {
            $overlay.remove();
            $overlay = null;
        }
        screen.active = false;
        screen.stage = null;
    };

    return screen;
})();
