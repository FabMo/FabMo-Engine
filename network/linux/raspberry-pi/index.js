var log = require("../../../log").logger("network");
var os = require("os");
var fs = require("fs");
var config = require("../../../config");
var async = require("async");
var child_process = require("child_process");
var exec = child_process.exec;
var util = require("util");
var NetworkManager = require("../../../network_manager").NetworkManager;
var dns = require("dns");

var ifconfig = require("wireless-tools/ifconfig");
var iwconfig = require("wireless-tools/iwconfig");

const commands = require("./commands.js");
const apPolicy = require("./ap_policy.js");

var NETWORK_HEALTH_RETRIES = 8;
// How often the network state is looked at (address history, and whether the
// access point should be up - see ap_policy.js).
var AP_CHECK_INTERVAL = 10000;
// A wifi scan is run only when the list of networks is asked for, and no more
// often than this.
var WIFI_SCAN_MIN_INTERVAL = 10000;

var RaspberryPiNetworkManager = function () {
    this.mode = "unknown";
    this.wifiState = "idle";
    this.ethernetState = "idle";
    this.networks = [];
    this.command = null;
    this.network_health_retries = NETWORK_HEALTH_RETRIES;
    this.network_history = {};
    this.networkInfo = {
        wireless: null,
        wired: null,
    };
};
util.inherits(RaspberryPiNetworkManager, NetworkManager);

// Sanitize a user-supplied name into a valid hostname label (RFC 952/1123).
function sanitizeHostname(name) {
    return (name || "")
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "")
        .substring(0, 63) || "fabmo";
}

// Keep /etc/hosts in sync with the running hostname so sudo can resolve it.
function updateHostsFile(hostname, callback) {
    var entry = "127.0.1.1\t" + hostname;
    // Replace existing 127.0.1.1 line, or append if absent
    var cmd =
        "grep -q '^127\\.0\\.1\\.1' /etc/hosts " +
        "&& sed -i 's|^127\\.0\\.1\\.1.*|" + entry + "|' /etc/hosts " +
        "|| echo '" + entry + "' >> /etc/hosts";
    exec(cmd, function (err) {
        if (err) {
            log.warn("Could not update /etc/hosts: " + err.message);
        }
        callback();
    });
}

// Make avahi-daemon advertise <hostname>.local.
// Does nothing when the name is already set: restarting avahi-daemon takes
// the tool off mDNS for a few seconds, and this runs on every engine start.
function setAvahiHostname(hostname, callback) {
    var AVAHI_CONF = "/etc/avahi/avahi-daemon.conf";
    fs.readFile(AVAHI_CONF, "utf8", function (readErr, content) {
        var current = readErr ? null : /^host-name=(.*)$/m.exec(content);
        if (current && current[1].trim() === hostname) {
            return callback();
        }
        exec("sed -i 's|^host-name=.*|host-name=" + hostname + "|' " + AVAHI_CONF, function (sedErr) {
            if (sedErr) log.warn("Could not update avahi-daemon.conf: " + sedErr.message);
            exec("systemctl restart avahi-daemon", function (avahiErr) {
                if (avahiErr) log.warn("Could not restart avahi-daemon: " + avahiErr.message);
                callback();
            });
        });
    });
}

