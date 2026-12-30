// Two changes at the same moment must both be kept. Saves read the whole workspace and write it back,
// so without a version check the later write would silently erase the earlier one.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { memoryStore, client, TEST_ENV } from "./helpers.mjs";

// The test store, but every read and write takes 5 to 40 ms, like a network call to Netlify Blobs.
const slow = (s) => { const w = () => new Promise((r) => setTimeout(r, 5 + Math.random() * 35));
  return { ...s, get: async (...a) => { await w(); return s.get(...a); }, getWithMetadata: async (...a) => { await w(); return s.getWithMetadata(...a); }, setJSON: async (...a) => { await w(); return s.setJSON(...a); } }; };

describe("changes made at the same moment", () => {
  test("HR notes, an employee's request and a page load all survive", async () => {
    const store = slow(memoryStore());
    const as = async (email) => { const c = client(store, TEST_ENV); assert.equal((await c.post("/api/login", { email, password: "test-pass-123" })).status, 200); return c; };
    const [hr1, hr2, ben, mei] = await Promise.all(["grace", "grace", "ben", "mei"].map((n) => as(`${n}@mesaverde.example`)));
    const D = (await hr1.get("/api/state")).body.data;
    const cases = D.cases.filter((c) => c.reason !== "unknown");
    const ids = cases.map((c) => c.id);
    const jobs = [];
    for (let i = 0; i < 16; i++) jobs.push((i % 2 ? hr2 : hr1).post("/api/action", { type: "setHrNote", caseId: ids[i % ids.length], text: `note ${i % ids.length}` }));
    jobs.push(ben.post("/api/action", { type: "createCase", empId: "e8", reason: "sick", opts: { start: "2027-03-02", hours: 8 } }));
    jobs.push(ben.post("/api/action", { type: "createCase", empId: "e8", reason: "sick", opts: { start: "2027-03-09", hours: 4 } }));
    jobs.push(mei.get("/api/state"), hr2.get("/api/state"));
    const res = await Promise.all(jobs);
    assert.ok(res.every((r) => r.status === 200), "every change saved: " + res.map((r) => r.status).join(","));
    const after = (await hr1.get("/api/state")).body.data;
    for (const id of ids.slice(0, 16)) assert.equal(after.cases.find((c) => c.id === id).hrNote, `note ${ids.indexOf(id)}`);
    assert.equal(after.cases.filter((c) => c.reason === "sick" && ["2027-03-02", "2027-03-09"].includes(c.opts.start)).length, 2, "both of Ben's requests kept");
  });
  test("a save over a newer copy is refused by the store, not written", async () => {
    const { saveIf, load } = await import("../netlify/lib/handler.mjs");
    const store = memoryStore();
    const a = await load(store, "2026-12-29"), b = await load(store, "2026-12-29");
    a.company.name = "First"; assert.equal(await saveIf(store, "data-v1", a), true);
    b.company.name = "Second"; assert.equal(await saveIf(store, "data-v1", b), false, "b was read before a saved");
    assert.equal((await load(store, "2026-12-29")).company.name, "First");
  });
});
