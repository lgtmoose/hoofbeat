"""Hoofbeat's SDK: `beat` watches a job, `capture` reports an error.

It must never break the program it watches, so nothing here raises, and every wait has an end.
"""

from __future__ import annotations

import asyncio, atexit, contextvars, functools, inspect, json, math, os, re, sys, threading, time, traceback, uuid
import encodings.idna  # noqa: F401 (Loaded by the first request otherwise, and a fork can break that.)
import urllib.request
from concurrent.futures import Future, wait
from multiprocessing import util as processes
from typing import Any, Callable, Mapping, TypeVar
from urllib.parse import quote

__all__ = ["beat", "capture", "flush", "init", "ping"]

Work = TypeVar("Work", bound=Callable[..., Any])
TRY = 2  # Seconds for one try. Every request gets two.
REQUEST = 2 * TRY
END = 2 * REQUEST  # A job's end first waits for its start.
KEEP, PAUSE = 30, 2  # What failed twice waits in line so long, and is tried again so often.
MAX_ERRORS = 100  # On their way at once. A loop of errors must not start endless threads.
# Its ID, the request that reports its start, its numbers, and when it began.
Run = tuple[str, "Future[None]", "dict[str, float]", float]


class _AnyAnswer(urllib.request.HTTPErrorProcessor):
    """Hands over every answer as it is. Following a redirect can turn a POST into a GET."""

    def http_response(self, request: Any, response: Any) -> Any:
        return response

    https_response = http_response


_opener = urllib.request.build_opener(_AnyAnswer)
_settings: dict[str, dict[str, Any]] = {}  # "now" has those in use.
_open: contextvars.ContextVar[tuple[Run, ...]] = contextvars.ContextVar("hoofbeat", default=())
_sending: set[Future[None]] = set()
_hooks: list[Any] = []
# Taking the only item out works once, whichever thread is first. A lock could stay locked in a fork.
_may_warn, _may_hook = [1], [1]
_free = [1] * MAX_ERRORS
_taken: dict[object, float] = {}  # A place for each error on its way, and when its time is up.
_exiting: list[int] = []
# What waits for the server to come back: since when, and what tries it and says if it failed again.
_late: list[tuple[float, Callable[[], bool]]] = []
_busy, _planned = [0.0], [0.0]  # Until when somebody sends those, and will look at them again.


def _text(value: Any) -> str:
    try:
        return str(value).lower() if isinstance(value, bool) else str(value)
    except Exception:
        return "[unprintable]"


def _warn(problem: str) -> None:
    try:
        _may_warn.pop()
        line = "".join(c if c.isprintable() else " " for c in problem[:300])
        print(f"Hoofbeat: {line} (shown once)", file=sys.stderr)
    except Exception:
        pass


def init(*, dsn: str | None = None, env: str | None = None, release: str | None = None,
         service: str | None = None, uncaught: bool = True) -> None:
    """Optional: what isn't given comes from HOOFBEAT_DSN, _ENV, _RELEASE and _SERVICE."""
    before = _settings.get("now")
    now = _settings["now"] = _read(dsn, env, release, service, uncaught)
    if before and (before["origin"], before["key"]) != (now["origin"], now["key"]):
        _late.clear()  # What waits for another server would keep the rest waiting.
        _busy[0] = 0.0
    _hook()


def _read(dsn: str | None = None, env: str | None = None, release: str | None = None,
          service: str | None = None, uncaught: bool = True) -> dict[str, Any]:
    given = str(dsn or os.environ.get("HOOFBEAT_DSN") or "").strip()
    found = re.match(r"(https?://)(\w+)@([\w.:\[\]-]+)(?:/|$)", given, re.ASCII)
    if not found:
        _warn(f"HOOFBEAT_DSN is {'not a valid address' if given else 'not set'}, so nothing is sent")
    return {
        "origin": found and found[1] + found[3],
        "key": found and found[2],
        "env": env or os.environ.get("HOOFBEAT_ENV") or "production",
        "release": release or os.environ.get("HOOFBEAT_RELEASE"),
        "service": service or os.environ.get("HOOFBEAT_SERVICE"),
        "uncaught": found and uncaught,
    }


def _hook() -> None:
    if _settings["now"]["uncaught"]:
        try:
            _may_hook.pop()  # Twice, and the hooks would call themselves.
        except IndexError:
            return
        _hooks.extend((sys.excepthook, threading.excepthook))
        sys.excepthook, threading.excepthook = _on_uncaught, _on_uncaught_in_thread


