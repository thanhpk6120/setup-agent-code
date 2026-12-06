#!/usr/bin/env node
// Standalone SessionStart workspace-snapshot hook for Antigravity CLI & App.
import { runSessionStartHook } from './workspace-snapshot-core.mjs';

void runSessionStartHook({ mode: 'antigravity' });
