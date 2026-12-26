"""Against a real HTTP server that misbehaves. Run: python -m unittest discover tests"""

import asyncio
import gc
import json
import os
import socket
import subprocess
import sys
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import hoofbeat
from hoofbeat import beat, capture, flush, init, ping

LATE = ["run", "run"]  # Both tries of the start failed.


class Receiver(ThreadingHTTPServer):
    """Keeps what it gets, and answers in the way that `mode` says."""

    daemon_threads = True
    request_queue_size = 500

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.dsn = f"http://key@127.0.0.1:{self.server_port}/1"
        self.requests, self.mode, self.run_delay = [], "ok", 0.0
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def handle_error(self, request, client_address):
        pass  # The client hung up, as it should.

    def states(self):
        return [body["state"] for _, body in self.requests if "state" in body]

    def errors(self):
        logs = [body for path, body in self.requests if path == "/v1/logs"]
        records = [log["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0] for log in logs]
        return [
            {one["key"]: one["value"]["stringValue"] for one in record["attributes"]}
            for record in records
        ]


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        mode = self.server.mode
        if body.get("state") == "run":
            time.sleep(self.server.run_delay)
        self.server.requests.append((self.path, body))
        if mode == "hang":
            time.sleep(30)
        elif mode == "rubbish":
            self.wfile.write(b"\x00\xff nonsense\r\n\r\n")
        elif mode == "drip-head":
            self.wfile.write(b"HTTP/1.1 200 OK\r\nx: ")
            while True:
                self.wfile.write(b"x")
                time.sleep(0.2)
        elif mode == "drip-body":
            self.wfile.write(b"HTTP/1.1 200 OK\r\ncontent-length: 1000000\r\n\r\n")
            while True:
                self.wfile.write(b"x")
                time.sleep(0.2)
        elif mode == "ok":
            self.answer(202, b"{}")
        else:
            self.answer(int(mode), b"\xff<html>")

    def do_GET(self):  # Only a redirect that is followed gets here.
        self.server.requests.append((self.path, {"state": "GET"}))
        self.answer(200, b"{}")

    def answer(self, status, body):
        self.send_response(status)
        if 300 <= status < 400:
            self.send_header("location", "/p/key/moved")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class Case(unittest.TestCase):
    def setUp(self):
        self.server = Receiver()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        init(dsn=self.server.dsn, env="test", uncaught=False)

    def script(self, code, **more):
        """Runs a program of its own, and returns it with the seconds it took."""
        env = {**os.environ, "HOOFBEAT_DSN": self.server.dsn, **more}
        begin = time.monotonic()
        done = subprocess.run(
            [sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=60
        )
        return done, time.monotonic() - begin


class Jobs(Case):
    def test_a_job_that_succeeds(self):
        @beat("nightly report/é", schedule="0 2 * * *", grace=60)
        def work(a, b=0):
            "Adds."
            return a + b

        self.assertEqual(work(3, b=4), 7)
        self.assertEqual((work.__name__, work.__doc__), ("work", "Adds."))
        (path, start), (_, end) = self.server.requests
        self.assertEqual(path, "/p/key/nightly%20report%2F%C3%A9")
        run = start.pop("run")
        self.assertEqual(
            start, {"env": "test", "state": "run", "schedule": "0 2 * * *", "grace": 60}
        )
        self.assertLess(end.pop("duration"), 1)
        self.assertEqual(end, {"env": "test", "state": "ok", "run": run})

    def test_numbers_that_are_made_from_the_result(self):
        def count(rows):
            return {"rows": len(rows), "share": float("nan")}

        @beat("job", rules="rows > 0", numbers=count)
        def work():
            return [1, 2]

        @beat("job", rules="rows > 0", numbers=count)
        async def work_async():
            return [1, 2]

        for run in (work, lambda: asyncio.run(work_async())):
            self.server.requests.clear()
            self.assertEqual(run(), [1, 2])
            (_, start), (_, end) = self.server.requests
            self.assertEqual((start["rules"], start.get("numbers")), ("rows > 0", None))
            self.assertEqual((end["state"], end.get("rules")), ("ok", None))
            self.assertEqual(end["numbers"], {"rows": 2, "share": "nan"})

    def test_numbers_of_a_block_and_by_hand(self):
        async def block():
            async with beat("job") as numbers:
                numbers["rows"] = 3

        with beat("job") as outer, beat("job") as inner:
            outer["rows"], inner["rows"] = 1, 2
        asyncio.run(block())
        ping("job", numbers={"rows": 4})
        with self.assertRaises(OSError), beat("job") as numbers:
            numbers["rows"] = 5
            raise OSError("no disk")
        ends = [body for _, body in self.server.requests if body.get("state") in ("ok", "fail")]
        sent = [end.get("numbers", {}).get("rows") for end in ends]
        self.assertEqual(sent, [2, 1, 3, 4, None])

    def test_numbers_that_are_added_while_they_are_sent(self):
        class Name(str):  # Stands in for a thread that adds one at the worst moment.
            def __str__(self):
                numbers["late"] = 1
                return "rows"

        with beat("job") as numbers:
            numbers[Name("rows")] = 5
        self.assertEqual(self.server.requests[-1][1]["numbers"], {"rows": 5})

    def test_numbers_do_not_use_up_a_generator(self):
        code = """if True:
            from hoofbeat import beat
            def rows():
                yield 1
                yield 2
            count = lambda rows: {"rows": sum(1 for _ in rows)}
            print(list(beat("job", numbers=count)(rows)()))"""
        done, _ = self.script(code)
        self.assertEqual((done.returncode, done.stdout), (0, "[1, 2]\n"), done.stderr)
        self.assertIn("was reported before it ran", done.stderr)

    def test_numbers_of_an_async_job_that_returns_a_generator(self):
        @beat("job", numbers=lambda _: {"rows": 5})
        async def work():
            return (row for row in [1, 2])

        self.assertEqual(list(asyncio.run(work())), [1, 2])
        self.assertEqual(self.server.requests[-1][1]["numbers"], {"rows": 5})

    def test_a_job_whose_numbers_cannot_be_made_has_still_finished(self):
        code = """if True:
            from hoofbeat import beat
            print(beat("job", numbers=lambda rows: {"rows": len(rows)})(lambda: 7)())"""
        done, _ = self.script(code)
        self.assertEqual((done.returncode, done.stdout), (0, "7\n"), done.stderr)
        self.assertIn("can't make the numbers of a job", done.stderr)
        self.assertEqual(self.server.states(), ["run", "ok"])
        done, _ = self.script("from hoofbeat import beat\nwith beat('job', numbers=len): pass")
        self.assertIn("numbers= only works on a function", done.stderr)

    def test_a_job_that_fails(self):
        error = TypeError("no disk")
        with self.assertRaises(TypeError) as caught:
            with beat("job"):
                try:
                    raise OSError("root")
                except OSError as cause:
                    raise error from cause
        self.assertIs(caught.exception, error)
        self.assertEqual(sorted(self.server.states()), ["fail", "run"])
        fail = next(body for _, body in self.server.requests if body.get("state") == "fail")
        self.assertEqual(fail["message"], "no disk")
        (sent,) = self.server.errors()
        self.assertEqual(sent["exception.type"], "TypeError")
        self.assertEqual((sent["hoofbeat.job"], sent["hoofbeat.run"]), ("job", fail["run"]))
        self.assertIn("OSError: root", sent["exception.stacktrace"])
        self.assertIn("test_a_job_that_fails", sent["exception.stacktrace"])

    def test_async_jobs(self):
        ticks = []

        async def tick():
            while True:
                ticks.append(time.monotonic())
                await asyncio.sleep(0.02)

        @beat("job")
        async def work():
            await asyncio.sleep(0.05)
            return 7

        async def fail():
            async with beat("job"):
                raise ValueError("async")

        async def main():
            ticker = asyncio.ensure_future(tick())
            self.assertEqual(await work(), 7)
            with self.assertRaisesRegex(ValueError, "async"):
                await fail()
            with self.assertRaises(asyncio.TimeoutError):
                await asyncio.wait_for(beat("job")(asyncio.sleep)(9), 0.1)
            ticker.cancel()

        self.server.run_delay = 0.5
        asyncio.run(main())
        flush()
        self.assertEqual(self.server.states(), ["run", "ok", "run", "fail", "run", "fail"])
        gaps = [after - before for before, after in zip(ticks, ticks[1:])]
        self.assertLess(max(gaps), 0.4, "the event loop goes on while a report is sent")

    def test_a_shared_beat_keeps_its_runs_apart(self):
        shared = beat("shared")

        def overlap(name, enter, leave, fail):
            with shared:
                enter.set()
                leave.wait(5)
                if fail:
                    raise ValueError(name)

        def ends():
            flush()
            sent = [body for _, body in self.server.requests if "state" in body]
            self.server.requests.clear()
            starts = [body["run"] for body in sent if body["state"] == "run"]
            return {starts.index(b["run"]): b["state"] for b in sent if b["state"] != "run"}

        entered, leave = [threading.Event(), threading.Event()], threading.Event()
        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(overlap, "first", entered[0], leave, True)
            entered[0].wait(5)
            while not self.server.requests:
                time.sleep(0.01)
            second = pool.submit(overlap, "second", entered[1], threading.Event(), False)
            entered[1].wait(5)
            leave.set()
            self.assertIsInstance(first.exception(), ValueError)
            second.result()
        self.assertEqual(ends(), {0: "fail", 1: "ok"})

        async def task(seconds, fail):
            async with shared:
                await asyncio.sleep(seconds)
                if fail:
                    raise ValueError

        async def main():
            first = asyncio.ensure_future(task(0.4, True))
            await asyncio.sleep(0.2)
            await asyncio.gather(first, task(0.6, False), return_exceptions=True)

        asyncio.run(main())
        self.assertEqual(ends(), {0: "fail", 1: "ok"})
        with shared, shared:
            pass
        self.assertEqual(ends(), {0: "ok", 1: "ok"})
        shared.__enter__()  # Ends in another thread than it started in.
        threading.Thread(target=shared.__exit__, args=(None, None, None)).start()
        while len(self.server.requests) < 2:
            time.sleep(0.01)
        self.assertEqual(ends(), {0: "ok"})

    def test_a_generator_that_is_closed_early(self):
        def rows():
            with beat("job"):
                yield 1
                yield 2

        unfinished = rows()
        next(unfinished)
        unfinished.close()
        self.assertEqual(self.server.states(), ["run", "ok"])

        self.server.requests.clear()
        abandoned = beat("job")(asyncio.sleep)(9)

        async def main():
            abandoned.send(None)

        asyncio.run(main())
        abandoned.close()  # As Python does with a task that nobody holds on to.
        flush()
        self.assertEqual(self.server.states(), ["run", "fail"], "it never finished")

    def test_an_async_function_that_is_destroyed_halfway(self):
        async def in_async_with():
            async with beat("job"):
                await asyncio.sleep(9)

        async def in_with():
            with beat("job"):
                await asyncio.sleep(9)

        async def rows():
            async with beat("job"):
                yield 1
                yield 2

        async def close_early():
            unfinished = rows()
            await unfinished.__anext__()
            await unfinished.aclose()

        for work, state in ((in_async_with, "fail"), (in_with, "fail"), (close_early, "ok")):
            self.server.requests.clear()
            loop = asyncio.new_event_loop()
            loop.set_exception_handler(lambda *_: None)  # "Task was destroyed but it is pending"
            task = loop.create_task(work())
            loop.call_later(0.2, loop.stop)
            loop.run_forever()
            loop.close()
            del task
            gc.collect()
            flush()
            self.assertEqual(self.server.states(), ["run", state], work.__name__)

    def test_exit_codes(self):
        for code, state in [(None, "ok"), (0, "ok"), (2, "fail"), ("no disk", "fail")]:
            self.server.requests.clear()
            with self.assertRaises(SystemExit), beat("job"):
                sys.exit(code)
            self.assertEqual(self.server.states(), ["run", state])

    def test_the_start_always_arrives_before_the_end(self):
        self.server.run_delay = 0.3

        def one(number):
            with beat(f"job-{number}"):
                return number

        shared = beat("shared")

        def many(_):
            with shared:
                time.sleep(0.01)

        with ThreadPoolExecutor(50) as pool:
            self.assertEqual(list(pool.map(one, range(200))), list(range(200)))
            list(pool.map(many, range(50)))
        seen = {}
        for _, body in self.server.requests:
            seen.setdefault(body["run"], []).append(body["state"])
        self.assertEqual(len(seen), 250)
        self.assertEqual({tuple(states) for states in seen.values()}, {("run", "ok")})

    def test_a_ping_waits_so_that_the_next_comes_after_it(self):
        ping("job", "run", run="1")
        ping("job", run="1", count=3)
        self.assertEqual(self.server.states(), ["run", "ok"])
        self.assertEqual(self.server.requests[1][1]["count"], 3)


class Trouble(Case):
    def run_job(self, most, sent):
        """The job's result and its error come through, in time, and `sent` requests were made."""
        self.server.requests.clear()
        begin = time.monotonic()
        self.assertEqual(beat("job")(lambda: 7)(), 7)
        self.assertLess(time.monotonic() - begin, most)
        states = self.server.states()
        if sent == LATE:  # The end waits behind its start, which can be tried a third time.
            self.assertIn(states, (LATE, [*LATE, "run"]))
        else:
            self.assertEqual(states, sent)
        error = ValueError("mine")
        begin = time.monotonic()
        with self.assertRaises(ValueError) as caught, beat("job"):
            raise error
        self.assertIs(caught.exception, error)
        self.assertLess(time.monotonic() - begin, most)

    def test_a_server_error_is_tried_twice(self):
        self.server.mode = "500"
        self.run_job(2, LATE)

    def test_what_failed_twice_is_sent_later_and_in_order(self):
        self.server.mode = "500"
        self.run_job(2, LATE)
        capture(ValueError("later"))
        flush()
        self.server.requests.clear()
        self.server.mode = "ok"
        time.sleep(2.5)
        self.assertEqual(self.server.states(), ["run", "ok", "run", "fail"])
        self.assertLess(self.server.requests[1][1]["duration"], 1, "without its time in line")
        self.assertEqual(len(self.server.errors()), 2)
        time.sleep(2.5)
        self.assertEqual(len(self.server.requests), 6, "once")
        with beat("job"):
            pass
        self.assertEqual(self.server.states()[4:], ["run", "ok"], "directly again")

    def test_a_refusal_is_not_tried_again(self):
        self.server.mode = "401"
        self.run_job(2, ["run", "ok"])

    def test_a_redirect_is_not_followed(self):
        for mode in ("301", "302", "303", "307", "308"):
            self.server.mode = mode
            self.run_job(2, ["run", "ok"])

    def test_rubbish(self):
        self.server.mode = "rubbish"
        self.run_job(2, LATE)

    def test_a_server_that_hangs(self):
        self.server.mode = "hang"
        self.run_job(8.5, LATE)

    def test_an_answer_that_never_ends(self):
        self.server.mode = "drip-head"
        self.run_job(8.5, ["run", "ok"])
        flush()
        begin = time.monotonic()
        flush()
        self.assertLess(time.monotonic() - begin, 1, "it is given up")
        self.server.mode = "drip-body"
        self.run_job(2, ["run", "ok"])

    def test_no_server(self):
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            init(dsn=f"http://key@127.0.0.1:{unused.getsockname()[1]}/1", uncaught=False)
            self.run_job(2, [])
        for dsn in ("nonsense", "ftp://key@example.com/1", "http://example.com/1", "http://[/1"):
            init(dsn=dsn, uncaught=False)
            self.run_job(1, [])

    def test_no_more_threads(self):
        self.server.process_request = self.server.process_request_thread
        with mock.patch.object(threading.Thread, "start", side_effect=RuntimeError):
            self.run_job(2, ["run", "ok"])

    def test_errors_never_pile_up(self):
        self.server.mode = "hang"
        begin = time.monotonic()
        for number in range(1000):
            capture(ValueError(number))
        self.assertLess(time.monotonic() - begin, 2)
        self.assertLessEqual(len(hoofbeat._sending), hoofbeat.MAX_ERRORS)
        flush()
        self.assertLess(time.monotonic() - begin, 9)

    def test_an_answer_that_never_ends_does_not_keep_its_place(self):
        self.server.mode = "drip-head"
        for number in range(150):
            capture(ValueError(number))
        time.sleep(hoofbeat.REQUEST + 0.5)
        self.server.mode = "ok"
        self.server.requests.clear()
        for number in range(150):
            capture(ValueError(number))
            time.sleep(0.02)
        flush()
        self.assertEqual(len(self.server.errors()), 150)
        self.assertEqual(len(hoofbeat._free) + len(hoofbeat._taken), hoofbeat.MAX_ERRORS)

    def test_a_long_message(self):
        ping("job", "fail", message="x" * 2_000_000)
        with self.assertRaises(ValueError), beat("job"):
            raise ValueError("x" * 2_000_000)
        sent = [body["message"] for _, body in self.server.requests if "message" in body]
        self.assertEqual([len(message) for message in sent], [10_000, 10_000])

    def test_a_number_that_is_not_one(self):
        for count in (float("nan"), float("inf"), 0):
            ping("job", count=count)
        self.assertEqual(
            [body for _, body in self.server.requests],
            [{"env": "test", "state": "ok", **more} for more in ({}, {}, {"count": 0})],
        )

    def test_a_burst_of_errors_stays_under_the_limit(self):
        self.server.mode = "hang"
        together = threading.Barrier(150)

        def one(number):
            together.wait()
            capture(ValueError(number))

        # Slow enough that all of them are past a check before the first is counted.
        slow = hoofbeat._text
        with mock.patch.object(hoofbeat, "_text", lambda value: time.sleep(0.05) or slow(value)):
            with ThreadPoolExecutor(150) as pool:
                list(pool.map(one, range(150)))
        self.assertEqual(len(hoofbeat._sending), 100)
        flush()
        self.server.mode = "ok"
        time.sleep(3)  # Those wait in line.
        self.server.requests.clear()
        for number in range(100):  # Every place is free again.
            capture(ValueError(number))
        flush()
        self.assertEqual(len(self.server.errors()), 100)

    def test_init_wins_over_the_automatic_one(self):
        hoofbeat._settings.clear()

        class Environment(dict):
            """Somebody calls init() while the first call reads the settings."""

            def get(self, name, default=None):
                if name == "HOOFBEAT_ENV" and "busy" not in self:
                    self["busy"] = "yes"
                    init(dsn=dsn, env="explicit", uncaught=False)
                return super().get(name, default)

        dsn = self.server.dsn
        with mock.patch.object(os, "environ", Environment(HOOFBEAT_DSN=dsn)):
            ping("job")
        ping("job")
        self.assertEqual([body["env"] for _, body in self.server.requests], ["explicit"] * 2)

    def test_odd_values(self):
        class Odd(Exception):
            def __str__(self):
                raise KeyError

        class Sealed(Exception):
            def __setattr__(self, *_):
                raise AttributeError

        for error in (None, "text", Odd(), Sealed("x"), ValueError("\ud83d" * 200_000), ValueError):
            capture(error, {"a": Odd(), "b": None, 3: True, "c": object()})
            flush()
        self.assertEqual(len(self.server.errors()), 6)
        self.assertEqual(self.server.errors()[0]["3"], "true")
        capture(ValueError("x"), "not a dictionary")
        ping("half an emoji \ud83d", grace=time)
        with self.assertRaises(Odd), beat(None):
            raise Odd
        self.assertEqual(self.server.states(), ["ok", "run", "fail"])

    def test_a_job_that_is_hidden_from_beat_gives_a_warning(self):
        done, _ = self.script(
            "import hoofbeat, asyncio\n"
            "async def work(): pass\n"
            "asyncio.run(hoofbeat.beat('job')(lambda: work())())"
        )
        self.assertIn("job was reported before it ran", done.stderr)
        done, _ = self.script(
            "import hoofbeat\n@hoofbeat.beat('job')\nasync def rows(): yield 1\nrows()"
        )
        self.assertIn("job was reported before it ran", done.stderr)


class Processes(Case):
    def test_uncaught_errors(self):
        done, _ = self.script(
            "import hoofbeat, sys, threading\n"
            "sys.excepthook = lambda *_: print('mine')\n"
            "threading.excepthook = lambda *_: print('mine too')\n"
            "hoofbeat.init(); hoofbeat.init()\n"
            "def work(): raise KeyError('thread')\n"
            "one = threading.Thread(target=work); one.start(); one.join()\n"
            "raise ValueError('main')"
        )
        self.assertEqual((done.returncode, done.stdout, done.stderr), (1, "mine too\nmine\n", ""))
        self.assertEqual(
            sorted((e["exception.type"], e["hoofbeat.uncaught"]) for e in self.server.errors()),
            [("KeyError", "true"), ("ValueError", "true")],
        )

    def test_an_error_that_was_reported_is_not_reported_again(self):
        done, _ = self.script("import hoofbeat\nwith hoofbeat.beat('job'): raise ValueError('x')")
        self.assertIn("ValueError: x", done.stderr)
        self.assertEqual(len(self.server.errors()), 1)
        self.script("import hoofbeat; hoofbeat.init(uncaught=False); raise ValueError")
        self.assertEqual(len(self.server.errors()), 1)

    def test_exit_sends_what_is_left_but_does_not_wait_forever(self):
        code = "import hoofbeat\nfor n in range(20): hoofbeat.capture(ValueError(n))"
        self.script(code)
        self.assertEqual(len(self.server.errors()), 20)
        self.server.mode = "drip-head"
        done, seconds = self.script(code)
        self.assertEqual(done.returncode, 0)
        self.assertLess(seconds, 10)

    def test_a_call_while_python_exits(self):
        done, _ = self.script(
            "import atexit, hoofbeat\natexit.register(lambda: hoofbeat.ping('late'))"
        )
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        self.assertEqual(self.server.states(), ["ok"])
        self.script(
            "import atexit\n"  # Registered before the SDK's own, so it runs after that.
            "atexit.register(lambda: hoofbeat.capture(ValueError('last')))\n"
            "import hoofbeat, time\n"
            "post = hoofbeat._post\n"  # A slow network, so that it can't arrive by luck.
            "hoofbeat._post = lambda *all: (time.sleep(0.5), post(*all))\n"
        )
        self.assertEqual([error["exception.message"] for error in self.server.errors()], ["last"])

    def test_a_cancelled_job_leaves_no_traceback(self):
        self.server.run_delay = 0.5
        done, _ = self.script(
            "import asyncio, hoofbeat\n"
            "async def main():\n"
            "    task = asyncio.ensure_future(hoofbeat.beat('job')(asyncio.sleep)(9))\n"
            "    await asyncio.sleep(0.1); task.cancel()\n"
            "asyncio.run(main())"
        )
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        self.assertEqual(self.server.states(), ["run", "fail"])

    def test_without_a_dsn_it_warns_once(self):
        done, _ = self.script(
            "import hoofbeat\nfor _ in range(3): hoofbeat.ping('job')", HOOFBEAT_DSN=""
        )
        self.assertEqual(done.stderr.count("HOOFBEAT_DSN is not set"), 1)

    def test_a_warning_never_shows_the_key(self):
        self.server.mode = "401"
        dsn = self.server.dsn.replace("key", "5ec2e7")
        done, _ = self.script("import hoofbeat; hoofbeat.ping('5ec2e7')", HOOFBEAT_DSN=dsn)
        self.assertIn("the server answered 401", done.stderr)
        self.assertNotIn("5ec2e7", done.stderr)

    @unittest.skipUnless(hasattr(os, "fork"), "needs fork")
    def test_a_child_that_imports_it_itself(self):
        done, _ = self.script(
            "import multiprocessing\n"
            "def work():\n"
            "    import hoofbeat, time\n"
            "    post = hoofbeat._post\n"  # A slow network, so that it can't arrive by luck.
            "    hoofbeat._post = lambda *all: (time.sleep(0.5), post(*all))\n"
            "    hoofbeat.capture(ValueError('child'))\n"
            "child = multiprocessing.get_context('fork').Process(target=work)\n"
            "child.start(); child.join()\n"
        )
        self.assertEqual(len(self.server.errors()), 1, done.stderr)

    @unittest.skipUnless(hasattr(os, "fork"), "needs fork")
    def test_fork(self):
        self.server.run_delay = 0.5
        done, seconds = self.script(
            "import hoofbeat, os, sys, multiprocessing, warnings\n"
            "warnings.simplefilter('ignore')\n"
            "hoofbeat.init()\n"
            "job = hoofbeat.beat('parent')\n"
            "job.__enter__()\n"  # Its start is still on its way during the forks.
            "forks = []\n"
            "for n in range(3):\n"
            "    forks.append(os.fork())\n"  # As gunicorn does.
            "    if not forks[-1]:\n"
            "        hoofbeat.capture(ValueError(n)); sys.exit()\n"
            "context = multiprocessing.get_context('fork')\n"
            "others = [context.Process(target=hoofbeat.capture, args=(KeyError(n),)) for n in range(3)]\n"
            "for other in others: other.start()\n"  # This also waits for those that have ended.
            "for other in others: other.join()\n"
            "for fork in forks: os.waitpid(fork, 0)\n"
            "job.__exit__(None, None, None)\n"
        )
        self.assertEqual(len(self.server.errors()), 6, done.stderr)
        self.assertEqual(self.server.states(), ["run", "ok"])
        self.assertLess(seconds, 6)


if __name__ == "__main__":
    unittest.main()
