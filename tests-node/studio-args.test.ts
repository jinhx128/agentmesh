import assert from "node:assert/strict";
import test from "node:test";

import { parseStudioArgs } from "../packages/app-server/src/args.js";

test("parseStudioArgs applies defaults and accepts explicit host and ephemeral port", () => {
  for (const [args, expected] of [
    [[], { host: "127.0.0.1", port: 4777 }],
    [["--host", "0.0.0.0", "--port", "6123"], { host: "0.0.0.0", port: 6123 }],
    [["--port", "0"], { host: "127.0.0.1", port: 0 }],
  ] as Array<[string[], { host: string; port: number }]>) {
    assert.deepEqual(parseStudioArgs(args), expected, args.join(" "));
  }
});

test("parseStudioArgs rejects invalid ports", () => {
  for (const port of ["abc", "65536", "-1"]) {
    assert.throws(() => parseStudioArgs(["--port", port]), /invalid --port/, port);
  }
});
