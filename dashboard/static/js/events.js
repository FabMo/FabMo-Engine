define(function(require) {
    var $ = require('jquery');
    var toastr = require('./libs/toastr.min');
    var a11y = require('./a11y.js');
    var colapsed;
    var pinRight;


    // Events and keypress handlers in the FabMo-Dashboard

    /********** Layout Resize Functions **********/

    var openDROPush = function() {
        // Accessibility mode zooms #right-menu 1.2x (style.css), so the
        // pushed-aside app needs the scaled panel width cleared.
        var scale = a11y.isEnabled() ? 1.2 : 1;
        $('#right-menu').css('right', '0');
        $('#app-client-container').css('padding-right', Math.round(218 * scale) + 'px');
        $('#app_menu_container').css('padding-right', Math.round(220 * scale) + 'px');
        $('#waiting_container').css('padding-right', Math.round(220 * scale) + 'px');
        $('#right-position-container').addClass('dropped');
     }
     var closeDROPush = function() {
        $('#right-menu').css('right', '-222px');
        $('#app-client-container').css('padding-right', '0px');
        $('#app_menu_container').css('padding-right', '0px');
        $('#waiting_container').css('padding-right', '0px');
        $('#right-position-container').removeClass('dropped');
    }
     var openDROover = function() {
        $('#right-menu').css('right', '0');
        $('#right-position-container').addClass('dropped');
    }
     var closeDROover = function() {
        $('#right-menu').css('right', '-222px');
        $('#right-position-container').removeClass('dropped');
    }
     var setRightMenuBehavior = function() {
        if ($('#right-menu').css('right') === '0px') {
            $("#dro-tab").removeClass("dro-open");
            $("#dro-tab").attr("data-i18n-title", "status.open_dro_tooltip").attr("title", window.t("status.open_dro_tooltip"));
            localStorage.setItem('pinRight', true);
            if ($(window).width() < 900) {
                closeDROover();
            } else {
                closeDROPush();
            }
        } else {
            $("#dro-tab").addClass("dro-open");
            $("#dro-tab").attr("data-i18n-title", "status.close_dro_tooltip").attr("title", window.t("status.close_dro_tooltip"));
            localStorage.setItem('pinRight', false);
            if ($(window).width() < 900) {
                openDROover();
            } else {
                openDROPush();
            }
        }
    }
    var rightMenuLoad = function() {
        pinRight = localStorage.getItem('pinRight');
        if ($(window).width() > 900 && pinRight == "false") {
            $("#dro-tab").addClass("dro-open");
            $("#dro-tab").attr("data-i18n-title", "status.close_dro_tooltip").attr("title", window.t("status.close_dro_tooltip"));
            openDROPush();
        } else if ($(window).width() < 900) {
            $('#app-client-container').css('padding-right', '0px');
            $('#app_menu_container').css('padding-right', '0px');
            $('#waiting_container').css('padding-right', '0px');
            $("#dro-tab").removeClass("dro-open");
            $("#dro-tab").attr("data-i18n-title", "status.open_dro_tooltip").attr("title", window.t("status.open_dro_tooltip"));
        }
    }
    $('.DRO-button').on('click', function(evt) {
        setRightMenuBehavior();
        evt.preventDefault();
    });

    var resizedoc = function() {
        //L & R = width of left & right menus
        var l = 0;
        var r = 0;
        var nav = document.getElementsByClassName('tab-bar')[0];
        //Screen displays based on size
        if(nav.style.display === 'none') {
            $("#left-menu").css({'height' :$(window).height(), 'top' : 0 } );
        } else {
            $("#left-menu").css({'height' :$(window).height() - 56, 'top' : 56 } );
        }

        colapsed = localStorage.getItem('colapsed');

        if ($(window).width() > 640) {
            $("#main").addClass("offcanvas-overlap-right"); //Show Left Menu
            l = parseInt($("#left-menu").css("width")) + 1; //Save left menu size
            if (colapsed === "false" || undefined){
                $("#widget-links-general").removeClass("colapsed"); //Show fulll left hand menu on full screen
                $("#left-menu").removeClass("colapsed"); //Show fulll left hand menu on full screen
                $("#collapse_icon").attr('src', '/img/icon_colapse_r.png');
            }
        } else if ($(window).width()  <= 640) {
            $("#main").addClass("offcanvas-overlap-right"); //Show Left Menu
            $("#widget-links-general").addClass("colapsed"); //Show fulll left hand menu on full screen
            $("#left-menu").addClass("colapsed"); //Show fulll left hand menu on full screen
            $("#collapse_icon").attr('src', '/img/icon_colapse.png');
            l = parseInt($("#left-menu").css("width")) + 1; //Save left menu size
            $('#close_menu').css('display', 'none');
        } else {
            //No left & right menus
            $("#widget-links-general").removeClass("colapsed");
            $("#left-menu").removeClass("colapsed");
            $("#main").removeClass("offcanvas-overlap-right");
            l = 0;
        }
        

        //If wide screen and Right menu
        if (($("#main").hasClass("offcanvas-overlap-left")) && ($("body").width() / parseFloat($("body").css("font-size"))) > 60.063) {
            r = parseInt($("#right-menu").css("width") + 1);
        } else {
            r = 0;
        }

        //Save & calcul right menu size + 1px of margin
        r = r + l;
        if (l > 1) l = l - 1;

        //Set size attribute on div "Main Section"
        $(".main-section, .app-section").css("width", $("body").width() - r + "px");
        $(".main-section, .app-section").css("margin-left", l + "px");
        $(".main-section").css("height", $("#left-menu").height()+ "px");

        //Set size of app container (so footer does not hide content)
        $('.main-section').css('padding-bottom',$('.footBar').css('height'));

        if ($('.axi').is(':focus')){
        } else {
       }
        calcLeftPadding();
    };


    // window.setInterval(function() {
    //     $('.pauseJob').toggleClass('blink');

    // }, 1000);

    var colapseMenu = function() {
        if ($(window).width() > 640){
            colapsed = localStorage.getItem('colapsed');

          if (colapsed  === "true") {
              localStorage.setItem('colapsed', false);
          } else {
              localStorage.setItem('colapsed', true);
          }
        }

        //If menu is colapsed, we remove this property
        if ($("#widget-links-general").hasClass("colapsed")) {
            $("#widget-links-general").removeClass("colapsed");
            $("#left-menu").removeClass("colapsed");
            $("#collapse_icon").attr('src', '/img/icon_colapse_r.png');
            $('.expand-text').hide();
            if ($("body").width() < 640) {
            $('.colapseLeft').show(); // show tinted screen to close menu
            }
        }

        //If menu not colapsed, we colapse it
        else {
            $("#widget-links-general").addClass("colapsed");
            $("#left-menu").addClass("colapsed");
            $(".colapseLeft").hide();
            $("#collapse_icon").attr('src', '/img/icon_colapse.png');
            $(".expand-text").show();
        }
        //Handle collapse of left
        $('.colapseLeft').on('click', function(evt) {
            evt.preventDefault();
            $('.colapseLeft').hide();
            $('#left-menu').addClass("colapsed");
            $('#widget-links-general').addClass("colapsed");
        });

        //As the size of document change, we call this function to ajust main div & app container size
        //resizedoc();
        //If wide screen and Right menu
        calcLeftPadding();
    };

    var calcLeftPadding = function (){///Calculate the width of the left hand menu and adjust main section accordingly
       var l = parseInt($("#left-menu").css("width")); //Save left menu size
        var  r;
        if ($("body").width() / parseFloat($("body").css("font-size")) > 40.063) {
            if (($("#main").hasClass("offcanvas-overlap-left")) && ($("body").width() / parseFloat($("body").css("font-size"))) > 60.063) {
                r = parseInt($("#right-menu").css("width"));
            } else {
                r = 0;
            }

            //Save & calcul right menu size + 1px of margin
            r = r + l;

            //Set size attribute on div "Main Section"
            $(".main-section, .app-section").css("width", $("body").width() - r + "px");
            $(".main-section, .app-section").css("margin-left", l + "px");
            $(".main-section").css("height", $("#left-menu").height() + "px");
        }
    }

    var resizedocclick = function() {
        //Same function that resizedoc(), but inverse the class on ".main-section", because it has not changed yet after the click on "#left-menu" or #right-menu
        var l = 0;
        var r = 0

        if ($("body").width() / parseFloat($("body").css("font-size")) > 40.063) {
            l = parseInt($("#left-menu").css("width")) + 1;
        } else {
            l = 0;
        }

        r = r + l;
        $(".main-section, .app-section").css("width", $("body").width() - r + "px");

        //Resize app-icon container, so the icon are centered
    };

    var slideMenu = function() {
        var startClick = null;
        var endClick = null;

        $("body").on("touchstart", function(event) {
            startClick = event.originalEvent.touches[0].pageX;
        });
    };

//----------------------------------- These two routines are enough to communicate events from dash during running
// Function to handle key events
// evt (optional) is the keyboard event itself, when there is one; keys relayed
// from an app by postMessage come without it.
function handleKeyEvent(key, evt) {
    // Letter hotkeys are case-insensitive (Caps Lock / Shift report "K", not
    // "k"). Only single characters are folded; symbols and "Escape" pass
    // through unchanged.
    if (typeof key === "string" && key.length === 1) {
        key = key.toLowerCase();
    }
    switch (key) {
        case "+":
            var $spinner = $('.spindle-speed input');
            $spinner.val(parseInt($spinner.val(), 10) + 100);
            $spinner.trigger('input');
            break;
        case "_":
            var $spinner = $('.spindle-speed input');
            $spinner.val(parseInt($spinner.val(), 10) - 100);
            $spinner.trigger('input');
            break
        case ">":
            var $frOverride = $('#override');
            var newVal = Math.min(parseInt($frOverride.val(), 10) + 5, 200);
            $frOverride.val(newVal);
            $frOverride.trigger('change');
            break;
        case "<":
            var $frOverride = $('#override');
            var newVal = Math.max(parseInt($frOverride.val(), 10) - 5, 5);
            $frOverride.val(newVal);
            $frOverride.trigger('change');
            break;
        case "Escape":
            if ($(".manual-drive-modal").is(":visible")) {
                $(".manual-drive-exit").trigger("click");
            }
            break;
        case "x":
        case "y":
        case "z":
        case "a":
        case "b":
            if ($(".manual-drive-modal").is(":visible")) {
                $("#" + key.toUpperCase()).focus().select();
            }
            break;
        case "k":
            // Only open the keypad — use Escape to close
            var now = Date.now();
            if (window._lastKeypadToggle && (now - window._lastKeypadToggle) < 500) {
                break;
            }
            if (!$(".manual-drive-modal").is(":visible")) {
                window._lastKeypadToggle = now;
                $(".manual-drive-enter").trigger("click");
                // Pull focus out of app iframe so arrow keys work on the keypad
                window.focus();
                setTimeout(function () { $("#keypad-modal").focus(); }, 300);
            }
            break;
        case "u":
            // Calculator (Sb3's single-key "U"). Opens only; Escape closes.
            // Not with Ctrl/Alt/Cmd held (Ctrl-U is the browser's), not while
            // the keypad is up or something is being typed in the dashboard
            // itself (the calculator's own entry included), and not for an
            // operator, whose menu does not offer the calculator either.
            if (evt && (evt.ctrlKey || evt.altKey || evt.metaKey)) {
                break;
            }
            if ($(".manual-drive-modal").is(":visible") || $(".calc-modal").is(":visible")) {
                break;
            }
            if (window.fabmoUserRole === "operator") {
                break;
            }
            var active = document.activeElement;
            var activeTag = active && active.tagName ? active.tagName.toLowerCase() : "";
            if (activeTag === "input" || activeTag === "textarea" || activeTag === "select" ||
                (active && active.isContentEditable)) {
                break;
            }
            // Pull focus out of the app iframe so the calculator can take it
            window.focus();
            $("#icon_calculator").trigger("click");
            break;
    }
}

// In the main window
window.addEventListener('keyup', function (event) {
    // Handle the keystroke
    //console.log('First Received key: ' + event.key);
    handleKeyEvent(event.key, event);
});
//---------------------------------------------------------------

// Receive parallel events from apps
window.addEventListener('message', function(event) {
    //console.log('Received key: ' + event.data.key);
    // Check the origin of the message
    //    if (event.origin !== 'http://example.com') return;
    handleKeyEvent(event.data.key);
    if (event.data === "refresh-iframes") {
        location.reload();
    }
    //console.log('origin >> ' + event.origin);

});

// Listen for keyup inside the app iframe so global shortcuts work from any app
function attachIframeKeyListener(iframe) {
    try {
        iframe.contentWindow.document.addEventListener('keyup', function (e) {
            var tag = e.target.tagName.toLowerCase();
            if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) {
                return;
            }
            handleKeyEvent(e.key, e);
        });
    } catch (err) {
        // cross-origin or not yet loaded
    }
}

// Watch for the app iframe to appear/change and attach listener on each load
var _lastIframe = null;
var observer = new MutationObserver(function () {
    var iframe = document.getElementById('app-iframe');
    if (iframe && iframe !== _lastIframe) {
        _lastIframe = iframe;
        iframe.addEventListener('load', function () {
            attachIframeKeyListener(iframe);
        });
        attachIframeKeyListener(iframe);
    }
});
observer.observe(document.body, { childList: true, subtree: true });

    /********** Document Ready Init **********/
    function docReady () {
        rightMenuLoad();
        resizedoc();
        //If size of the screen change, we resize the main & app container
        $(window).on('resize', function() {
            resizedoc();
        });

        //Prevent draggin left icon links
        $("#left-menu").on("dragstart", function(evt) {
            evt.preventDefault();
          });

        //Idem if we colapse or un-colapse the right menu
        $("#icon_colapse").on('click', function(evt) {
          evt.preventDefault();
            colapseMenu();
        });

        $('#left-slide-button').on('click', function(evt){
            evt.preventDefault();
            if($('#left-slide-button').hasClass('open')){
                $('#left-slide-button').removeClass('open');
                $('.left-slide-menu').css('width', "46px");
            } else {
                $('#left-slide-button').addClass('open');
                $('.left-slide-menu').css('width', "500px");
            }
        });

        //Define the positions of the dashboard notifications
        toastr.options["positionClass"] = "toast-top-center";
        toastr.options.showMethod = 'slideDown';
        toastr.options.hideMethod = 'slideUp';
        toastr.options.preventDuplicates = false;
        // don't know if we are controlling the duration here or not; can't seem to shorten
        toastr.options.timeOut = 1500; // How long the toast will display without user interaction
        toastr.options.hideDuration = 200;
        toastr.options.closeDuration = 200;


        //Click & Swipe listener
        slideMenu();

        //Remove redirection on forms submit
        $("button[type='submit']").on('click', function() {
            return false; //Override the action of the button, so the user is not redirected to another page (no data lost)
        });

    
    //handle log out

    };

    $(docReady);

    return {
        'resizedocclick': resizedocclick,
        'resizedoc': resizedoc,
        'colapseMenu': colapseMenu,
        'openDROover': openDROover,
        'closeDROover': closeDROover,
        'openDROPush': openDROPush,
        'closeDROPush': closeDROPush
    }
})
