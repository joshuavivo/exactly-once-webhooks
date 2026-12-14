# Know when webhooks stop arriving

`exactly-once-webhooks` makes the effect run once per event id. It cannot see an
event that never reaches your handler: Stripe disables an endpoint after days of
failed deliveries (a 401 from an auth layer in front of the handler, a signing
secret that makes the handler reject everything, a broken deploy) and the app
still looks fine. This script asks Stripe what it sent and your store what it
finished, and exits non-zero when they disagree.

```
STRIPE_API_KEY=rk_live_... DATABASE_URL=postgres://... node examples/stripe-delivery-check/cli.ts
```

| Variable | Meaning |
|---|---|
| `STRIPE_API_KEY` | A restricted key with read access to Events and Webhook Endpoints. |
| `DATABASE_URL` or `REDIS_URL` | The store your handler uses (default table `idempotency_keys`, default Redis prefix `eow:`; edit `cli.ts` if yours differ). |
| `HOURS` | Window to check. Default 24. Keep it shorter than your prune window or Redis TTL. |
| `EVENT_TYPES` | Comma-separated types your endpoint is subscribed to. |
| `KEY_PREFIX` | What your handler puts before the event id in the store key, if anything. |
| `GRACE_MINUTES` | Skip events younger than this. Default 10. |

Exit codes: `0` nothing wrong, `1` a problem (a disabled endpoint, no enabled
endpoint, events with no completed record, or a list cut off at the page cap),
`2` the check itself could not run (bad key, no store configured, Stripe
unreachable). Wire either non-zero code to your alerting; a check that cannot run
should not read as healthy.

Two things the check cannot tell you:

- **Pruned or expired keys look missed.** The store cannot tell "never completed"
  from "completed, then forgotten". Keep `HOURS` inside your prune window or TTL.
- **Unsubscribed event types look missed.** Stripe creates events your endpoint is
  never sent. Set `EVENT_TYPES` to what the endpoint subscribes to.

The logic is in `check.ts`; `check.test.ts` runs it against a fake `fetch` (no
network, no Stripe account). The script's own requests to Stripe have not been run
against the live API in this repository's tests.
