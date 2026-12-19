import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createPostgresStore, pruneExpiredKeys, type Pool } from "../src/postgres-store.ts";
import { runContract } from "./contract.ts";
import { loadSchema } from "./pg-schema.ts";

// These tests run against a real Postgres only when DATABASE_URL is set (CI sets it
// via a service container); otherwise they skip, so a plain `npm test` needs no
// services. They connect through `pg` when it is available.
const url = process.env.DATABASE_URL;

async function loadPool(): Promise<Pool | null> {
  if (!url) return null;
  // Only a missing `pg` module means "can't run here". Any other failure (the
  // schema load, the connection) must surface with its real message, not be
  // swallowed into a vague "pg could not be loaded".
  let pg: { default: { Pool: new (cfg: { connectionString: string }) => unknown } };
  try {
    // Indirect specifier so the type-checker doesn't hard-resolve `pg`.
    const specifier = "pg";
    pg = (await import(specifier)) as typeof pg;
  } catch {
    return null;
  }
  const pool = new pg.default.Pool({ connectionString: url }) as unknown as Pool;
  // Ensure the table exists, so the CI run is self-contained (no psql step).
  const client = await pool.connect();
  try {
    await loadSchema(client, [new URL("../schema.sql", import.meta.url)]);
  } finally {
    client.release();
  }
  return pool;
}

