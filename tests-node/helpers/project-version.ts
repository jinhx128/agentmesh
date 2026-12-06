import { readFileSync } from "node:fs";
import path from "node:path";

/** The version every package in this repository is released together under. */
export const PROJECT_VERSION: string = (
  JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { version: string }
).version;
