// @opencode-plugin: workspace-snapshot
// Standalone OpenCode v2 plugin injecting a <=1.5 KB workspace snapshot once per session.
import { Plugin } from '@opencode/plugin';

let snapModPromise = null;
function loadSnapMod() {
  if (!snapModPromise) {
    snapModPromise = (async () => {
      for (const rel of ['../hooks/workspace-snapshot-core.mjs', './workspace-snapshot-core.mjs', '../common/workspace-snapshot.mjs']) {
        try {
          return await import(new URL(rel, import.meta.url).href);
        } catch {}
      }
      return null;
    })();
  }
  return snapModPromise;
}

function isReadOnlyAgent(event) {
  const raw = event?.agent;
  const name = typeof raw === 'object' && raw ? (raw.id || raw.name || '') : (raw || '');
  return String(name).trim().toLowerCase() === 'advisor-readonly';
}

export default Plugin.define({
  id: 'workspace-snapshot',
  async setup(ctx) {
    const injectedSessions = new Set();

    await ctx.session.hook('context', async (event) => {
      if (
        !event?.sessionID
        || injectedSessions.has(event.sessionID)
        || isReadOnlyAgent(event)
        || process.env.WORKSPACE_SNAPSHOT_ENABLED === '0'
        || process.env.REVIEW_GATE_READONLY === '1'
        || process.env.REVIEW_GATE_READONLY === 'true'
      ) return;
      injectedSessions.add(event.sessionID);

      const mod = await loadSnapMod();
      if (!mod?.buildWorkspaceSnapshot) return;
      const cwd = ctx?.location?.directory
        || ctx?.location?.project?.directory
        || event.cwd
        || event.directory
        || event.workspaceRoot
        || process.cwd();
      const text = mod.buildWorkspaceSnapshot(cwd);
      if (text && Array.isArray(event.system)) {
        event.system.push({ type: 'text', text });
      }
    });
  }
});
