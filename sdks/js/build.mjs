// Runs after tsc. Its declarations import "./core.ts", which TypeScript before 5.0 can't follow.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

for (const folder of ["dist", "dist/esm"])
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".d.ts"))) {
    const text = readFileSync(`${folder}/${file}`, "utf8");
    writeFileSync(`${folder}/${file}`, text.replace(/(["']\.\/[\w-]+)\.ts(?=["'])/g, "$1.js"));
  }
// The rest of the package is CommonJS.
writeFileSync("dist/esm/package.json", '{ "type": "module", "sideEffects": false }\n');
