#!/usr/bin/env node
// Standalone SessionStart workspace-snapshot hook for Claude Code.
import { runSessionStartHook } from './workspace-snapshot-core.mjs';

void runSessionStartHook({ mode: 'claude' });
