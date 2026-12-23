# Hoofbeat

Open-source production monitoring in one process: know when a job didn't run, ran too long or failed, and why. From the makers of [LGTMoose](https://github.com/lgtmoose/lgtmoose).

> [!WARNING]
> Early development. Jobs and errors are recorded and checked, but there is no web page and no alert yet. Don't rely on it.

## Try it

You need Node 24 and pnpm.

```bash
pnpm install
pnpm start
```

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