def _ready() -> dict[str, Any]:
    if not _settings:
        _settings.setdefault("now", _read())  # Never replaces what init() set in the meantime.
        _hook()
    return _settings["now"]


def _post(url: str, key: str, body: Any, name: str, tries: int = 2) -> bool:
    """Returns whether it can help to try again later."""
    problem, again, stop = "", False, time.monotonic() + REQUEST
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {key}",
               "Idempotency-Key": name,  # An answer can get lost. The server then knows the next try.
               "User-Agent": "hoofbeat-python"}  # Some firewalls refuse Python's usual one.
    for _ in range(tries):
        try:
            data = json.dumps(body, default=_text).encode()
            request = urllib.request.Request(url, data, headers)
            with _opener.open(request, timeout=TRY) as response:
                status, answer = response.status, ""
                try:
                    answer = response.read1(10_000).decode(errors="replace")
                except Exception:
                    pass  # The status says enough.
            problem = f"the server answered {status}: {answer}"
            if status < 300 and '"warnings"' not in answer:
                return False
            again = status >= 500
            if not again:
                break
        except Exception as error:
            problem, again = f"a report can't be sent: {_text(error)}", True
        if time.monotonic() > stop:
            break
    _warn(problem.replace(key, "<key>"))
    return again


def _send_late() -> None:
    """Sends what waits, oldest first, until one fails again."""
    now = time.monotonic()
    if _busy[0] > now:
        return
    _busy[0] = now + REQUEST  # An answer that never ends doesn't stop the others for longer.
    while _late and time.monotonic() < now + TRY:
        first = _late[0]
        if time.monotonic() - first[0] < KEEP and first[1]():
            break
        if first in _late:
            _late.remove(first)
    _busy[0] = 0.0


def _plan() -> None:
    def work() -> None:
        time.sleep(PAUSE)
        _planned[0] = 0.0
        if _late:
            _plan()  # First, as sending can take for ever.
            _send_late()

    if _planned[0] < time.monotonic():
        _planned[0] = time.monotonic() + 2 * PAUSE
        try:
            threading.Thread(target=work, name="hoofbeat", daemon=True).start()
        except RuntimeError:
            pass


def _send(path: str, body: Any, after: Future[None] | None = None,
          release: Callable[[], None] = lambda: None) -> Future[None]:
    """Sends in a thread of its own, because only that can be left behind when a request hangs."""
    settings, done = _ready(), Future()  # type: ignore[var-annotated]
    done.set_running_or_notify_cancel()  # From here on, nobody can cancel it.
    name = str(uuid.uuid4())

    def work(can_wait: bool = True) -> None:
        try:
            if after:
                wait([after], REQUEST + 1)  # A little more than its two tries take.
            if settings["origin"]:
                url = f"{settings['origin']}{path.format(key=settings['key'])}"
                is_behind = can_wait and bool(_late)
                if (is_behind or _post(url, settings["key"], body, name)) and can_wait:
                    if len(_late) < MAX_ERRORS:
                        _late.append((time.monotonic(),
                                      lambda: _post(url, settings["key"], body, name, 1)))
                    if is_behind:
                        _send_late()
                    _plan()
        finally:
            _sending.discard(done)
            release()
            done.set_result(None)

    _sending.add(done)
    try:
        threading.Thread(target=work, name="hoofbeat", daemon=True).start()
    except RuntimeError:  # There can't be more threads, or Python is about to exit.
        work(can_wait=False)
    return done


def flush() -> None:
    """Waits until everything so far is sent, 8 seconds at most. A normal exit does this too."""
    late = wait(list(_sending), END).not_done
    _sending.difference_update(late)  # An answer that never ends: don't wait for it again.


def _ping(job: str, fields: dict[str, Any], after: Future[None] | None = None) -> Future[None]:
    def endless(value: Any) -> bool:  # JSON has no such numbers.
        return isinstance(value, float) and not math.isfinite(value)

    body = {key: value for key, value in fields.items() if value is not None and not endless(value)}
    if "message" in body:  # The server refuses a very long one, and the signal with it.
        body["message"] = _text(body["message"])[:10_000]
    if isinstance(body.get("numbers"), Mapping):  # As text, the server says that NaN is no number.
        body["numbers"] = {_text(name): _text(value) if endless(value) else value
                           for name, value in body["numbers"].items()}
    path = "/p/{key}/" + quote(_text(job), safe="", errors="replace")
    return _send(path, {"env": _ready()["env"], **body}, after)


