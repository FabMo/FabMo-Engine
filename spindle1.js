// turn off prettier for this file
/* eslint-disable */
// spindle1.js
const EventEmitter = require('events').EventEmitter;
const util = require("util");
const ModbusRTU = require("modbus-serial");
const client = new ModbusRTU();
const fs = require("fs");
const log = require("./log").logger("spindleVFD");
const usbBinder = require("./spindles/usb_binder");
const vfdProbe = require("./spindles/vfd_probe");

// At this time only using the Modbus-Serial library for VFD control of RPM and reading registers and status
// RUN/STOP is still implemented as and OUPUT 1 from FabMo to RUN input on VFD (Delta = M1); FWD/REV is optional,
// ... also to be implemented as OUTPUT#? (Delta=M0) [see Lenze notes for info on that VFD]
// Only Spin is implemented for spindle1'spindleVFD1; spindleVFD2 is a placeholder for future expansion

// Constructor for Spin
function Spin() {
    EventEmitter.call(this);
    this.status = {
        vfdEnabled: true,
        vfdDesgFreq: 0,
        vfdAchvFreq: 0,
        vfdAmps: 0,
        vfdRatedAmps: null,
        vfdLoadPct: null
    };
    this.vfdSettings = {};
    this.vfdBusy = false;
    this.laststatus = {};
    this.unlockRequired = false;
}

// Inherit from EventEmitter
util.inherits(Spin, EventEmitter);

// True if an installed settings file exists (/fabmo-def/spindle1_settings.json).
// No file means no spindle/VFD has been configured for this tool.
Spin.prototype.hasSettings = function() {
    return vfdProbe.settingsExist();
};

// Mark the spindle as not configured: VFD control disabled, status pushed to
// clients, but logged at info level only - this is the expected state on a
// tool with no VFD, not an error.
Spin.prototype.setUnconfigured = function(reason) {
    if (this.vfdInterval) {
        clearInterval(this.vfdInterval);
        this.vfdInterval = null;
    }
    this.status.vfdEnabled = false;
    this.status.vfdDesgFreq = -1;
    this.status.vfdAchvFreq = 0;
    this.status.vfdAmps = 0;
    this.status.vfdLoadPct = null;
    this.status.vfdRatedAmps = null;
    log.info(`Spindle/VFD not configured: ${reason}`);
    this.updateStatus(this.status);
};

// Load settings for a VFD
Spin.prototype.loadVFDSettings = function() {
    const configFile = vfdProbe.SETTINGS_PATH;
    return new Promise((resolve, reject) => {
        fs.readFile(configFile, "utf8", (err, data) => {
            if (err) {
                this.disableSpindle(`Settings file error: ${err.message}`, true);
                reject(err);
            } else {
                try {
                    this.settings = JSON.parse(data);
                    log.info("VFD Settings loaded from settings file:", this.settings.VFD_Settings);
                    resolve();
                } catch (parseErr) {
                    this.disableSpindle(`Settings file parse error: ${parseErr.message}`, true);
                    reject(parseErr);
                }
            }
        });
    });
};

// Connect to a VFD
Spin.prototype.connectVFD = function() {
    return new Promise((resolve, reject) => {
        const settings = this.settings.VFD_Settings;
        this.vfdSettings = settings;

        // Use a timeout for initial connection
        const connectionTimeout = setTimeout(() => {
            this.disableSpindle('Connection timeout - no VFD detected', true);
            reject(new Error('Connection timeout'));
        }, 3000); // 3 second timeout for initial connection

        client.connectRTUBuffered(settings.COM_PORT, {
            baudRate: settings.BAUDRATE,
            parity: settings.PARITY,
            dataBits: settings.BYTESIZE,
            stopBits: settings.STOPBITS
        })
        .then(() => {
            clearTimeout(connectionTimeout);
            client.setID(settings.MB_ADDRESS);
            log.info("Connected to VFD via MODBUS");
            this.unlockRequired = (settings.Registers.UNLOCK_PARAMETERS !== null);
            log.info("Unlock required: " + this.unlockRequired);
            this.startSpindleVFD();
            resolve();
        })
        .catch((error) => {
            clearTimeout(connectionTimeout);
            this.disableSpindle(`Connection failed: ${error.message}`, true);
            reject(error);
        });
    });
};