RaspberryPiNetworkManager.prototype.set_serialnum = function (callback) {
    log.info("SETTING FabMo Serial Number from R-Pi for machine_id and SSID");
    // engine_id = RPi serial with zeros stripped; permanent hardware identifier.
    // machine_id = "FabMo-" + first-6-chars of engine_id; permanent, never changes.
    // machine_name = user-friendly name; defaults to machine_id; drives SSID and Avahi .local.
    exec("cat /proc/cpuinfo | grep Serial | cut -d ' ' -f 2", function (err, result) {
        if (err) {
            config.engine.update({ machine_id: "fabmo-unknown" }, callback);
        } else {
            log.debug("At RPI naming from SerialNum - ");
            result = result.split("0").join("").split("\n").join("").trim();
            log.debug("modifiedSerial- " + result);

            var trunc_result = result.length > 6 ? result.substring(0, 6) : result;
            var machine_id = "FabMo-" + trunc_result;
            var updates = {
                engine_id: result,
                machine_id: machine_id,
            };
            // Default machine_name to machine_id; preserve any name the user has already set
            if (!config.engine.get("machine_name")) {
                updates.machine_name = machine_id;
            }

            config.engine.update(updates, function (err) {
                if (err) {
                    log.error("Failed to update engine config: " + err.message);
                    return callback(err);
                }
                log.info("Updated engine_id, machine_id" + (updates.machine_name ? ", machine_name" : ""));
                // Set hostname so Avahi advertises <machine_name>.local
                var initial_name = updates.machine_name || config.engine.get("machine_name") || machine_id;
                var initial_h = sanitizeHostname(initial_name);
                exec("hostnamectl set-hostname " + initial_h, function (hostnameErr) {
                    if (hostnameErr) {
                        log.warn("Could not set hostname: " + hostnameErr.message);
                        return callback(null, machine_id);
                    }
                    log.info("Hostname set to " + initial_h);
                    updateHostsFile(initial_h, function () {
                        // Also re-apply avahi-daemon.conf so the .local name survives updates
                        setAvahiHostname(initial_h, function () {
                            callback(null, machine_id);
                        });
                    });
                });
            });
        }
    });
};

// return an object containing {ipaddress:'',mode:''}
//   interface - Interface name to get the info for
//    callback - Called back with the info or error if there was an error
RaspberryPiNetworkManager.prototype.getInfo = function (interface, callback) {
    ifconfig.status(interface, function (err, ifstatus) {
        if (err) return callback(err);
        iwconfig.status(interface, function (err, iwstatus) {
            if (err) return callback(err);
            callback(null, {
                ssid: iwstatus.ssid || "<Unknown>",
                ipaddress: ifstatus.ipv4_address,
                mode: iwstatus.mode,
            });
        });
    });
};

RaspberryPiNetworkManager.prototype.getWifiIp = function (ssid, callback) {
    const getIpCommand = `nmcli -t -f IP4.ADDRESS dev show wlan0`;
    exec(getIpCommand, (err, stdout, stderr) => {
        if (err) {
            console.error(`Error getting IP address: ${stderr}`);
            return callback(err);
        }
        const ipAddress = stdout.trim().split("/")[0]; // Extract the IP address
        if (ipAddress) {
            callback(null, ipAddress);
        } else {
            callback(new Error("IP address not found"), null);
        }
    });
};

// Return a list of IP addresses (the local IP for all interfaces)
RaspberryPiNetworkManager.prototype.getLocalAddresses = function () {
    var retval = [];
    // eslint-disable-next-line no-undef
    interface.array.forEach((interface) => {
        retval.push(interface[0].address);
    });
    retval.shift();
    return retval;
};

//=========================================================================================

// Get the current "scan results"
// (A list of wifi networks that are visible to this client)
//   callback - Called with the network list or with an error if error
RaspberryPiNetworkManager.prototype.getNetworks = function (callback) {
    // "--rescan no": list what the last scan found. Left to itself nmcli starts
    // a scan of its own whenever the list is more than 30 s old.
    exec("nmcli -t -f IN-USE,BSSID,SSID,SIGNAL,SECURITY dev wifi list --rescan no", (err, stdout, stderr) => {
        if (err) {
            callback(err);
            return;
        }
        const networks = stdout
            .split("\n")
            .filter(Boolean)
            .map((line) => {
                const match = line.match(/([^:]*):((?:[^:\\]|\\.)*):((?:[^:\\]|\\.)*):([^:]*):(.*)/);
                if (!match) {
                    return null;
                }
                const [, inUse, bssid, ssid, signal, security] = match;
                let signalLevel = parseInt(signal, 10);
                signalLevel = isNaN(signalLevel) ? 0 : signalLevel; // default to 0 if not a number
                return {
                    bssid: bssid.replace(/\\/g, ""), // remove backslashes
                    ssid: ssid.replace(/\\/g, ""),
                    signalLevel,
                    flags: security,
                };
            })
            .filter(Boolean); // remove nulls

        callback(null, networks);
    });
};

