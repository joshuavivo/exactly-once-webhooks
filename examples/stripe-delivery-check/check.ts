import { findMissedEvents, type IdempotencyStore } from "../../src/index.ts";

// The delivery check: are webhooks still arriving? Two questions, asked of Stripe's
// own API, no SDK, global fetch only:
//
//   1. Is any webhook endpoint "disabled"? Stripe disables an endpoint after days of
//      failed deliveries (a 401 from an auth layer in front of the handler, a wrong
//      signing secret that makes the handler reject everything, a broken deploy).
//   2. Of the events Stripe created in the window, which has the store no completed
//      record of? (findMissedEvents)
//
// Run it from a daily cron or scheduler; a non-zero exit is the alert.

export type CheckOptions = {
  apiKey: string;
  store: Pick<IdempotencyStore<unknown>, "run" | "hasCompleted" | "completedAmong">;
  /** Look at events created in the last `hours` hours. Default 24. */
  hours?: number;
  /** Only these event types (Stripe's `types[]`, at most 20). Pass the types your
   *  endpoint is subscribed to: an unsubscribed type is never delivered, so it would
   *  read as missed. Default: every type. */
  types?: string[];
  /** Ignore events younger than this many minutes: Stripe may not have delivered, or
   *  finished retrying, them yet. Default 10. */
  graceMinutes?: number;
  /** Prefix your handler puts before the event id in the store key, if any. Default "". */
  keyPrefix?: string;
  /** Treat an empty event window as fine. Default false: zero events while an endpoint
   *  is enabled is reported, because a key from the wrong mode (test vs live), a key
   *  without Events access, or a wrong window all look exactly like "nothing missed". */
  allowEmpty?: boolean;
  /** Pages of 100 events to read at most. Default 50 (5000 events). */
  maxPages?: number;
  fetch?: typeof fetch;
  /** Clock, in ms since the epoch. Default Date.now. */
  now?: () => number;
  baseUrl?: string;
};

export type CheckResult = {
  endpoints: { id: string; url: string; status: string }[];
  disabledEndpoints: string[];
  eventsChecked: number;
  missedEvents: string[];
  /** Human-readable lines, one per problem. Empty means the check passed. */
  problems: string[];
};

type StripeList<T> = { data: T[]; has_more: boolean };

export async function checkDelivery(options: CheckOptions): Promise<CheckResult> {
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl ?? "https://api.stripe.com";
  const now = (options.now ?? Date.now)();
  const hours = options.hours ?? 24;
  const graceMinutes = options.graceMinutes ?? 10;
  const maxPages = options.maxPages ?? 50;
  if (hours > 720) throw new Error(`hours must be at most 720: Stripe keeps events for 30 days, got ${String(hours)}`);
  if (!(hours > 0)) throw new Error(`hours must be a positive number, got ${String(hours)}`);
  if (!(graceMinutes >= 0)) throw new Error(`graceMinutes must be non-negative, got ${String(graceMinutes)}`);

  async function get<T>(path: string, params: URLSearchParams): Promise<StripeList<T>> {
    const res = await doFetch(`${base}${path}?${params}`, { headers: { Authorization: `Bearer ${options.apiKey}` } });
    if (!res.ok) {
      // Stripe's error body names the problem; the key is never echoed.
      let detail = "";
      try { detail = ((await res.json()) as { error?: { message?: string } }).error?.message ?? ""; } catch { /* not JSON */ }
      throw new Error(`Stripe ${path} answered ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    return (await res.json()) as StripeList<T>;
  }

  async function* pages<T extends { id: string }>(path: string, params: URLSearchParams): AsyncGenerator<T[], boolean> {
    // Yields each page; returns true if it stopped with more pages left (the cap).
    let after: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const p = new URLSearchParams(params);
      p.set("limit", "100");
      if (after) p.set("starting_after", after);
      const list = await get<T>(path, p);
      yield list.data;
      if (!list.has_more || list.data.length === 0) return false;
      after = list.data[list.data.length - 1]!.id;
    }
    return true;
  }

  const problems: string[] = [];

  // 1. Endpoints.
  const endpoints: CheckResult["endpoints"] = [];
  let endpointsTruncated = false;
  {
    const it = pages<{ id: string; url: string; status: string }>("/v1/webhook_endpoints", new URLSearchParams());
    for (;;) {
      const step = await it.next();
      if (step.done) { endpointsTruncated = step.value; break; }
      for (const e of step.value) endpoints.push({ id: e.id, url: e.url, status: e.status });
    }
  }
  const disabledEndpoints = endpoints.filter((e) => e.status === "disabled").map((e) => e.id);
  for (const e of endpoints.filter((e) => e.status === "disabled")) {
    problems.push(`webhook endpoint ${e.id} (${e.url}) is disabled: Stripe has stopped sending to it`);
  }
  if (endpointsTruncated) problems.push("webhook endpoint list was cut off at the page cap; some endpoints were not checked");
  if (!endpointsTruncated && !endpoints.some((e) => e.status === "enabled")) {
    problems.push("no enabled webhook endpoint: Stripe has nowhere to send events");
  }

  // 2. Events in [now - hours, now - grace].
  const nowSec = Math.floor(now / 1000);
  const params = new URLSearchParams();
  params.set("created[gte]", String(Math.floor(nowSec - hours * 3600)));
  params.set("created[lte]", String(Math.floor(nowSec - graceMinutes * 60)));
  for (const t of options.types ?? []) params.append("types[]", t);

  const ids: string[] = [];
  let eventsTruncated = false;
  {
    const it = pages<{ id: string }>("/v1/events", params);
    for (;;) {
      const step = await it.next();
      if (step.done) { eventsTruncated = step.value; break; }
      for (const e of step.value) ids.push(e.id);
    }
  }
  if (eventsTruncated) problems.push(`event list was cut off at ${maxPages} pages; narrow the window or the types`);
  if (ids.length === 0 && !options.allowEmpty && endpoints.some((e) => e.status === "enabled")) {
    problems.push("no events in the window while an endpoint is enabled: check the key's mode (test vs live) and its Events access; set allowEmpty (ALLOW_EMPTY=1) if your account is quiet");
  }

  const prefix = options.keyPrefix ?? "";
  const missed = await findMissedEvents({ store: options.store, eventIds: ids.map((id) => prefix + id) });
  const missedEvents = missed.map((k) => k.slice(prefix.length));
  if (missedEvents.length > 0) {
    problems.push(`${missedEvents.length} of ${ids.length} events have no completed record: ${missedEvents.slice(0, 20).join(", ")}${missedEvents.length > 20 ? ", ..." : ""}`);
  }

  return { endpoints, disabledEndpoints, eventsChecked: ids.length, missedEvents, problems };
}

export function formatReport(r: CheckResult, hours: number): string {
  const lines = [
    `webhook endpoints: ${r.endpoints.length} (${r.endpoints.filter((e) => e.status === "enabled").length} enabled, ${r.disabledEndpoints.length} disabled)`,
    `events in the last ${hours}h (minus the grace period): ${r.eventsChecked} checked, ${r.missedEvents.length} without a completed record`,
  ];
  if (r.problems.length === 0) lines.push("OK");
  else for (const p of r.problems) lines.push(`PROBLEM: ${p}`);
  return lines.join("\n");
}