let vfdFailures = 0;
let vfdDisabled = false;
// One-shot read of the motor rated current from a VFD parameter register
// (e.g. Delta S1 P07.00 at Modbus 0x0700 = 1792). Used as the denominator
// for the spindle load percentage.
//
// Some drives (e.g. Delta S1) store motor rated current as a percentage of
// the drive's max output current; when RATED_AS_PCT_OF is set in the config
// to the drive's max output in Amps, the read value is treated as a percent
// and the rated current is computed (motor_pct/100 * drive_max). Otherwise
// the read value is treated as a direct current reading with AMP_MULT.
//
// Result is stored in vfdRatedAmps in the same scaling as vfdAmps (raw
// register units, typically 0.01A) so the load ratio works directly without
// further unit conversion. Read failures leave vfdRatedAmps null and the UI
// hides the load bar.
Spin.prototype.readRatedCurrent = function() {
    const settings = this.settings.VFD_Settings;
    const reg = settings.Registers.READ_RATED_CURRENT;
    if (reg === null || reg === undefined) {
        if (settings.Registers.READ_LOAD_PERCENT != null) {
            log.info("VFD: load % comes from the drive (READ_LOAD_PERCENT); no rated-current read");
        } else {
            log.info("VFD: no READ_RATED_CURRENT register configured; load % disabled");
        }
        return Promise.resolve(null);
    }
    return readVFD(reg, 1)
        .then((data) => {
            var raw = data[0];
            var rated;
            var pctOf = settings.Registers.RATED_AS_PCT_OF;
            var scale = settings.Registers.RATED_CURRENT_SCALE;
            if (pctOf) {
                // Delta-style: raw is a percentage of drive max output. Convert
                // to 0.01A units (matches vfdAmps):  raw/100 * pctOf * 100 = raw * pctOf
                rated = raw * pctOf;
                log.info(`VFD: motor rated = ${(raw/100*pctOf).toFixed(2)}A (${raw}% of ${pctOf}A drive max, reg ${reg})`);
            } else if (scale) {
                // Lenze-style: raw is a direct current reading where raw/scale = Amps.
                // Convert to 0.01A units to match vfdAmps:  raw * 100 / scale
                rated = raw * 100 / scale;
                log.info(`VFD: motor rated = ${(raw/scale).toFixed(2)}A (raw ${raw} ÷ ${scale}, reg ${reg})`);
            } else {
                rated = settings.Registers.READ_AMPS_HI === true
                    ? ((raw >> 8) & 0xFF) * settings.Registers.AMP_MULT
                    : raw * settings.Registers.AMP_MULT;
                log.info(`VFD: motor rated current = ${rated} (raw ${raw} from reg ${reg})`);
            }
            if (rated > 0) {
                this.status.vfdRatedAmps = rated;
            } else {
                log.warn(`VFD: rated-current read returned ${raw} from reg ${reg}; load % disabled`);
            }
            return rated;
        })
        .catch((err) => {
            log.warn(`VFD: rated-current read failed at reg ${reg}: ${err.message}`);
            return null;
        });
};

