# Kinhin Relay webhooks

GitHub webhook ingress, on its own Cloudflare Worker. It verifies each delivery's signature, turns it into a compact `WebhookMessage` (from `packages/github-webhooks`) and puts it on the `kinhin-relay-github-webhooks` queue. The API Worker (`apps/api`) consumes the queue and does the work.

```
GitHub ──▶ kinhin-relay-webhooks ──▶ queue ──▶ kinhin-relay-api queue()
           verify + enqueue                    │ 6 retries, backoff
                                               ▼
                                              DLQ ──▶ archive to R2 + ack
```

Two GitHub Apps post here, each to its own path and signed with its own Secrets Store secret:

| Path                          | App                                      | Secret                        |
| ----------------------------- | ---------------------------------------- | ----------------------------- |
| `/api/webhooks/github`        | Kinhin Relay (routing, PR title check)   | `GITHUB_WEBHOOK_SECRET`       |
| `/api/webhooks/github-checks` | Kinhin Relay Checks (opt-in lint checks) | `GITHUB_CHECK_WEBHOOK_SECRET` |

Messages from the Checks App carry `app: "checks"`, so the consumer never runs the main App's work on them; it starts lint check runs for them instead.

It is separate from the API so that API deploys, and bugs in processing, never change what GitHub sees. While the API is broken, messages wait and retry (30 seconds, doubling, up to about half an hour in total) instead of failing deliveries. Keep this Worker small: it should rarely need a deploy.

| Response | When                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------- |
| `200`    | `ping`                                                                                                  |
| `202`    | Queued, or an event Kinhin Relay doesn't act on                                                         |
| `401`    | Missing or wrong signature                                                                              |
| `500`    | The path's webhook secret can't be read from the Secrets Store                                          |
| `503`    | The queue rejected the message. GitHub doesn't retry, so redeliver it from the App's Recent Deliveries. |

Queue messages carry only the fields the consumer uses, never the raw payload, because a message is capped at 128 KB. Delivery is at least once and unordered, so processing must be idempotent.

## Run it locally

`nub run dev` runs this Worker beside the API, joined by a local queue. Set `GITHUB_WEBHOOK_SECRET` in `.env` to accept signed deliveries, for example ones forwarded with `gh webhook forward --url http://localhost:3000/api/webhooks/github`.

## Deploy

`nub run infra:deploy` creates the queues, stores `GITHUB_WEBHOOK_SECRET` and `GITHUB_CHECK_WEBHOOK_SECRET` from your environment, and deploys this Worker before the API (which consumes the queue) and the dashboard (which forwards `/api/webhooks/*` here).

The GitHub App's webhook URL is `https://relay.kinhin.dev/api/webhooks/github`, this Worker's custom domain, so deliveries reach it directly. Its workers.dev hostname is off, so the zone's firewall rules cover every way in. The dashboard also forwards `/api/webhooks/*` here, so `<dashboard origin>/api/webhooks/github` works too. The Checks App posts to `https://relay.kinhin.dev/api/webhooks/github-checks`.
