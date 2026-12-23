import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const tags = ["v0.9.0", "v0.10.0", "v1.0.0-beta.1", "v1.2.3foo", "v2"];
const run = (tag, others = tags) =>
  spawnSync("scripts/newest.sh", [tag], {
    input: others.map((other) => `refs/tags/${other}\n`).join(""),
    encoding: "utf8",
  });

test("only the highest version that isn't a test version becomes latest", () => {
  for (const tag of ["v0.10.0", "v0.11.0", "v10.0.0"])
    assert.equal(run(tag).stdout, "newest=true\n", tag);
  for (const tag of ["v0.9.0", "v0.9.1", "v1.0.0-beta.1", "v9.0.0-rc.1"])
    assert.equal(run(tag).stdout, "newest=false\n", tag);
  assert.equal(run("v0.1.0", []).stdout, "newest=true\n");
  assert.equal(run("v0.1.0-beta.1", []).stdout, "newest=false\n");
});

test("a tag that isn't a version stops the release", () => {
  for (const tag of [
    "v1.2.3foo",
    "v1.2",
    "v01.2.3",
    "v1.2.3-",
    "v1.2.3-a..b",
    "v1.2.3+x",
    "1.2.3",
  ]) {
    const { status, stdout } = run(tag);
    assert.deepEqual([status, stdout], [1, ""], tag);
  }
});