// Set up 1-second UPDATES to spindleVFD status
Spin.prototype.startSpindleVFD = function() {
    const settings = this.settings.VFD_Settings;
    const MAX_VFD_FAILS = 10;
    // Reset the disabled flag when starting
    vfdDisabled = false;
    vfdFailures = 0;

    // Store intervalId as instance property so it can be cleared properly
    if (this.vfdInterval) {
        clearInterval(this.vfdInterval);
    }

    // Kick off one-shot rated-current read so load % is available shortly
    // after connect. Doesn't block the poll loop; just populates vfdRatedAmps.
    this.readRatedCurrent();

    if (this.status.vfdEnabled) {
        this.vfdInterval = setInterval(() => {
            // Check if already disabled - stop immediately
            if (vfdDisabled || !this.status.vfdEnabled || this.status.vfdDesgFreq === -1) {
                clearInterval(this.vfdInterval);
                this.vfdInterval = null;
                return;
            }
            
            if (this.vfdBusy) {
                log.error("VFD is busy; skipping update");
                // this.vfdBusy = false // removed for Yaskawa workflow
                return;
            }
            
            // Drives that keep the commanded frequency outside the polled
            // block (Lenze i510: status at 2001+, setpoint at 2101) set
            // READ_FREQUENCY to that register and it is read on its own.
            // Otherwise data[0] of the block is the commanded frequency.
            var trigReg = settings.Registers.TRIG_READ_FREQ;
            var cmdReg = settings.Registers.READ_FREQUENCY;
            var cmdSeparate = cmdReg != null && (cmdReg < trigReg || cmdReg >= trigReg + settings.READ_LENGTH);

            Promise.race([
                readVFD(trigReg, settings.READ_LENGTH).then((data) => {
                    if (!cmdSeparate) return { data: data, cmd: data[0] };
                    return readVFD(cmdReg, 1).then((c) => ({ data: data, cmd: c[0] }));
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("VFD not responding > USB?")), 5000))
            ])
            .then((res) => {
                // Success - process data
                // Offsets are computed from config addresses so the register layout is config-driven
                var data = res.data;
                var achvOffset = settings.Registers.READ_ATTAINED_FREQUENCY - settings.Registers.TRIG_READ_FREQ;
                var ampsOffset = settings.Registers.READ_OUTPUT_CURRENT - settings.Registers.TRIG_READ_FREQ;

                // Rounded so a fractional RPM_MULT (0.6 for 0.01 Hz units) can't
                // leave float dust like 9000.000000000002 in the status.
                this.status.vfdDesgFreq = Math.round(res.cmd * settings.Registers.RPM_MULT);
                this.status.vfdAchvFreq = Math.round(data[achvOffset] * settings.Registers.RPM_MULT);

                var vCur = settings.Registers.READ_AMPS_HI === true ? ((data[ampsOffset] >> 8) & 0xFF) : data[ampsOffset];
                vCur = vCur * settings.Registers.AMP_MULT;
                this.status.vfdAmps = vCur;

                // Load % relative to motor rated current (read once at connect).
                // Capped at 999 so a wildly bad rated value can't blow up the bar.
                //
                // A drive that reports load itself (Lenze i510: reg 2006,
                // motor current as 0.1 % of motor rated current) sets
                // READ_LOAD_PERCENT inside the polled block and that value is
                // used directly. Such a drive has no rated-current register
                // to read, so the rated current the UI wants before it shows
                // the bar is worked back from the first reading under load.
                var loadReg = settings.Registers.READ_LOAD_PERCENT;
                if (loadReg != null) {
                    var rawLoad = data[loadReg - trigReg];
                    if (rawLoad > 32767) rawLoad -= 65536; // signed 16-bit
                    var drivePct = Math.max(0, rawLoad * (settings.Registers.LOAD_PERCENT_MULT || 1));
                    this.status.vfdLoadPct = Math.min(Math.round(drivePct * 10) / 10, 999);
                    if (!this.status.vfdRatedAmps && drivePct >= 10 && vCur > 0) {
                        this.status.vfdRatedAmps = Math.round(vCur / (drivePct / 100));
                        log.info(`VFD: motor rated current estimated at ${(this.status.vfdRatedAmps / 100).toFixed(1)}A from drive-reported load`);
                    }
                } else if (this.status.vfdRatedAmps && this.status.vfdRatedAmps > 0) {
                    var pct = (vCur / this.status.vfdRatedAmps) * 100;
                    this.status.vfdLoadPct = Math.min(Math.round(pct * 10) / 10, 999);
                } else {
                    this.status.vfdLoadPct = null;
                }

                this.updateStatus(this.status);
                vfdFailures = 0; // Reset failure count on success
            })
            .catch((error) => {
                // Ignore errors if we've already disabled
                if (vfdDisabled) {
                    return;
                }
                
                // Handle errors here where 'error' is actually defined
                vfdFailures++;
                log.error(`***Error reading VFD: ${error.message}`);
                
                if (vfdFailures >= MAX_VFD_FAILS) {
                    vfdDisabled = true; // Set flag immediately
                    log.error(`Last Error (of ${MAX_VFD_FAILS}): ${error.message}`);
                    
                    // Handle specific error types
                    if (error.message.includes("Illegal data address")) {
                        this.disableSpindle(`Invalid VFD register configuration: ${error.message}`);
                    } else {
                        this.disableSpindle(`Too many communication errors (${MAX_VFD_FAILS}): ${error.message}`);
                    }
                    
                    // Clear the interval using instance property
                    clearInterval(this.vfdInterval);
                    this.vfdInterval = null;
                }
            });
        }, 1000);
    }
};