def ping(job: str, state: str = "ok", *, run: str | None = None, message: str | None = None,
         count: float | None = None, schedule: str | None = None, timezone: str | None = None,
         grace: float | None = None, limit: float | None = None,
         failures: int | None = None, rules: str | None = None,
         numbers: Mapping[str, float] | None = None) -> None:
    """Sends one signal by hand (run, ok, fail or log), and waits for it, 4 seconds at most."""
    fields = dict(state=state, run=run, message=message, count=count, schedule=schedule,
                  timezone=timezone, grace=grace, limit=limit, failures=failures,
                  rules=rules, numbers=numbers)
    wait([_ping(job, fields)], REQUEST)


class beat:
    """Watches a job: `@beat("job")` on a function, also an async one, or `with beat("job"):`.

    `numbers` makes the numbers of a run from what the function returned. `with beat("job") as
    numbers:` gives a dictionary to put them in.
    """

    def __init__(self, job: str, *, schedule: str | None = None, timezone: str | None = None,
                 grace: float | None = None, limit: float | None = None,
                 failures: int | None = None, rules: str | None = None,
                 numbers: Callable[[Any], Mapping[str, float]] | None = None) -> None:
        self._job, self._numbers = job, numbers
        self._options = dict(schedule=schedule, timezone=timezone, grace=grace, limit=limit,
                             failures=failures, rules=rules)
        self._runs: list[Run] = []

    def __enter__(self) -> dict[str, float]:
        if self._numbers:
            _warn("numbers= only works on a function. Write `with beat(...) as numbers:`")
        run, numbers = str(uuid.uuid4()), dict[str, float]()
        # Not awaited: the job starts at once. The end waits for it, so the two arrive in order.
        started = _ping(self._job, {"state": "run", "run": run, **self._options})
        this = (run, started, numbers, time.monotonic())
        self._runs.append(this)
        _open.set((*_open.get(), this))
        return numbers

    def _end(self, error: BaseException | None, trace: Any) -> list[Future[None]]:
        # This thread's or task's own run. A run may also end in another one than it started in.
        mine = [one for one in _open.get() if one in self._runs]
        try:
            last = mine[-1]
            self._runs.remove(last)
        except (IndexError, ValueError):
            last = self._runs.pop()
        run, started, numbers, begin = last
        # The server would count the time that an end has to wait for it.
        ended = {"run": run, "duration": time.monotonic() - begin}
        _open.set(tuple(one for one in _open.get() if one != last))
        # A generator that isn't read to its end is closed, which is no failure. An async function
        # that is closed didn't finish.
        generator = inspect.CO_GENERATOR | inspect.CO_ASYNC_GENERATOR
        if error is None or (isinstance(error, SystemExit) and error.code in (None, 0)) or (
                isinstance(error, GeneratorExit) and trace
                and trace.tb_frame.f_code.co_flags & generator):
            # Copied, because a thread of the job may still add numbers.
            return [_ping(self._job, {"state": "ok", **ended,
                                      "numbers": dict(numbers) or None}, started)]
        message = _text(error) or type(error).__name__
        sent = [_ping(self._job, {"state": "fail", **ended, "message": message}, started)]
        if isinstance(error, Exception):  # Not Ctrl+C, sys.exit() or a cancelled task.
            sent.append(_capture(error, {"hoofbeat.job": self._job, "hoofbeat.run": run}))
        return sent

    def __exit__(self, _type: Any, error: BaseException | None, trace: Any) -> None:
        wait(self._end(error, trace), END)

    async def __aenter__(self) -> dict[str, float]:
        return self.__enter__()

    async def __aexit__(self, _type: Any, error: BaseException | None, trace: Any) -> None:
        sent = self._end(error, trace)
        if isinstance(error, GeneratorExit):
            return  # What is being closed must not wait. It is sent in the background.
        try:
            await asyncio.wait([asyncio.wrap_future(one) for one in sent], timeout=END)
        except RuntimeError:
            pass  # Another event loop than asyncio's. It is sent in the background.

    def _count(self, numbers: dict[str, float], result: Any) -> None:
        try:  # The job is done, so what goes wrong here must not make it fail.
            if self._numbers:
                numbers.update(self._numbers(result))
        except Exception as error:
            _warn(f"can't make the numbers of a job: {_text(error)}")

    def __call__(self, work: Work) -> Work:
        @functools.wraps(work)
        async def run_async(*args: Any, **named: Any) -> Any:
            async with beat(self._job, **self._options) as numbers:  # type: ignore[arg-type]
                result = await work(*args, **named)
                self._count(numbers, result)
                return result

        @functools.wraps(work)
        def run(*args: Any, **named: Any) -> Any:
            with beat(self._job, **self._options) as numbers:  # type: ignore[arg-type]
                result = work(*args, **named)
                late = inspect.isawaitable, inspect.isgenerator, inspect.isasyncgen
                if any(check(result) for check in late):
                    _warn(f"{_text(self._job)} was reported before it ran. See the README")
                else:  # Making numbers from a generator would run the job, and use it up.
                    self._count(numbers, result)
                return result

        return run_async if inspect.iscoroutinefunction(work) else run  # type: ignore[return-value]


