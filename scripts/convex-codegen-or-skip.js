#!/usr/bin/env node
// Explicit, trusted-CI-only Convex codegen entry point.
//
// The root postinstall hook no longer calls this script. Run it only through
// the `codegen:convex` script from the main-only CI codegen step, with
// ALLOW_CONVEX_CODEGEN=1 and a pinned production deploy key scoped to that
// step. Never invoke this from pull_request, develop, or staging workflows:
// `npx convex codegen` uploads functions to the configured deployment.
if (
  !process.argv.includes("--allow") ||
  process.env.ALLOW_CONVEX_CODEGEN !== "1"
) {
  console.log(
    "Skipping convex codegen: pass --allow with ALLOW_CONVEX_CODEGEN=1 from the trusted main-only CI step",
  );
  process.exit(0);
}

if (
  process.env.GITHUB_EVENT_NAME !== "push" ||
  process.env.GITHUB_REF !== "refs/heads/main"
) {
  console.log(
    "Skipping convex codegen: only trusted push to refs/heads/main is allowed",
  );
  process.exit(0);
}

if (!process.env.CONVEX_DEPLOY_KEY) {
  console.log("Skipping convex codegen: CONVEX_DEPLOY_KEY not set");
  process.exit(0);
}

const { execSync } = require("child_process");
execSync("pnpm exec convex codegen", { stdio: "inherit" });