// Method to update VFD status Globally via "machine"
Spin.prototype.updateStatus = function(newStatus) {
    // for the change-check here, probably most efficient to just do this manual comparison
    if (this.laststatus.vfdDesgFreq !== newStatus.vfdDesgFreq ||
        this.laststatus.vfdAchvFreq !== newStatus.vfdAchvFreq ||
        this.laststatus.vfdAmps !== newStatus.vfdAmps ||
        this.laststatus.vfdLoadPct !== newStatus.vfdLoadPct ||
        this.laststatus.vfdRatedAmps !== newStatus.vfdRatedAmps) {
        this.status = Object.assign({}, this.status, newStatus);
        this.emit('statusChanged', this.status); // Emit status change to trigger event on machine
        // log.info("VFD Status Changed: " + JSON.stringify(this.status));
        this.laststatus = {...this.status};
    }
};

Spin.prototype.disableSpindle = function(reason, isInitialFailure = false) {
    if (this.status.vfdEnabled === false && this.status.vfdDesgFreq === -1) {
        // Already disabled, don't spam logs
        return;
    }
    
    this.status.vfdEnabled = false;
    this.status.vfdDesgFreq = -1;
    this.status.vfdAchvFreq = 0;
    this.status.vfdAmps = 0;
    this.status.vfdLoadPct = null;
    this.status.vfdRatedAmps = null;
    
    // Clear any running interval
    if (this.vfdInterval) {
        clearInterval(this.vfdInterval);
        this.vfdInterval = null;
    }
    
    // Single, clean disable message
    if (isInitialFailure) {
        log.warn(`Spindle/VFD initialization failed: ${reason}`);
        log.info("Spindle RPM control disabled for this session.");
    } else {
        log.warn(`Spindle/VFD connection lost: ${reason}`);
        log.info("Spindle RPM control disabled due to communication errors.");
    }
    
    this.updateStatus(this.status);
};

// Set to true to enable post-write register survey (for debugging only; disable for production)
const VFD_SURVEY_ENABLED = false;

// Registers to survey -- edit this list to add/remove registers of interest
const VFD_SURVEY_REGS = [
    { reg: 2,  label: "Frequency Reference (written value)" },
    //{ reg: 3,  label: "Min Frequency Clamp" },
    //{ reg: 16, label: "U1-01 mirror / internal ref?" },
    //{ reg: 17, label: "internal ref B?" },
    { reg: 32, label: "Status A" },
    { reg: 35, label: "Freq Ref echo" },
    { reg: 36, label: "Output Frequency (attained)" },
    { reg: 37, label: "Output Voltage" },
    { reg: 38, label: "Output Current" },
    //{ reg: 43, label: "Input Status" },
    { reg: 44, label: "Status B" },
    //{ reg: 45, label: "Output Status" },
    //{ reg: 49, label: "DC Bus Voltage" },
];

let surveyScanPending = false;

// Targeted register survey - reads only the registers listed in VFD_SURVEY_REGS
Spin.prototype.surveyRegisters = function() {
    log.info(`=== VFD SURVEY SCAN (${VFD_SURVEY_REGS.length} registers) ===`);
    
    var results = [];
    var chain = Promise.resolve();
    
    VFD_SURVEY_REGS.forEach(function(entry) {
        chain = chain.then(() => {
            return readVFD(entry.reg, 1)
                .then((data) => {
                    var val = data[0];
                    log.info(`  reg[${entry.reg}] (0x${entry.reg.toString(16).padStart(4,'0')}) = ${val} (0x${val.toString(16).padStart(4,'0')})  -- ${entry.label}`);
                    results.push({ reg: entry.reg, val: val, label: entry.label });
                })
                .catch((err) => {
                    log.info(`  reg[${entry.reg}] = READ ERROR: ${err.message}  -- ${entry.label}`);
                    results.push({ reg: entry.reg, val: null, label: entry.label, err: err.message });
                });
        });
    });
    
    return chain.then(() => {
        log.info(`=== VFD SURVEY COMPLETE ===`);
        var nonZero = results.filter(r => r.val !== null && r.val !== 0);
        log.info(`  Non-zero: ${nonZero.map(r => `[${r.reg}]=${r.val}`).join(', ')}`);
        return results;
    });
};