// Intiate a wifi network scan (site survey)
//   callback - Called when scan is complete (may take a while) or with error if error
RaspberryPiNetworkManager.prototype.scan = function (callback) {
    exec("nmcli dev wifi rescan", (err, stdout, stderr) => {
        if (err) {
            callback(err);
            return;
        }
        callback(null);
    });
};

RaspberryPiNetworkManager.prototype.returnWifiNetworks = function () {
    this.scan(
        // eslint-disable-next-line no-unused-vars
        function (err, data) {
            if (!err) {
                this.getNetworks(
                    function (err, data) {
                        if (!err) {
                            this.networks = [];
                            var new_network_names = [];
                            for (var i in data) {
                                var ssid = data[i].ssid;
                                var found = false;
                                for (var j in this.networks) {
                                    if (this.networks[j].ssid === ssid) {
                                        found = true;
                                        break;
                                    }
                                }
                                if (!found) {
                                    new_network_names.push(ssid);
                                    this.networks.push(data[i]);
                                }
                            }
                        }
                    }.bind(this)
                );
            }
        }.bind(this)
    );
};

RaspberryPiNetworkManager.prototype.checkWifiHealth = function () {
    var interfaces = os.networkInterfaces();

    this.network_history = {};
    Object.keys(interfaces).forEach(
        function (interface) {
            if (interface !== "lo") {
                if (interfaces[interface]) {
                    this.network_history[interface] = interfaces[interface][0].address;
                }
            }
        }.bind(this)
    );

    // Check if wlan0 exists and get current SSID from system
    if (interfaces.wlan0) {
        exec("nmcli -t -f active,ssid dev wifi list --rescan no | grep '^yes' | cut -d: -f2", (err, stdout) => {
            if (!err && stdout.trim()) {
                const fullOutput = stdout.trim();
                const currentSSID = fullOutput.split("\n")[0]; // Get only the first line (WiFi SSID)

                // Store only the clean SSID for network_history
                this.network_history.wlan0 = this.network_history.wlan0 + "," + currentSSID;

                // Log the full output for debugging
                // log.debug("Full nmcli output: " + fullOutput);
                // log.debug("Extracted WiFi SSID: " + currentSSID);
            }
        });
    }

};


RaspberryPiNetworkManager.prototype.confirmIP = function (callback) {
    var wlan0Int;
    var attempts = 20; //15; //30; //60    // time it takes to chek for IP
    var counter = 0;
    var interval = setInterval(function () {
        var interfaces = os.networkInterfaces();
        wlan0Int = interfaces.wlan0;

        if (counter == attempts || wlan0Int) {
            if (counter == attempts) {
                var error = "Error connecting, please try again";
                clearInterval(interval);
                callback(error);
            } else {
                if (wlan0Int[0].family === "IPv6") {
                    counter++;
                } else {
                    clearInterval(interval);
                    callback(null, wlan0Int[0].address);
                }
            }
        } else {
            counter++;
        }
    }, 1000);
};

// Turns off all Wifi; this includes AP and Station modes (may not want to use)
RaspberryPiNetworkManager.prototype._disableWifi = function (callback) {
    log.info("Disabling wifi...");
    async.series(
        [
            // Stop the hostapd service
            function (callback) {
                exec("systemctl stop hostapd", function (err, result) {
                    if (err) {
                        log.warn(`Error stopping hostapd: ${err}`);
                        callback(err);
                    } else {
                        callback(null, result);
                    }
                });
            },
            // Disable the WiFi interface using nmcli
            function (callback) {
                exec(`nmcli radio wifi off`, function (err, result) {
                    if (err) {
                        log.warn(`Error disabling wifi with nmcli: ${err}`);
                        callback(err);
                    } else {
                        callback(null, result);
                    }
                });
            },
            // Bring down the WiFi interface using ifconfig
            function (callback) {
                ifconfig.down("wlan0", function (err, result) {
                    if (err) {
                        log.warn(`Error bringing down wifi interface: ${err}`);
                        callback(err);
                    } else {
                        log.info("Wifi disabled.");
                        callback(null, result);
                    }
                });
            },
        ],
        function (err, results) {
            callback(err, results);
        }
    );
};

