// vfd_probe.js
//
// Identify the connected VFD by attempting a Modbus read against each known
// template's signature register. The "signature" is implicit in the template
// itself: open the port with that template's baud/parity/address and read
// its TRIG_READ_FREQ register. If the read succeeds (no exception, sensible
// length), the template matches the connected drive.
//
// Probe order matters. Delta uses high-range registers (0x2100+) that
// Lenze/Yaskawa cleanly reject with Modbus exception 02 (Illegal Data
// Address), so trying Delta first is safe. Yaskawa and Lenze both use
// low-numbered registers but at different addresses, so a successful read
// at one drive's address will typically fail at the other.
//
// The two Lenze families do not answer each other's probe. The i510 keeps
// its status block at 2001+ and rejects the SMVector's 6-register read at 24
// with exception 02 (verified on a drive); the SMVector only allows a
// multi-register read at 24, so it rejects the i510 block read. They also
// ship from ShopBot on different serial formats (i510 8N2, SMVector 8E1).

const fs = require("fs");
const path = require("path");
const ModbusRTU = require("modbus-serial");
const log = require("../log").logger("spindleProbe");

const TEMPLATES_DIR = path.join(__dirname, "spindle-VFD-data");

// The installed settings file is machine-specific, so it lives in /fabmo-def
// (which survives engine updates and is never overwritten by them) rather
// than in /fabmo/spindles, which is replaced wholesale on every update.
// Absence of this file means "no spindle/VFD configured for this tool".
const SETTINGS_DIR = "/fabmo-def";
const SETTINGS_PATH = path.join(SETTINGS_DIR, "spindle1_settings.json");

// Probe order: explicit list, most-specific first. Each entry is the basename
// of a JSON in spindle-VFD-data/. To add a VFD: drop a template JSON, then
// add its name here.
const PROBE_ORDER = [
    "spin-DT-1hp-delta",     // Delta DT/MS300 — 0x2100-range registers, distinct from Lenze/Yaskawa
    "spin-PRS5-yaskawaD",    // Yaskawa V1000 — low register set, FC16 writes
    "spin-lenze-i510",       // Lenze i510 — status block at 2001+, 8N2
    "spin-DT-1hp-lenze",     // Lenze SMVector — low register set
];

const READ_TIMEOUT_MS = 1500;

function loadTemplate(name) {
    const file = path.join(TEMPLATES_DIR, name + ".json");
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(raw);
}

function listTemplates() {
    return fs.readdirSync(TEMPLATES_DIR)
        .filter(f => f.endsWith(".json"))
        .map(f => f.replace(/\.json$/, ""));
}

// Try one template with a given (address, parity) combo. Resolves with the
// template object on a successful read, null on any failure. Always closes
// the port.
//
// A template may set PROBE_RETRIES to repeat a read that timed out: the
// Lenze i510 occasionally misses the first frame after the port opens. A
// Modbus exception is a real answer and is never retried.
async function tryTemplate(ttyPath, templateName, address, parity) {
    const retries = loadTemplate(templateName).VFD_Settings.PROBE_RETRIES || 0;
    for (let attempt = 0; ; attempt++) {
        const res = await tryTemplateOnce(ttyPath, templateName, address, parity);
        if (res.template || !res.timedOut || attempt >= retries) return res.template;
    }
}

async function tryTemplateOnce(ttyPath, templateName, address, parity) {
    const tpl = loadTemplate(templateName);
    const s = tpl.VFD_Settings;
    const addr = address != null ? address : s.MB_ADDRESS;
    const par = parity != null ? parity : s.PARITY;
    const client = new ModbusRTU();

    log.info(`Probe: trying ${templateName} on ${ttyPath} @ ${s.BAUDRATE} ${s.BYTESIZE}${par[0].toUpperCase()}${s.STOPBITS}, addr ${addr}, reg ${s.Registers.TRIG_READ_FREQ}`);

    try {
        await client.connectRTUBuffered(ttyPath, {
            baudRate: s.BAUDRATE,
            parity: par,
            dataBits: s.BYTESIZE,
            stopBits: s.STOPBITS,
        });
        client.setID(addr);
        client.setTimeout(READ_TIMEOUT_MS);

        const res = await client.readHoldingRegisters(s.Registers.TRIG_READ_FREQ, s.READ_LENGTH || 1);
        if (res && Array.isArray(res.data) && res.data.length > 0) {
            log.info(`Probe: ${templateName} responded at addr ${addr} parity ${par} with ${res.data.length} registers: [${res.data.join(", ")}]`);
            return { template: tpl };
        }
        log.info(`Probe: ${templateName} addr ${addr} parity ${par} read returned no data`);
        return { template: null };
    } catch (e) {
        log.info(`Probe: ${templateName} addr ${addr} parity ${par} failed: ${e.message}`);
        return { template: null, timedOut: e.modbusCode === undefined };
    } finally {
        try {
            if (client.isOpen) await client.close();
        } catch (e) { /* ignore */ }
    }
}

