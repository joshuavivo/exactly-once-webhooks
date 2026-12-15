// node examples/stripe-delivery-check/cli.ts
//
//   STRIPE_API_KEY   a restricted key with read access to Events and Webhook Endpoints
//   DATABASE_URL     the Postgres database the store lives in   (one of these two)
//   REDIS_URL        the Redis the store lives in
//   HOURS            window, default 24
//   EVENT_TYPES      comma-separated, e.g. checkout.session.completed,invoice.paid
//   KEY_PREFIX       what your handler puts before the event id in the store key
//   GRACE_MINUTES    default 10
//
// Exit 0: nothing wrong. Exit 1: a problem was found. Exit 2: the check itself failed.
import { createPostgresStore, createRedisStore, fromNodeRedis, type Pool } from "../../src/index.ts";
import { checkDelivery, formatReport } from "./check.ts";

async function main(): Promise<number> {
  const apiKey = process.env.STRIPE_API_KEY;
  if (!apiKey) throw new Error("set STRIPE_API_KEY");
  const hours = Number(process.env.HOURS ?? 24);
  const types = process.env.EVENT_TYPES?.split(",").map((t) => t.trim()).filter(Boolean);

  let store: Parameters<typeof checkDelivery>[0]["store"];
  let close = async () => {};
  if (process.env.DATABASE_URL) {
    const specifier = "pg";
    const pg = (await import(specifier)) as { default: { Pool: new (c: { connectionString: string }) => unknown } };
    const pool = new pg.default.Pool({ connectionString: process.env.DATABASE_URL }) as Pool & { end(): Promise<void> };
    store = createPostgresStore(pool, process.env.STORE_TABLE ? { table: process.env.STORE_TABLE } : {});
    close = () => pool.end();
  } else if (process.env.REDIS_URL) {
    const specifier = "redis";
    const mod = (await import(specifier)) as { createClient: (o: { url: string }) => Parameters<typeof fromNodeRedis>[0] & { connect(): Promise<unknown>; quit(): Promise<unknown> } };
    const client = mod.createClient({ url: process.env.REDIS_URL });
    await client.connect();
    store = createRedisStore(fromNodeRedis(client), process.env.STORE_PREFIX !== undefined ? { keyPrefix: process.env.STORE_PREFIX } : {});
    close = async () => { await client.quit(); };
  } else {
    throw new Error("set DATABASE_URL or REDIS_URL");
  }

  try {
    const result = await checkDelivery({
      apiKey,
      store,
      hours,
      ...(types ? { types } : {}),
      ...(process.env.GRACE_MINUTES ? { graceMinutes: Number(process.env.GRACE_MINUTES) } : {}),
      ...(process.env.KEY_PREFIX ? { keyPrefix: process.env.KEY_PREFIX } : {}),
      ...(process.env.ALLOW_EMPTY === "1" ? { allowEmpty: true } : {}),
    });
    console.log(formatReport(result, hours));
    return result.problems.length === 0 ? 0 : 1;
  } finally {
    await close();
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (err: unknown) => { console.error(`delivery check failed to run: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 2; },
);
