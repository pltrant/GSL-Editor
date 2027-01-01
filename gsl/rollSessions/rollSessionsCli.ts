/**
 * Entry point of the roll sessions tool, bundled to
 * gsl/rollSessions/rollSessions.bundle.js by `npm run compile`. Not part of
 * the MCP server, the extension or the Dev upload tool.
 *
 *   --config <loginConfig.json> <server>...
 *
 * GSL_PASSWORD comes from the environment. Debug logging never turns on
 * here, since it would record the login.
 */

import { runRollSessions } from "./rollSessions";

runRollSessions(process.argv.slice(2), {
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
})
    // Exits once the last answer is written out.
    .then((code) => process.stdout.write("", () => process.exit(code)));
