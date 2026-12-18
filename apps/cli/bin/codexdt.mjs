#!/usr/bin/env node
import { codexMain } from '../src/codex.mjs';
import { argumentsAsWritten } from '../src/runtime.mjs';

argumentsAsWritten();
process.exitCode = await codexMain(process.argv.slice(2));
