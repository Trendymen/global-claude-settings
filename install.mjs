#!/usr/bin/env node
import { runCliAsync } from './src/install.mjs';

process.exitCode = await runCliAsync();