Spin.prototype.setSpindleVFDFreq = function(data) {
    // No VFD settings installed/loaded (vfdSettings is still {}): nothing to talk to.
    if (!this.vfdSettings || !this.vfdSettings.Registers) {
        log.warn("TR ignored: no VFD configured (" + vfdProbe.SETTINGS_PATH + " not loaded)");
        return Promise.resolve(null);
    }
    this.vfdBusy = true;
    return new Promise((resolve, reject) => {
        const unlockAndSetFrequency = () => {
            // Unlock VFD first, if required
            if (this.unlockRequired) {
                return writeVFD(this.vfdSettings.Registers.UNLOCK_PARAMETERS, this.vfdSettings.Registers.PASSWORD)
                    .then(() => {
                        log.info("VFD Unlocked");
                        // Once unlocked, proceed to set frequency
                        return this.setFrequency(data);
                    });
            } else {
                // If no unlock needed, go straight to setting frequency
                return this.setFrequency(data);
            }
        };

        // Promise.resolve().then so a synchronous throw lands in .catch below
        // instead of becoming an unhandled rejection that kills the engine.
        Promise.resolve().then(unlockAndSetFrequency)
            .then(result => {
                this.vfdBusy = false;
                resolve(result);
            })
            .catch(error => {
                log.error("Error in setting frequency: ", error);
                this.vfdBusy = false;
                // Lets just log and continue for the moment
                resolve (null);
                //reject(error);
            });
    });
};


// with debugs
Spin.prototype.setFrequency = function(data) {
    var vfd_req = Math.round(data / this.vfdSettings.Registers.RPM_MULT);
    var useMultiple = (this.vfdSettings.Modbus_Function_Codes.WRITE_SINGLE_REGISTER === 16 || 
                       this.vfdSettings.Modbus_Function_Codes.WRITE_SINGLE_REGISTER === 0x10);
    
    log.info(`VFD setFrequency called: input=${data} RPM, RPM_MULT=${this.vfdSettings.Registers.RPM_MULT}, calculated_reg_value=${vfd_req}, FC16=${useMultiple}`);
    log.info(`VFD write target: reg=${this.vfdSettings.Registers.SET_FREQUENCY} (hex: 0x${this.vfdSettings.Registers.SET_FREQUENCY.toString(16)})`);

    // *** Schedule the full survey scan 1 second after this write ***
    if (VFD_SURVEY_ENABLED && !surveyScanPending) {
        surveyScanPending = true;
        setTimeout(() => {
            var waitCount = 0;
            var waitForIdle = setInterval(() => {
                waitCount++;
                if (!this.vfdBusy || waitCount >= 10) {
                    clearInterval(waitForIdle);
                    if (this.vfdBusy) {
                        log.info('=== VFD SURVEY: timed out waiting for idle, running anyway ===');
                    }
                    this.vfdBusy = true;
                    this.surveyRegisters()
                        .then(() => {
                            this.vfdBusy = false;
                            surveyScanPending = false;
                        })
                        .catch((err) => {
                            log.error(`Survey scan failed: ${err.message}`);
                            this.vfdBusy = false;
                            surveyScanPending = false;
                        });
                }
            }, 100);
        }, 1000);
    }

    // For drives where the frequency reference is held in a parameter rather
    // than the comm-area freq-ref register (e.g. Yaskawa V1000 with b1-01=0,
    // where d1-01 at 0x0280 is the active reference), an ENTER command is
    // required to make the parameter write take effect. ENTER_REGISTER 0x0910
    // is the RAM-only ENTER — value applies but is not written to EEPROM, so
    // we don't wear the drive out on speed changes during a job.
    const enterReg = this.vfdSettings.Registers.ENTER_REGISTER;

    // *** This return is critical - setSpindleVFDFreq calls .then() on this result ***
    return writeVFD(this.vfdSettings.Registers.SET_FREQUENCY, vfd_req, useMultiple)
        .then(result => {
            if (enterReg != null) {
                return writeVFD(enterReg, 0, useMultiple).then(() => result);
            }
            return result;
        })
        .then(result => {
            log.info(`VFD write completed, result=${JSON.stringify(result)}`);
            return result;
        });
};



