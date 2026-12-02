#!/usr/bin/env node
// Stand-in for `gh`: records calls to FAKE_GH_LOG; `pr view` finds nothing until a PR was "created".
import * as fs from "node:fs";
const args = process.argv.slice(2);
const log = process.env.FAKE_GH_LOG;
fs.appendFileSync(log, JSON.stringify(args) + "\n");
const created = fs.readFileSync(log, "utf8").includes('"create"');
if (args[0] === "pr" && args[1] === "view") {
  if (created && !args.includes("--fail-view")) { console.log("https://example.com/demo/demo-app/pull/7"); process.exit(0); }
  console.error("no pull requests found"); process.exit(1);
}
if (args[0] === "pr" && args[1] === "create") {
  if (process.env.FAKE_GH_FAIL) { console.error("GraphQL: denied"); process.exit(1); }
  console.log("https://example.com/demo/demo-app/pull/7"); process.exit(0);
}
process.exit(0);
