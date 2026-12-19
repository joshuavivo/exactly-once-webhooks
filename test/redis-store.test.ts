import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRedisStore, fromNodeRedis, fromIoRedis, SET_IF_VALUE_LUA, DEL_IF_VALUE_LUA, type RedisLike } from "../src/redis-store.ts";
import { createFakeRedis } from "./fake-redis.ts";
import { runContract } from "./contract.ts";

// The Redis store is held to the exact same behavioural contract as the other two,
// against the in-process fake (no services). A short poll interval keeps the
// concurrent-race test quick.
runContract({
  label: "redis",
  makeStore: () => createRedisStore(createFakeRedis(), { pollIntervalMs: 2 }),
  makeKey: (name) => name, // a fresh fake per store, so names are already unique
});

// The Redis store also runs the SAME contract against a real Redis when REDIS_URL
// is set (CI sets it via a service container). Keys are prefixed per run so a
// durable server does not collide across runs.
const redisUrl = process.env.REDIS_URL;
if (redisUrl) {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let client: Parameters<typeof fromNodeRedis>[0] & { quit?: () => Promise<unknown> } | null = null;
  const connect = async () => {
    if (!client) {
      const specifier = "redis";
      const mod = (await import(specifier)) as { createClient: (o: { url: string }) => { connect: () => Promise<unknown> } };
      const c = mod.createClient({ url: redisUrl });
      await c.connect();
      client = c as unknown as NonNullable<typeof client>;
    }
    return client;
  };
  runContract({
    label: "redis-real",
    makeStore: async () => createRedisStore(fromNodeRedis(await connect()), { keyPrefix: `eow:${runId}:`, pollIntervalMs: 2 }),
    makeKey: (name) => name,
  });
  test("[redis-real] an effect that outlives its claim is flagged lostClaim through the real adapter", async () => {
    // The fake proves the store's logic. This proves the adapter and the Lua
    // compare-and-set against a real server: once the 50 ms claim has expired,
    // the result write must report that it did not apply.
    const store = createRedisStore(fromNodeRedis(await connect()), { keyPrefix: `eow:${runId}:`, pendingTtlSeconds: 0.05 });
    const slow = await store.run("outlives_claim", async () => {
      await new Promise((r) => setTimeout(r, 200));
      return "late";
    });
    assert.deepEqual(slow, { status: "processed", result: "late", lostClaim: true });
    // Nothing was recorded, so the next delivery runs the effect again, in time.
    const next = await store.run("outlives_claim", async () => "on time");
    assert.deepEqual(next, { status: "processed", result: "on time" });
  });

  // The same contract through fromIoRedis and a REAL ioredis client. Until this
  // existed the ioredis adapter had only ever met the hand-written stub further
  // down. Only a missing `ioredis` module skips; a connection failure must surface.
  type IoRedisClient = Parameters<typeof fromIoRedis>[0] & { quit(): Promise<unknown> };
  let ioredis: IoRedisClient | null = null;
  try {
    const specifier = "ioredis";
    const mod = (await import(specifier)) as { default: new (url: string) => unknown };
    ioredis = new mod.default(redisUrl) as IoRedisClient;
  } catch (err) {
    // Any other failure (a bad URL, for one) must fail this file, not skip it. A module missing
    // inside ioredis itself carries the same code and would also skip.
    if ((err as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw err;
    ioredis = null;
  }
  if (ioredis) {
    const io = ioredis;
    runContract({
      label: "redis-real-ioredis",
      makeStore: () => createRedisStore(fromIoRedis(io), { keyPrefix: `eow:io:${runId}:`, pollIntervalMs: 2 }),
      makeKey: (name) => name,
    });
    test("[redis-real-ioredis] an effect that outlives its claim is flagged lostClaim through the real ioredis client", async () => {
      // Proves the eval argument order and the Lua compare-and-set against the real
      // client, which the stub cannot: after the 50 ms claim expires, the result
      // write must report that it did not apply.
      const store = createRedisStore(fromIoRedis(io), { keyPrefix: `eow:io:${runId}:`, pendingTtlSeconds: 0.05 });
      const slow = await store.run("outlives_claim", async () => {
        await new Promise((r) => setTimeout(r, 200));
        return "late";
      });
      assert.deepEqual(slow, { status: "processed", result: "late", lostClaim: true });
      const next = await store.run("outlives_claim", async () => "on time");
      assert.deepEqual(next, { status: "processed", result: "on time" });
    });
    after(async () => { await io.quit(); });
  } else {
    test("redis-real-ioredis contract (skipped: the ioredis module is not installed)", { skip: true }, () => {});
  }

  // Quit the client when the file is done. This is a hook, not a test, so it still
  // runs when a name filter (`--test-name-pattern`) selects only some tests;
  // as a test it was filtered out and the open connection kept the run alive.
  after(async () => {
    if (client?.quit) await client.quit();
  });
} else {
  test("redis-real contract (skipped: set REDIS_URL to run)", { skip: true }, () => {});
}

// Redis-specific behaviour the other stores do not have.

test("hasCompleted is false once the done record's TTL has passed (the documented caveat)", async () => {
  const store = createRedisStore(createFakeRedis(), { ttlSeconds: 0.05 });
  await store.run("evt_1", async () => "ok");
  assert.equal(await store.hasCompleted!("evt_1"), true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await store.hasCompleted!("evt_1"), false, "an expired key looks never-completed");
});

test("hasCompleted looks under the key prefix", async () => {
  const redis = createFakeRedis();
  const a = createRedisStore(redis, { keyPrefix: "a:" });
  const b = createRedisStore(redis, { keyPrefix: "b:" });
  await a.run("evt_1", async () => 1);
  assert.equal(await a.hasCompleted!("evt_1"), true);
  assert.equal(await b.hasCompleted!("evt_1"), false);
});

test("keys are stored under the prefix: \"eow:\" by default, or the one given", async () => {
  // Pinned with a recording adapter, not a real server: a wrong default prefix
  // still dedups, so nothing else notices it. It matters because the prefix is
  // what keeps this library's keys apart from the application's own.
  const seen: string[] = [];
  const recording = (): RedisLike => {
    const inner = createFakeRedis();
    return { ...inner, setClaim: (key, value, ttl) => { seen.push(key); return inner.setClaim(key, value, ttl); } };
  };
  await createRedisStore(recording()).run("evt_1", async () => "ok");
  await createRedisStore(recording(), { keyPrefix: "billing:" }).run("evt_1", async () => "ok");
  await createRedisStore(recording(), { keyPrefix: "" }).run("evt_1", async () => "ok");
  assert.deepEqual(seen, ["eow:evt_1", "billing:evt_1", "evt_1"]);
});

test("a key whose holder vanishes every time gives up after exactly 50 claim attempts", async () => {
  // The claim always loses and the key is always gone by the time the waiter
  // looks, so every pass retries. The loop is bounded, and the error says why.
  let claims = 0;
  const neverClaims: RedisLike = {
    async setClaim() { claims += 1; return false; },
    async setIfValue() { return false; },
    async get() { return null; },
    async delIfValue() { return false; },
  };
  await assert.rejects(
    () => createRedisStore(neverClaims).run("evt_stuck", async () => "never"),
    /could not claim key "evt_stuck" after 50 attempts; its holder keeps failing/,
  );
  assert.equal(claims, 50, "exactly the cap, not one fewer");
});

test("a thrown effect deletes the key, leaving nothing to dedup against", async () => {
  const redis = createFakeRedis();
  const store = createRedisStore(redis);
  await assert.rejects(() => store.run("k", async () => { throw new Error("boom"); }), /boom/);
  assert.equal(redis._size(), 0, "the claim was released on failure");

  // And a later delivery runs cleanly as the first caller.
  const retry = await store.run("k", async () => "ok");
  assert.deepEqual(retry, { status: "processed", result: "ok" });
});

test("once the TTL lapses, the key is forgotten and a re-delivery runs again", async () => {
  const redis = createFakeRedis();
  const store = createRedisStore(redis);
  let runs = 0;
  const effect = async () => { runs += 1; return runs; };

  const first = await store.run("evt", effect);
  const dup = await store.run("evt", effect);
  assert.equal(first.status, "processed");
  assert.equal(dup.status, "duplicate");
  assert.equal(runs, 1);

  redis._flush(); // simulate the TTL window passing

  const afterTtl = await store.run("evt", effect);
  assert.equal(afterTtl.status, "processed", "a forgotten key runs again — the dedup window closed");
  assert.equal(runs, 2);
});

test("a waiter that times out throws rather than hanging forever", async () => {
  // A hand-built RedisLike that claims, but whose key stays 'pending' forever (the
  // holder never writes a result and never deletes). A second caller must give up.
  const held = new Map<string, string>();
  const stuck: RedisLike = {
    async setClaim(key, value) {
      if (held.has(key)) return false;
      held.set(key, value);
      return true;
    },
    async setIfValue() { return false; /* the stuck holder never finishes */ },
    async get(key) { return held.get(key) ?? null; },
    async delIfValue(key) { return held.delete(key); },
  };
  const store = createRedisStore(stuck, { pollIntervalMs: 1, maxWaitMs: 20 });

  // First caller claims and hangs inside the effect; don't await it.
  const holder = store.run("k", () => new Promise(() => {}));
  // A second caller finds the key pending and must time out.
  await assert.rejects(() => store.run("k", async () => "never"), /timed out/);
  void holder; // intentionally never resolves
});

test("a failed result write leaves the claim (so the effect is not re-run immediately)", async () => {
  // The effect succeeds but the result write (setIfValue) fails. The claim must NOT
  // be deleted — deleting it would free the key and re-run an effect that already
  // ran. It is left to expire on its own pending lease, and the error surfaces.
  const held = new Map<string, string>();
  const redis: RedisLike = {
    async setClaim(key, value) {
      if (held.has(key)) return false;
      held.set(key, value);
      return true;
    },
    async setIfValue() { throw new Error("redis write failed"); },
    async get(key) { return held.get(key) ?? null; },
    async delIfValue(key) { return held.delete(key); },
  };
  let runs = 0;
  const store = createRedisStore(redis);
  await assert.rejects(() => store.run("k", async () => { runs += 1; return "ok"; }), /redis write failed/);
  assert.equal(runs, 1, "the effect ran once");
  assert.equal(held.size, 1, "the claim was left in place, not deleted");
});

test("a key that can never be claimed or read gives up with a bounded error", async () => {
  // Pathological: the claim is always lost (setClaim false) yet the key is never
  // readable (get null), so every pass reclaims. Before the bound this recursed
  // forever; now it must throw after MAX_CLAIM_ATTEMPTS.
  const stuck: RedisLike = {
    async setClaim() { return false; },
    async setIfValue() { return false; },
    async get() { return null; },
    async delIfValue() { return false; },
  };
  const store = createRedisStore(stuck, { pollIntervalMs: 0 });
  await assert.rejects(() => store.run("k", async () => "x"), /after \d+ attempts/);
});

test("fromNodeRedis maps the four operations onto a node-redis-shaped client", async () => {
  // A node-redis-shaped stub. Its eval() recognises the two exported scripts and
  // applies their compare-then-write semantics, so the adapter's argument order
  // (expected, value, ttl) is checked here; the scripts themselves run against a
  // real Redis in the redis-real contract above.
  const data = new Map<string, string>();
  const evals: string[] = [];
  const client = {
    async set(key: string, value: string, opts: { NX?: boolean; PX?: number }) {
      if (opts.NX && data.has(key)) return null;
      data.set(key, value);
      return "OK";
    },
    async get(key: string) { return data.get(key) ?? null; },
    async eval(script: string, opts: { keys: string[]; arguments: string[] }) {
      const key = opts.keys[0]!;
      const expected = opts.arguments[0]!;
      const value = opts.arguments[1]!;
      if (data.get(key) !== expected) return 0;
      if (script === SET_IF_VALUE_LUA) { evals.push("set"); data.set(key, value); return 1; }
      if (script === DEL_IF_VALUE_LUA) { evals.push("del"); data.delete(key); return 1; }
      throw new Error("unexpected script");
    },
  };
  const store = createRedisStore(fromNodeRedis(client));
  const a = await store.run("evt", async () => "credited");
  const b = await store.run("evt", async () => "credited again");
  assert.deepEqual(a, { status: "processed", result: "credited" });
  assert.deepEqual(b, { status: "duplicate", result: "credited" });
  assert.deepEqual(evals, ["set"], "the result was written through the compare-and-set script");
});

// Ownership token (issue #10). Both tests force the failure the token exists for:
// the first holder's effect outlives its pendingTtl, so its claim expires and a
// second caller claims the key while the first is still running.

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a holder whose claim expired does not overwrite the new holder's result", async () => {
  const redis = createFakeRedis();
  // Two stores on one Redis: only the holder meant to lapse gets the 20ms claim.
  // The later callers' claims last 5s, so a slow CI runner can't make them lapse
  // too (that made the sibling test below flaky).
  const store = createRedisStore(redis, { pendingTtlSeconds: 0.02, pollIntervalMs: 1 });
  const steady = createRedisStore(redis, { pendingTtlSeconds: 5, pollIntervalMs: 1 });

  const slow = store.run("evt", async () => { await pause(60); return "late"; });
  await pause(35); // the slow holder's 20ms claim has lapsed
  const second = await steady.run("evt", async () => "on-time");
  assert.deepEqual(second, { status: "processed", result: "on-time" });

  const late = await slow;
  // The effect did run, and says so — and the caller can see its result was NOT
  // recorded, because another caller took the key over mid-effect.
  assert.deepEqual(late, { status: "processed", result: "late", lostClaim: true });

  // The record that stands is the new holder's, not the late writer's.
  const third = await steady.run("evt", async () => "never");
  assert.deepEqual(third, { status: "duplicate", result: "on-time" });
});

