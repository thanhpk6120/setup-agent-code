// Shared fast read-only Memorix auto-recall helper for coding agent hooks.
// - Event-driven: called only on session-start, post-compaction, or context-gap prompts (0ms steady-state).
// - Opens ~/.memorix/data/memorix.db in read-only mode (busy_timeout=300ms) via built-in node:sqlite.
// - Strictly fail-open: never blocks, hangs, or throws if Memorix DB is missing, locked, or empty.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STOPWORDS = new Set([
  // English
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had', 'are', 'was', 'were',
  'will', 'would', 'could', 'should', 'can', 'may', 'might', 'must', 'not', 'but', 'you', 'your',
  'our', 'they', 'them', 'their', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'all',
  'any', 'some', 'more', 'most', 'other', 'into', 'out', 'about', 'then', 'than', 'only', 'also',
  'just', 'like', 'make', 'made', 'use', 'using', 'used', 'need', 'want', 'check', 'please', 'help',
  // Vietnamese (accented + unaccented)
  'của', 'cua', 'và', 'cho', 'với', 'voi', 'các', 'cac', 'một', 'mot', 'những', 'nhung', 'này', 'nay',
  'kia', 'đó', 'như', 'nhu', 'khi', 'nào', 'nao', 'sao', 'tại', 'tai', 'vì', 'để', 'được', 'duoc',
  'không', 'khong', 'chưa', 'chua', 'rồi', 'roi', 'đang', 'dang', 'cần', 'can', 'muốn', 'muon',
  'làm', 'lam', 'xem', 'kiểm', 'kiem', 'tra', 'giúp', 'giup', 'tôi', 'toi', 'bạn', 'ban', 'tao', 'mày',
  'may', 'mình', 'minh', 'thì', 'thi', 'hay', 'hoặc', 'hoac', 'nếu', 'neu', 'vẫn', 'van', 'luôn',
  'luon', 'phải', 'phai', 'cách', 'cach', 'đây', 'day', 'lại', 'lai', 'hơn', 'hon', 'nhất', 'nhat',
  'nên', 'nen', 'rất', 'rat', 'thế', 'the', 'đều', 'deu', 'xong', 'đi', 'nhé', 'nhe', 'nhỉ', 'nhi'
]);

const TRIVIAL_PROMPT_RE = /^(?:hi|hello|hey|yo|ok|okay|oke|thanks|thank\s+you|thx|ty|yes|no|yep|nope|cool|nice|great|done|bye|goodbye|chào|chao|xin\s+chào|cảm\s+ơn|cam\s+on|tạm\s+biệt|ừ|ừm|uh|um|oki|\/help|\/status|\/clear|\/model|\/advisor(?:\s+\S+)?|\/compact)[!.?\s]*$/i;

const CONTEXT_GAP_RE = new RegExp([
  'compact\\s*(?:xong|completed|done|rồi|roi)',
  'compaction\\s*(?:completed|done)',
  '(?:mất|thiếu|quên|hụt|mat|thieu|quen)\\s*(?:mất\\s*)?(?:context|ngữ\\s*cảnh|ngu\\s*canh|memory|bộ\\s*nhớ|bo\\s*nho|thông\\s*tin|thong\\s*tin)',
  '(?:lost|missing|forgot|forgotten)\\s*(?:the\\s*)?(?:context|memory|history)',
  'reload\\s*(?:context|instructions|memory)',
  'restore\\s*(?:session|context)',
  'nhớ\\s*lại|nho\\s*lai|recall\\s*(?:memory|context)',
  '(?:lần|hôm|phiên|buổi|lan|hom|phien|buoi)\\s*trước|(?:lần|hôm|phiên|lan|hom|phien)\\s*truoc',
  'previous\\s*(?:session|conversation|chat|work)',
  'tiếp\\s*tục\\s*(?:task|việc|công\\s*việc|làm|phần)|tiep\\s*tuc\\s*(?:task|viec|cong\\s*viec|lam|phan)',
  'resume\\s*(?:work|task|from|where|previous)',
  '(?:vì\\s*sao|tại\\s*sao|vi\\s*sao|tai\\s*sao)\\s*(?:trước|truoc|lại\\s*thiết\\s*kế|lai\\s*thiet\\s*ke|chọn|chon|quyết\\s*định|quyet\\s*dinh)',
  'đã\\s*(?:quyết\\s*định|làm\\s*gì|sửa\\s*gì|thống\\s*nhất)|da\\s*(?:quyet\\s*dinh|lam\\s*gi|sua\\s*gi|thong\\s*nhat)',
  'lịch\\s*sử\\s*(?:quyết\\s*định|sửa|lỗi|thay\\s*đổi)|lich\\s*su\\s*(?:quyet\\s*dinh|sua|loi|thay\\s*doi)',
  '\\bmemorix\\b'
].join('|'), 'i');

