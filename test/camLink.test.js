// The CAM link: requests from the dashboard to a CAM program's gadget on a PC.
// The gadget calls in for work; a request is handed out once and answered once.
const camLink = require("../cam_link");

const GADGET = { name: "ShopBot FabMo gadget", version: "0.2.0", file: "sign.crv" };
const PC = "192.168.1.50";

function poll(waitMs) {
    const got = [];
    const leave = camLink.takeWork(GADGET, PC, waitMs || 0, (r) => got.push(r));
    return { got, leave };
}

beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    camLink.reset();
});

afterEach(() => {
    camLink.reset();
    jest.useRealTimers();
});

describe("whether the CAM program is connected", () => {
    test("not until the gadget calls", () => {
        expect(camLink.status().connected).toBe(false);
        expect(() => camLink.request({ action: "recut_deeper" })).toThrow(/not connected/);
    });

    test("a call connects it and records who called", () => {
        poll();
        const status = camLink.status();
        expect(status.connected).toBe(true);
        expect(status.partner).toEqual({ ...GADGET, address: PC });
    });

    test("it lapses when the calls stop, and the dashboard is told", () => {
        const changes = jest.fn();
        camLink.onChange(changes);
        poll();
        expect(changes).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(camLink.CONNECTED_FOR - 1000);
        expect(camLink.status().connected).toBe(true);
        jest.advanceTimersByTime(2000);
        expect(camLink.status().connected).toBe(false);
        expect(changes).toHaveBeenCalledTimes(2);
    });

    test("a held call keeps it connected past the lapse time", () => {
        const { got } = poll(camLink.MAX_WAIT);
        jest.advanceTimersByTime(camLink.CONNECTED_FOR + 5000);
        expect(got).toEqual([]);
        expect(camLink.status().connected).toBe(true);
        jest.advanceTimersByTime(camLink.MAX_WAIT);
        expect(got).toEqual([null]);
    });

    test("a call is never held longer than the limit", () => {
        const { got } = poll(10 * 60 * 1000);
        jest.advanceTimersByTime(camLink.MAX_WAIT);
        expect(got).toEqual([null]);
    });

    test("bye disconnects at once and releases a held call", () => {
        const { got } = poll(camLink.MAX_WAIT);
        camLink.bye();
        expect(got).toEqual([null]);
        expect(camLink.status().connected).toBe(false);
    });

    test("a gadget that hangs up on a held call is not handed work", () => {
        const { got, leave } = poll(camLink.MAX_WAIT);
        leave();
        const request = camLink.request({ action: "recut_deeper" });
        expect(got).toEqual([]);
        expect(request.state).toBe("pending");
    });
});

describe("a request", () => {
    test("goes straight to a gadget that is holding a call open", () => {
        const { got } = poll(camLink.MAX_WAIT);
        const request = camLink.request({ action: "recut_deeper", toolpath_id: "abc", deeper_by: 0.02, units: "in" });
        expect(got).toEqual([
            { id: request.id, action: "recut_deeper", params: { toolpath_id: "abc", deeper_by: 0.02, units: "in" } },
        ]);
        expect(camLink.status().requests[0].state).toBe("taken");
    });

    test("waits for the gadget's next call otherwise", () => {
        poll();
        const request = camLink.request({ action: "recut_deeper" });
        expect(request.state).toBe("pending");
        expect(poll().got[0].id).toBe(request.id);
    });

    test("is handed out once only", () => {
        poll();
        camLink.request({ action: "recut_deeper" });
        expect(poll().got[0]).not.toBeNull();
        expect(poll().got).toEqual([null]);
    });

    test("requests are handed out oldest first", () => {
        poll();
        const first = camLink.request({ action: "a" });
        const second = camLink.request({ action: "b" });
        expect(poll().got[0].id).toBe(first.id);
        expect(poll().got[0].id).toBe(second.id);
    });

    test("the caller cannot choose the id", () => {
        poll();
        const request = camLink.request({ action: "a", id: "mine" });
        expect(request.id).not.toBe("mine");
        expect(request.params).toEqual({});
    });

    test("needs an action, and is refused when too many are waiting or it is too big", () => {
        poll();
        expect(() => camLink.request({})).toThrow(/what to do/);
        expect(() => camLink.request({ action: "a", blob: "x".repeat(20000) })).toThrow(/too large/);
        for (let i = 0; i < camLink.MAX_OPEN; i++) {
            camLink.request({ action: "a" });
        }
        expect(() => camLink.request({ action: "a" })).toThrow(/Too many/);
    });
});