def _capture(error: Any, attributes: dict[str, Any],
             release: Callable[[], None] = lambda: None) -> Future[None]:
    settings, kind, message, stack = _ready(), type(error), _text(error)[:10_000], ""
    name = kind.__qualname__ if isinstance(error, BaseException) else "Error"
    if isinstance(error, BaseException):
        if kind.__module__ not in ("builtins", "__main__"):
            name = f"{kind.__module__}.{name}"
        try:
            stack = "".join(traceback.format_exception(kind, error, error.__traceback__))
            error.__dict__["_hoofbeat"] = True  # So that it isn't sent again if nothing catches it.
        except Exception:
            pass
    if len(stack) > 100_000:  # Its start says how to read it, and its end what went wrong.
        stack = f"{stack[:50_000]}\n...\n{stack[-50_000:]}"

    def pairs(values: dict[str, Any]) -> list[Any]:
        return [{"key": _text(key), "value": {"stringValue": _text(value)}}
                for key, value in values.items() if value is not None]

    resource = {"service.name": settings["service"], "service.version": settings["release"],
                "deployment.environment.name": settings["env"]}
    record = {
        "timeUnixNano": str(time.time_ns()), "severityNumber": 17, "severityText": "ERROR",
        "body": {"stringValue": message},
        "attributes": pairs({**attributes, "exception.type": name, "exception.message": message,
                             "exception.stacktrace": stack}),
    }
    return _send("/v1/logs", {"resourceLogs": [{"resource": {"attributes": pairs(resource)},
                                                "scopeLogs": [{"logRecords": [record]}]}]},
                 release=release)


def _release(place: object) -> None:
    if _taken.pop(place, None):  # Only once, also when its request ends after its time.
        _free.append(1)


def capture(error: Any, attributes: dict[str, Any] | None = None) -> None:
    """Reports an error that you handle yourself. Doesn't wait: it is sent in the background."""
    now, place = time.monotonic(), object()
    for one, end in list(_taken.items()):
        if end < now:  # An answer that never ends must not keep its place for ever.
            _release(one)
    try:
        _free.pop()
    except IndexError:
        return _warn(f"more than {MAX_ERRORS} reports are waiting, so an error was dropped")
    _taken[place] = now + REQUEST
    try:
        sent = _capture(error, attributes or {}, lambda: _release(place))
    except Exception as problem:  # Such as attributes that aren't a dictionary.
        _release(place)
        return _warn(f"an error can't be reported: {_text(problem)}")
    if _exiting:  # Nothing may wait for it after this.
        wait([sent], REQUEST)


def _report_uncaught(error: Any) -> None:
    if _ready()["uncaught"] and isinstance(error, Exception) and "_hoofbeat" not in vars(error):
        capture(error, {"hoofbeat.uncaught": True})


def _on_uncaught(kind: Any, error: Any, trace: Any) -> None:
    try:
        _hooks[0](kind, error, trace)
    finally:
        _report_uncaught(error)


def _on_uncaught_in_thread(args: Any) -> None:
    try:
        _hooks[1](args)
    finally:
        _report_uncaught(args.exc_value)


def _forked() -> None:  # The parent's threads aren't in its child.
    _sending.clear()
    _taken.clear()
    _free[:] = [1] * MAX_ERRORS
    _late.clear()  # The parent sends them.
    _busy[0] = _planned[0] = 0.0


def _exit() -> None:
    _exiting.append(1)
    flush()


def _at_exit(_: Any = None) -> None:  # Older Pythons skip atexit in a child of multiprocessing.
    processes.Finalize(None, _exit, exitpriority=0)


atexit.register(_exit)
if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_forked)
_at_exit()  # For a child that imports this itself. One that gets it from its parent forgets it.
processes.register_after_fork(flush, _at_exit)