// Join a WiFi network
RaspberryPiNetworkManager.prototype.joinWifiNetwork = function (ssid, password, callback) {
    log.info(`Joining WiFi network: ${ssid}`);
    commands.joinWifiNetwork(ssid, password, (err, result) => {
        if (err) {
            log.error(`Failed to join WiFi network ${ssid}:`, err);
            return callback(err);
        }
        log.info(`Successfully joined WiFi network ${ssid}`);
        // Store SSID in network_history with a different key
        this.network_history.current_ssid = ssid;
        // Or create a comma-separated list
        if (!this.network_history.ssid_list) {
            this.network_history.ssid_list = ssid;
        } else {
            // Avoid duplicates
            const ssids = this.network_history.ssid_list.split(", ");
            if (!ssids.includes(ssid)) {
                this.network_history.ssid_list = ssid + ", " + this.network_history.ssid_list;
            }
        }
        callback(null, result);
    });
};

// Forget a WiFi network
RaspberryPiNetworkManager.prototype.forgetWifi = function (ssid, callback) {
    log.info(`Forgetting WiFi network: ${ssid}`);
    commands.forgetWifiNetwork(ssid, (err, result) => {
        if (err) {
            log.error(`Failed to forget WiFi network ${ssid}:`, err);
            return callback(err);
        }
        log.info(`Successfully forgot WiFi network ${ssid}`);
        callback(null, result);
    });
};

//=========================================================================================

// Do the actual work of dropping out of AP mode
//   callback - Callback called when AP mode has been exited or with error if error
RaspberryPiNetworkManager.prototype._unjoinAP = function (callback) {
    commands.stopAP((err) => {
        if (err) {
            log.error("Failed to stop AP mode:", err);
            return callback ? callback(err) : undefined;
        }
        log.info("AP mode stopped successfully.");
        //this.takeDown("wlan0_ap", callback); // Ensure this does not conflict with stopAP
        if (callback) {
            callback(null);
        }
    });
};

// Do actual work of restarting AP mode (this is the workhorse function)
//   callback - Callback called when AP mode has been entered or with error if error
RaspberryPiNetworkManager.prototype._joinAP = function (callback) {
    // eslint-disable-next-line no-unused-vars
    commands.startAP((err, result) => {
        if (callback) {
            callback(err || null);
        }
    });
};

// Apply the wifi configuration.  If in AP, drop out of AP (and wifi config will be applied automatically)
// If in station mode, join the wifi network specified in the network configuration.
// Function returns immediately
RaspberryPiNetworkManager.prototype.applyWifiConfig = function () {
    var network_config = config.engine.get("network");
    switch (network_config.wifi.mode) {
        case "ap":
            this._unjoinAP();
            break;
        case "station":
            if (network_config.wifi.wifi_networks.length > 0) {
                var network = network_config.wifi.wifi_networks[0];
                this.joinWifi(network.ssid, network.password);
            } else {
                log.warn("No wifi networks defined.");
            }
            break;
        case "off":
            this.disableWifi();
            break;
    }
};

/*
 * PUBLIC API BELOW HERE
 */