test("a holder whose claim expired with no one taking over is flagged, and the key is free again", async () => {
  const redis = createFakeRedis();
  const store = createRedisStore(redis, { pendingTtlSeconds: 0.02, pollIntervalMs: 1 });
  let runs = 0;

  const late = await store.run("evt", async () => { runs += 1; await pause(60); return "late"; });
  assert.deepEqual(late, { status: "processed", result: "late", lostClaim: true }, "nothing was recorded, and it says so");

  // Nothing was recorded, so the next delivery runs the effect again. That is the
  // case the flag exists to surface.
  const next = await store.run("evt", async () => { runs += 1; return "again"; });
  assert.deepEqual(next, { status: "processed", result: "again" });
  assert.equal(runs, 2);
});

test("a holder whose claim expired does not delete the new holder's claim when it fails", async () => {
  const redis = createFakeRedis();
  // Only the failing holder gets the 20ms claim. With one store, the second
  // holder's claim also lived 20ms and had about 5ms to spare before release(),
  // so a runner that fell that far behind failed the test (lostClaim: true on CI).
  const store = createRedisStore(redis, { pendingTtlSeconds: 0.02, pollIntervalMs: 1 });
  const steady = createRedisStore(redis, { pendingTtlSeconds: 5, pollIntervalMs: 1 });
  let runs = 0;

  const slowFail = store.run("evt", async () => { await pause(40); throw new Error("late failure"); });
  await pause(30); // first claim has lapsed

  // The second caller claims and is mid-effect when the first one fails.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const second = steady.run("evt", async () => { runs += 1; await gate; return "second"; });
  await assert.rejects(slowFail, /late failure/);

  // Without the token, the failed holder's DEL would have freed the key here and
  // this third caller would run the effect a second time.
  assert.equal(redis._size(), 1, "the second holder's claim survived the late failure");
  const third = steady.run("evt", async () => { runs += 1; return "third"; });
  await pause(5);
  release();

  assert.deepEqual(await second, { status: "processed", result: "second" });
  assert.deepEqual(await third, { status: "duplicate", result: "second" });
  assert.equal(runs, 1, "the effect ran once across the second and third callers");
});

