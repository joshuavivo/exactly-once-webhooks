import type { IdempotencyStore } from "./types.ts";

/**
 * Which of `eventIds` has the store no COMPLETED record of? Returns them in the
 * order given, each once.
 *
 * This is the "did the webhook ever arrive and finish?" check. Take the ids of the
 * events your provider says it sent (its events API), ask the store which of them
 * it never finished, and a non-empty answer means deliveries are not reaching your
 * handler, or reach it and fail: a disabled endpoint, a rejected signature, an auth
 * layer in front of the handler returning 401, a broken deploy.
 *
 * The ids must be the same strings you passed to `store.run` as the key. If you
 * key on something else (a prefix, a hash), map the ids first.
 *
 * Caveats, all of which show up as false alarms:
 * - A key the store has forgotten looks missed. Postgres rows you pruned, Redis keys
 *   past `ttlSeconds` and memory keys past `maxEntries` all read as "never completed".
 *   Pass only events newer than your prune window or TTL.
 * - Events younger than the provider's first delivery attempt, or still in its retry
 *   schedule, are not missed yet. Leave a grace period (the example script does).
 * - Events your endpoint is not subscribed to are never delivered, so they read as
 *   missed. Pass only the event types the endpoint receives.
 * - A key whose effect is still running reads as not completed.
 *
 * Uses the store's batch `completedAmong(keys)` when it has one (a few round trips
 * for the whole list on the Postgres and Redis stores), else `hasCompleted(key)` one
 * id at a time. Both mean the same thing. Throws if the store has neither (both are
 * optional on the interface); the three stores in this package have both.
 */
export async function findMissedEvents(options: {
  /** Any store; only its optional `completedAmong` / `hasCompleted` are read (`run` is in the type so it is not all-optional). */
  store: Pick<IdempotencyStore<unknown>, "run" | "hasCompleted" | "completedAmong">;
  eventIds: Iterable<string>;
}): Promise<string[]> {
  const { store } = options;
  if (typeof store.completedAmong !== "function" && typeof store.hasCompleted !== "function") {
    throw new Error(
      "findMissedEvents needs a store with completedAmong(keys) or hasCompleted(key); this store implements neither",
    );
  }
  const ids = [...new Set(options.eventIds)];
  if (typeof store.completedAmong === "function") {
    const done = await store.completedAmong(ids);
    return ids.filter((id) => !done.has(id));
  }
  const missed: string[] = [];
  for (const id of ids) {
    if (!(await store.hasCompleted!(id))) missed.push(id);
  }
  return missed;
}