// Initialize the network manager.  This kicks off the state machines that process commands from here on out
// Programmatically speaking, this is the entry point for the network manager; DO REGULAR CHECKS !
RaspberryPiNetworkManager.prototype.init = function () {
    let apModeEnabled = config.engine.get("network").wifi.enabled;
    if (apModeEnabled === undefined) {
        apModeEnabled = true; // Default to enabled
        const networkConfig = config.engine.get("network") || {};
        networkConfig.wifi = networkConfig.wifi || {};
        networkConfig.wifi.enabled = true; // Default to true
        config.engine.set("network", networkConfig, (err) => {
            if (err) {
                console.error("Failed to update network configuration:", err);
            } else {
                console.log("Network configuration updated successfully.");
            }
        });
    }

    // The access point is a fallback (see ap_policy.js): it is not started
    // here. The check below brings it up once the tool has been without
    // Ethernet and without a joined wifi network for a few checks, and takes
    // it down again when either is there.
    if (apModeEnabled) {
        log.info("AP mode is allowed: it will come up only if no other network is connected.");
    } else {
        log.info("AP mode is turned off. It will not be started.");
    }
    this._apState = apPolicy.newState();
    this._apHeld = false; // set when the user asks for the access point explicitly
    this._apBusy = false;
    commands.apNoAutoconnect((err) => {
        if (err) {
            log.debug("Could not turn off autoconnect on wlan0_ap (no such profile yet?): " + err.message);
        }
    });

    // Wifi scans are NOT run from this timer any more. A scan pulls the one
    // radio off its channel, and one every 10 seconds, for as long as the
    // engine ran, was a steady disturbance to a joined network and to the
    // access point. The list is refreshed when someone asks for it (see
    // getAvailableWifiNetworks).
    setInterval(() => {
        this.checkWifiHealth();
        this._checkApPolicy();
    }, AP_CHECK_INTERVAL);
};

// Tell the dashboard that the wifi was turned on or off. It then asks for the
// state itself (GET /network/wifi/wifion).
RaspberryPiNetworkManager.prototype._announceWifiChange = function () {
    var machine = require("../../../machine").machine;
    if (machine) {
        machine.emit("change", "wifi");
    }
};

// Notice the wifi being turned on or off outside the engine (the Pi's desktop,
// nmcli). wlan0 reads "unavailable" while the radio is off.
//   states - output of commands.deviceStates
RaspberryPiNetworkManager.prototype._noteWifiRadio = function (states) {
    var off = /^wlan0:unavailable/m.test(states);
    if (this._wifiRadioOff !== undefined && this._wifiRadioOff !== off) {
        this._announceWifiChange();
    }
    this._wifiRadioOff = off;
};

// One pass of the access-point fallback policy: look at what is connected,
// ask ap_policy what to do, and do it.
RaspberryPiNetworkManager.prototype._checkApPolicy = function () {
    if (this._apBusy) {
        return;
    }
    var wifi = (config.engine.get("network") || {}).wifi || {};
    var settings = { allowed: wifi.enabled !== false, held: !!this._apHeld };
    commands.deviceStates((err, states, carrier) => {
        if (err) {
            return; // NetworkManager not answering; try again next time
        }
        this._noteWifiRadio(states);
        var seen = apPolicy.readDeviceStates(states, carrier);
        var action = apPolicy.decide(this._apState, settings, seen);
        if (!action) {
            return;
        }
        this._apBusy = true;
        var done = (actionErr) => {
            this._apBusy = false;
            if (actionErr) {
                // Normal right after power-on, before NetworkManager has seen
                // the interface. The next check tries again.
                log.warn("Access point: could not bring it " + action + " (" + (actionErr.message || actionErr) + ")");
            }
        };
        if (action === "up") {
            log.info(
                settings.held
                    ? "Access point: starting it (asked for from the network settings)."
                    : "Access point: no Ethernet and no joined wifi network - starting it so the tool can be reached."
            );
            commands.startAP(done, { keepSetting: true });
        } else {
            log.info(
                settings.allowed
                    ? "Access point: " +
                          (seen.ethernet ? "Ethernet" : "a wifi network") +
                          " is connected - taking it down."
                    : "Access point: turned off in the network settings - taking it down."
            );
            commands.apDown(done);
        }
    });
};