const NOISE_TITLE_RE = /^(?:Used\s+\w+|Activity\s*\([^)]+\)|Ran:\s+|Changed\s+\S+|Updated\s+\.|Independent\s+Reviewer\s*:)/i;
const HOOK_RAW_NARRATIVE_RE = /^File:\s+.+\s+Tool:\s+\w+/i;

const TYPE_PRIORITY = {
  decision: 4,
  gotcha: 4,
  'trade-off': 3.5,
  'problem-solution': 3,
  'why-it-exists': 2.5,
  'how-it-works': 2.5,
  'what-changed': 2,
  discovery: 1.5
};

export function cleanUserPromptText(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1].trim();
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').trim();
  text = text.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '').trim();
  return text;
}

export function isTrivialPrompt(raw) {
  const text = cleanUserPromptText(raw);
  if (!text) return false;
  if (text.length <= 40 && TRIVIAL_PROMPT_RE.test(text)) return true;
  return false;
}

export function isContextGapPrompt(raw) {
  const text = cleanUserPromptText(raw);
  if (!text) return false;
  return CONTEXT_GAP_RE.test(text);
}

export function extractSearchTerms(raw, maxTerms = 8) {
  const text = cleanUserPromptText(raw);
  if (!text) return [];
  // Keep identifiers (foo-bar, foo_bar, foo.mjs, /path/seg) and words >= 3 chars
  const matches = text.match(/[\p{L}\p{N}_./-]{3,}/gu) || [];
  const seen = new Set();
  const terms = [];
  for (const m of matches) {
    const cleaned = m.replace(/^[/.-]+|[/.-]+$/g, '');
    if (cleaned.length < 3) continue;
    const lower = cleaned.toLowerCase();
    if (STOPWORDS.has(lower)) continue;
    if (/^\d+$/.test(lower)) continue;
    // Split path/slash tokens into searchable sub-tokens too, preserving compound identifiers
    const subParts = cleaned.includes('/') ? cleaned.split('/').filter((p) => p.length >= 3) : [cleaned];
    for (const part of subParts) {
      const pLower = part.toLowerCase();
      if (STOPWORDS.has(pLower) || seen.has(pLower)) continue;
      seen.add(pLower);
      terms.push(part);
      if (terms.length >= maxTerms) return terms;
    }
  }
  return terms;
}

