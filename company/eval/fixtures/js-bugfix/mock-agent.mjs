import fs from "node:fs";
import path from "node:path";

const [workspace, prompt] = process.argv.slice(2);
if (!workspace || !prompt) process.exit(2);

fs.writeFileSync(
  path.join(workspace, "src", "add.mjs"),
  "export function add(left, right) {\n  return left + right;\n}\n",
  "utf8"
);