Spin.prototype.debugReadRegisters = function(startReg, length) {
    log.info(`DEBUG: Reading ${length} registers starting at ${startReg} (hex: 0x${startReg.toString(16)})`);
    return readVFD(startReg, length)
        .then((data) => {
            log.info(`DEBUG RAW DATA from reg ${startReg} (len ${length}):`);
            data.forEach((val, idx) => {
                log.info(`  reg[${startReg + idx}] = ${val} (hex: 0x${val.toString(16).padStart(4,'0')})`);
            });
            return data;
        })
        .catch((err) => {
            log.error(`DEBUG read failed at reg ${startReg}: ${err.message}`);
        });
};



// ------------------- Calls to ModbusRTU ------------------

// Every request goes through one queue so a speed write can never go out on
// top of a status poll, and so a drive that needs quiet time between frames
// gets it: a Lenze i510 drops a request sent straight after its last reply,
// and the next one with it (measured: 16 of 30 lost back-to-back, none lost
// with 5 ms between). A template sets MIN_REQUEST_GAP_MS for that; the
// default is no added gap. Each request is given VFD_REQUEST_TIMEOUT_MS so
// one that never gets an answer cannot hold up the queue.
const VFD_REQUEST_TIMEOUT_MS = 3000;
let vfdQueue = Promise.resolve();
let vfdLastRequestDone = 0;

function queueVFD(request) {
    const run = () => {
        const settings = singletonInstance.vfdSettings || {};
        const gap = settings.MIN_REQUEST_GAP_MS || 0;
        const wait = Math.max(0, vfdLastRequestDone + gap - Date.now());
        return new Promise((resolve) => setTimeout(resolve, wait))
            .then(() => {
                let timer;
                const timeout = new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("VFD request timed out")), VFD_REQUEST_TIMEOUT_MS);
                });
                return Promise.race([request(), timeout]).finally(() => {
                    clearTimeout(timer);
                    vfdLastRequestDone = Date.now();
                });
            });
    };
    const result = vfdQueue.then(run);
    vfdQueue = result.catch(() => {});
    return result;
}

function readVFD(data, length) {
    return new Promise((resolve, reject) => {
        queueVFD(() => client.readHoldingRegisters(data, length))
            .then((data) => {
                if (data && data.data) {
                    resolve(data.data);
                } else {
                    log.error("***No data returned from VFD");
                    reject(new Error("No data returned from VFD"));
                }
            })
            .catch((error) => {
                // log.error("***Error reading VFD: " + error);
                reject(error);
            });
    });
}

// this funciton should now handle both single and multiple register writes (for V1000) based on the useMultiple flag
function writeVFD(reg, data, useMultiple) {
    return new Promise((resolve, reject) => {
        var writePromise = queueVFD(() => {
            if (useMultiple) {
                // FC16 - Write Multiple Registers (required by Yaskawa V1000)
                return client.writeRegisters(reg, [data]);
            }
            // FC06 - Write Single Register (Delta, Lenze)
            return client.writeRegister(reg, data);
        });
        writePromise
            .then(() => resolve(data))
            .catch(error => {
                log.error("***Error writing VFD:", error);
                resolve(null);
            });
    });
}

function disconnectVFD() {
    return new Promise((resolve, reject) => {
        client.close()
            .then(() => {
                log.info("Disconnected from VFD");
                resolve();
            })
            .catch((error) => {
                log.error("***Error disconnecting from VFD: " + error);
                reject(error);
            });
    });
}

// -------- Spindle bring-up / auto-configuration --------