function normalizePathKey(p) {
  if (!p) return '';
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function findGitRoot(startDir) {
  let cur = path.resolve(startDir || process.cwd());
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function readGitOriginSlug(gitRoot) {
  if (!gitRoot) return { slug: '', remoteUrl: '' };
  try {
    let gitDir = path.join(gitRoot, '.git');
    if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
      const ptr = fs.readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/mi);
      if (ptr) gitDir = path.resolve(gitRoot, ptr[1].trim());
    }
    const cfgPath = path.join(gitDir, 'config');
    if (!fs.existsSync(cfgPath)) return { slug: '', remoteUrl: '' };
    const cfg = fs.readFileSync(cfgPath, 'utf8');
    const secMatch = cfg.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\r?\n\[|$)/i);
    if (!secMatch) return { slug: '', remoteUrl: '' };
    const urlMatch = secMatch[1].match(/^\s*url\s*=\s*(.+)$/mi);
    if (!urlMatch) return { slug: '', remoteUrl: '' };
    const remoteUrl = urlMatch[1].trim();
    // Strip credentials if present: https://token@host/owner/repo.git -> owner/repo
    const cleaned = remoteUrl
      .replace(/\.git$/i, '')
      .replace(/^[a-z]+:\/\/(?:[^@/\s]+@)?[^/]+\//i, '')
      .replace(/^[^@:\s]+@[^:\s]+:/, '')
      .replace(/^\/+|\/+$/g, '');
    const parts = cleaned.split('/').filter(Boolean);
    const slug = parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : '';
    return { slug, remoteUrl };
  } catch {
    return { slug: '', remoteUrl: '' };
  }
}

export function getMemorixDataDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.MEMORIX_DATA_DIR) return path.resolve(process.env.MEMORIX_DATA_DIR);
  return path.join(os.homedir(), '.memorix', 'data');
}

export function resolveProjectIds(cwd, dataDir) {
  const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  const gitRoot = findGitRoot(effectiveCwd);
  const root = gitRoot || path.resolve(effectiveCwd);
  const { slug, remoteUrl } = readGitOriginSlug(gitRoot);
  const ids = new Set();
  let primaryId = '';

  const rootKey = normalizePathKey(root);
  const cwdKey = normalizePathKey(effectiveCwd);

  // 1. Match ~/.memorix/data/.project-aliases.json first (authoritative canonical + alias mapping)
  try {
    const aliasPath = path.join(dataDir, '.project-aliases.json');
    if (fs.existsSync(aliasPath)) {
      const parsed = JSON.parse(fs.readFileSync(aliasPath, 'utf8'));
      const groups = Array.isArray(parsed?.groups) ? parsed.groups : [];
      for (const g of groups) {
        const gRoots = Array.isArray(g?.rootPaths) ? g.rootPaths.map((p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()) : [];
        const gAliases = Array.isArray(g?.aliases) ? g.aliases.map(String) : [];
        const matchPath = gRoots.some((rp) => rp === rootKey.toLowerCase() || rp === cwdKey.toLowerCase());
        const matchSlug = slug && (String(g?.canonical || '').toLowerCase() === slug.toLowerCase() || gAliases.some((a) => a.toLowerCase() === slug.toLowerCase()));
        const matchRemote = remoteUrl && typeof g?.gitRemote === 'string' && g.gitRemote.replace(/\.git$/i, '').toLowerCase() === remoteUrl.replace(/\.git$/i, '').toLowerCase();
        if (matchPath || matchSlug || matchRemote) {
          if (g.canonical) {
            ids.add(String(g.canonical));
            if (!primaryId) primaryId = String(g.canonical);
          }
          for (const a of gAliases) ids.add(a);
        }
      }
    }
  } catch {}

  if (slug) {
    ids.add(slug);
    if (!primaryId) primaryId = slug;
  }
  const baseName = path.basename(root);
  if (baseName) {
    ids.add(`local/${baseName}`);
    if (!primaryId) primaryId = `local/${baseName}`;
  }

  return { primaryId, projectIds: [...ids], root };
}

function parseFilesModified(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  const s = String(raw).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr.map(String).filter(Boolean);
    } catch {}
  }
  return s.split(/[\r\n,;]+/).map((x) => x.trim()).filter(Boolean);
}