// The Postgres store is held to the exact same behavioural contract as the memory
// store — when DATABASE_URL is set. The table is durable across runs, so keys are
// salted with a per-run id to avoid colliding with a previous suite.
if (url) {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let shared: Pool | null = null;
  runContract({
    label: "postgres",
    makeStore: async () => {
      if (!shared) shared = await loadPool();
      if (!shared) throw new Error("DATABASE_URL set but pg could not be loaded");
      return createPostgresStore(shared);
    },
    makeKey: (name) => `evt_pg_${runId}_${name}`,
  });
  // Postgres hands a rolled-back claim straight to the waiter: the waiter's
  // INSERT ... ON CONFLICT DO NOTHING blocks on the holder's uncommitted row and,
  // when the holder rolls back, inserts and claims. No retry pass happens, so
  // onRetry stays silent. (CI showed this; the first version of this test assumed
  // a retry and failed. See the issue on the now-unreachable retry path.)
  test("[postgres] a rolled-back claim passes straight to the blocked waiter, with no retry", async () => {
    const pool = await loadPool();
    if (!pool) throw new Error("DATABASE_URL set but pg could not be loaded");
    const retries: Array<{ key: string; attempt: number }> = [];
    const store = createPostgresStore(pool, { onRetry: (i) => retries.push(i) });
    const key = `evt_pg_${runId}_onretry`;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const holder = store.run(key, async () => { await pause(150); throw new Error("holder failed"); });
    await pause(40); // holder has inserted its pending row; the waiter's INSERT blocks on it
    const waiter = store.run(key, async () => "second try");
    await assert.rejects(holder, /holder failed/);

    assert.deepEqual(await waiter, { status: "processed", result: "second try" });
    assert.deepEqual(retries, [], "no retry pass: the blocked INSERT took over the claim");
    await (pool as unknown as { end(): Promise<void> }).end();
  });

  test("[postgres] lockTimeoutMs: a slow holder can't starve the pool for other keys (#11)", async () => {
    const specifier = "pg";
    const pg = (await import(specifier)) as { default: { Pool: new (c: object) => unknown } };
    // A deliberately tiny pool: the starvation case from the issue.
    const pool = new pg.default.Pool({ connectionString: url, max: 2 }) as unknown as Pool & { end(): Promise<void> };
    const store = createPostgresStore(pool, { lockTimeoutMs: 200 });
    const hot = `evt_pg_${runId}_hot`;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holder = store.run(hot, async () => { await gate; return "slow"; }); // connection 1, held
    await pause(50);
    const t0 = Date.now();
    // The waiter takes connection 2 and blocks on the holder's row. It must give
    // up after ~200 ms and hand its connection back...
    await assert.rejects(() => store.run(hot, async () => "never"), /timed out after 200ms waiting for key/);
    // ...so an unrelated key gets that connection promptly instead of queueing
    // behind a wait with no end.
    const other = await store.run(`evt_pg_${runId}_other`, async () => "ok");
    assert.deepEqual(other, { status: "processed", result: "ok" });
    assert.ok(Date.now() - t0 < 2000, `unrelated key waited ${Date.now() - t0} ms`);

    release();
    assert.deepEqual(await holder, { status: "processed", result: "slow" });
    await pool.end();
  });

  // A pool can default to a stricter isolation level than READ COMMITTED (a server
  // or role default, or `options: "-c default_transaction_isolation=..."`). There
  // a waiter's blocked INSERT does not come back with zero rows when the holder
  // commits: Postgres raises 40001, because the row it conflicted with is not in
  // the waiter's snapshot. The store has to turn that into a fresh look, not hand
  // a serialization error to a caller whose event was in fact handled.
  for (const level of ["repeatable read", "serializable"]) {
    test(`[postgres] at ${level}, concurrent deliveries still get one processed and the rest duplicate`, async () => {
      const specifier = "pg";
      const pg = (await import(specifier)) as { default: { Pool: new (c: object) => unknown } };
      const pool = new pg.default.Pool({
        connectionString: url,
        options: `-c default_transaction_isolation=${level.replace(" ", "\\ ")}`,
      }) as unknown as Pool & { end(): Promise<void> };
      const probe = await pool.connect();
      const shown = await probe.query("SHOW transaction_isolation");
      probe.release();
      assert.equal((shown.rows[0] as { transaction_isolation: string }).transaction_isolation, level, "the pool really runs at this level");

      const retries: Array<{ key: string; attempt: number }> = [];
      const store = createPostgresStore(pool, { onRetry: (i) => retries.push(i) });
      const key = `evt_pg_${runId}_iso_${level.replace(" ", "_")}`;
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
      let runs = 0;
      const outcomes = await Promise.all(
        Array.from({ length: 5 }, () => store.run(key, async () => { runs += 1; await pause(150); return "credited"; })),
      );

      assert.equal(runs, 1, "the effect ran once");
      assert.equal(outcomes.filter((o) => o.status === "processed").length, 1);
      assert.equal(outcomes.filter((o) => o.status === "duplicate").length, 4);
      for (const o of outcomes) assert.equal(o.result, "credited");
      // A waiter that started before the holder committed takes one extra pass,
      // and the hook is told which key and which attempt. How many of the four
      // that is depends on timing, so the count is a range; what each call says
      // is exact. The effect holds its claim for 150 ms so that at least one
      // waiter has started by then, even on a slow machine.
      assert.ok(retries.length >= 1 && retries.length <= 4, `onRetry fired ${retries.length} times`);
      for (const r of retries) assert.deepEqual(r, { key, attempt: 1 });
      await pool.end();
    });
  }

  test("[postgres] a serialization failure raised by the effect itself is not retried by the store", async () => {
    // Only a 40001 on the claim, before the effect has started, is the store's to
    // absorb. One from the caller's own statements means their transaction lost a
    // conflict: it rolls back and the error goes to the caller, like any other.
    const pool = await loadPool();
    if (!pool) throw new Error("DATABASE_URL set but pg could not be loaded");
    const store = createPostgresStore(pool);
    const key = `evt_pg_${runId}_effect_40001`;
    let runs = 0;
    const failing = async () => {
      runs += 1;
      throw Object.assign(new Error("could not serialize access (from the effect)"), { code: "40001" });
    };
    await assert.rejects(() => store.run(key, failing), /from the effect/);
    assert.equal(runs, 1, "the store did not run the effect again on its own");
    assert.deepEqual(await store.run(key, async () => "ok"), { status: "processed", result: "ok" });
    await (pool as unknown as { end(): Promise<void> }).end();
  });

  test("[postgres] a lock timeout the effect sets and hits itself is not reported as a wait for the key", async () => {
    // DESIGN.md limitation 6 tells users to SET LOCAL lock_timeout inside the effect.
    // When that fires on the effect's own statement the caller must see Postgres's
    // error, not a message about another caller holding the key.
    const pool = await loadPool();
    if (!pool) throw new Error("DATABASE_URL set but pg could not be loaded");
    const store = createPostgresStore(pool, { lockTimeoutMs: 5000 });
    const table = `eow_effect_locktimeout_${runId}`;
    const key = `evt_pg_${runId}_effect_55p03`;
    const setup = await pool.connect();
    const blocker = await pool.connect();
    try {
      await setup.query(`CREATE TABLE ${table} (id int PRIMARY KEY, balance int)`);
      await setup.query(`INSERT INTO ${table} VALUES (1, 0)`);
      // Another connection holds the row lock the effect's UPDATE needs.
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM ${table} WHERE id = 1 FOR UPDATE`);
      const started = Date.now();
      await assert.rejects(
        () => store.run(key, async (tx) => {
          await tx.query("SET LOCAL lock_timeout = '150ms'");
          await tx.query(`UPDATE ${table} SET balance = balance + 1 WHERE id = 1`);
        }),
        (e: Error & { code?: string }) => {
          assert.equal(e.code, "55P03", "Postgres's own lock-timeout error, not a rewrapped one");
          assert.doesNotMatch(e.message, /waiting for key/);
          return true;
        },
      );
      assert.ok(Date.now() - started < 4000, "it was the effect's 150ms timeout, not the claim's 5000ms");
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
      try {
        await setup.query(`DROP TABLE IF EXISTS ${table}`);
      } finally {
        setup.release(); // the connection goes back even if the DROP fails
      }
    }
    // The transaction rolled back, so the key is free and the effect can run again.
    assert.deepEqual(await store.run(key, async () => "ok"), { status: "processed", result: "ok" });
    await (pool as unknown as { end(): Promise<void> }).end();
  });

  test("[postgres] hasCompleted is false again once the done row is pruned", async () => {
    const pool = await loadPool();
    if (!pool) throw new Error("DATABASE_URL set but pg could not be loaded");
    const store = createPostgresStore(pool);
    const key = `evt_pg_${runId}_has_pruned`;
    await store.run(key, async () => "ok");
    assert.equal(await store.hasCompleted!(key), true);
    // Delete only this key: pruneExpiredKeys on the shared table could take other tests' rows.
    const c = await pool.connect();
    try { await c.query("DELETE FROM idempotency_keys WHERE key = $1", [key]); } finally { c.release(); }
    assert.equal(await store.hasCompleted!(key), false, "a pruned key looks never-completed (the documented caveat)");
    await (pool as unknown as { end(): Promise<void> }).end();
  });

  // Close the SHARED pool the contract used, or its open handles keep the process
  // alive and the run hangs. A hook, not a test: it must also run when a name
  // filter (`--test-name-pattern`) selects only some tests.
  after(async () => {
    const closable = shared as unknown as { end?: () => Promise<void> } | null;
    if (closable?.end) await closable.end();
  });
} else {
  test("postgres contract (skipped: set DATABASE_URL to run)", { skip: true }, () => {});
}

// A unit test that needs no database: the table-name guard.
test("createPostgresStore rejects an unsafe table name", () => {
  const fakePool = { async connect() { throw new Error("unused"); } } as unknown as Pool;
  assert.throws(
    () => createPostgresStore(fakePool, { table: "oops; drop table users" }),
    /invalid table name/,
  );
});

// The cap on claim passes, with a fake pool (no database): a claim that fails with
// 40001 every time must stop, release every connection, and say why.
test("a claim that keeps failing with 40001 stops at the cap and names the cause", async () => {
  let connects = 0;
  let releases = 0;
  let effectRuns = 0;
  const serialization = Object.assign(new Error("could not serialize access due to concurrent update"), { code: "40001" });
  const fakePool = {
    async connect() {
      connects += 1;
      return {
        async query(sql: string) {
          if (/INSERT INTO/.test(sql)) throw serialization;
          return { rows: [] };
        },
        release() { releases += 1; },
      };
    },
  } as unknown as Pool;

  const store = createPostgresStore(fakePool);
  await assert.rejects(
    () => store.run("evt_always_40001", async () => { effectRuns += 1; }),
    (err: Error) => {
      assert.match(err.message, /could not claim key "evt_always_40001" after 50 attempts/);
      assert.match(err.message, /still failing with a serialization error \(40001\)/);
      assert.equal(err.cause, serialization);
      return true;
    },
  );
  assert.equal(effectRuns, 0, "the effect never ran");
  assert.equal(connects, 50);
  assert.equal(releases, 50, "every connection went back");
});

// pruneExpiredKeys, verified against a fake pool (no database): the DELETE is
// windowed with a bound parameter, and the deleted count is returned.
test("pruneExpiredKeys issues a windowed DELETE and returns the row count", async () => {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const fakeClient = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      return { rows: [], rowCount: 3 };
    },
    release() {},
  };
  const fakePool = { async connect() { return fakeClient; } } as unknown as Pool;

  const deleted = await pruneExpiredKeys(fakePool, { olderThanSeconds: 7 * 86_400 });

  assert.equal(deleted, 3);
  assert.match(calls[0]!.sql, /DELETE FROM idempotency_keys/);
  assert.match(calls[0]!.sql, /make_interval\(secs => \$1\)/);
  assert.deepEqual(calls[0]!.params, [604_800]);
});

test("a claim that never resolves gives up with a bounded error, not an infinite loop", async () => {
  // The INSERT always loses the claim (0 rows) and the SELECT always finds no
  // committed row (holder rolled back), so every pass retries. The loop is bounded.
  let connects = 0;
  let releases = 0;
  const fakeClient = {
    async query(sql: string) {
      void sql;
      return { rows: [] as Array<Record<string, unknown>> }; // BEGIN/INSERT/SELECT/COMMIT all empty
    },
    release() { releases += 1; },
  };
  const fakePool = { async connect() { connects += 1; return fakeClient; } } as unknown as Pool;
  await assert.rejects(
    () => createPostgresStore(fakePool).run("k", async () => "x"),
    /could not claim key "k" after 50 attempts; its row keeps disappearing between claim and read/,
  );
  assert.equal(connects, 50, "exactly the cap, not one fewer");
  assert.equal(releases, 50, "every pass gave its connection back");
});

// hasCompleted, verified against a fake pool (no database): a parameterised read of
// 'done' rows only, on the configured table, and the connection always goes back.
test("hasCompleted reads only 'done' rows by bound key, from the configured table", async () => {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let released = 0;
  let rows: Array<Record<string, unknown>> = [{ "?column?": 1 }];
  const fakePool = {
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) { calls.push({ sql, params }); return { rows }; },
        release() { released += 1; },
      };
    },
  } as unknown as Pool;
  const store = createPostgresStore(fakePool, { table: "my_keys" });

  assert.equal(await store.hasCompleted!("evt_1"), true);
  assert.match(calls[0]!.sql, /FROM my_keys WHERE key = \$1 AND status = 'done'/);
  assert.deepEqual(calls[0]!.params, ["evt_1"]);
  rows = [];
  assert.equal(await store.hasCompleted!("evt_2"), false);
  assert.equal(released, 2);
});

test("hasCompleted releases its connection when the query fails", async () => {
  let released = 0;
  const fakePool = {
    async connect() {
      return { async query() { throw new Error("connection lost"); }, release() { released += 1; } };
    },
  } as unknown as Pool;
  await assert.rejects(() => createPostgresStore(fakePool).hasCompleted!("evt_1"), /connection lost/);
  assert.equal(released, 1);
});

test("completedAmong queries done rows by one bound array per 1000 keys, on the configured table", async () => {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let released = 0;
  const fakePool = {
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) {
          calls.push({ sql, params });
          return { rows: (params![0] as string[]).filter((k) => k.endsWith("7")).map((key) => ({ key })) };
        },
        release() { released += 1; },
      };
    },
  } as unknown as Pool;
  const store = createPostgresStore(fakePool, { table: "my_keys" });
  const keys = Array.from({ length: 2100 }, (_, i) => `k${i}`);
  const done = await store.completedAmong!([...keys, "k7"]);
  assert.equal(calls.length, 3, "2100 distinct keys = 3 queries");
  assert.match(calls[0]!.sql, /FROM my_keys WHERE key = ANY\(\$1::text\[\]\) AND status = 'done'/);
  assert.deepEqual(calls.map((c) => (c.params![0] as string[]).length), [1000, 1000, 100]);
  assert.equal(done.size, keys.filter((k) => k.endsWith("7")).length);
  assert.equal(released, 1, "one connection for the whole call, given back");
  assert.equal((await store.completedAmong!([])).size, 0);
  assert.equal(calls.length, 3, "an empty list sends no query");
});

test("completedAmong releases its connection when a query fails", async () => {
  let released = 0;
  const fakePool = {
    async connect() {
      return { async query() { throw new Error("connection lost"); }, release() { released += 1; } };
    },
  } as unknown as Pool;
  await assert.rejects(() => createPostgresStore(fakePool).completedAmong!(["a"]), /connection lost/);
  assert.equal(released, 1);
});

test("pruneExpiredKeys rejects a bad table name and a negative window", async () => {
  const fakePool = { async connect() { throw new Error("unused"); } } as unknown as Pool;
  await assert.rejects(() => pruneExpiredKeys(fakePool, { olderThanSeconds: 1, table: "t; drop" }), /invalid table name/);
  await assert.rejects(() => pruneExpiredKeys(fakePool, { olderThanSeconds: -1 }), /non-negative/);
});

test("pruneExpiredKeys accepts a window of 0 and releases its connection even when the DELETE fails", async () => {
  let releases = 0;
  let fail = false;
  const fakeClient = {
    async query() {
      if (fail) throw new Error("connection lost");
      return { rows: [], rowCount: 0 };
    },
    release() { releases += 1; },
  };
  const fakePool = { async connect() { return fakeClient; } } as unknown as Pool;

  // 0 means "every finished key": allowed, unlike a negative window.
  assert.equal(await pruneExpiredKeys(fakePool, { olderThanSeconds: 0 }), 0);
  assert.equal(releases, 1);

  fail = true;
  await assert.rejects(() => pruneExpiredKeys(fakePool, { olderThanSeconds: 60 }), /connection lost/);
  assert.equal(releases, 2, "the connection went back to the pool after the failure");
});


// lockTimeoutMs, checked against a fake pool (no database).
function recordingPool(onQuery: (sql: string) => { rows: Array<Record<string, unknown>> } | Error) {
  const sqls: string[] = [];
  const params: unknown[][] = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      sqls.push(sql.replace(/\s+/g, " ").trim());
      params.push(values);
      const r = onQuery(sql);
      if (r instanceof Error) throw r;
      return r;
    },
    release() {},
  };
  return { sqls, params, pool: { async connect() { return client; } } as unknown as Pool };
}

test("lockTimeoutMs is set for the claim and reset before the effect runs", async () => {
  const { sqls, params, pool } = recordingPool((sql) => (/INSERT/.test(sql) ? { rows: [{ key: "k" }] } : { rows: [] }));
  let seenBeforeEffect = 0;
  await createPostgresStore(pool, { lockTimeoutMs: 1234 }).run("k", async () => { seenBeforeEffect = sqls.length; return 1; });
  assert.deepEqual(sqls.slice(0, seenBeforeEffect), [
    "BEGIN",
    // set_config(..., true) is SET LOCAL with the value bound, not spliced into the SQL.
    "SELECT set_config('lock_timeout', $1, true)",
    "INSERT INTO idempotency_keys (key, status) VALUES ($1, 'pending') ON CONFLICT (key) DO NOTHING RETURNING key",
    "SET LOCAL lock_timeout TO DEFAULT",
  ]);
  assert.deepEqual(params[1], ["1234"], "the timeout travels as a bound parameter, in ms");
});

test("a lock timeout (55P03) becomes a clear error and the transaction is rolled back", async () => {
  const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  const { sqls, pool } = recordingPool((sql) => (/INSERT/.test(sql) ? timeout : { rows: [] }));
  await assert.rejects(
    () => createPostgresStore(pool, { lockTimeoutMs: 50 }).run("k", async () => 1),
    (e: Error) => /timed out after 50ms waiting for key "k"/.test(e.message) && (e as Error & { cause?: unknown }).cause === timeout,
  );
  assert.equal(sqls.at(-1), "ROLLBACK");
});

test("a lock timeout (55P03) raised by the effect itself reaches the caller unchanged", async () => {
  // Only a 55P03 on the claim, before the effect has started, means "another caller
  // holds this key". One from the effect's own statements waited on something else,
  // for a different time, so the store's message would be false for it.
  const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  const { sqls, pool } = recordingPool((sql) => (/INSERT/.test(sql) ? { rows: [{ key: "k" }] } : { rows: [] }));
  await assert.rejects(
    () => createPostgresStore(pool, { lockTimeoutMs: 50 }).run("k", async () => { throw timeout; }),
    (e: unknown) => e === timeout,
  );
  assert.equal(sqls.at(-1), "ROLLBACK");
});

test("lockTimeoutMs must be a non-negative integer", () => {
  const fakePool = { async connect() { throw new Error("unused"); } } as unknown as Pool;
  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(() => createPostgresStore(fakePool, { lockTimeoutMs: bad }), /lockTimeoutMs must be a non-negative integer/);
  }
  assert.doesNotThrow(() => createPostgresStore(fakePool, { lockTimeoutMs: 0 }));
});

test("the retry pass (a done row vanished before the read) reports onRetry and then claims (#24)", async () => {
  let inserts = 0;
  const retries: unknown[] = [];
  const { pool } = recordingPool((sql) => {
    if (/INSERT/.test(sql)) return { rows: inserts++ === 0 ? [] : [{ key: "k" }] }; // lost the first claim...
    return { rows: [] }; // ...and the row was gone by the SELECT (pruned)
  });
  const out = await createPostgresStore(pool, { onRetry: (i) => retries.push(i) }).run("k", async () => "ran");
  assert.deepEqual(out, { status: "processed", result: "ran" });
  assert.deepEqual(retries, [{ key: "k", attempt: 1 }]);
});