// Get a list of the available wifi networks.  (The "scan results")
//   callback - Called with list of wifi networks or error if error
//   The list handed back is the one from the last scan. If that is more than
//   WIFI_SCAN_MIN_INTERVAL old a new scan is started, and its results are
//   there for the next call (the network settings page asks repeatedly while
//   it is open). Nothing scans while nobody is asking.
RaspberryPiNetworkManager.prototype.getAvailableWifiNetworks = function (callback) {
    var now = Date.now();
    if (!this._lastWifiScan || now - this._lastWifiScan >= WIFI_SCAN_MIN_INTERVAL) {
        this._lastWifiScan = now;
        this.returnWifiNetworks();
    }
    callback(null, this.networks);
};

// Enable the wifi
//   callback - Called when wifi is enabled or with error if error
RaspberryPiNetworkManager.prototype.turnWifiOn = function (callback) {
    log.info("Turning on Wifi...");
    commands.startWifi((err, result) => {
        if (err) {
            log.error("Failed to turn on Wifi:", err);
            return callback(err);
        }
        log.info("Wifi turned on successfully");
        this._announceWifiChange();
        callback(null, result);
    });
};

// Disable the wifi
//   callback - Called when wifi is disabled or with error if error
// eslint-disable-next-line no-unused-vars
RaspberryPiNetworkManager.prototype.turnWifiOff = function (callback) {
    log.info("Turning off Wifi...");
    commands.stopWifi((err, result) => {
        if (err) {
            log.error("Failed to turn off Wifi:", err);
            return callback(err);
        }
        log.info("Wifi turned off successfully");
        this._announceWifiChange();
        callback(null, result);
    });
};

// Get the history of connected wifi networks
//   callback - Called with a list of networks
RaspberryPiNetworkManager.prototype.getWifiHistory = function (callback) {
    callback(null, this.network_history);
};

// Check that radio harware is ON
RaspberryPiNetworkManager.prototype.isWifiOn = function (callback) {
    exec("nmcli radio wifi", (error, stdout, stderr) => {
        if (error) {
            console.error(`exec error: ${error}`);
            return callback(error, null);
        }
        // a simplistic check; adjust based on actual command output
        if (stdout.trim() === "enabled") {
            callback(null, true);
        } else {
            callback(null, false);
        }
    });
};

// Enable AP mode
// An explicit request from the network settings: the access point comes up now
// and is held up, whatever else is connected, until it is turned off or the
// engine restarts. After a restart it is a fallback again.
RaspberryPiNetworkManager.prototype.enableWifiHotspot = function (callback) {
    log.info("Turning ON AP mode...");
    this._apHeld = true;
    this._joinAP((err) => {
        if (!err) {
            log.info("AP mode enabled successfully.");
        }
        callback(err);
    });
};

RaspberryPiNetworkManager.prototype.disableWifiHotspot = function (callback) {
    log.info("Turning OFF AP mode...");
    this._apHeld = false;
    this._unjoinAP((err) => {
        if (!err) {
            log.info("AP mode disabled successfully.");
        }
        callback(err);
    });
};

// Get network status
RaspberryPiNetworkManager.prototype.getStatus = function (callback) {
    ifconfig.status(callback);
};

