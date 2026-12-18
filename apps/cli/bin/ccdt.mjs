#!/usr/bin/env node
import { main } from '../src/main.mjs';
import { argumentsAsWritten } from '../src/runtime.mjs';

argumentsAsWritten();
if (process.argv[2] === '--codexdt') {
  const { codexMain } = await import('../src/codex.mjs');
  process.exitCode = await codexMain(process.argv.slice(3));
} else process.exitCode = await main(process.argv.slice(2));
