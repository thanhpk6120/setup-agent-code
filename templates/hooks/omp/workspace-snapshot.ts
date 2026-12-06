// @orca-managed-pi-extension
// Standalone SessionStart workspace-snapshot extension for OMP (Oh My Pi).
// Injects a <=1.5 KB workspace snapshot once per session without depending on Memorix.
interface PiContext {
  agent?: { name?: string };
  cwd?: string;
}
interface PiInstance {
  on(event: string, handler: (event: unknown, ctx?: PiContext) => unknown): void;
}

let snapModPromise: Promise<any> | null = null;
function loadSnapMod() {
  if (!snapModPromise) {
    snapModPromise = (async () => {
      for (const rel of ['../agent/hooks/workspace-snapshot-core.mjs', './workspace-snapshot-core.mjs', '../common/workspace-snapshot.mjs']) {
        try {
          return await import(new URL(rel, import.meta.url).href);
        } catch {}
      }
      return null;
    })();
  }
  return snapModPromise;
}

function isDisabled(ctx?: PiContext, event?: unknown): boolean {
  const ctxName = String(ctx?.agent?.name || '').trim().toLowerCase();
  if (ctxName === 'advisor-readonly') return true;
  if (event && typeof event === 'object') {
    const rawEv = (event as Record<string, unknown>).agent;
    const evName = typeof rawEv === 'object' && rawEv
      ? String((rawEv as Record<string, unknown>).id || (rawEv as Record<string, unknown>).name || '')
      : String(rawEv || '');
    if (evName.trim().toLowerCase() === 'advisor-readonly') return true;
  }
  return process.env.WORKSPACE_SNAPSHOT_ENABLED === '0'
    || process.env.REVIEW_GATE_READONLY === '1'
    || process.env.REVIEW_GATE_READONLY === 'true';
}

export default function (pi: PiInstance) {
  let injected = false;

  pi.on('session_start', (event: unknown, ctx?: PiContext) => {
    if (!isDisabled(ctx, event)) injected = false;
  });

  pi.on('before_agent_start', async (event: unknown, ctx?: PiContext) => {
    if (injected || isDisabled(ctx, event)) return;
    const mod = await loadSnapMod();
    if (!mod?.buildWorkspaceSnapshot) return;
    const obj = (event && typeof event === 'object') ? event as Record<string, unknown> : {};
    const cwd = ctx?.cwd || (typeof obj.cwd === 'string' ? obj.cwd : '') || process.cwd();
    const content = mod.buildWorkspaceSnapshot(cwd);
    if (!content) return;
    injected = true;
    return {
      message: {
        customType: 'workspace-snapshot',
        content,
        display: false
      }
    };
  });
}