test("bad TTLs are refused when the store is created, not after an effect ran", () => {
  const r = createFakeRedis();
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createRedisStore(r, { ttlSeconds: bad }), /ttlSeconds must be a positive number/);
    assert.throws(() => createRedisStore(r, { pendingTtlSeconds: bad }), /pendingTtlSeconds must be a positive number/);
  }
});

test("bad wait settings are refused when the store is created", () => {
  // Unchecked, maxWaitMs: NaN never times out (`elapsed > NaN` is always false),
  // a negative maxWaitMs gives up on the first look, and a NaN or negative
  // pollIntervalMs is silently treated as ~1 ms.
  const r = createFakeRedis();
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createRedisStore(r, { pollIntervalMs: bad }), new RegExp(`pollIntervalMs must be a finite, non-negative number of ms, got ${bad}$`));
  }
  for (const bad of [-1, Number.NaN]) {
    assert.throws(() => createRedisStore(r, { maxWaitMs: bad }), new RegExp(`maxWaitMs must be a non-negative number of ms, got ${bad}$`));
  }
  assert.doesNotThrow(() => createRedisStore(r, { maxWaitMs: 0, pollIntervalMs: 0 }));
  assert.doesNotThrow(() => createRedisStore(r, { maxWaitMs: Number.POSITIVE_INFINITY }), "Infinity still means: no wait limit");
});

