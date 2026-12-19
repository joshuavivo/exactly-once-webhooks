import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore } from "../../src/index.ts";
import { checkDelivery, formatReport } from "./check.ts";

// A fake Stripe: no network. It records every request and answers from fixtures,
// paginating with starting_after the way the real list endpoints do.

const NOW = 1_800_000_000_000; // ms
type Endpoint = { id: string; url: string; status: string };

function fakeStripe(fixtures: { endpoints: Endpoint[]; events: { id: string }[]; pageSize?: number }) {
  const requests: { path: string; params: URLSearchParams; auth: string | null }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    requests.push({ path: url.pathname, params: url.searchParams, auth });
    if (auth !== "Bearer sk_test_fake") {
      return Response.json({ error: { message: "Invalid API Key provided" } }, { status: 401 });
    }
    const all = url.pathname === "/v1/webhook_endpoints" ? fixtures.endpoints : url.pathname === "/v1/events" ? fixtures.events : null;
    if (!all) return Response.json({ error: { message: "not found" } }, { status: 404 });
    const size = Math.min(Number(url.searchParams.get("limit") ?? 10), fixtures.pageSize ?? 100);
    const after = url.searchParams.get("starting_after");
    const start = after ? all.findIndex((x) => x.id === after) + 1 : 0;
    const data = all.slice(start, start + size);
    return Response.json({ object: "list", data, has_more: start + size < all.length });
  }) as typeof fetch;
  return { fetchFn, requests };
}

const enabled: Endpoint = { id: "we_1", url: "https://example.test/hook", status: "enabled" };
const disabled: Endpoint = { id: "we_2", url: "https://example.test/old", status: "disabled" };

async function storeWith(ids: string[], prefix = "") {
  const store = createMemoryStore();
  for (const id of ids) await store.run(prefix + id, async () => id);
  return store;
}

test("healthy: an enabled endpoint and every event completed", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [enabled], events: [{ id: "evt_1" }, { id: "evt_2" }] });
  const r = await checkDelivery({ apiKey: "sk_test_fake", store: await storeWith(["evt_1", "evt_2"]), fetch: fetchFn, now: () => NOW });
  assert.deepEqual(r.problems, []);
  assert.equal(r.eventsChecked, 2);
  assert.match(formatReport(r, 24), /OK$/);
});

test("zero events while an endpoint is enabled is a problem unless allowEmpty is set", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [enabled], events: [] });
  const r = await checkDelivery({ apiKey: "sk_test_fake", store: await storeWith([]), fetch: fetchFn, now: () => NOW });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0] ?? "", /no events in the window/);
  const quiet = await checkDelivery({ apiKey: "sk_test_fake", store: await storeWith([]), fetch: fetchFn, now: () => NOW, allowEmpty: true });
  assert.deepEqual(quiet.problems, []);
});

test("a window longer than Stripe's 30-day event retention is refused", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [enabled], events: [] });
  await assert.rejects(checkDelivery({ apiKey: "sk_test_fake", store: await storeWith([]), fetch: fetchFn, now: () => NOW, hours: 721 }), /at most 720/);
});

test("a disabled endpoint is a problem, named in the report", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [enabled, disabled], events: [] });
  const r = await checkDelivery({ apiKey: "sk_test_fake", store: createMemoryStore(), fetch: fetchFn, now: () => NOW, allowEmpty: true });
  assert.deepEqual(r.disabledEndpoints, ["we_2"]);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0]!, /we_2.*disabled/);
});

test("no enabled endpoint at all is a problem", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [], events: [] });
  const r = await checkDelivery({ apiKey: "sk_test_fake", store: createMemoryStore(), fetch: fetchFn, now: () => NOW });
  assert.match(r.problems.join("\n"), /no enabled webhook endpoint/);
});

test("events the store never completed are reported as missed", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [enabled], events: [{ id: "evt_1" }, { id: "evt_2" }, { id: "evt_3" }] });
  const r = await checkDelivery({ apiKey: "sk_test_fake", store: await storeWith(["evt_1"]), fetch: fetchFn, now: () => NOW });
  assert.deepEqual(r.missedEvents, ["evt_2", "evt_3"]);
  assert.match(r.problems[0]!, /2 of 3 events.*evt_2, evt_3/);
});