// For a template, return the list of values to try for a given probe-time
// field. Defaults to a single-item list of the runtime value.
function listOr(arrField, fallback) {
    if (Array.isArray(arrField) && arrField.length > 0) return arrField;
    return [fallback];
}

// Walk PROBE_ORDER and each template's (address × parity) matrix, return
// { name, template, address, parity } of the first match, or null.
async function probeVFD(ttyPath) {
    for (const name of PROBE_ORDER) {
        const tpl = loadTemplate(name);
        const s = tpl.VFD_Settings;
        const addrs = listOr(s.PROBE_ADDRESSES, s.MB_ADDRESS);
        const parities = listOr(s.PROBE_PARITIES, s.PARITY);
        for (const addr of addrs) {
            for (const par of parities) {
                const match = await tryTemplate(ttyPath, name, addr, par);
                if (match) {
                    return { name, template: match, address: addr, parity: par };
                }
            }
        }
    }
    return null;
}

// True if an installed settings file exists.
function settingsExist() {
    return fs.existsSync(SETTINGS_PATH);
}

// Write the settings file atomically (tmp + rename) so a crash mid-write
// can't leave a half-written file that the next boot would choke on.
function writeSettings(obj) {
    if (!fs.existsSync(SETTINGS_DIR)) {
        fs.mkdirSync(SETTINGS_DIR, { recursive: true });
    }
    const tmp = SETTINGS_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 4));
    fs.renameSync(tmp, SETTINGS_PATH);
}

// Remove the installed settings file (if any). Used when Detect & Configure
// finds no working VFD so a stale file doesn't keep describing a spindle
// that isn't there. Returns true if a file was removed.
function removeSettings() {
    try {
        fs.unlinkSync(SETTINGS_PATH);
        log.info(`Removed spindle settings file ${SETTINGS_PATH}`);
        return true;
    } catch (e) {
        if (e.code !== "ENOENT") {
            log.warn(`Could not remove ${SETTINGS_PATH}: ${e.message}`);
        }
        return false;
    }
}

// Copy a template's JSON into spindle1_settings.json, overwriting COM_PORT,
// MB_ADDRESS, and PARITY with the values discovered during probing so the
// settings reflect the live connection.
function installTemplate(templateName, ttyPath, address, parity) {
    const tpl = loadTemplate(templateName);
    tpl.VFD_Settings.COM_PORT = ttyPath;
    if (address != null) tpl.VFD_Settings.MB_ADDRESS = address;
    if (parity != null) tpl.VFD_Settings.PARITY = parity;
    // Probe-time hints aren't part of the runtime settings
    delete tpl.VFD_Settings.PROBE_ADDRESSES;
    delete tpl.VFD_Settings.PROBE_PARITIES;
    delete tpl.VFD_Settings.PROBE_RETRIES;
    writeSettings(tpl);
    log.info(`Installed template ${templateName} -> ${SETTINGS_PATH} (COM_PORT=${ttyPath}, MB_ADDRESS=${tpl.VFD_Settings.MB_ADDRESS}, PARITY=${tpl.VFD_Settings.PARITY})`);
    return tpl;
}

module.exports = {
    PROBE_ORDER,
    listTemplates,
    loadTemplate,
    tryTemplate,
    probeVFD,
    installTemplate,
    settingsExist,
    writeSettings,
    removeSettings,
    SETTINGS_PATH,
    TEMPLATES_DIR,
};