test("fractional TTLs reach the adapter as whole milliseconds", async () => {
  const seen: number[] = [];
  const base = createFakeRedis();
  const spy: RedisLike = {
    ...base,
    async setClaim(k, v, ms) { seen.push(ms); return base.setClaim(k, v, ms); },
    async setIfValue(k, e, v, ms) { seen.push(ms); return base.setIfValue(k, e, v, ms); },
  };
  await createRedisStore(spy, { ttlSeconds: 1.0001, pendingTtlSeconds: 0.0005 }).run("k", async () => "x");
  assert.deepEqual(seen, [1, 1001]);
});

// onRetry (issue #7): a waiter whose holder failed reports the retry.

test("onRetry reports a waiter retrying after the holder's effect threw", async () => {
  const retries: Array<{ key: string; attempt: number }> = [];
  const store = createRedisStore(createFakeRedis(), { pollIntervalMs: 1, onRetry: (i) => retries.push(i) });

  const holder = store.run("evt", async () => { await pause(20); throw new Error("holder failed"); });
  await pause(5); // the holder has the claim; the waiter starts polling
  const waiter = store.run("evt", async () => "second try");
  await assert.rejects(holder, /holder failed/);

  assert.deepEqual(await waiter, { status: "processed", result: "second try" });
  assert.deepEqual(retries, [{ key: "evt", attempt: 1 }], "one retry, reported with the caller's key (no prefix)");
});

