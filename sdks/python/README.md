# Hoofbeat for Python

Know when a job didn't run, ran too long or failed, and why. Sends to your own [Hoofbeat](https://github.com/lgtmoose/hoofbeat) server. For Python 3.10 and later, without dependencies.

It isn't on PyPI yet. Install it from the repository:

```bash
pip install "git+https://github.com/lgtmoose/hoofbeat#subdirectory=sdks/python"
export HOOFBEAT_DSN=https://<key>@hoofbeat.example.com/1 # Hoofbeat's Projects page shows it
```

```python
from hoofbeat import beat, capture

# Reports the start, the end, how long it took, and any error. Works on async functions too.
@beat("payout-report", schedule="0 2 * * *", timezone="America/New_York")
def send_payouts(): ...

# The same for a part of a program. In async code, write `async with`.
with beat("import"):
    import_orders()

# Reports an error that you handle yourself.
try:
    charge(order)
except PaymentError as error:
    capture(error, {"order.id": order.id})
```

- **Your job always runs.** If Hoofbeat is down or not set up, the job runs and you get only one warning. A request gets two tries of 2 seconds each. So a server that hangs adds 8 seconds at most to a job, after its work. When both fail, it goes on in the background: 15 tries more, 2 seconds apart, as long as the program runs, and for at most 100 reports at once. So errors and the ends of runs outlast a restart of Hoofbeat. Each says how long it had to wait, so a run keeps its real duration. Only the start of a run is dropped after two tries. When it is lost, or arrives after the end, Hoofbeat can't say how long the run took.
- **`capture()` doesn't wait.** What is still on its way is sent before the program exits, in 8 seconds at most. Before `os._exit()`, call `flush()`. At most 100 reports wait at once, and errors after that are dropped. An answer that trickles in without an end counts for 4 seconds, but its thread stays until the server hangs up.
- **Celery** ends its worker processes without the usual exit, so the last errors from `capture()` can get lost. `beat` has no such problem, because it waits. Otherwise call `flush()` in a handler of Celery's `worker_process_shutdown` signal.
- **A process that a signal ends** loses what is still on its way. `with multiprocessing.Pool()` ends its workers so when its block is left. Call `flush()` at the end of the task, or `close()` and `join()` on the pool before the block ends.
- **Errors that nothing catches** are reported from the first call on, in the main thread and in others. Call `init()` when the program starts to have this from the beginning, or `init(uncaught=False)` to turn it off. Not reported: errors in asyncio tasks that nobody awaits, and in processes that `multiprocessing` starts. Use `beat` there.
- **Make a new `beat()` for each `with`.** Threads and async tasks can share one, but generators that take turns in one thread would mix up their runs.
- **For a job that can't be wrapped,** send the signals yourself: `ping("import", "ok")`.
- **`@beat` goes right above the function.** A decorator in between can hide that a function is async, and then the job seems done before it ran. You get a warning. Generators have the same problem: use `with` inside them, or `async with` in async ones.
- **`sys.exit()`** counts as a success without a code or with 0, and as a failure otherwise. A generator that is closed before its end is a success too, but an async function that is closed halfway is a failure.

`beat()` and `ping()` take `schedule` (five cron fields, or `every 5 minutes`), `timezone`, `grace` (seconds that a run may start late), `limit` (seconds that it may take), `failures` (bad results in a row before you hear about it) and `rules` (what the numbers of a run must be).

A job can also report numbers. Hoofbeat draws them, and alerts when a run breaks one of the [rules](https://github.com/lgtmoose/hoofbeat#numbers-of-a-run). On a function, `numbers` gets what it returned. A `with` gives you a dictionary to put them in:

```python
@beat("import", rules="rows > 0, duration < 600", numbers=lambda rows: {"rows": len(rows)})
def import_rows(): ...

with beat("import", rules="rows > 0") as numbers:
    numbers["rows"] = len(import_orders())
```

If the function for `numbers` raises an error, the run still counts as finished, without numbers. It gets the very thing that the function returned, so it must not read a generator or another iterator: your code would then find it empty. Use a `with` there. A failed run sends none. By hand it is `ping("import", "ok", numbers={"rows": 5})`.

| Setting for `init()` | Variable           | Default               |
| -------------------- | ------------------ | --------------------- |
| `dsn`                | `HOOFBEAT_DSN`     | None: nothing is sent |
| `env`                | `HOOFBEAT_ENV`     | `production`          |
| `release`            | `HOOFBEAT_RELEASE` | None                  |
| `service`            | `HOOFBEAT_SERVICE` | None                  |

## Licence

[Apache-2.0](LICENSE)
