/**
 ***** Main js functionality for SB4 Commands *****  
 **/

 // Main Entry for 2-Letter Commands from the Sb4 Console
function sendCmd(command) {
    //check for focus and if nothing entered, take a shot at this being a re-run of the last file
    if (($('cmd-input').focus) && ($('#cmd-input').val() === '') && (typeof command === 'undefined') && (globals.FIll_In_Open === false)) {  // If nothing entered, take a shot at this being a re-run of the last file
        command = "FL"; // First part of ENTER-ENTER to re-run last file
        processCommandInput(command);
    } else {
        var thisCmd = command || $('#cmd-input').val();
        $('#cmd-input').val('');    // remove after sent or called
        $("#cmd-help").css("visibility","hidden");
        postSbpAction(thisCmd);
        if (typeof fiRememberLast === "function") {
            fiRememberLast(thisCmd);    // for the Fill-In sheet's "Retrieve Last" (fill_in.js)
        }
        // Some Commands Need 'SV' to make permanent because each command run like a file; thus need a multiline version
        var cmd_eval = thisCmd.substring(0,2);
        console.log(thisCmd);
        switch (cmd_eval) {
            case "SF":
            case "VN":
                var mult_cmds=[
                thisCmd,
                'SV'						        // Make Permanent
                ].join("\n");
                fabmo.runSBP(mult_cmds);	        // SEND MULTI >>>  
                break;
            case "VR":
                var mult_cmds=[
                thisCmd,
                'SV'						        // Make Permanent
                ].join("\n");
                fabmo.runSBP(mult_cmds);	        // SEND MULTI >>>  
                break;
            case "VS":
                var mult_cmds=[
                thisCmd,
                'SV'						        // Make Permanent
                ].join("\n");
                fabmo.runSBP(mult_cmds);	        // SEND MULTI >>>  
                break;
            case "JS":
            case "MS":
                var mult_cmds=[
                thisCmd,
                'SV'						        // Make Permanent
                ].join("\n");
                fabmo.runSBP(mult_cmds);	        // SEND MULTI >>>  
                break;
            default:
                fabmo.runSBP(thisCmd);    	        // SEND SIMPLE >>>
                break;
        }
    }        
}   

// For any linked resources, use the fabmo.navigate function to open them
// This is a simplified STANDARD Call FOR doc reference like Tooltip system ... for location in a PDF: ... .pdf#'tag (if correctly saved in the PDF with Word bookmarks)'
function getUsrResource(remote, local) { // just a simplified version of fabmo.navigate for sb4
    fabmo.navigate(
        local,                           // Local fallback
        {target: "_blank"},              // Open in new tab
        remote,                          // Online version
        function(err, result) {
            if (err) {
                console.error("Navigation failed:", err);
            } else {
                console.log("Successfully opened documentation");
            }
        }
    );

  $('#cmd-input').val('');
}

// Display after entry of simple Command in Console
function postSbpAction(action) {
  setTimeout(function() { 
    $("#file_txt_area").text(window.t("sb4.status.running_prefix") + '\n' + "    " + action); },
    200);
}

// True for a text-entry element other than the Sb4 command line / INSERT box:
// inputs, textareas, selects, contenteditable. Used by the focus rule below
// and by the global single-key shortcuts (K, U, +, _) so typing in a card
// field (shop tools, speeds, settings) never triggers them.
function sb4IsTypingTarget(el) {
    if (!el || el === document.body) { return false; }
    if (el.id === "cmd-input" || el.id === "insert-input") { return false; }
    if (el.id === "file_txt_area") { return false; }     // the file window is display only
    var tag = (el.tagName || "").toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable === true;
}
function sb4TypingElsewhere() {
    return sb4IsTypingTarget(document.activeElement);
}

// Working in a Shop Tool: an open shop tool panel (or its camera view) keeps
// the keyboard for as long as the user is pressing things inside it - its
// buttons and drawings as well as its fields - so the command line does not
// take focus back half way through setting up a cut. The last press decides:
// one inside the open tool engages this, one anywhere else (or ESC) ends it.
// The flag is set on the way down (init_setActions.js), ahead of the focus
// change the press causes.
var sb4ShopToolEngaged = false;
function sb4InShopTool(el) {
    return $(el).closest(".ts-st-panel, #st-ar-stage").filter(":visible").length > 0;
}
function sb4ShopToolBusy() {
    return sb4ShopToolEngaged && $(".ts-st-panel:visible, #st-ar-stage:visible").length > 0;
}

