import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import type { IdempotencyStore, Outcome } from "../src/index.ts";

// The behavioural contract every IdempotencyStore must satisfy, written once and
// run against every implementation. This is what `types.ts` means by "any store
// that honours the contract is a valid implementation" — it is not a figure of
// speech, it is this file, and the in-memory, Postgres and Redis stores all run it.
//
// `makeStore` returns a store to test. `makeKey` returns a key that is unique
// across test runs — the in-memory store starts empty every time, but the
// Postgres store shares one durable table, so its keys must not collide with a
// previous run of the suite.

export type ContractHarness = {
  label: string;
  makeStore: () => IdempotencyStore<unknown> | Promise<IdempotencyStore<unknown>>;
  makeKey: (name: string) => string;
  /**
   * How many generated schedules the property test runs. Default 100, which is
   * what every harness in this repo uses, the real-server ones included.
   */
  propertyRuns?: number;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function runContract({ label, makeStore, makeKey, propertyRuns = 100 }: ContractHarness): void {
  test(`[${label}] runs the effect once and reports it as processed`, async () => {
    const store = await makeStore();
    let runs = 0;
    const out = await store.run(makeKey("processed"), async () => {
      runs += 1;
      return "credited";
    });
    assert.equal(runs, 1);
    assert.deepEqual(out, { status: "processed", result: "credited" });
  });

  test(`[${label}] a repeat delivery does not run the effect again`, async () => {
    const store = await makeStore();
    const key = makeKey("repeat");
    let runs = 0;
    const effect = async () => {
      runs += 1;
      return runs;
    };

    const first = await store.run(key, effect);
    const second = await store.run(key, effect);
    const third = await store.run(key, effect);

    assert.equal(runs, 1, "effect ran exactly once across three deliveries");
    assert.deepEqual(first, { status: "processed", result: 1 });
    assert.deepEqual(second, { status: "duplicate", result: 1 });
    assert.deepEqual(third, { status: "duplicate", result: 1 });
  });

  test(`[${label}] the double-credit race: concurrent deliveries credit once`, async () => {
    // The bug the library exists to stop. Several copies of one webhook arrive at
    // the same instant; without serialisation each would credit the account.
    const store = await makeStore();
    const key = makeKey("race");
    let balance = 0;
    const credit = async () => {
      // Read-modify-write with an await in the middle — the exact shape that
      // races. Exactly one of these may run.
      const current = balance;
      await wait(5);
      balance = current + 100;
      return balance;
    };

    const results = await Promise.all(
      Array.from({ length: 5 }, () => store.run(key, credit)),
    );

    assert.equal(balance, 100, "credited once despite five concurrent deliveries");
    const processed = results.filter((r) => r.status === "processed");
    assert.equal(processed.length, 1, "exactly one call processed the event");
    assert.equal(results.filter((r) => r.status === "duplicate").length, 4);
    for (const r of results) {
      assert.equal(r.result, 100, "every caller sees the one true balance");
    }
  });

  test(`[${label}] a duplicate gets the stored JSON copy of the first result, in every store`, async () => {
    // Postgres and Redis store the result as JSON, so a duplicate gets it back the
    // way JSON gives it: a Date as its ISO string, undefined as null. The memory
    // store must hand back the same shape, or code tested against it behaves
    // differently in production.
    const store = await makeStore();
    const key = makeKey("json-copy");
    const first = await store.run(key, async () => ({ at: new Date(0), n: 1 }));
    assert.ok(first.result instanceof Object && (first.result as { at: unknown }).at instanceof Date,
      "the run that executed the effect gets its own return value back, untouched");
    const again = await store.run(key, async () => ({ at: new Date(1), n: 2 }));
    assert.deepEqual(again, { status: "duplicate", result: { at: "1970-01-01T00:00:00.000Z", n: 1 } });

    const key2 = makeKey("json-undefined");
    await store.run(key2, async () => undefined);
    const again2 = await store.run(key2, async () => "never");
    assert.deepEqual(again2, { status: "duplicate", result: null });

    // A function is not JSON; JSON.stringify drops it. Every store reports null
    // for it, and later duplicates keep working.
    const key3 = makeKey("json-function");
    await store.run(key3, async () => () => 1);
    assert.deepEqual(await store.run(key3, async () => "never"), { status: "duplicate", result: null });
    assert.deepEqual(await store.run(key3, async () => "never"), { status: "duplicate", result: null });
  });

  test(`[${label}] different keys are independent`, async () => {
    const store = await makeStore();
    const a = await store.run(makeKey("ind_a"), async () => "a");
    const b = await store.run(makeKey("ind_b"), async () => "b");
    assert.deepEqual(a, { status: "processed", result: "a" });
    assert.deepEqual(b, { status: "processed", result: "b" });
  });

  test(`[${label}] hasCompleted is true only once the effect has finished`, async () => {
    const store = await makeStore();
    assert.equal(typeof store.hasCompleted, "function", "every store in this repo implements hasCompleted");
    const has = (k: string) => store.hasCompleted!(k);

    const unseen = makeKey("has_unseen");
    assert.equal(await has(unseen), false, "a key never run is not completed");

    // In flight: claimed, effect not finished. Not completed, and asking does not
    // disturb the run (it neither claims the key nor waits on it).
    const inflight = makeKey("has_inflight");
    let finish!: () => void;
    const gate = new Promise<void>((r) => { finish = r; });
    const running = store.run(inflight, async () => { await gate; return "done"; });
    await wait(40);
    assert.equal(await has(inflight), false, "a pending claim is not completed");
    finish();
    assert.deepEqual(await running, { status: "processed", result: "done" });
    assert.equal(await has(inflight), true, "completed once the effect has returned");

    // A duplicate delivery leaves it completed.
    await store.run(inflight, async () => "again");
    assert.equal(await has(inflight), true);

    // A failed effect records nothing, so it is not completed, until a retry succeeds.
    const failing = makeKey("has_failing");
    await assert.rejects(store.run(failing, async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await has(failing), false, "a failed effect is not completed");
    await store.run(failing, async () => "ok");
    assert.equal(await has(failing), true);

    // A result of null/undefined is still a completed run.
    const nothing = makeKey("has_nothing");
    await store.run(nothing, async () => undefined);
    assert.equal(await has(nothing), true);
  });

  test(`[${label}] completedAmong agrees with hasCompleted for done, pending, failed and unseen keys`, async () => {
    const store = await makeStore();
    assert.equal(typeof store.completedAmong, "function", "every store in this repo implements completedAmong");

    const done = makeKey("among_done");
    const pending = makeKey("among_pending");
    const failed = makeKey("among_failed");
    const unseen = makeKey("among_unseen");
    await store.run(done, async () => "ok");
    await assert.rejects(store.run(failed, async () => { throw new Error("boom"); }), /boom/);
    let finish!: () => void;
    const gate = new Promise<void>((r) => { finish = r; });
    const running = store.run(pending, async () => { await gate; return "late"; });
    await wait(40);

    const keys = [unseen, done, pending, failed, done];
    const among = await store.completedAmong!(keys);
    assert.deepEqual([...among], [done], "only the completed key, once");
    for (const k of keys) assert.equal(among.has(k), await store.hasCompleted!(k), `agrees with hasCompleted for ${k}`);

    finish();
    await running;
    assert.deepEqual([...(await store.completedAmong!([pending, failed]))], [pending], "pending counts once it finishes");
    assert.deepEqual([...(await store.completedAmong!([]))], [], "an empty list gives an empty set");
  });

  test(`[${label}] completedAmong handles more keys than one chunk`, async () => {
    const store = await makeStore();
    const doneKeys: string[] = [];
    const all: string[] = [];
    for (let i = 0; i < 2300; i++) {
      const k = makeKey(`among_many_${i}`);
      all.push(k);
      if (i % 3 === 0) doneKeys.push(k);
    }
    // 767 completed records among 2300 keys (more than two 1000-key chunks).
    for (let i = 0; i < doneKeys.length; i += 50) {
      await Promise.all(doneKeys.slice(i, i + 50).map((k) => store.run(k, async () => k)));
    }
    const among = await store.completedAmong!(all);
    assert.equal(among.size, doneKeys.length);
    assert.deepEqual(all.filter((k) => among.has(k)), doneKeys);
  });

  test(`[${label}] a failed effect stores nothing and can be retried`, async () => {
    const store = await makeStore();
    const key = makeKey("retry");
    let attempts = 0;
    const flaky = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("provider timeout");
      return "ok";
    };

    await assert.rejects(() => store.run(key, flaky), /provider timeout/);
    const retry = await store.run(key, flaky);

    assert.equal(attempts, 2);
    assert.deepEqual(retry, { status: "processed", result: "ok" });
  });

  test(`[${label}] when the first of several concurrent effects fails, the effect reruns exactly once`, async () => {
    const store = await makeStore();
    const key = makeKey("fail_race");
    let started = 0;
    let succeeded = 0;
    const effect = async () => {
      const mine = ++started;
      await wait(5);
      if (mine === 1) throw new Error("first attempt fails");
      succeeded += 1;
      return "recovered";
    };

    // Four concurrent deliveries; the first attempt throws. Exactly ONE of the
    // waiters may rerun the effect — not each of them. Three-plus waiters is what
    // exposes a post-failure re-check that is a single look instead of a loop.
    const settled = await Promise.allSettled([
      store.run(key, effect),
      store.run(key, effect),
      store.run(key, effect),
      store.run(key, effect),
    ]);

    assert.equal(started, 2, `the effect ran ${started} times; it must run twice (one failure, one rerun)`);
    assert.equal(succeeded, 1, `the effect succeeded ${succeeded} times; it must rerun exactly once`);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    assert.equal(fulfilled.length, 3, "the three non-failing callers each get the one result");
    const processed = fulfilled.filter(
      (s) => (s as PromiseFulfilledResult<Outcome<unknown>>).value.status === "processed",
    );
    assert.equal(processed.length, 1, "exactly one caller processed the rerun; the rest are duplicates");
  });

  test(`[${label}] property: any schedule of duplicate, concurrent and failing deliveries runs each key's effect to success at most once`, async () => {
    // The tests above each pin one hand-written interleaving. This one generates
    // them: a few keys, up to eight deliveries with random start times and effect
    // durations, and a plan for which attempts of each key's effect throw. The
    // expected outcome is computed from the plan alone, then compared with what
    // the store did. On failure fast-check prints the seed and the smallest
    // schedule that still fails; rerun it with EOW_PROPERTY_SEED=<seed>.
    // EOW_PROPERTY_NO_SHRINK=1 stops at the first failing schedule instead of
    // searching for a smaller one (the mutation run sets it: it only needs to know
    // that the test failed, and shrinking against a broken store can take minutes).
    const store = await makeStore();
    let caseNo = 0;
    const schedule = fc.record({
      // failsFirst[k]: how many attempts of key k's effect throw before one succeeds.
      failsFirst: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 3 }),
      deliveries: fc.array(
        fc.record({
          key: fc.nat({ max: 2 }),
          startAfterMs: fc.integer({ min: 0, max: 6 }),
          effectMs: fc.integer({ min: 0, max: 4 }),
        }),
        { minLength: 1, maxLength: 8 },
      ),
    });

    await fc.assert(
      fc.asyncProperty(schedule, async ({ failsFirst, deliveries }) => {
        caseNo += 1;
        const keyCount = failsFirst.length;
        const state = failsFirst.map(() => ({ attempts: 0, inFlight: 0, maxInFlight: 0, successes: 0, successAttempt: 0 }));

        const calls = deliveries.map(async (d) => {
          const k = d.key % keyCount;
          const st = state[k]!;
          await wait(d.startAfterMs);
          const outcome = await store.run(makeKey(`prop_${caseNo}_${k}`), async () => {
            const attempt = ++st.attempts;
            st.inFlight += 1;
            st.maxInFlight = Math.max(st.maxInFlight, st.inFlight);
            try {
              await wait(d.effectMs);
              if (attempt <= failsFirst[k]!) throw new Error(`planned failure ${attempt}`);
              st.successes += 1;
              st.successAttempt = attempt;
              return attempt;
            } finally {
              st.inFlight -= 1;
            }
          });
          return { k, outcome };
        });
        const settled = await Promise.allSettled(calls);

        for (let k = 0; k < keyCount; k++) {
          const st = state[k]!;
          const fails = failsFirst[k]!;
          const delivered = deliveries.filter((d) => d.key % keyCount === k).length;
          // Attempts for one key run one after another, and each failed attempt
          // throws to exactly one caller. So the plan fixes the outcome:
          const expectedFailures = Math.min(delivered, fails);
          const expectedSuccess = delivered > fails ? 1 : 0;

          assert.ok(st.maxInFlight <= 1, `key ${k}: ${st.maxInFlight} effects were in flight at once`);
          assert.equal(st.successes, expectedSuccess, `key ${k}: effect succeeded ${st.successes} times`);
          assert.equal(st.attempts, expectedFailures + expectedSuccess, `key ${k}: effect was attempted ${st.attempts} times`);

          const mine = settled.filter((_, i) => deliveries[i]!.key % keyCount === k);
          const rejected = mine.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
          const fulfilled = (mine.filter((s) => s.status === "fulfilled") as Array<
            PromiseFulfilledResult<{ k: number; outcome: Outcome<number> }>
          >).map((s) => s.value.outcome);
          assert.equal(rejected.length, expectedFailures, `key ${k}: ${rejected.length} callers were rejected`);
          for (const r of rejected) assert.match(String(r.reason), /planned failure/, "a caller only ever sees the effect's own error");
          assert.equal(fulfilled.length, delivered - expectedFailures);
          assert.equal(fulfilled.filter((o) => o.status === "processed").length, expectedSuccess, `key ${k}: exactly the one successful run reports processed`);
          for (const o of fulfilled) assert.equal(o.result, st.successAttempt, `key ${k}: every caller sees the one successful run's result`);

          // A late redelivery of a handled key is a duplicate and runs nothing.
          if (expectedSuccess === 1) {
            const late = await store.run(makeKey(`prop_${caseNo}_${k}`), async () => {
              st.attempts += 1;
              return -1;
            });
            assert.deepEqual(late, { status: "duplicate", result: st.successAttempt });
            assert.equal(st.attempts, expectedFailures + 1, `key ${k}: a late redelivery ran the effect again`);
          }
        }
      }),
      {
        numRuns: propertyRuns,
        endOnFailure: process.env.EOW_PROPERTY_NO_SHRINK === "1",
        ...(process.env.EOW_PROPERTY_SEED ? { seed: Number(process.env.EOW_PROPERTY_SEED) } : {}),
      },
    );
  });
}
