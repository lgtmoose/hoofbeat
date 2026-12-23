# Hoofbeat for JavaScript

Know when a job didn't run, ran too long or failed, and why. Sends to your own [Hoofbeat](https://github.com/lgtmoose/hoofbeat) server. For Node 20 and later, without dependencies.

```bash
npm install hoofbeat
export HOOFBEAT_DSN=https://<key>@hoofbeat.example.com/1 # Hoofbeat's Projects page shows it
```

```ts
import { beat, capture } from "hoofbeat";

// Reports the start, the end, how long it took, and any error. Returns what the job returns.
await beat("payout-report", sendPayouts, { schedule: "0 2 * * *", timezone: "America/New_York" });

// Reports an error that you handle yourself.
try {
  await charge(order);
} catch (error) {
  await capture(error, { "order.id": order.id });
}
```

Each [release](https://github.com/lgtmoose/hoofbeat/releases) also has the package as a file, for when you can't use npm: `npm install https://github.com/lgtmoose/hoofbeat/releases/download/v0.1.0/hoofbeat-0.1.0.tgz`.

CommonJS works too, from Node 20.19 and 22.12: `const { beat } = require("hoofbeat");`

- **Your job always runs.** If Hoofbeat is down or not set up, `beat()` runs the job and only prints one warning. A request gets two tries of 2 seconds each.
- **Errors that nothing catches** are reported from the first call on, and then the process ends as usual. Call `init()` when the program starts to have this from the beginning, or `init({ uncaught: false })` to turn it off.
- **Before `process.exit()`,** call `await flush()`.
- **For a job that can't be wrapped,** send the signals yourself: `await ping("import", { state: "ok" })`.

| Option of `beat()` | Meaning                                             |
| ------------------ | --------------------------------------------------- |
| `schedule`         | Five cron fields, or `every 5 minutes`              |
| `timezone`         | The schedule's timezone, such as `Europe/Amsterdam` |
| `grace`            | Seconds that a run may start late (300)             |
| `limit`            | Seconds that a run may take (a day)                 |
| `failures`         | Bad results in a row before you hear about it (1)   |

| Setting for `init()` | Variable           | Default                    |
| -------------------- | ------------------ | -------------------------- |
| `dsn`                | `HOOFBEAT_DSN`     | None: nothing is sent      |
| `env`                | `HOOFBEAT_ENV`     | `NODE_ENV` or `production` |
| `release`            | `HOOFBEAT_RELEASE` | None                       |
| `service`            | `HOOFBEAT_SERVICE` | None                       |

Alerts, the dashboard and what is removed from errors before they are stored: see the [server's README](https://github.com/lgtmoose/hoofbeat#readme).

## Licence

[Apache-2.0](LICENSE)
