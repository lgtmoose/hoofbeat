"""Against the real server of this repository. Needs `node` (24) and `pnpm install`."""

import asyncio
import json
import os
import re
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

from hoofbeat import beat, capture, flush, init, ping

ROOT = Path(__file__).resolve().parents[3]


class Conformance(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        self.origin = f"http://localhost:{port}"
        env = {"PATH": os.environ["PATH"], "PORT": str(port), "HOOFBEAT_TOKEN": "conformance-token"}
        self.process = subprocess.Popen(
            ["node", str(ROOT / "server/src/main.ts")],
            env={**env, "HOOFBEAT_DATA": folder.name},
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self.stop)
        for line in self.process.stdout:
            if found := re.match(r"HOOFBEAT_DSN=(\S+)", line):
                return init(dsn=found[1], env="ci", release="1.2.3", service="shop")
        self.fail("the server didn't start")

    def stop(self):
        self.process.terminate()
        self.process.wait(20)
        self.process.stdout.close()

    def read(self, path):
        request = urllib.request.Request(
            f"{self.origin}/api/v1/{path}", headers={"Authorization": "Bearer conformance-token"}
        )
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request) as answer:
            return json.load(answer)

    def events(self, kind, count):
        """Events can be read about a second after they were accepted."""
        stop = time.monotonic() + 20
        while len(found := self.read(f"events?kind={kind}")["events"]) < count:
            self.assertLess(time.monotonic(), stop, f"only {len(found)} of {count} arrived")
            time.sleep(0.2)
        return found

    def test_a_broken_rule(self):
        with beat("import", rules="rows > 0") as numbers:
            numbers["rows"] = 0
        (job,) = self.read("jobs")["jobs"]
        self.assertIn("rows is 0 and must be > 0", job["state"]["reason"])

    def test_the_server_understands_it(self):
        with beat("good", schedule="0 2 * * *", timezone="America/New_York", grace=60, limit=600):
            pass

        def total(cart):
            return cart["price"] * 2

        def pay(cart):
            try:
                return total(cart)
            except KeyError as cause:
                raise RuntimeError(f"no total for {cart}") from cause

        with self.assertRaises(KeyError), beat("bad"):
            total({"id": 1})
        for number in (1, 2):  # The same error twice, with another message.
            try:
                pay({"id": number})
            except RuntimeError as error:
                capture(error, {"order.id": number})
        flush()

        jobs = {job["name"]: job for job in self.read("jobs")["jobs"]}
        self.assertEqual({name: job["state"]["status"] for name, job in jobs.items()},
                         {"good": "ok", "bad": "failing"})
        self.assertEqual((jobs["good"]["env"], jobs["good"]["config"]["schedule"],
                          jobs["good"]["config"]["timezone"], jobs["good"]["config"]["grace"],
                          jobs["good"]["config"]["limit"]),
                         ("ci", "0 2 * * *", "America/New_York", 60, 600))
        runs = {}
        for ping in reversed(self.events("ping", 4)):
            runs.setdefault((ping["type"], ping["data"]["run"]), []).append(ping["level"])
        self.assertEqual({name: levels for (name, _), levels in runs.items()},
                         {"good": ["run", "ok"], "bad": ["run", "fail"]})

        errors = self.events("error", 3)
        self.assertEqual(sorted(error["type"] for error in errors),
                         ["KeyError", "RuntimeError", "RuntimeError"])
        for error in errors:
            self.assertEqual((error["env"], error["release"], error["service"]),
                             ("ci", "1.2.3", "shop"))
        failed = next(error for error in errors if error["type"] == "KeyError")
        self.assertEqual(failed["data"]["attributes"]["hoofbeat.job"], "bad")
        self.assertIn(("bad", failed["data"]["attributes"]["hoofbeat.run"]), runs)

        issues = {issue["title"].split(":")[0]: issue for issue in self.read("issues")["issues"]}
        self.assertEqual({name: issue["count"] for name, issue in issues.items()},
                         {"KeyError": 1, "RuntimeError": 2})
        self.assertIn("total in test_conformance.py", issues["KeyError"]["place"])
        self.assertIn("pay in test_conformance.py", issues["RuntimeError"]["place"])

    @unittest.skipUnless(hasattr(asyncio, "TaskGroup"), "needs Python 3.11")
    def test_other_failures_in_a_task_group_are_other_issues(self):
        async def read_stock():
            return {}["sku"]

        async def pay():
            raise ValueError("refused")

        async def main(work):
            async with asyncio.TaskGroup() as group:
                group.create_task(work())

        for work in (read_stock, pay, pay):
            try:
                asyncio.run(main(work))
            except Exception as error:
                capture(error)
                flush()
        issues = self.read("issues")["issues"]
        self.assertEqual({issue["place"].split(" ")[0]: issue["count"] for issue in issues},
                         {"read_stock": 1, "pay": 2})

    def test_a_job_name_that_is_not_valid_text(self):
        ping("half \ud83d")
        self.assertEqual([job["name"] for job in self.read("jobs")["jobs"]], ["half ?"])


if __name__ == "__main__":
    unittest.main()