// Try and Keep Focus in the Command Input Box; except when it should not be
// Focus rule in the card layout: the command line takes focus back after
// clicks on non-typing space (including card buttons), but never while the
// user is in another field, while a card modal is open, or when the
// command card is hidden. ESC always returns to the command line.
function setSafeCmdFocus(site) {     // too easy to walk on Manual Keypad (not sure why?); so protect
  console.log("got safeCheck", site) // site for debugging flow
    if (globals.FAbMo_state === "manual") {
        return;
    }
    if (sb4TypingElsewhere()) {
        return;
    }
    if (sb4ShopToolBusy()) {
        return;
    }
    if ($(".ts-modal-backdrop:visible").length) {
        return;
    }
    if (!$("#cmd-input").is(":visible")) {
        return;
    }
    if (globals.FIll_In_Open === true) {    // let fill-in keep focus ;;; was problematic with ENTER
        //  $("#fi_1").focus();
        return;
    }
    // Take the keyboard without moving the page: the user may be working in a
    // card further down, and a plain focus() scrolls the command line back
    // into view under them. The line is brought into view when a key is
    // actually typed into it (init_setActions.js).
    sb4FocusQuietly(document.getElementById(globals.INject_inputbox_open ? "insert-input" : "cmd-input"));
}

function sb4FocusQuietly(el) {
    if (!el || document.activeElement === el) { return; }
    try {
        el.focus({ preventScroll: true });
    } catch (e) {
        el.focus();
    }
}

// Bring a field into view if any of it is off screen (no movement if it is all showing)
function sb4ShowField(el) {
    if (!el || !el.getBoundingClientRect) { return; }
    var r = el.getBoundingClientRect();
    var h = window.innerHeight || document.documentElement.clientHeight;
    if (r.top < 0 || r.bottom > h) {
        el.scrollIntoView({ block: "center" });
    }
}

function getLastJob(callback) {
    // check history to identify last job
    fabmo.getJobHistory({
        start: 0,
        count: 0
    }, function(err, jobs) {
        if (err) {
            console.error(err);
            callback(err, null);
            return;
        }
        var arr = jobs.data;
        var lastJob = arr[0];
        callback(null, lastJob);
    });
}

// Display Fill-In Dialog Box for certain Commands
// (the parameter rows themselves are built in fill_in.js)
function displayFillIn(command, title, info) {
    var fileMode = (title === window.t("sb4.fillin.title_file_ready") ||     // an FP run file case
                    title === window.t("sb4.fillin.title_rerun_ready"));     // an FL run last file case

    $("#fi-modal").toggleClass("fi-file", fileMode);
    if (fileMode) {
        fiClearRows();
        $("#fi_container, #fi_preview_row").hide();
        $('#btn_adv_file').show();
        $('#btn_ok_run').text(window.t("sb4.fillin.ok_run"))
        $('#btn_ok_run').focus();
    } else {
        $("#fi_container, #fi_preview_row").show();
        $('#btn_adv_file').hide();
        $('#btn_ok_run').text(window.t("sb4.fillin.run_command"));
        fiBuildRows(command);
        if (info === "" && fiSetting) {
            info = window.t("sb4.fillin.settings_info");
        }
    }

    $('#fi_cur_info').empty();
    if (info === "") {
        $('#fi_cur_info').append(window.t("sb4.fillin.edit_params_info"))
    } else {
        $('#fi_cur_info').append(info);
    }
    $('#fi_modal_title').empty();
    $('#fi_modal_title').append(title);
    $('#fi-modal').trigger("reset");
    $('#fi-modal').foundation('reveal', 'open');
    globals.FIll_In_Open = true;
    $("#cmd-input").val(command);
    if (!fileMode) {
        fiSync();                    // Command Line shows the command as the sheet has it
    }
    $("#cmd-input").focus();         // put focus here to collect an ENTER as a RUN
}

function getaFile(command) {
    if (globals.usbDrive) {
        fabmo.showUSBFileBrowser({ app: "sb4" }, function(err, result) {
            if(result && result.filePath) {
                // Set the global variable for the file path and name
                window.curFilePath = result.filePath;
                window.curFilename = result.filePath.split('/').pop();
                displayFillIn("", window.t("sb4.fillin.title_file_ready"), window.curFilename);
            }
        });
    } else {
        $("#fi_cur_info").text("");
        $("#cmd-input").val(command);
        $('#file').val('');
        $('#file').trigger('click');        // "downloading" message is shown by the #file change handler, once a file is picked
    }
}
window.getaFile = getaFile;

