/*
 * network_diagnostics.js
 *
 * The network half of the diagnostic bundle (network-snapshot.txt).
 *
 * "The tool keeps dropping off" has three very different causes: a bad
 * cable or port, something about the customer's network, or the tool's own
 * networking (access point and joined wifi sharing one radio, the DHCP
 * server on the Ethernet port). The engine log cannot tell them apart. This
 * captures what can:
 *   - when browsers connected and dropped, with times and the reason
 *     socket.io gave (a ping timeout is a network drop; a transport close is
 *     usually a closed tab or a reload)
 *   - how many times the Ethernet link has gone down since boot
 *   - wifi channel, signal, power saving, and what the access point is doing
 *   - which DHCP mode the tool is in, and the leases it has handed out
 *   - the NetworkManager, wifi and kernel network logs, with times
 *
 * Left out on purpose: wifi passwords (never read), the list of networks the
 * tool can see or has ever joined (only the one in use), and the last three
 * bytes of hardware addresses.
 *
 * All commands are best-effort with short timeouts, like diagnostics.js.
 */
var exec = require("child_process").exec;
var async = require("async");

var CMD_TIMEOUT_MS = 8000;
var MAX_EVENTS = 400;

// ---- dashboard connections, with times ----
var events = [];

// Record a browser connecting or dropping. Never throws.
//   kind - "connect" | "disconnect"
function noteClient(kind, address, detail) {
    try {
        events.push({
            ts: new Date().toISOString(),
            kind: String(kind),
            address: String(address || "?"),
            detail: detail ? String(detail) : "",
        });
        if (events.length > MAX_EVENTS) {
            events.splice(0, events.length - MAX_EVENTS);
        }
    } catch (e) {
        // diagnostics must not break the thing they describe
    }
}

function clientSummary() {
    var lines = [];
    var drops = {};
    events.forEach(function (e) {
        if (e.kind === "disconnect") {
            var key = e.detail || "unknown";
            drops[key] = (drops[key] || 0) + 1;
        }
    });
    lines.push("Since engine start: " + events.filter(function (e) { return e.kind === "connect"; }).length +
        " connects, " + events.filter(function (e) { return e.kind === "disconnect"; }).length + " disconnects" +
        (events.length >= MAX_EVENTS ? " (oldest dropped; last " + MAX_EVENTS + " events kept)" : ""));
    Object.keys(drops).sort().forEach(function (key) {
        lines.push("  disconnect reason '" + key + "': " + drops[key]);
    });
    lines.push("('ping timeout' = the browser stopped answering: a network drop or a sleeping device.");
    lines.push(" 'transport close' = the connection was closed: usually a reload or a closed tab,");
    lines.push(" but also what a restarted wifi link looks like.)");
    lines.push("");
    events.slice(-150).forEach(function (e) {
        lines.push(e.ts + "  " + (e.kind + "          ").slice(0, 10) + "  " + e.address + (e.detail ? "  " + e.detail : ""));
    });
    return lines.join("\n");
}

