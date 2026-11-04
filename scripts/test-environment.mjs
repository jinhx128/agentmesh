import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

// Keep the host's HOME untouched. Tests that explicitly configure a child HOME
// still exercise that configuration; all other workers share one disposable home.
const directory = process.env.AGENTMESH_TEST_HOME;
if (!directory) throw new Error("Run tests through scripts/run-node-tests.mjs");
const homedir = os.homedir;
os.homedir = () => (process.env.HOME ?? "") === process.env.AGENTMESH_TEST_ORIGINAL_HOME ? directory : homedir();
syncBuiltinESMExports();
