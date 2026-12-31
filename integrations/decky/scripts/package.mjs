import { readFileSync, writeFileSync } from "node:fs";
import { zipSync } from "fflate";

// Allowlist files. Never include node_modules, the user service, settings or tests.
const paths = ["plugin.json", "package.json", "main.py", "dist/index.js"];
const files = Object.fromEntries(paths.map(path => [
    "Carryover/" + path,
    [readFileSync(path), { mtime: new Date(2020, 0, 1) }],
]));
writeFileSync("dist/Carryover.zip", zipSync(files));