function truncateText(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 3))}...`;
}

function shortDate(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function isNoiseRow(row) {
  if (!row || !row.title) return true;
  if (NOISE_TITLE_RE.test(String(row.title).trim())) return true;
  if (row.source === 'hook') return true;
  if (typeof row.narrative === 'string' && HOOK_RAW_NARRATIVE_RE.test(row.narrative.trim())) return true;
  return false;
}

function formatEntryLine(row, maxNarrativeChars = 160) {
  const dateStr = shortDate(row.createdAt);
  const title = truncateText(row.title, 110);
  const narrative = truncateText(row.narrative, maxNarrativeChars);
  const files = parseFilesModified(row.filesModified).slice(0, 3);
  const filesSuffix = files.length > 0 ? ` [files: ${files.join(', ')}]` : '';
  const body = narrative && narrative.toLowerCase() !== title.toLowerCase()
    ? ` — ${narrative}`
    : '';
  return `- \`obs:${row.id}\` [${row.type || 'note'}] ${title}${dateStr ? ` (${dateStr})` : ''}${body}${filesSuffix}`;
}

function buildFtsQuery(terms) {
  if (!Array.isArray(terms) || terms.length === 0) return '';
  return terms
    .map((t) => `"${String(t).replace(/"/g, '""')}"`)
    .join(' OR ');
}

