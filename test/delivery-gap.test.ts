import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore, findMissedEvents } from "../src/index.ts";
import { createPostgresStore, type Pool } from "../src/postgres-store.ts";
import { createRedisStore } from "../src/redis-store.ts";
import { createFakeRedis } from "./fake-redis.ts";

// findMissedEvents against the memory store and the in-process Redis fake. The
// per-store hasCompleted semantics (pending, failed, unseen) are in the shared
// contract; these tests cover the helper on top of it.

test("returns the ids with no completed record, in the order given", async () => {
  const store = createMemoryStore();
  await store.run("evt_1", async () => 1);
  await store.run("evt_3", async () => 3);
  const missed = await findMissedEvents({ store, eventIds: ["evt_4", "evt_1", "evt_2", "evt_3", "evt_5"] });
  assert.deepEqual(missed, ["evt_4", "evt_2", "evt_5"]);
});

test("nothing missed when every event completed, and for an empty list", async () => {
  const store = createMemoryStore();
  await store.run("evt_1", async () => 1);
  assert.deepEqual(await findMissedEvents({ store, eventIds: ["evt_1"] }), []);
  assert.deepEqual(await findMissedEvents({ store, eventIds: [] }), []);
});

test("an id listed twice is reported once", async () => {
  const store = createMemoryStore();
  assert.deepEqual(await findMissedEvents({ store, eventIds: ["evt_1", "evt_1", "evt_2", "evt_1"] }), ["evt_1", "evt_2"]);
});

test("a claimed-but-unfinished key and a failed one count as missed", async () => {
  const store = createMemoryStore();
  let finish!: () => void;
  const gate = new Promise<void>((r) => { finish = r; });
  const running = store.run("evt_slow", async () => { await gate; });
  await assert.rejects(store.run("evt_bad", async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(await findMissedEvents({ store, eventIds: ["evt_slow", "evt_bad"] }), ["evt_slow", "evt_bad"]);
  finish();
  await running;
  assert.deepEqual(await findMissedEvents({ store, eventIds: ["evt_slow", "evt_bad"] }), ["evt_bad"]);
});

test("a key the store has forgotten looks missed (the documented caveat)", async () => {
  const store = createMemoryStore({ maxEntries: 1 });
  await store.run("evt_old", async () => 1);
  await store.run("evt_new", async () => 2); // evicts evt_old
  assert.deepEqual(await findMissedEvents({ store, eventIds: ["evt_old", "evt_new"] }), ["evt_old"]);
});

test("works with the Redis store, honouring its key prefix", async () => {
  const store = createRedisStore(createFakeRedis(), { keyPrefix: "x:" });
  await store.run("evt_1", async () => 1);
  assert.deepEqual(await findMissedEvents({ store, eventIds: ["evt_1", "evt_2"] }), ["evt_2"]);
});

test("a store without hasCompleted is refused, not treated as all-missed or all-fine", async () => {
  const bare = { run: createMemoryStore().run };
  await assert.rejects(findMissedEvents({ store: bare, eventIds: ["evt_1"] }), /hasCompleted/);
});

test("accepts any iterable of ids", async () => {
  const store = createMemoryStore();
  assert.deepEqual(await findMissedEvents({ store, eventIds: new Set(["a", "b"]) }), ["a", "b"]);
});

// Compile-time only (never called): a store with a context type, like Postgres, is accepted.
export const _typeCheck = (pool: Pool) => findMissedEvents({ store: createPostgresStore(pool), eventIds: [] });
