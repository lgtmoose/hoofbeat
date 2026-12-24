# SDK rules

Every Hoofbeat SDK does the same few things, in its own language's style. `js/` is the reference.

1. **No dependencies.** The language's own HTTP client and JSON are enough.
2. **One setting:** `HOOFBEAT_DSN`, `https://<key>@<host>/<project>`. Without it, warn once and do nothing.
3. **Three main calls:**
   - `init(options)`: optional. Sets the DSN, environment, release and service, and reports uncaught errors where the language has a way to see them. Go has none, so there only `beat` reports a panic.
   - `beat(job, work, options)`: runs `work` as a job and returns its result.
   - `capture(error, attributes)`: reports an error. Where it can't be awaited, it works in the background, `flush()` waits for it, and at most 100 reports are on their way at once.

   `ping(job, options)` and `flush()` cover jobs that can't be wrapped and programs that exit early.

4. **Never break the program.** Nothing throws except the job's own error, unchanged. Each request stops after 2 seconds, is tried once more, then dropped with one warning per process. A 4xx answer is not retried. **Never follow a redirect:** it can turn a POST into a GET without a body, which the server would read as `ok`. Warn instead.
5. **Send only what was given:** the error's type, message and stack trace, and the caller's attributes. No environment variables, request bodies or host names.

## Wire format

Send JSON with `Authorization: Bearer <key>`.

**Jobs:** `POST /p/<key>/<job>`.

| Field                                                | When                                   |
| ---------------------------------------------------- | -------------------------------------- |
| `state`                                              | Always: `run`, `ok`, `fail` or `log`   |
| `run`                                                | Always from `beat`: a new UUID per run |
| `env`                                                | On every ping                          |
| `schedule`, `timezone`, `grace`, `limit`, `failures` | On `run`, when the caller gave them    |
| `message`                                            | On `fail`: the error's message         |

`beat` starts the job without waiting for the `run` request, but sends the end only after that request is done. Otherwise the two could arrive in the wrong order.

**Errors:** `POST /v1/logs`, one OpenTelemetry log record in OTLP JSON, with `exception.type`, `exception.message` and `exception.stacktrace`. The stack trace is the language's usual text, causes included. An error that doesn't know where it was made, such as one that a Go job returns, has only its causes there: the SDK's own place would make all of them one issue. The resource has `service.name`, `service.version` and `deployment.environment.name`. An error from a job also has `hoofbeat.job` and `hoofbeat.run`.
