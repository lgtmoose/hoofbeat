// The server stays small on purpose. Raising the limit needs a reason in the pull request.
import { readdirSync, readFileSync } from "node:fs";

const LIMIT = 15_000;
const lines = readdirSync("server/src", { recursive: true, encoding: "utf8" })
  .filter((file) => /\.(ts|js|css)$/.test(file))
  .reduce(
    (sum, file) => sum + readFileSync(`server/src/${file}`, "utf8").split("\n").length - 1,
    0,
  );
console.log(`Server: ${lines} lines of ${LIMIT}.`);
if (lines > LIMIT) process.exit(1);