test("the event window and type filter go to Stripe as created[gte], created[lte] and types[]", async () => {
  const { fetchFn, requests } = fakeStripe({ endpoints: [enabled], events: [] });
  await checkDelivery({
    apiKey: "sk_test_fake", store: createMemoryStore(), fetch: fetchFn, now: () => NOW,
    hours: 6, graceMinutes: 15, types: ["invoice.paid", "checkout.session.completed"],
  });
  const ev = requests.find((q) => q.path === "/v1/events")!;
  const nowSec = NOW / 1000;
  assert.equal(ev.params.get("created[gte]"), String(nowSec - 6 * 3600));
  assert.equal(ev.params.get("created[lte]"), String(nowSec - 15 * 60));
  assert.deepEqual(ev.params.getAll("types[]"), ["invoice.paid", "checkout.session.completed"]);
  assert.equal(ev.auth, "Bearer sk_test_fake");
});

test("paginates with starting_after until has_more is false", async () => {
  const events = Array.from({ length: 5 }, (_, i) => ({ id: `evt_${i}` }));
  const { fetchFn, requests } = fakeStripe({ endpoints: [enabled], events, pageSize: 2 });
  const r = await checkDelivery({ apiKey: "sk_test_fake", store: await storeWith(events.map((e) => e.id)), fetch: fetchFn, now: () => NOW });
  assert.equal(r.eventsChecked, 5);
  assert.deepEqual(r.problems, []);
  const evReqs = requests.filter((q) => q.path === "/v1/events");
  assert.equal(evReqs.length, 3);
  assert.deepEqual(evReqs.map((q) => q.params.get("starting_after")), [null, "evt_1", "evt_3"]);
});

test("hitting the page cap is reported, not silently treated as complete", async () => {
  const events = Array.from({ length: 5 }, (_, i) => ({ id: `evt_${i}` }));
  const { fetchFn } = fakeStripe({ endpoints: [enabled], events, pageSize: 2 });
  const r = await checkDelivery({ apiKey: "sk_test_fake", store: await storeWith(events.map((e) => e.id)), fetch: fetchFn, now: () => NOW, maxPages: 2 });
  assert.equal(r.eventsChecked, 4);
  assert.match(r.problems.join("\n"), /cut off at 2 pages/);
});

test("keyPrefix maps Stripe's event id to the store key and back", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [enabled], events: [{ id: "evt_1" }, { id: "evt_2" }] });
  const store = await storeWith(["evt_1"], "stripe:");
  const r = await checkDelivery({ apiKey: "sk_test_fake", store, fetch: fetchFn, now: () => NOW, keyPrefix: "stripe:" });
  assert.deepEqual(r.missedEvents, ["evt_2"]);
});

test("a Stripe error rejects with the status and message, and never the key", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [], events: [] });
  await assert.rejects(
    checkDelivery({ apiKey: "sk_test_wrong", store: createMemoryStore(), fetch: fetchFn, now: () => NOW }),
    (e: Error) => /401.*Invalid API Key/.test(e.message) && !e.message.includes("sk_test_wrong"),
  );
});

test("a store without hasCompleted rejects instead of reporting a clean check", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [enabled], events: [{ id: "evt_1" }] });
  await assert.rejects(
    checkDelivery({ apiKey: "sk_test_fake", store: { run: createMemoryStore().run }, fetch: fetchFn, now: () => NOW }),
    /implements neither/,
  );
});

test("bad options are refused", async () => {
  const { fetchFn } = fakeStripe({ endpoints: [], events: [] });
  await assert.rejects(checkDelivery({ apiKey: "sk_test_fake", store: createMemoryStore(), fetch: fetchFn, hours: 0 }), /hours/);
});

test("the script exits 2 (failed to run), not 0, when it is not configured", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [new URL("./cli.ts", import.meta.url).pathname], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /set STRIPE_API_KEY/);
});
