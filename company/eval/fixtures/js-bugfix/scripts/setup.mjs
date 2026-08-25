import fs from "node:fs";

fs.writeFileSync(
  new URL("../src/add.mjs", import.meta.url),
  "export function add(left, right) {\n  return left - right;\n}\n",
  "utf8"
);
