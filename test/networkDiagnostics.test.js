/*
 * network_diagnostics.js — the network half of the diagnostic bundle.
 */
var net = require("../network_diagnostics");

describe("network_diagnostics", function () {
    beforeEach(function () {
        net._reset();
    });

    test("hardware addresses keep the maker and lose the device", function () {
        var masked = net.maskHardwareAddresses("addr e4:5f:01:1B:55:34 and 00:bc:2f:aa:bb:cc; time 07:57:51 stays");
        expect(masked).toBe("addr e4:5f:01:xx:xx:xx and 00:bc:2f:xx:xx:xx; time 07:57:51 stays");
    });

    test("browser connects and drops are listed with times and reasons", function () {
        net.noteClient("connect", "192.168.44.10");
        net.noteClient("disconnect", "192.168.44.10", "ping timeout");
        net.noteClient("connect", "192.168.44.10");
        net.noteClient("disconnect", "192.168.44.10", "transport close");
        net.noteClient("disconnect", "192.168.44.10", "ping timeout");
        var text = net._clientSummary();
        expect(text).toMatch(/2 connects, 3 disconnects/);
        expect(text).toMatch(/'ping timeout': 2/);
        expect(text).toMatch(/'transport close': 1/);
        expect(text).toMatch(/\d{4}-\d\d-\d\dT[\d:.]+Z {2}disconnect {2}192\.168\.44\.10 {2}ping timeout/);
    });

    test("the event list is capped and never throws", function () {
        for (var i = 0; i < 1000; i++) {
            net.noteClient("connect", "10.0.0." + (i % 250));
        }
        net.noteClient("disconnect", undefined, undefined);
        var text = net._clientSummary();
        expect(text).toMatch(/last 400 events kept/);
        expect(text.split("\n").length).toBeLessThan(170);
    });

    test("a capture always comes back, with every section", function (done) {
        net.captureNetworkSnapshot(function (err, text) {
            expect(err).toBe(null);
            expect(text).toMatch(/===== Dashboard connections/);
            expect(text).toMatch(/===== Ethernet link \(eth0\) =====/);
            expect(text).toMatch(/===== DHCP server \(dnsmasq\) =====/);
            expect(text).not.toMatch(/\b([0-9a-f]{2}:){5}[0-9a-f]{2}\b/i);
            done();
        });
    }, 60000);
});
