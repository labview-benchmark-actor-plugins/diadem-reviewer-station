#!/usr/bin/env node
import { main } from '../src/agent-stdio.mjs';

process.exitCode = await main(process.argv.slice(2));