// Listen for the custom event from usb-browser.js for shifting to computer selection
window.top.document.addEventListener("usbFileSelection", function (event) {
  jQuery("#file").trigger("click");
});


// MAIN COMMAND HANDLER for 2-Letter Commands
function processCommandInput(command) {
    console.log('got first command letter')
    var command = command.trim().toUpperCase();
    if (command.length == 1) {
        switch (command) {
        case "F":
            $("#cmd-input").val(command);
            $("#menu_files").click();
            break;
        case "M":
            $("#cmd-input").val(command);
            $("#menu_moves").click();
            break;
        case "J":
            $("#cmd-input").val(command);
            $("#menu_jogs").click();
            break;
        case "C":
            $("#cmd-input").val(command);
            $("#menu_cuts").click();
            break;
        case "Z":
            $("#cmd-input").val(command);
            $("#menu_zero").click();
            break;
        case "S":
            $("#cmd-input").val(command);
            $("#menu_settings").click();
            break;
        case "V":
            $("#cmd-input").val(command);
            $("#menu_values").click();
            break;
        case "P":
            $("#cmd-input").val(command);
            $("#menu_values").click();
            break;
        case "T":
            $("#cmd-input").val(command);
            $("#menu_tools").click();
            break;
        case "D":
            $("#cmd-input").val(command);
            $("#menu_design").click();
            break;
        case "H":
            $("#cmd-input").val(command);
            $("#menu_help").click();
            break;
        default:
            command = "";
            event.preventDefault();   // ESC as a general clear and update tool
            curLine = "";             // Remove after sent or called
            $(".top-bar").click();    // ... and click to clear any dropdowns
            $("#file_txt_area").text("");
            $("#cmd-input").val(command);
            setSafeCmdFocus();
            break;
        }

    } else if (command.length == 2) {
        // HANDLE COMMANDS (that are direct action single commands; NO STOP for ENTER)                                        
        switch (command) {
        case "JH":
        case "MH":
        case "SA":
        case "SR":
        case "ST":
        case "ZX":
        case "ZY":
        case "ZZ":
        case "ZA":
        case "ZB":
        case "ZC":
        case "Z2":
        case "Z3":
        case "Z4":
        case "Z5":
        case "Z6":
        case "ZT":    
        case "C1":
        case "C2":
        case "C3":
        case "C4":  
        case "C5":  
        case "C6":  
        case "C7":  
        case "C8":  
        case "C9":
            sendCmd(command);
            break;
        case "FP":
            getaFile(command);  // get a file to run
            break;
        case "FL": 
            $("#cmd-input").val(window.t("sb4.status.downloading_file"));  // ... just a little message to show we're working
            fabmo.clearJobQueue(function (err, data) {
                if (err) {
                    cosole.log(err);
                } else {
                    getLastJob(function(err, lastJob) {
                        if (err) {
                            console.error("Error fetching last job:", err);
                        } else {
                            console.log("Last job:", lastJob);
                            if (lastJob && lastJob._id) {
                                fabmo.resubmitJob(lastJob._id, { stayHere: true }, function(err, result) {
                                    if (err) {
                                        console.error("Error resubmitting job:", err);
                                    } else {
                                        console.log("Job resubmitted successfully:", lastJob.name);
                                    }
                                });
                                displayFillIn("", window.t("sb4.fillin.title_rerun_ready"), lastJob.name);
                            } else {
                                console.log("No recent job to rerun.");
                                fabmo.notify("info", window.t("sb4.notify.no_recent_rerun"));
                                $('#cmd-input').val("");    // remove 
                            }
                        }
                    })
                }
            });
            break;
        case "FE":
            getLastJob(function(err, lastJob) {
                if (err) {
                    console.error("Error fetching last job:", err);
                } else {
                    console.log("Last job:", lastJob);
                    if (lastJob && lastJob._id) {
                        fabmo.launchApp('editor', {
                            'job': lastJob._id
                        });
                    } else {
                        console.log("No recent job to edit.");
                        fabmo.notify("info", window.t("sb4.notify.no_recent_edit"));
                        $('#cmd-input').val("");    // remove 
                    }
                }
            })
            break;
        case "FN":
            fabmo.launchApp('editor', {
                'new': true,
                'content': "' Create a new OpenSBP part file here ... (change Language for Gcode)",
                'language': 'sbp'
            });
            break;
        case "FR":
            fabmo.launchApp('job-manager', {
                'tab': "nav-history"
            });
            break;
    }

        // HANDLE COMMANDS (with a FILL-IN sheet)
        switch (Array.from(command)[0]) {
            case "C":
                //if (command === "CN" || command === "C#") {  // let these two filter on through
                //    break;
                //}
            case "T":
            case "S":
            case "P":
            case "V":        
                if (!cmds[command] || !cmds[command].params) {  // nothing to fill in (SA, SR, ..): no sheet
                    break;
                }
                let titleCmd = "", parameters = "";
                titleCmd = command + ": " + cmds[command].name;
                displayFillIn(command, titleCmd, "");
                $("#cmd-input").focus();
                break;
        }

        // HANDLE COMMANDS (misc special command filtering)
        switch (command) {
            case "SI": // obsolete
            // INTERESTING POSSIBLE USE of call to another local server
            //                                                                        // case "TR":                                                             // testing some Node-Red stuff ... **added to this sbp3_commands
            //     let tempip = window.globals.ORigin + ':1880/ui';
            //     getUsrResource(tempip, 'assets/docs/No_Internet.pdf');
            //     break;        
            // DESIGN PAGE TURNED OFF FOR NOW
            case "DE":                                                             // testing some design stuff ... **added to this sbp3_commands
                getUsrResource('http://easel.inventables.com/users/sign_in', 'assets/docs/No_Internet.pdf');
                break;        
            case "DA":
                getUsrResource('https://www.inventables.com/technologies/easel', 'assets/docs/No_Internet.pdf');
                break;
            case "DT":
                //getUsrResource('https://www.tinkercad.com/dashboard', 'assets/docs/No_Internet.pdf'); // also '/join' or '/login'
                getUsrResource('https://www.tinkercad.com/login', 'assets/docs/No_Internet.pdf');
                break;        

            // Need new version of About for SB4
            // case "HA":
            //     // version info for this app from fabmo.js api call to fabmo engine ...  
            //     console.log("at HA");
            //     $('#cmd-input').val('');
            //     fabmo.notify('info', 'About: not getting AppInfo from FabMo');
            //     fabmo.getAppInfo(function(err, info) {
            //         console.log("appinfo " + info); 
            //         fabmo.notify('info', 'About: not getting AppInfo from FabMo');
            //     });
            //     break;
            case "HC":
                getUsrResource('https://shopbottools.com/wp-content/uploads/2025/07/ComRef.pdf', 'docs/ComRef.pdf');   // Testing the online ShopBot Host w/local 
                break;        
            case "HB":
                getUsrResource('https://shopbottools.com/wp-content/uploads/2025/07/Handbook.pdf', 'assets/docs/No_Internet.pdf');   // Testing the online ShopBot Host no local 
                break;        
            // Need to be able to click anywhere to close HL
            case "HL":
                    $('#cmd-input').val('');
                    var cachedConfig = null;
                    // Get the configuration from the tool and update
                    var updateConfig = function() {
                        fabmo.getConfig(function(err, config) {
                            // Update the configuration 
                            cachedConfig = config;
                            document.getElementById('full-config').innerHTML = JSON.stringify(config, null, '   ');
                        });			
                    }
                // Update it
                $('#helpModal').foundation('reveal', 'open');
                updateConfig();
                break;        
            case "HF":
                getUsrResource('https://www.talkshopbot.com/forum/forum.php', 'assets/docs/No_Internet.pdf');
                break;        
            case "HW":
                getUsrResource('https://www.shopbottools.com', 'assets/docs/No_Internet.pdf');
                break;        
            case "HQ":
                getUsrResource('http://docs.handibot.com/doc-output/Handibot2_Unboxing.pdf', 'assets/docs/Handibot 2 MANUAL Unboxing Source_v004.pdf');
                break;        
            case "HS":
                getUsrResource('http://docs.handibot.com/doc-output/Handibot2_Safety.pdf', 'assets/docs/Handibot 2 MANUAL Safe Use Source_v002.pdf');
                break;        
            default:
                var newCommandString = command + ", ";
                $("#cmd-input").val(newCommandString);                        // Set Command letters for default case
                setSafeCmdFocus();
                $("#cmd-help").text("?" + newCommandString.substring(0, 2));  // Show the helper button  
                $("#cmd-help").css("visibility","visible");
                break;
        }
        if ((globals.LIcmds).includes(command)) {  // and if we still have something that is in our list
            return true;
        } else {
            // HANDLE COMMAND: Deal with incorrect second Command key
            let trunkated = command.substring(0, 1);
            $("#cmd-input").val(trunkated);
            return false
        }
    }

    if (command.length > 2) {
        return true;
    }    

}
