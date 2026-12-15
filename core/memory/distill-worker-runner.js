#!/usr/bin/env node
'use strict';

const { runDistillWorker } = require('./distill-worker');

function parseRunnerArgs(argv) {
  let cwd = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--cwd' && argv[i + 1]) {
      cwd = argv[i + 1];
      i += 1;
    }
  }
  return { cwd };
}

async function main() {
  const { cwd } = parseRunnerArgs(process.argv.slice(2));
  await runDistillWorker({
    cwd,
    env: process.env,
    allowRunnerEntry: true,
  });
}

main().catch((err) => {
  if (process.env.HARNESS_DEBUG === '1') {
    process.stderr.write(`[harness:distill-worker-runner] ${err && err.message ? err.message : String(err)}\n`);
  }
  // Background worker is strictly fail-silent.
  process.exitCode = 0;
});
