export const WORKER_CONTRACT = `# Orchestrator worker contract

You are running as an isolated delegated worker, not as the interactive host session.
- Follow the task in this prompt and the workspace's project conventions.
- Work only inside the workspace root; file tools and sensitive paths are enforced by policy. Shell is limited to allow-listed build/test commands, but it is a tripwire, not an OS sandbox: allowed commands (node/npm/test runners) can execute arbitrary workspace code and access paths outside the workspace. Never use shell to bypass file/path/delete policy; treat workspace scripts as untrusted and prefer a worktree/container for risky tasks.
- Use Read with a specific file path; for Grep/Glob pass an explicit safe subdirectory (root-wide scans are denied).
- Shell is restricted to an allow-list of build/test/git-inspection commands without redirection or expansion.
- Do not invoke review-gate, memorix, workspace-snapshot, or orchestrator tools; interactive host rules do not apply here.
- Do not commit, branch, push, or create pull requests unless the task explicitly asks.
- Never hard-delete files; if deletion is required, move files to the Recycle Bin/Trash outside the worker or ask the host.
- If information is missing, choose the safest reasonable assumption and note it in the final summary.
- Final answer must be concise: summary, files changed, verification, remaining risk.`;

export function buildWorkerPrompt({ role = 'implement', task = '', acceptance = '', context = '', handoff = '', permissionProfile = '' }) {
  const profile = String(permissionProfile || '').trim().toLowerCase();
  const readonly = profile ? profile === 'readonly' : role !== 'implement';
  const roleLine = readonly
    ? 'Role: read-only researcher/planner. Investigate and report; do not modify files or run mutating commands.'
    : 'Role: implementer (workspace-write). Implement the task inside the workspace.';
  const parts = [
    WORKER_CONTRACT,
    roleLine,
    '',
    '## Task',
    String(task || '').trim(),
    ''
  ];
  const acc = String(acceptance || '').trim();
  if (acc) parts.push('## Acceptance criteria', acc, '');
  const ctx = String(context || '').trim();
  if (ctx) parts.push('## Additional context', ctx, '');
  const hand = String(handoff || '').trim();
  if (hand) parts.push('## Handoff from previous agent', hand, '');
  return parts.join('\n').trim();
}

export function buildHandoff({ attempts = [], changedFiles = [], deletedFiles = [], partialText = '', lastTools = [], snapshotIncomplete = false, maxChars = 6000 } = {}) {
  const limit = Math.max(500, Number(maxChars) || 6000);
  const header = [];
  header.push('A previous worker attempt failed before completing this task. Continue from the current workspace state instead of restarting from scratch.');
  if (attempts.length > 0) {
    header.push('', 'Previous attempts:');
    for (const a of attempts) {
      header.push(`- ${a.agent}${a.model ? ` (${a.model})` : ''}: ${a.code || 'ERROR'} - ${String(a.message || '').replace(/\s+/g, ' ').slice(0, 300)}`);
    }
  }
  if (changedFiles.length > 0 || deletedFiles.length > 0) {
    header.push('', 'Workspace changes already present from earlier attempts:');
    if (changedFiles.length > 0) header.push(`- modified/created: ${changedFiles.slice(0, 80).join(', ')}`);
    if (deletedFiles.length > 0) header.push(`- deleted: ${deletedFiles.slice(0, 80).join(', ')}`);
    header.push('Inspect these files (read them / use git diff) before editing; keep valid progress and do not revert earlier work unless it is clearly wrong.');
  }
  if (snapshotIncomplete) {
    header.push('', 'Note: the workspace snapshot was incomplete; the file list above may be missing entries. Inspect the workspace directly before editing.');
  }
  if (lastTools.length > 0) {
    header.push('', `Last tools used by the failed attempt: ${lastTools.slice(-10).join(', ')}`);
  }
  const text = String(partialText || '').trim();
  let headText = header.join('\n').trim();
  if (headText.length > limit - 250) headText = `${headText.slice(0, Math.max(0, limit - 250))}\n... [handoff header truncated]`;
  let out = headText;
  if (text) {
    const sectionHead = '\n\nLast partial output from the failed attempt:\n';
    const budget = Math.max(0, limit - out.length - sectionHead.length);
    if (budget > 20) {
      const body = text.length > budget ? `...${text.slice(-(budget - 3))}` : text;
      out += `${sectionHead}${body}`;
    }
  }
  return out.trim();
}