describe("the answer", () => {
    test("ok marks the request done and keeps the message and details", () => {
        poll();
        const request = camLink.request({ action: "recut_deeper" });
        poll();
        camLink.reply({ id: request.id, ok: true, message: "Recut 0.02 in deeper.", job_id: 41 }, PC);
        const stored = camLink.status().requests[0];
        expect(stored.state).toBe("done");
        expect(stored.message).toBe("Recut 0.02 in deeper.");
        expect(stored.detail).toEqual({ job_id: 41 });
        expect(stored.late).toBe(false);
    });

    test("not ok marks it failed", () => {
        poll();
        const request = camLink.request({ action: "recut_deeper" });
        poll();
        camLink.reply({ id: request.id, ok: false, message: "That toolpath is gone." }, PC);
        expect(camLink.status().requests[0].state).toBe("failed");
    });

    test("is taken once, and only for a request that exists", () => {
        poll();
        const request = camLink.request({ action: "a" });
        poll();
        camLink.reply({ id: request.id, ok: true }, PC);
        expect(() => camLink.reply({ id: request.id, ok: true }, PC)).toThrow(/already been answered/);
        expect(() => camLink.reply({ id: "nope", ok: true }, PC)).toThrow(/no request/);
    });
});

describe("giving up", () => {
    test("on a request the gadget never collects", () => {
        poll();
        camLink.request({ action: "a" });
        jest.advanceTimersByTime(camLink.PICKUP_LIMIT + 1000);
        const stored = camLink.status().requests[0];
        expect(stored.state).toBe("expired");
        expect(stored.message).toMatch(/did not collect/);
        expect(poll().got).toEqual([null]);
    });

    test("on a collected request that is never answered", () => {
        poll();
        camLink.request({ action: "a" });
        poll();
        jest.advanceTimersByTime(camLink.REPLY_LIMIT + 1000);
        expect(camLink.status().requests[0].state).toBe("expired");
    });

    test("a late answer is still recorded, marked late", () => {
        poll();
        const request = camLink.request({ action: "a" });
        poll();
        jest.advanceTimersByTime(camLink.REPLY_LIMIT + 1000);
        camLink.reply({ id: request.id, ok: true, message: "Done." }, PC);
        const stored = camLink.status().requests[0];
        expect(stored.state).toBe("done");
        expect(stored.late).toBe(true);
    });

    test("cancel before collection keeps it from the gadget", () => {
        poll();
        const request = camLink.request({ action: "a" });
        camLink.cancel(request.id);
        expect(poll().got).toEqual([null]);
        expect(() => camLink.cancel(request.id)).toThrow(/not waiting/);
    });

    test("cancel after collection says the work may still happen", () => {
        poll();
        const request = camLink.request({ action: "a" });
        poll();
        expect(camLink.cancel(request.id).message).toMatch(/may still carry it out/);
    });
});

describe("the last job sent", () => {
    test("is stored with the time and shown in status", () => {
        camLink.setSent({ name: "sign", units: "in", toolpaths: [{ id: "t1", name: "Pocket", depth: 0.25 }] }, PC);
        const status = camLink.status();
        expect(status.sent.name).toBe("sign");
        expect(status.sent.toolpaths[0].depth).toBe(0.25);
        expect(typeof status.sent.at).toBe("number");
        expect(status.connected).toBe(true);
    });

    test("something that is not a description is refused", () => {
        expect(() => camLink.setSent([1, 2], PC)).toThrow();
        expect(() => camLink.setSent(null, PC)).toThrow();
    });
});

test("finished requests are trimmed, open ones never are", () => {
    poll();
    for (let i = 0; i < 30; i++) {
        const request = camLink.request({ action: "a" });
        poll();
        camLink.reply({ id: request.id, ok: true }, PC);
    }
    const open = camLink.request({ action: "keep" });
    const stored = camLink.status().requests;
    expect(stored.length).toBe(21);
    expect(stored[0].id).toBe(open.id);
});