test("an onRetry hook that throws does not break the store", async () => {
  const store = createRedisStore(createFakeRedis(), { pollIntervalMs: 1, onRetry: () => { throw new Error("metrics down"); } });
  const holder = store.run("evt", async () => { await pause(10); throw new Error("holder failed"); });
  await pause(3);
  const waiter = store.run("evt", async () => "ok");
  await assert.rejects(holder, /holder failed/);
  assert.deepEqual(await waiter, { status: "processed", result: "ok" });
});

// fromIoRedis (issue #3): an ioredis-shaped stub that checks the positional SET
// options and the (script, numKeys, ...keys, ...args) eval order, and applies the
// two scripts' compare-then-write semantics. The full contract runs on top of it.
function ioredisStub() {
  const data = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => { const e = data.get(k); if (!e) return null; if (e.exp <= Date.now()) { data.delete(k); return null; } return e.v; };
  return {
    async set(key: string, value: string, px: "PX", ms: number, nx?: "NX") {
      assert.equal(px, "PX");
      assert.ok(Number.isInteger(ms) && ms > 0, `PX must be a positive integer, got ${ms}`);
      if (nx === "NX" && live(key) !== null) return null;
      data.set(key, { v: value, exp: Date.now() + ms });
      return "OK";
    },
    async get(key: string) { return live(key); },
    async mget(keys: string[]) { return keys.map(live); },
    async eval(script: string, numKeys: number, ...rest: string[]) {
      assert.equal(numKeys, 1);
      const [key, expected, value, ms] = rest as [string, string, string?, string?];
      if (live(key) !== expected) return 0;
      if (script === SET_IF_VALUE_LUA) { data.set(key, { v: value!, exp: Date.now() + Number(ms) }); return 1; }
      if (script === DEL_IF_VALUE_LUA) { data.delete(key); return 1; }
      throw new Error("unexpected script");
    },
  };
}

runContract({
  label: "redis-ioredis-adapter",
  makeStore: () => createRedisStore(fromIoRedis(ioredisStub()), { pollIntervalMs: 2 }),
  makeKey: (name) => name,
});