// Ensure the USB-RS485 adapter is bound to its kernel driver and a /dev/tty*
// path exists. Returns { adapter, ttyPath } from the binder. Safe to call at
// boot before loadVFDSettings(): if the live tty differs from the path baked
// into the settings JSON, the settings COM_PORT is rewritten in place.
Spin.prototype.ensureAdapterBound = async function() {
    const result = await usbBinder.ensureAdapterBound();
    if (result.ttyPath) {
        try {
            const cur = JSON.parse(fs.readFileSync(vfdProbe.SETTINGS_PATH, "utf8"));
            if (cur.VFD_Settings && cur.VFD_Settings.COM_PORT !== result.ttyPath) {
                log.info(`Updating spindle1_settings.json COM_PORT: ${cur.VFD_Settings.COM_PORT} -> ${result.ttyPath}`);
                cur.VFD_Settings.COM_PORT = result.ttyPath;
                vfdProbe.writeSettings(cur);
            }
        } catch (e) {
            log.debug(`Could not sync COM_PORT in settings: ${e.message}`);
        }
    }
    return result;
};

// Quick read-only snapshot of what's plugged in and what's currently
// installed. Powers the UI's "current state" display.
Spin.prototype.discover = function() {
    const adapter = usbBinder.findAdapter();
    let installed = null;
    try {
        installed = JSON.parse(fs.readFileSync(vfdProbe.SETTINGS_PATH, "utf8"));
    } catch (e) { /* none installed */ }
    return {
        adapter: adapter ? {
            name: adapter.info.name,
            vid: adapter.vid,
            pid: adapter.pid,
            driver: adapter.info.driver,
            ttyPath: usbBinder.resolveTtyForDevice(adapter.sysPath, adapter.info),
        } : null,
        installedTemplate: installed && installed.VFD_Settings ? installed.VFD_Settings.Name : null,
        templates: vfdProbe.listTemplates(),
    };
};

// Full pipeline: bind adapter, probe VFD, install matching template,
// reload settings, reconnect. Returns a result summary suitable for the UI.
//
// If no solution is found (no adapter, no tty, or no template responds) any
// existing settings file is removed and the spindle is marked unconfigured,
// so a stale file can't keep describing a VFD that isn't connected. Note the
// removal happens only on "nothing found"; a template that matched but then
// failed to connect leaves its freshly installed file in place for the
// operator to inspect.
Spin.prototype.configureSpindle = async function() {
    const steps = [];
    const step = (name, ok, detail) => { steps.push({ name, ok, detail }); log.info(`configure: ${name} -> ${ok ? "ok" : "fail"}${detail ? " (" + detail + ")" : ""}`); };
    const noSolution = (reason) => {
        const removed = vfdProbe.removeSettings();
        this.setUnconfigured(reason + (removed ? "; removed stale settings file" : ""));
        return { ok: false, steps, removed_settings: removed };
    };

    // Tear down current connection (if any) so the probe can open the port
    if (this.vfdInterval) { clearInterval(this.vfdInterval); this.vfdInterval = null; }
    try { if (client.isOpen) await client.close(); } catch (e) { /* ignore */ }

    const bind = await this.ensureAdapterBound();
    if (!bind.adapter) {
        step("detect_adapter", false, "no known RS485 adapter on USB bus");
        return noSolution("no RS485 adapter detected");
    }
    step("detect_adapter", true, bind.adapter.info.name);

    if (!bind.ttyPath) {
        step("bind_driver", false, "no tty appeared after bind");
        return noSolution("RS485 adapter found but no serial device appeared");
    }
    step("bind_driver", true, bind.ttyPath);

    const match = await vfdProbe.probeVFD(bind.ttyPath);
    if (!match) {
        step("probe_vfd", false, "no template responded");
        return noSolution("no known VFD responded on " + bind.ttyPath);
    }
    step("probe_vfd", true, match.name);

    try {
        vfdProbe.installTemplate(match.name, bind.ttyPath, match.address, match.parity);
        step("install_template", true, `${match.name} @ addr ${match.address} parity ${match.parity}`);
    } catch (e) {
        step("install_template", false, e.message);
        return { ok: false, steps };
    }

    try {
        // Reset disabled state so connect can succeed
        this.status.vfdEnabled = true;
        this.status.vfdDesgFreq = 0;
        await this.loadVFDSettings();
        await this.connectVFD();
        step("connect_vfd", true);
    } catch (e) {
        step("connect_vfd", false, e.message);
        return { ok: false, steps };
    }

    return { ok: true, steps, template: match.name, ttyPath: bind.ttyPath };
};

// Setting up a single instance of Spindle
const singletonInstance = new Spin();

module.exports = singletonInstance;