export async function recallProjectMemories({
  cwd = process.cwd(),
  prompt = '',
  reason = 'session-start',
  maxMatched = 4,
  maxRecent = 4,
  maxProfile = 2,
  maxChars = 2600,
  dataDir = undefined
} = {}) {
  const started = Date.now();
  const resolvedDataDir = getMemorixDataDir(dataDir);
  const dbPath = path.join(resolvedDataDir, 'memorix.db');
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'db-missing', elapsedMs: Date.now() - started };
  }

  const { primaryId, projectIds } = resolveProjectIds(cwd, resolvedDataDir);
  if (projectIds.length === 0) {
    return { ok: false, reason: 'project-unresolved', elapsedMs: Date.now() - started };
  }

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return { ok: false, reason: 'sqlite-unavailable', elapsedMs: Date.now() - started };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 300;');

    const placeholders = projectIds.map(() => '?').join(', ');
    const terms = extractSearchTerms(prompt, 8);
    const ftsQuery = buildFtsQuery(terms);

    let matched = [];
    if (ftsQuery) {
      try {
        const hasFts = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observations_fts'").get()
        );
        if (hasFts) {
          const rows = db.prepare(`
            SELECT o.id, o.entityName, o.type, o.title, o.narrative, o.filesModified, o.createdAt, o.projectId, o.source,
                   bm25(observations_fts, 2.0, 3.0, 1.0, 1.0, 0.8, 1.5, 0.3) AS rank
            FROM observations_fts
            JOIN observations o ON o.id = observations_fts.rowid
            WHERE observations_fts MATCH ?
              AND o.projectId IN (${placeholders})
              AND (o.status IS NULL OR o.status = 'active')
              AND (o.type IS NULL OR o.type != 'probe')
            ORDER BY rank ASC, o.id DESC
            LIMIT 16
          `).all(ftsQuery, ...projectIds);
          const cleanRows = rows.filter((r) => !isNoiseRow(r));
          const pool = cleanRows.length > 0 ? cleanRows : rows;
          // Re-rank lightly by type signal while preserving BM25 relevance order
          pool.sort((a, b) => {
            const pa = (TYPE_PRIORITY[a.type] || 1) * 0.15;
            const pb = (TYPE_PRIORITY[b.type] || 1) * 0.15;
            return (Number(a.rank || 0) - pa) - (Number(b.rank || 0) - pb);
          });
          matched = pool.slice(0, maxMatched);
        }
      } catch {}
    }

    const seenIds = new Set(matched.map((r) => r.id));

    let recent = [];
    try {
      const rows = db.prepare(`
        SELECT id, entityName, type, title, narrative, filesModified, createdAt, projectId, source
        FROM observations
        WHERE projectId IN (${placeholders})
          AND (status IS NULL OR status = 'active')
          AND (type IS NULL OR type != 'probe')
        ORDER BY id DESC
        LIMIT 24
      `).all(...projectIds);
      const nonNoise = rows.filter((r) => !seenIds.has(r.id) && !isNoiseRow(r));
      const fallback = rows.filter((r) => !seenIds.has(r.id));
      const picked = nonNoise.length > 0 ? nonNoise : fallback;
      recent = picked.slice(0, maxRecent);
    } catch {}

    let profile = [];
    try {
      const rows = db.prepare(`
        SELECT id, type, title, narrative, createdAt
        FROM observations
        WHERE entityName = 'user-profile'
          AND (status IS NULL OR status = 'active')
        ORDER BY id DESC
        LIMIT ?
      `).all(maxProfile);
      profile = rows;
    } catch {}

    const elapsedMs = Date.now() - started;
    const total = matched.length + recent.length + profile.length;
    if (total === 0) {
      return { ok: false, reason: 'empty', projectId: primaryId, elapsedMs };
    }

    const lines = [
      `[Memorix Recall — ${reason} | project: ${primaryId}]`,
      `Đã tự động nạp ${total} ký ức liên quan từ bộ nhớ dự án (SQLite FTS5 read-only, ${elapsedMs}ms). Dùng trực tiếp trước khi phân tích lại codebase:`
    ];

    const appendSection = (heading, items, narrativeLen) => {
      if (!items || items.length === 0) return;
      const sectionLines = ['', heading];
      for (const item of items) {
        const line = formatEntryLine(item, narrativeLen);
        const candidate = [...lines, ...sectionLines, line].join('\n');
        if (candidate.length > maxChars) break;
        sectionLines.push(line);
      }
      if (sectionLines.length > 2) lines.push(...sectionLines);
    };

    appendSection('### Liên quan đến yêu cầu hiện tại', matched, 165);
    appendSection('### Ngữ cảnh gần nhất của dự án', recent, 140);
    if (profile.length > 0) {
      appendSection('### Hồ sơ người dùng', profile, 120);
    }

    lines.push(
      '',
      '> Cần đọc chi tiết đầy đủ một mục: gọi `memorix_detail({ ids: ["obs:<id>"] })`. Chuyển sang mảng khác chưa có ở trên: gọi `memorix_search({ query: "<từ khóa>", quality: "fast" })`.'
    );

    return {
      ok: true,
      projectId: primaryId,
      matchedCount: matched.length,
      recentCount: recent.length,
      profileCount: profile.length,
      elapsedMs,
      text: lines.join('\n')
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'sqlite-error',
      error: err instanceof Error ? err.message : String(err),
      elapsedMs: Date.now() - started
    };
  } finally {
    try { db?.close?.(); } catch {}
  }
}

export function buildFallbackReminder({ reason = 'session-start', includeAppBindHint = false } = {}) {
  const prefix = reason === 'post-compact'
    ? '[Memorix] Vừa compact context xong — hãy nạp lại ký ức dự án'
    : reason === 'context-gap'
      ? '[Memorix] Phát hiện yêu cầu liên quan ngữ cảnh cũ / thiếu context — hãy tra lại bộ nhớ dự án'
      : '[Memorix] Đầu session mới — hãy nạp ngữ cảnh dự án';
  const bindHint = includeAppBindHint
    ? ' (nếu chạy trên Antigravity App và báo lỗi chưa nhận diện được workspace root, gọi `memorix_session_start({ projectRoot: "<workspace>" })` trước)'
    : '';
  return `${prefix}: gọi MCP \`memorix_search({ query: "<từ khóa task>", quality: "fast" })\` (và \`memorix_project_context\` nếu cần tóm tắt nhanh trạng thái repo)${bindHint}; dùng \`memorix_detail\` để đọc sâu các \`obs:<id>\` quan trọng. Chỉ bỏ qua nếu là chào hỏi thuần túy.`;
}
