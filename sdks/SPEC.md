# SDK rules

Every Hoofbeat SDK does the same few things, in its own language's style. `js/` is the reference.

1. **No dependencies.** The language's own HTTP client and JSON are enough.
2. **One setting:** `HOOFBEAT_DSN`, `https://<key>@<host>/<project>`. Without it, warn once and do nothing.
3. **Three main calls:**
   - `init(options)`: optional. Sets the DSN, environment, release and service, and reports uncaught errors where the language has a way to see them. Go has none, so there only `beat` reports a panic.
   - `beat(job, work, options)`: runs `work` as a job and returns its result. The option `numbers` is a function that gets this result and returns the run's numbers by name, such as `{ rows: 1200 }`. It is called only after `work` has succeeded. If it fails, warn, and send the `ok` without numbers. Where a job gives no result, it sets them while it runs, and they are still sent only with `ok`: `SetNumber(ctx, name, value)` in Go, and the dictionary of `with beat(job) as numbers:` in Python.
   - `capture(error, attributes)`: reports an error. Where it can't be awaited, it works in the background, `flush()` waits for it, and at most 100 reports are on their way at once.

   `ping(job, options)` and `flush()` cover jobs that can't be wrapped and programs that exit early.

4. **Never break the program.** Nothing throws except the job's own error, unchanged. Each request stops after 2 seconds and is tried once more. When both tries failed, warn once per process and stop waiting, but go on in the background: 15 tries more, each after a pause of 2 seconds, for at most 100 reports at once, of which half can be errors. That outlasts a restart of Hoofbeat. The program may end before that. The start of a run is dropped after two tries, as it could come after its end. Drop anything 90 seconds after its first try by the clock, as a machine can sleep. PHP has no background, so there the report is dropped after two tries. A 4xx answer is not retried. An answer can get lost, so each try of a report has the same `Idempotency-Key`, and the server takes it once, unless it was restarted in between. Each try also says how many seconds ago the report was made (`Hoofbeat-Age`), so the server counts an end that is 1.5 seconds late or more at its real time, and it never overrules a newer run. A failure that a success has already followed then shows in the list of runs, but alerts nobody. **Never follow a redirect:** it can turn a POST into a GET without a body, which the server would read as `ok`. Warn instead.
5. **Send only what was given:** the error's type, message and stack trace, the caller's attributes, and the context below. No environment variables, host names, request bodies, cookies, query strings or header values.
6. **Context belongs to one request or job:** `setUser(id)`, `setTag(name, value)` and `addStep(text)`. It never leaks into another that runs at the same time. A new one starts with the program's tags, and nothing else.
7. **A web framework's error is reported only if its answer isn't 400 to 499.** The answer itself doesn't change.
8. **A job library's schedule is read from the library.** Send the machine's own timezone when the library has none, because Hoofbeat's default is UTC. When a schedule can't be written as five cron fields or `every 5 minutes`, or ends by itself, say so and send an empty one: `"schedule": ""`.

## Wire format

Send JSON with `Authorization: Bearer <key>`.

**Jobs:** `POST /p/<key>/<job>`.

| Field                                                         | When                                                     |
| ------------------------------------------------------------- | -------------------------------------------------------- |
| `state`                                                       | Always: `run`, `ok`, `fail` or `log`                     |
| `run`                                                         | Always from `beat`: an ID for each run                   |
| `env`                                                         | On every ping                                            |
| `schedule`, `timezone`, `grace`, `limit`, `failures`, `rules` | On `run`, when the caller gave them                      |
| `numbers`                                                     | On `ok`, when the caller gave them: an object of numbers |
| `message`                                                     | On `fail`: the error's message                           |

`numbers` holds what JSON can't write as a number, such as NaN, as text or `null`. The server then ignores that one, and still counts the run. `ping` takes `numbers` as an object, and `count` for a single one.

`rules` is one text, such as `rows > 0, duration < 600`. An empty one takes the rules away.

An empty `schedule` takes away the one that the server has, so the job can't be late any more. Without the field, the server keeps what it has.

`beat` starts the job without waiting for the `run` request, but sends the end only after that request is done. Otherwise the two could arrive in the wrong order. The error of a run is sent before its end, or together with it, so that the message about the job can name the error.

A job that its library puts back in the queue, because it isn't done yet, sends no end. When it is picked up again it sends `run` with the same ID, so the server sees one run. That ID comes from the library, with the number of the try.

**Errors:** `POST /v1/logs`, one OpenTelemetry log record in OTLP JSON, with `exception.type`, `exception.message` and `exception.stacktrace`. The stack trace is the language's usual text, causes included. An error that doesn't know where it was made, such as one that a Go job returns, has only its causes there: the SDK's own place would make all of them one issue. The resource has `service.name`, `service.version` and `deployment.environment.name`. An error from a job also has `hoofbeat.job` and `hoofbeat.run`.

**Sessions:** `POST /v1/sessions` with the key as a bearer token and `{"release": "1.2.3", "env": "production"}` when a page is loaded, and once more with `"crashed": true` at its first error that nothing caught. Only browsers send this, and only when `release` is set. It names no person and no session. It is tried once, because every page load sends it, and the crash is sent only after the answer to the first.

**Context** is sent as attributes of the same record. All values are strings, except for the steps:

| Attribute                   | Meaning                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `user.id`                   | Who is affected: an ID, never a name or address                                            |
| the tag's own name          | At most 50, with 200 characters each                                                       |
| `http.request.method`       | `GET`                                                                                      |
| `http.route`                | The route's pattern, `/orders/:id`. Left out when it isn't known, never the address itself |
| `http.response.status_code` | The status that was sent                                                                   |
| `hoofbeat.steps`            | An array of strings, oldest first: at most 30, with 200 characters each after the time     |
| `hoofbeat.uncaught`         | `true` when nothing caught the error                                                       |
| `hoofbeat.component_stack`  | React's component stack, at most 2,000 characters                                          |

The first five are OpenTelemetry's names where it has them. A step is a time in UTC and a short text: `2026-12-24T10:31:04.120Z fetch POST /api/orders 503`. Browsers write `click button#pay`, `page /cart` and `fetch <method> <path> <status or "failed">`, with the host in front of the path when it is another site.
