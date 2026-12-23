# Hoofbeat

Open-source production monitoring in one process: know when a job didn't run, ran too long or failed, and why. From the makers of [LGTMoose](https://github.com/lgtmoose/lgtmoose).

> [!WARNING]
> Early development. Job alerts work, but there is no web page yet, errors are stored without alerts, and old data is never deleted.

## Try it

```bash
docker build -t hoofbeat .
docker run -p 4417:4417 -v hoofbeat:/data hoofbeat
```

Or without Docker, with Node 24 and pnpm: `pnpm install && pnpm start`.

The first start prints an admin token, which reads data, and a `HOOFBEAT_DSN`, which only sends it.

Watch any job with one request:

```bash
curl "http://localhost:4417/p/<key>/nightly-backup?schedule=every+1+day"
curl -H "Authorization: Bearer <admin token>" http://localhost:4417/api/v1/jobs
```

Or wrap it in JavaScript or TypeScript. The package has no dependencies ([all options](sdks/js/src/index.ts)):

```ts
import { beat, capture } from "hoofbeat"; // reads HOOFBEAT_DSN

await beat("payout-report", sendPayouts, { schedule: "0 2 * * *", timezone: "America/New_York" });
```

If Hoofbeat is down, your job still runs.

## What it accepts

| Sender                     | What to change                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| Plain HTTP                 | `/p/<key>/<job>?state=run`, `ok`, `fail` or `log`                                           |
| Cronitor pings             | The host and key                                                                            |
| Healthchecks pings by name | The host and key. Pings by UUID don't work yet                                              |
| OpenTelemetry logs         | `OTEL_EXPORTER_OTLP_ENDPOINT`, with JSON encoding and the key as a bearer token             |
| Sentry SDKs                | The DSN. Errors and cron check-ins are kept; other data is ignored, and the answer names it |

Tested with unmodified clients: Sentry's Node and Python SDKs, and OpenTelemetry's Node SDK. Others should work but haven't been tried. Hoofbeat is not affiliated with these projects.

## How a job is judged

| Status    | Meaning                                                                         |
| --------- | ------------------------------------------------------------------------------- |
| `late`    | No run started within `grace` seconds (300) of its scheduled time               |
| `failing` | The run reported a failure, took longer than `limit` (a day), or never finished |
| `ok`      | The last run finished                                                           |

- If runs of a job can overlap, send a `run` ID with each start and finish. `beat()` does.
- If Hoofbeat itself was down for over a minute, it skips the runs it could not have seen.

## Alerts

Set up any of these with environment variables. Each one gets every alert, so a second one covers for the first when it's down.

| Channel        | Variables                                                                                                 |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| Slack          | `HOOFBEAT_SLACK_TOKEN` (a bot token with `chat:write`) and `HOOFBEAT_SLACK_CHANNEL`. Invite the bot first |
| Email          | `HOOFBEAT_SMTP_URL` (`smtps://user:password@host`), `HOOFBEAT_EMAIL_FROM` and `HOOFBEAT_EMAIL_TO`         |
| Signed webhook | `HOOFBEAT_WEBHOOK_URL` and `HOOFBEAT_WEBHOOK_SECRET`                                                      |

Then send a test: `curl -X POST -H "Authorization: Bearer <admin token>" http://localhost:4417/api/v1/alerts/test`

- **One problem is one thread:** when it opens, when it changes and when it recovers. Jobs that break within 5 minutes of each other share it.
- **Refused messages are tried again** for a day, in order. `GET /api/v1/alerts` shows what happened to each. In rare cases a message arrives twice; a webhook's `id` stays the same, so you can drop the repeat.
- **Webhooks** carry `X-Coworker-Timestamp` and `X-Coworker-Signature`: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>`. LGTMoose's coworker routines accept them as they are.

## Watch the watcher

Set `HOOFBEAT_HEARTBEAT_URL` to a ping address on another monitor. Hoofbeat calls it every minute while jobs are being checked, events are stored, alerts get through and the disk has space. When one of those stops, so does the call. `/health` says which.

## Settings

| Variable         | Default                 | Meaning                         |
| ---------------- | ----------------------- | ------------------------------- |
| `PORT`           | `4417`                  | Port to listen on               |
| `HOOFBEAT_URL`   | `http://localhost:4417` | Public address, used in the DSN |
| `HOOFBEAT_DATA`  | `data`                  | Folder for all data             |
| `HOOFBEAT_TOKEN` | made on first start     | Admin token                     |

Run one process per data folder. Put HTTPS in front of it.

## Licence

[Apache-2.0](LICENSE)