// completedAmong: MGET per chunk, prefixed keys, and the same reading as hasCompleted.

test("completedAmong sends one prefixed MGET per 1000 keys and reads only done records", async () => {
  const inner = createFakeRedis();
  const mgets: string[][] = [];
  let gets = 0;
  const spy: RedisLike = {
    ...inner,
    async get(k) { gets += 1; return inner.get(k); },
    async mget(keys) { mgets.push(keys); return inner.mget!(keys); },
  };
  const store = createRedisStore(spy, { keyPrefix: "p:" });
  await store.run("k_1", async () => 1);
  const getsBefore = gets;
  const keys = Array.from({ length: 2500 }, (_, i) => `k_${i}`);
  const done = await store.completedAmong!([...keys, "k_1"]);
  assert.deepEqual([...done], ["k_1"]);
  assert.deepEqual(mgets.map((m) => m.length), [1000, 1000, 500], "duplicates dropped, chunked at 1000");
  assert.equal(mgets[0]![1], "p:k_1");
  assert.equal(gets, getsBefore, "completedAmong did not GET per key");
});

test("completedAmong falls back to GET per key when the client has no mget, and treats foreign values like hasCompleted", async () => {
  const inner = createFakeRedis();
  const { mget: _unused, ...noMget } = inner;
  const store = createRedisStore(noMget as RedisLike);
  await store.run("evt_1", async () => 1);
  assert.deepEqual([...(await store.completedAmong!(["evt_1", "evt_2"]))], ["evt_1"]);
  // A value that is not this store's JSON throws in both paths, never reads as done.
  await inner.setClaim("eow:evt_x", "not json", 1000);
  await assert.rejects(() => store.hasCompleted!("evt_x"));
  await assert.rejects(() => store.completedAmong!(["evt_x"]));
  // Valid JSON of another shape is simply not done.
  await inner.setClaim("eow:evt_y", JSON.stringify({ s: "other" }), 1000);
  assert.equal(await store.hasCompleted!("evt_y"), false);
  assert.equal((await store.completedAmong!(["evt_y"])).size, 0);
});

test("completedAmong on Redis Cluster: a CROSSSLOT MGET falls back to GET per key, once; other MGET errors still throw", async () => {
  const inner = createFakeRedis();
  let mgetCalls = 0;
  const cluster: RedisLike = {
    ...inner,
    async mget() { mgetCalls += 1; throw new Error("CROSSSLOT Keys in request don't hash to the same slot"); },
  };
  const store = createRedisStore(cluster);
  await store.run("evt_1", async () => 1);
  await store.run("evt_1500", async () => 1);
  const keys = Array.from({ length: 2000 }, (_, i) => `evt_${i}`);
  assert.deepEqual([...(await store.completedAmong!(keys))].sort(), ["evt_1", "evt_1500"]);
  assert.deepEqual([...(await store.completedAmong!(["evt_1", "evt_2"]))], ["evt_1"]);
  assert.equal(mgetCalls, 1, "after the first CROSSSLOT the store stops trying MGET");

  const broken: RedisLike = { ...inner, async mget() { throw new Error("ECONNRESET"); } };
  await assert.rejects(() => createRedisStore(broken).completedAmong!(["evt_1"]), /ECONNRESET/);
});

test("a foreign value under the prefix: non-JSON throws naming the key; JSON null or a number reads as not done", async () => {
  const inner = createFakeRedis();
  const store = createRedisStore(inner, { keyPrefix: "p:" });
  await inner.setClaim("p:evt_bad", "not json", 1000);
  await assert.rejects(() => store.hasCompleted!("evt_bad"), /"p:evt_bad".*did not write.*keyPrefix/);
  await assert.rejects(() => store.completedAmong!(["evt_bad"]), /"p:evt_bad"/);
  await inner.setClaim("p:evt_null", "null", 1000);
  await inner.setClaim("p:evt_num", "5", 1000);
  assert.equal(await store.hasCompleted!("evt_null"), false);
  assert.equal(await store.hasCompleted!("evt_num"), false);
  assert.equal((await store.completedAmong!(["evt_null", "evt_num"])).size, 0);
});
