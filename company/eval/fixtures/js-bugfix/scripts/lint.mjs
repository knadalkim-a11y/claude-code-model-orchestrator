import fs from "node:fs";

const source = fs.readFileSync(new URL("../src/add.mjs", import.meta.url), "utf8");
if (source.includes("\t") || source.split("\n").some((line) => /\s+$/u.test(line))) {
  process.exitCode = 1;
}