// Set the network identity
// Sets machine_name (user-friendly label) and optionally the network password.
//    identity - Object of this format {name : 'My Tool Name', password : 'mypassword'}
//               Identity need not contain both values - only the values specified will be changed
//               A blank name ("", as opposed to no name) resets machine_name to the machine_id
//    callback - Called when identity has been changed or with error if error
RaspberryPiNetworkManager.prototype.setIdentity = function (identity, callback) {
    var reset_name = false;
    if (typeof identity.name === "string") {
        var requested_name = identity.name.trim();
        reset_name = !requested_name;
        // On a reset the steps below (hostname, SSID) are done with the machine_id
        identity = {
            name: requested_name || config.engine.get("machine_id"),
            password: identity.password,
        };
    }
    async.series(
        [
            function set_name(callback) {
                if (identity.name) {
                    log.info("Setting machine_name to " + identity.name);
                }
                callback(null);
            }.bind(this),

            function set_name_config(callback) {
                if (identity.name) {
                    config.engine.set("machine_name", identity.name, callback);
                } else {
                    callback(null);
                }
            }.bind(this),

            // Record the name in fabmo-def.json so it survives updates (cleared on a reset)
            function set_name_def(callback) {
                if (identity.name) {
                    require("../../../config/profile_definition").setMachineName(
                        reset_name ? "" : identity.name,
                        function () {
                            callback(null); // best-effort; failure already logged
                        }
                    );
                } else {
                    callback(null);
                }
            }.bind(this),

            // Update hostname and Avahi .local advertisement whenever machine_name changes
            function set_hostname(callback) {
                if (identity.name) {
                    var h = sanitizeHostname(identity.name);
                    exec("hostnamectl set-hostname " + h, function (hostnameErr) {
                        if (hostnameErr) {
                            log.warn("Could not update hostname: " + hostnameErr.message);
                            return callback(null);
                        }
                        log.info("Hostname updated to " + h);
                        updateHostsFile(h, function () {
                            // Avahi uses its own host-name in avahi-daemon.conf; patch it directly
                            setAvahiHostname(h, function () {
                                callback(null);
                            });
                        });
                    });
                } else {
                    callback(null);
                }
            }.bind(this),

            // Update AP SSID to match the new machine_name
            function update_ssid(callback) {
                if (identity.name) {
                    commands.updateSSID(identity.name, function (err, newSsid) {
                        if (err) {
                            log.warn("Could not update SSID: " + err.message);
                        } else if (newSsid) {
                            log.info("SSID updated to " + newSsid);
                        }
                        callback(null); // non-fatal
                    });
                } else {
                    callback(null);
                }
            }.bind(this),

            function set_password(callback) {
                if (identity.password) {
                    log.info("Setting network password to " + identity.password);
                }
                callback(null);
            }.bind(this),

            function set_password_config(callback) {
                if (identity.password) {
                    config.engine.set("password", identity.password, callback);
                } else {
                    callback(null);
                }
            }.bind(this),
        ],

        // eslint-disable-next-line no-unused-vars
        function (err, results) {
            if (err) {
                log.error(err);
                typeof callback === "function" && callback(err);
            } else {
                typeof callback === "function" && callback(null, this);
            }
        }.bind(this)
    );
};

// Check to see if this host is connected to the internet
//   callback - Called back with the online state, or with error if error
// Bounded connectivity probe. The old check resolved google.com with the
// resolver's default retry schedule, so a tool with broken or slow DNS
// stalled every caller (fabmo.navigate's remote/local choice, dashboards
// polling /network/online) for many seconds — and phoned a third-party
// domain to do it. One try against our own update host, hard-capped so a
// wedged resolver can't hold the callback hostage. Offline is a result,
// not an error.
RaspberryPiNetworkManager.prototype.isOnline = function (callback) {
    var done = false;
    var finish = function (online) {
        if (done) return;
        done = true;
        callback(null, online);
    };
    var guard = setTimeout(function () {
        log.debug("Connectivity probe timed out — reporting offline");
        finish(false);
    }, 2500);
    var resolver = new dns.Resolver({ timeout: 1000, tries: 1 });
    resolver.resolve("gofabmo.org", function (err) {
        clearTimeout(guard);
        finish(!err);
    });
};

// Take the configuration stored in the network config and apply it to the currently running instance
// This function returns immediately
RaspberryPiNetworkManager.prototype.applyNetworkConfig = function () {
    this.applyWifiConfig();
    // TODO - Why is this commented out?
    // this.applyEthernetConfig();
};

exports.NetworkManager = RaspberryPiNetworkManager;