// ---- system commands ----
var J = "journalctl -b --no-pager -o short-iso ";
var NETWORK_COMMANDS = [
    { title: "Date / uptime", cmd: "date -u '+%Y-%m-%d %H:%M:%S UTC'; uptime" },
    { title: "Addresses", cmd: "ip -4 -br addr" },
    { title: "Routes", cmd: "ip -4 route" },
    {
        title: "NetworkManager devices and active connections",
        cmd: "nmcli -t -f DEVICE,TYPE,STATE,CONNECTION device status 2>&1; echo; nmcli -t -f NAME,TYPE,DEVICE connection show --active 2>&1; echo \"saved connections: $(nmcli -t -f NAME connection show 2>/dev/null | wc -l)\"",
    },
    {
        // carrier_changes counts every link up and down since boot: a handful is
        // normal (boot, a replug); dozens means a bad cable, port or switch.
        title: "Ethernet link (eth0)",
        cmd: "echo \"carrier now: $(cat /sys/class/net/eth0/carrier 2>/dev/null)\"; echo \"link changes since boot (carrier_changes): $(cat /sys/class/net/eth0/carrier_changes 2>/dev/null)\"; for f in rx_errors tx_errors rx_crc_errors rx_dropped tx_dropped; do echo \"$f: $(cat /sys/class/net/eth0/statistics/$f 2>/dev/null)\"; done; ethtool eth0 2>/dev/null | grep -E 'Speed|Duplex|Link detected|Auto-negotiation'",
    },
    {
        title: "Wifi radio (iw dev)",
        cmd: "iw dev 2>&1; echo; echo \"regulatory: $(iw reg get 2>/dev/null | grep -m1 country)\"",
    },
    {
        title: "Wifi link to the joined network (wlan0)",
        cmd: "iw dev wlan0 link 2>&1; iw dev wlan0 get power_save 2>&1; echo \"wlan0 link changes since boot: $(cat /sys/class/net/wlan0/carrier_changes 2>/dev/null)\"",
    },
    {
        title: "Access point (wlan0_ap)",
        cmd: "nmcli -g connection.autoconnect,802-11-wireless.band,802-11-wireless.channel connection show wlan0_ap 2>&1 | tr '\\n' ' '; echo; echo \"hostapd: $(systemctl is-active hostapd 2>/dev/null)\"; iw dev wlan0_ap info 2>&1 | grep -E 'type|channel|ssid' ",
    },
    {
        title: "Network services",
        cmd: "for s in NetworkManager wpa_supplicant dnsmasq avahi-daemon network-monitor fabmo-updater; do echo \"$s: $(systemctl is-active $s 2>/dev/null) (restarts: $(systemctl show -p NRestarts --value $s 2>/dev/null))\"; done",
    },
    {
        // Which DHCP mode the tool is in on its Ethernet port, and who it has given addresses to.
        title: "DHCP server (dnsmasq)",
        cmd: "echo \"active-mode.conf -> $(readlink /etc/dnsmasq.d/active-mode.conf 2>/dev/null)\"; ls /etc/dnsmasq.d 2>/dev/null | tr '\\n' ' '; echo; grep -hE '^(dhcp-range|dhcp-option|no-dhcp-interface|except-interface|bind-)' /etc/dnsmasq.d/*.conf 2>/dev/null | sort | uniq -c; echo '-- leases handed out:'; cat /var/lib/misc/dnsmasq.leases 2>/dev/null | awk '{print $1, $3, $4}'",
    },
    {
        title: "Reachability",
        cmd: "GW=$(ip -4 route show default 2>/dev/null | awk '{print $3; exit}'); if [ -n \"$GW\" ]; then ping -c 2 -W 1 \"$GW\" 2>&1 | tail -n 2; else echo 'no default route'; fi; echo \"DNS lookup of labs.shopbottools.com: $(getent hosts labs.shopbottools.com 2>/dev/null | awk '{print $1}' | head -n 1)\"",
    },
    {
        // The counts are the quick read; the tail below gives the times.
        title: "Kernel network events this boot (counts)",
        cmd: "journalctl -k -b --no-pager 2>/dev/null | grep -a -E 'eth0|brcmf|wlan' | sed -E 's/^.*kernel: //; s/\\[[ 0-9.]+\\] //; s/[0-9a-f]{2}(:[0-9a-f]{2}){5}/MAC/g' | sort | uniq -c | sort -rn | head -n 25",
    },
    {
        title: "Kernel network events this boot (last 150, with times)",
        cmd: "journalctl -k -b --no-pager -o short-iso 2>/dev/null | grep -a -E 'eth0|brcmf|wlan' | grep -a -vE 'brcmf_run_escan: error|scan error' | tail -n 150",
    },
    { title: "NetworkManager log (last 150)", cmd: J + "-u NetworkManager -n 150 2>&1" },
    { title: "wpa_supplicant log (last 80)", cmd: J + "-u wpa_supplicant -n 80 2>&1" },
    { title: "dnsmasq log (last 60)", cmd: J + "-u dnsmasq -n 60 2>&1" },
    {
        title: "Ethernet mode monitor (network_monitor.log, last 80 non-blank)",
        // tail first: this log is never rotated and can be hundreds of MB.
        // grep -a: a power cut leaves a run of zero bytes in the file, and
        // without -a grep calls it binary and prints nothing after that point.
        cmd: "ls -la /var/log/network_monitor.log 2>&1 | awk '{print $5\" bytes, last written \"$6\" \"$7\" \"$8}'; echo \"zero-byte runs in the last 20000 lines (each is a power cut while logging): $(tail -n 20000 /var/log/network_monitor.log 2>/dev/null | LC_ALL=C grep -c -a -P '\\x00')\"; tail -n 600 /var/log/network_monitor.log 2>/dev/null | tr -d '\\000' | grep -a -v ' - $' | tail -n 80",
    },
];

// aa:bb:cc:dd:ee:ff -> aa:bb:cc:xx:xx:xx (the maker stays, the device does not)
function maskHardwareAddresses(text) {
    return String(text || "").replace(/\b([0-9a-fA-F]{2}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}):[0-9a-fA-F]{2}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\b/g, "$1:xx:xx:xx");
}

// Capture the network snapshot as one text blob. Never fails.
function captureNetworkSnapshot(callback) {
    var lines = ["FabMo network snapshot", "Captured (engine clock): " + new Date().toISOString(), ""];
    lines.push("===== Dashboard connections (engine clock, UTC) =====");
    lines.push(clientSummary());
    lines.push("");
    async.eachSeries(
        NETWORK_COMMANDS,
        function (entry, cb) {
            exec(entry.cmd, { timeout: CMD_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, function (err, stdout, stderr) {
                lines.push("===== " + entry.title + " =====");
                if (stdout && stdout.trim()) {
                    lines.push(stdout.replace(/\s+$/, ""));
                }
                if (stderr && stderr.trim()) {
                    lines.push("[stderr] " + stderr.trim());
                }
                if (err && !(stdout && stdout.trim())) {
                    lines.push("[error] " + err.message.split("\n")[0]);
                }
                lines.push("");
                cb();
            });
        },
        function () {
            callback(null, maskHardwareAddresses(lines.join("\n")));
        }
    );
}

module.exports.captureNetworkSnapshot = captureNetworkSnapshot;
module.exports.noteClient = noteClient;
module.exports.maskHardwareAddresses = maskHardwareAddresses;
module.exports._clientSummary = clientSummary;
module.exports._reset = function () {
    events = [];
};
