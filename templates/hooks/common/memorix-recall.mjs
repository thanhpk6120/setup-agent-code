// Shared fast read-only Memorix auto-recall helper for coding agent hooks.
// - Event-driven: called only on session-start, post-compaction, or context-gap prompts (0ms steady-state).
// - Opens ~/.memorix/data/memorix.db in read-only mode (busy_timeout=300ms) via built-in node:sqlite.
// - Also manages bounded pre-compact / in-flight session checkpoints in MEMORIX_DATA_DIR so compact never drops active context.
// - Strictly fail-open: never blocks, hangs, or throws if Memorix DB is missing, locked, or empty.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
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
const GATE_FOLLOWUP_PREFIX_RE = /^(?:Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\])/i;
const SYNTHETIC_PROMPT_PREFIX_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|<command-message>|<command-name>|<local-command-[^>]*>|<task-notification>|The following system message was injected by a [^\n]*hook:|[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:|Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;
const CONTINUATION_PROMPT_RE = /^(?:(?:continue|resume|proceed|next|go\s+on|keep\s+going)|(?:tiếp(?:\s+tục)?|tiep(?:\s+tuc)?)|(?:(?:rà|ra|soát|soat|kiểm|kiem|xem|sửa|sua|làm|lam|chạy|chay|thử|thu|test|đọc|doc|tìm|tim|review|fix)\s+(?:tiếp|tiep|nữa|nua|đi|di))|(?:(?:(?:vẫn|van)\s+)?(?:chưa|chua)(?:\s+(?:được|duoc|ổn|on|xong))?)|(?:(?:xong|được|duoc|ổn|on)\s+(?:chưa|chua))|(?:còn\s+gì\s+nữa|con\s+gi\s+nua|lỗi\s+rồi|loi\s+roi|sao\s+nữa|sao\s+nua)|(?:\S{1,20}\s+rồi))(?:\s+(?:please|now|task|working|the\s+task|this\s+task|our\s+task|after\s+compact|after\s+compaction|from\s+where(?:\s+you\s+left\s+off)?|where\s+you\s+left\s+off|what\s+you\s+were\s+doing|đi|di|nhé|nhe|nha|công\s+việc|cong\s+viec|việc|viec|phần|phan))?[.!?]*$/i;
const ANCHOR_NOISE_WORDS = new Set([
  'continue', 'continuing', 'resume', 'resuming', 'proceed', 'proceeding', 'next',
  'tiếp', 'tục', 'tiep', 'tuc', 'xong', 'làm', 'lam', 'nhé', 'nhe', 'nha', 'rồi', 'roi', 'nào', 'nao'
]);
const MEMORIX_OBS_WRITE_TOOL_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_end)$/i;
const MEMORIX_SESSION_REF_TOOL_RE = /(?:^|[_:])memorix_(?:session_start|session_end|store|store_reasoning)$/i;
const FILE_HINT_EXT_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonc|ya?ml|toml|md|mdx|py|java|kt|cs|go|rs|php|rb|sh|bash|zsh|ps1|psm1|sql|css|scss|less|html|xml|vue|svelte|c|cc|cpp|h|hpp|txt|ini|cfg|conf|lock|gradle|pom|proto)$/i;
const COMMON_BASENAME_RE = /^(?:index|readme|skill|package|package-lock|settings|config|install|setup|main|app|agent|utils?|types?|constants?|manifest|memorix-gate|review-gate)\.[a-z0-9]+$/i;
const CHECKPOINT_MAX_AGE_MS = 48 * 60 * 60 * 1000;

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

export function isSyntheticPrompt(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (SYNTHETIC_PROMPT_PREFIX_RE.test(trimmed)) return true;
  const cleaned = cleanUserPromptText(trimmed);
  return Boolean(cleaned && SYNTHETIC_PROMPT_PREFIX_RE.test(cleaned));
}

export function isGateFollowUpPrompt(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (GATE_FOLLOWUP_PREFIX_RE.test(trimmed)) return true;
  const cleaned = cleanUserPromptText(trimmed);
  return Boolean(cleaned && GATE_FOLLOWUP_PREFIX_RE.test(cleaned));
}

export function isCompactCommandPrompt(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (/^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*\/compact\s*<\/command-name>/i.test(trimmed)) return true;
  const cleaned = cleanUserPromptText(trimmed);
  if (!cleaned) return false;
  if (COMPACT_CMD_RE.test(cleaned)) return true;
  return /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*\/compact\s*<\/command-name>/i.test(cleaned);
}

export function extractCompactGuidance(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = cleanUserPromptText(raw);
  if (isCompactCommandPrompt(cleaned)) {
    const argsMatch = cleaned.match(/<command-args>([\s\S]*?)<\/command-args>/i);
    if (argsMatch) return argsMatch[1].trim();
  }
  const m = cleaned.match(/^\/compact(?:\s+([\s\S]+))?$/i);
  return m && m[1] ? m[1].trim() : '';
}

export function getCompactionFingerprint(step, idx = -1) {
  if (!step || typeof step !== 'object') return idx >= 0 ? `idx:${idx}` : '';
  const stepIdx = step.step_index ?? step.stepIdx ?? step.uuid ?? step.leafUuid ?? step.id ?? '';
  const ts = step.created_at ?? step.timestamp ?? '';
  const kind = [step.type, step.subtype, step.payload?.type].filter(Boolean).join(':');
  const rawPayload = step.content ?? step.summary ?? step.message ?? step.payload ?? step.compactMetadata ?? '';
  const rawContent = typeof rawPayload === 'string'
    ? rawPayload
    : JSON.stringify(rawPayload);
  const head = String(rawContent || '').slice(0, 240);
  return crypto.createHash('sha1').update(`${stepIdx}|${ts}|${kind}|${head}`).digest('hex').slice(0, 16);
}

export function isTrivialPrompt(raw) {
  if (isSyntheticPrompt(raw)) return false;
  const text = cleanUserPromptText(raw);
  if (!text) return false;
  if (text.length <= 40 && TRIVIAL_PROMPT_RE.test(text)) return true;
  return false;
}

export function isContinuationPrompt(raw) {
  if (typeof raw !== 'string') return false;
  const text = cleanUserPromptText(raw);
  if (!text) return false;
  return text.length <= 48 && CONTINUATION_PROMPT_RE.test(text);
}

export function extractMemorixRefsFromText(raw, toolName = '') {
  const cleanTool = String(toolName || '').trim().toLowerCase();
  const hasToolFilter = Boolean(cleanTool);
  const allowObs = !hasToolFilter || MEMORIX_OBS_WRITE_TOOL_RE.test(cleanTool);
  const allowSession = !hasToolFilter || MEMORIX_SESSION_REF_TOOL_RE.test(cleanTool);
  if (!allowObs && !allowSession) return { obsIds: [], memorixSessionId: '' };

  const text = typeof raw === 'string'
    ? raw
    : (raw && typeof raw === 'object' ? JSON.stringify(raw) : '');
  if (!text) return { obsIds: [], memorixSessionId: '' };

  const ids = new Set();
  if (allowObs) {
    const patterns = [
      /\[obs:(\d+)\]/gi,
      /\bobs:(\d+)\b/gi,
      /(?:Stored\s+observation|Updated\s+observation|Saved\s+observation|Created\s+observation|Observation|Reasoning\s+trace\s+stored|Existing\s+memory|merged\s+into|Stored|Updated|Saved)\s*(?:\[obs:|#)(\d+)/gi,
      /"(?:observationId|obsId)"\s*:\s*(\d+)/gi
    ];
    for (const re of patterns) {
      for (const m of text.matchAll(re)) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isInteger(n) && n > 0) ids.add(n);
      }
    }
    if (ids.size === 0 && MEMORIX_OBS_WRITE_TOOL_RE.test(cleanTool)) {
      const firstLine = text.split(/\r?\n/)[0].replace(/"[^"]*"|'[^']*'/g, ' ');
      const fallbackMatch = firstLine.match(/(?:^|[\s\[])#(\d+)(?=\s*[:\]]|\s+-|\s|$)/);
      if (fallbackMatch) {
        const n = Number.parseInt(fallbackMatch[1], 10);
        if (Number.isInteger(n) && n > 0) ids.add(n);
      }
    }
  }

  let memorixSessionId = '';
  if (allowSession) {
    for (const re of [
      /Session\s+started:\s*([A-Za-z0-9._-]{4,})/i,
      /"(?:sessionId|session_id)"\s*:\s*"([A-Za-z0-9._-]{4,})"/i
    ]) {
      const m = text.match(re);
      if (m && m[1]) {
        memorixSessionId = m[1].trim();
        break;
      }
    }
  }
  return { obsIds: [...ids], memorixSessionId };
}

export function isContextGapPrompt(raw) {
  if (isSyntheticPrompt(raw)) return false;
  const text = cleanUserPromptText(raw);
  if (!text) return false;
  return CONTEXT_GAP_RE.test(text);
}

export function extractSearchTerms(raw, maxTerms = 8) {
  const text = cleanUserPromptText(raw);
  if (!text) return [];
  const matches = text.match(/[\p{L}\p{N}_./-]{3,}/gu) || [];
  const seen = new Set();
  const terms = [];
  for (const m of matches) {
    const cleaned = m.replace(/^[/.-]+|[/.-]+$/g, '');
    if (cleaned.length < 3) continue;
    const lower = cleaned.toLowerCase();
    if (STOPWORDS.has(lower)) continue;
    if (/^\d+$/.test(lower)) continue;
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

function resolveGitConfigPath(gitRoot) {
  let gitDir = path.join(gitRoot, '.git');
  if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
    const ptr = fs.readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/mi);
    if (ptr) gitDir = path.resolve(gitRoot, ptr[1].trim());
  }
  const directCfg = path.join(gitDir, 'config');
  if (fs.existsSync(directCfg)) return directCfg;
  // Git worktree: .git/worktrees/<name> stores a `commondir` pointer to the shared .git dir
  const commonDirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonDirFile)) {
    const rel = fs.readFileSync(commonDirFile, 'utf8').trim();
    if (rel) {
      const commonCfg = path.join(path.resolve(gitDir, rel), 'config');
      if (fs.existsSync(commonCfg)) return commonCfg;
    }
  }
  return '';
}

function readGitOriginSlug(gitRoot) {
  if (!gitRoot) return { slug: '', remoteUrl: '' };
  try {
    const cfgPath = resolveGitConfigPath(gitRoot);
    if (!cfgPath) return { slug: '', remoteUrl: '' };
    const cfg = fs.readFileSync(cfgPath, 'utf8');
    const secMatch = cfg.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\r?\n\[|$)/i);
    if (!secMatch) return { slug: '', remoteUrl: '' };
    const urlMatch = secMatch[1].match(/^\s*url\s*=\s*(.+)$/mi);
    if (!urlMatch) return { slug: '', remoteUrl: '' };
    const remoteUrl = urlMatch[1].trim();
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
  // SQLite FTS5 unicode61 remove_diacritics folds Vietnamese vowels/tones but NOT đ/Đ,
  // so expand each đ-token to its d-variant (and ^d tokens to đ-variant) under a hard term cap.
  const out = [];
  const seen = new Set();
  const add = (val) => {
    const s = String(val || '').trim();
    if (!s) return false;
    const key = s.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    out.push(s);
    return true;
  };
  // Pass 1: every base term (including trailing file-name terms) must survive the cap.
  for (const t of terms) add(t);
  // Pass 2: đ/d variants only fill remaining slots so high-signal terms are never dropped.
  for (const t of terms) {
    if (out.length >= 32) break;
    const s = String(t || '');
    if (/[đĐ]/.test(s)) {
      add(s.replace(/đ/g, 'd').replace(/Đ/g, 'D'));
    } else if (/^[dD]/.test(s) && s.length >= 3) {
      add(s.replace(/^d/, 'đ').replace(/^D/, 'Đ'));
    }
  }
  return out
    .slice(0, 32)
    .map((t) => `"${String(t).replace(/"/g, '""')}"`)
    .join(' OR ');
}

function checkpointDirFor(resolvedDataDir) {
  return path.join(resolvedDataDir, '.compaction-checkpoints');
}

function hashShort(val) {
  return crypto.createHash('sha1').update(String(val || '')).digest('hex').slice(0, 16);
}

const WIN_TRASH_FILE_PS = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  'foreach ($p in (ConvertFrom-Json $env:MEMORIX_TRASH_PATHS)) {',
  '  if ($p) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }',
  '}'
].join('; ');

function movePosixTrashWithSameFsFallback(fp, primaryTrashDir) {
  const destName = `${path.basename(fp)}.${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    fs.mkdirSync(primaryTrashDir, { recursive: true });
    fs.renameSync(fp, path.join(primaryTrashDir, destName));
    return;
  } catch (err) {
    if (!['EXDEV', 'EPERM', 'EACCES'].includes(err?.code)) return;
  }
  const sameFsTrash = path.join(path.dirname(fp), '.trash');
  try {
    fs.mkdirSync(sameFsTrash, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(sameFsTrash);
    const ownerOk = typeof process.getuid !== 'function' || st.uid === process.getuid();
    if (!st.isDirectory() || st.isSymbolicLink() || !ownerOk) return;
    fs.renameSync(fp, path.join(sameFsTrash, destName));
  } catch {}
}

function trashFilesSafe(filePaths = []) {
  const valid = [];
  for (const fp of filePaths) {
    if (!fp) continue;
    try {
      if (fs.lstatSync(fp).isFile()) valid.push(fp);
    } catch {}
  }
  if (valid.length === 0) return 0;
  if (process.platform === 'win32') {
    for (let i = 0; i < valid.length; i += 8) {
      try {
        spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TRASH_FILE_PS], {
          encoding: 'utf8',
          timeout: 8000,
          env: { ...process.env, MEMORIX_TRASH_PATHS: JSON.stringify(valid.slice(i, i + 8)) },
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true
        });
      } catch {}
    }
  } else if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    for (const fp of valid) {
      movePosixTrashWithSameFsFallback(fp, trashDir);
    }
  } else {
    const xdgTrashFiles = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
    for (const [cmd, args] of [['gio', ['trash', '--', ...valid]], ['trash-put', ['--', ...valid]]]) {
      try {
        const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'ignore', 'ignore'] });
        if (r.error?.code === 'ENOENT') continue;
        if (r.status === 0) break;
      } catch {}
    }
    for (const fp of valid) {
      try {
        if (!fs.existsSync(fp)) continue;
        movePosixTrashWithSameFsFallback(fp, xdgTrashFiles);
      } catch {}
    }
  }
  let removed = 0;
  for (const fp of valid) {
    try {
      if (!fs.existsSync(fp)) removed++;
    } catch {}
  }
  return removed;
}

function writeTextAtomicBestEffort(filePath, text) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, String(text ?? ''), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch {
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 2) {
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); } catch {}
        continue;
      }
      break;
    }
  }
  // Never leave partial payload in tmp file, and prefer overwrite + Recycle Bin over hard deletion.
  try { fs.writeFileSync(tmpPath, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
  try { fs.writeFileSync(filePath, String(text ?? ''), { encoding: 'utf8', mode: 0o600 }); } catch {}
  trashFilesSafe([tmpPath]);
}

function writeJsonAtomicBestEffort(filePath, payload) {
  writeTextAtomicBestEffort(filePath, JSON.stringify(payload, null, 2));
}

const PRUNE_INTERVAL_MS = 4 * 60 * 60 * 1000;
const MAX_PRUNE_BATCH = 8;

function pruneExpiredSessionCheckpoints(cpDir, excludeBase = '') {
  const now = Date.now();
  const markerPath = path.join(cpDir, '.last-prune');
  try {
    const markerStat = fs.lstatSync(markerPath);
    if (markerStat.isFile() && (now - markerStat.mtimeMs) < PRUNE_INTERVAL_MS) {
      return;
    }
  } catch {}
  const expired = [];
  try {
    const excludeMd = excludeBase.endsWith('.json') ? excludeBase.replace(/\.json$/, '.md') : '';
    for (const name of fs.readdirSync(cpDir)) {
      if (name === excludeBase || name === excludeMd || !/^sess-[0-9a-f]{16}\.(?:json|md)$/.test(name)) continue;
      const fp = path.join(cpDir, name);
      try {
        const st = fs.lstatSync(fp);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        let stale = (now - st.mtimeMs) > CHECKPOINT_MAX_AGE_MS;
        if (name.endsWith('.json')) {
          const parsed = readJsonSafe(fp);
          const stamps = [parsed?.capturedAt, parsed?.updatedAt]
            .map((v) => (v ? Date.parse(v) : NaN))
            .filter((n) => Number.isFinite(n));
          // A long-lived session keeps updating updatedAt; only prune when every recorded timestamp is stale.
          if (stamps.length > 0) {
            const newest = Math.max(...stamps);
            if ((now - newest) > CHECKPOINT_MAX_AGE_MS) stale = true;
            else if (parsed?.updatedAt && Number.isFinite(Date.parse(parsed.updatedAt))) stale = false;
          }
        }
        if (stale) {
          if (expired.includes(fp)) continue;
          expired.push(fp);
          const pairMd = fp.replace(/\.json$/, '.md').replace(/\.md$/, '.md');
          if (name.endsWith('.json') && fs.existsSync(pairMd) && !expired.includes(pairMd)) expired.push(pairMd);
          if (expired.length >= MAX_PRUNE_BATCH) break;
        }
      } catch {}
    }
  } catch {
    return;
  }
  let removed = 0;
  if (expired.length > 0) {
    removed = trashFilesSafe(expired);
  }
  if (expired.length < MAX_PRUNE_BATCH || removed === 0) {
    try {
      fs.writeFileSync(markerPath, String(now), { encoding: 'utf8', mode: 0o600 });
    } catch {}
  }
}

export function redactSecrets(raw) {
  let s = String(raw || '');
  if (!s) return '';
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  s = s.replace(/(--?(?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|private[-_]?key)[=\s]+)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]');
  s = s.replace(/\b([A-Z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PASSWD|SECRET|TOKEN)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s;|&]+)/g, '$1[REDACTED]');
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pou]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]');
  return s;
}

function resolveEffectiveProject({ cwd, resolvedDataDir }) {
  const resolved = resolveProjectIds(cwd, resolvedDataDir);
  if (resolved.projectIds.length > 0) return resolved;
  const baseName = resolved.root ? path.basename(resolved.root) : '';
  const fallbackId = baseName ? `local/${baseName}` : '';
  return {
    primaryId: fallbackId,
    projectIds: fallbackId ? [fallbackId] : [],
    root: resolved.root
  };
}

const SCRATCH_OR_TEMP_SEGMENT_RE = /(?:^|\/)(?:\.gemini\/antigravity-cli\/brain\/[^/]+\/scratch|scratch|\.system_generated|tmp)\//i;

function isScratchOrExternalPath(filePath) {
  const p = String(filePath || '').trim().replace(/\\/g, '/');
  if (!p) return false;
  if (/^[a-zA-Z]:\//.test(p) || p.startsWith('/')) return true;
  return SCRATCH_OR_TEMP_SEGMENT_RE.test(p);
}

function prioritizeCheckpointFiles(editedFiles, maxCount = 6) {
  const allFiles = [...(editedFiles || [])];
  const wsFiles = allFiles.filter((f) => !isScratchOrExternalPath(f));
  const extFiles = allFiles.filter((f) => isScratchOrExternalPath(f));
  return [...wsFiles.slice(-maxCount).reverse(), ...extFiles.slice(-maxCount).reverse()].slice(0, maxCount);
}

function normalizeCheckpointFilePath(rawPath, root) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (root && path.isAbsolute(clean)) {
    try {
      const resolvedRoot = path.resolve(root);
      const resolvedFile = path.resolve(clean);
      const rel = path.relative(resolvedRoot, resolvedFile);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel.replace(/\\/g, '/');
      }
    } catch {}
  }
  return clean.replace(/\\/g, '/').replace(/^\.\//, '');
}

function joinBoundedItems(items, sep, maxLen, suffixMore = false) {
  const chosen = [];
  let len = 0;
  for (let i = 0; i < items.length; i++) {
    const item = String(items[i] || '').trim();
    if (!item) continue;
    const addLen = (chosen.length > 0 ? sep.length : 0) + item.length;
    if (chosen.length > 0 && len + addLen > maxLen) {
      if (suffixMore) {
        const rem = items.length - i;
        if (rem > 0) chosen.push(`+${rem} more`);
      }
      break;
    }
    if (chosen.length === 0 && item.length > maxLen) {
      chosen.push(truncateText(item, maxLen));
      if (suffixMore && items.length > 1) chosen.push(`+${items.length - 1} more`);
      break;
    }
    chosen.push(item);
    len += addLen;
  }
  return chosen.join(sep);
}

function isRecordInProject(rec, projectIds) {
  if (!rec || typeof rec !== 'object') return false;
  if (!Array.isArray(projectIds) || projectIds.length === 0) return true;
  if (rec.projectId && projectIds.includes(rec.projectId)) return true;
  if (Array.isArray(rec.projectIds) && rec.projectIds.some((id) => projectIds.includes(id))) return true;
  return false;
}

function normalizeFoldText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function extractPostCompactAnchorTerms(raw, maxTerms = 8) {
  const terms = extractSearchTerms(raw, maxTerms * 2);
  const filtered = terms.filter((t) => !ANCHOR_NOISE_WORDS.has(normalizeFoldText(t)));
  return filtered.slice(0, maxTerms);
}

const FRAMEWORK_DOTTED_NAMES = new Set([
  'node.js', 'next.js', 'nuxt.js', 'vue.js', 'react.js', 'express.js', 'nest.js',
  'midscene.js', 'three.js', 'chart.js', 'd3.js', 'socket.io', 'alpine.js',
  'solid.js', 'ember.js', 'backbone.js', 'reveal.js', 'pdf.js', 'electron.js',
  'deno.js', 'bun.js', 'angular.js'
]);

function extractPromptFileHints(text) {
  const hints = [];
  const stripped = String(text || '').replace(/https?:\/\/\S+/gi, ' ');
  const matches = stripped.match(/[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8}/g) || [];
  for (const m of matches) {
    const clean = m.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean || /^v?\d+\.\d+/i.test(clean) || clean.startsWith('//')) continue;
    const lower = clean.toLowerCase();
    if (!clean.includes('/') && (FRAMEWORK_DOTTED_NAMES.has(lower) || COMMON_BASENAME_RE.test(lower))) continue;
    if (FILE_HINT_EXT_RE.test(clean)) {
      hints.push(clean);
    }
  }
  return hints;
}

function buildSessionFileMatchers(checkpoint, cleanBasePrompt, root) {
  const fullSet = new Set();
  const dirRelSet = new Set();
  const bareSet = new Set();
  const addPath = (raw, fromPrompt = false) => {
    const norm = normalizeCheckpointFilePath(raw, root).toLowerCase();
    if (!norm) return;
    if (norm.includes('/')) {
      fullSet.add(norm);
      dirRelSet.add(norm);
    } else if (fromPrompt) {
      if (norm.length >= 4 && !COMMON_BASENAME_RE.test(norm) && !FRAMEWORK_DOTTED_NAMES.has(norm)) {
        fullSet.add(norm);
        bareSet.add(norm);
      }
    } else {
      fullSet.add(norm);
      if (norm.length >= 4 && !COMMON_BASENAME_RE.test(norm)) {
        bareSet.add(norm);
      }
    }
  };
  for (const f of checkpoint?.editedFiles || []) addPath(f, false);
  for (const h of extractPromptFileHints(cleanBasePrompt)) addPath(h, true);
  for (const h of extractPromptFileHints(checkpoint?.compactGuidance)) addPath(h, true);
  return { fullSet, dirRelSet, bareSet };
}

function extractCheckpointFileTerms(editedFiles, maxTerms = 6) {
  const out = [];
  const seen = new Set();
  const addTok = (t) => {
    const clean = String(t || '').trim();
    if (clean.length < 3) return;
    const lower = clean.toLowerCase();
    if (STOPWORDS.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    out.push(clean);
  };
  const genericDirs = new Set(['src', 'lib', 'app', 'pkg', 'packages', 'apps', 'tests', 'test', 'dist', 'build', 'common', 'hooks']);
  for (const raw of prioritizeCheckpointFiles(editedFiles, 6)) {
    if (out.length >= maxTerms) break;
    const norm = String(raw || '').replace(/\\/g, '/').trim();
    if (!norm) continue;
    const base = path.posix.basename(norm);
    if (base && !COMMON_BASENAME_RE.test(base)) {
      addTok(base);
      const stem = base.replace(/\.[a-z0-9]+$/i, '');
      if (stem && stem !== base) addTok(stem);
    }
    const parent = path.posix.basename(path.posix.dirname(norm));
    if (parent && parent !== '.' && parent !== '/' && !genericDirs.has(parent.toLowerCase())) {
      addTok(parent);
    }
  }
  return out.slice(0, maxTerms);
}

function rowMatchesSessionFiles(row, matchers, root = '') {
  if (!matchers || (matchers.fullSet.size === 0 && matchers.dirRelSet.size === 0 && matchers.bareSet.size === 0)) {
    return false;
  }
  const files = parseFilesModified(row?.filesModified);
  for (const raw of files) {
    const norm = normalizeCheckpointFilePath(raw, root).toLowerCase();
    if (!norm) continue;
    if (matchers.fullSet.has(norm)) return true;
    if (norm.includes('/')) {
      for (const rel of matchers.dirRelSet) {
        if (norm.endsWith(`/${rel}`) || rel.endsWith(`/${norm}`)) return true;
      }
      for (const bare of matchers.bareSet) {
        if (norm.endsWith(`/${bare}`)) return true;
      }
    } else if (norm.length >= 4 && !COMMON_BASENAME_RE.test(norm)) {
      if (matchers.bareSet.has(norm)) return true;
      for (const rel of matchers.dirRelSet) {
        if (rel.endsWith(`/${norm}`)) return true;
      }
    }
  }
  return false;
}

function countAnchorTermMatches(row, terms) {
  if (!Array.isArray(terms) || terms.length === 0) return { total: 0, strong: 0 };
  const strongHay = normalizeFoldText(`${row?.entityName || ''} ${row?.title || ''} ${row?.filesModified || ''}`);
  const fullHay = `${strongHay} ${normalizeFoldText(row?.narrative || '')}`;
  let total = 0;
  let strong = 0;
  for (const t of terms) {
    const lt = normalizeFoldText(t);
    if (!lt) continue;
    if (fullHay.includes(lt)) total += 1;
    if (strongHay.includes(lt)) strong += 1;
  }
  return { total, strong };
}

function resolveSessionStartMs(db, effSessionId, checkpoint) {
  let startMs = checkpoint?.sessionStartedAt ? Date.parse(checkpoint.sessionStartedAt) : NaN;
  const sessionIdsToTry = [effSessionId, checkpoint?.memorixSessionId].filter((s) => typeof s === 'string' && s.trim());
  if (db && sessionIdsToTry.length > 0) {
    try {
      const hasSessions = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()
      );
      if (hasSessions) {
        for (const sid of sessionIdsToTry) {
          const sRow = db.prepare('SELECT startedAt FROM sessions WHERE id = ? LIMIT 1').get(sid);
          const sMs = sRow?.startedAt ? Date.parse(sRow.startedAt) : NaN;
          if (Number.isFinite(sMs) && (!Number.isFinite(startMs) || sMs < startMs)) {
            startMs = sMs;
          }
        }
      }
    } catch {}
  }
  if (Number.isFinite(startMs)) return { startMs, hasKnownStart: true };
  const capMs = checkpoint?.capturedAt ? Date.parse(checkpoint.capturedAt) : NaN;
  if (Number.isFinite(capMs)) return { startMs: capMs - 6 * 3600 * 1000, hasKnownStart: false };
  return { startMs: NaN, hasKnownStart: false };
}

function pickEarliestIso(...candidates) {
  let bestMs = Infinity;
  let bestIso = '';
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const ms = Date.parse(c);
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      bestIso = new Date(ms).toISOString();
    }
  }
  return bestIso;
}

export async function saveCompactionCheckpoint({
  cwd = process.cwd(),
  sessionId = '',
  agent = 'agent',
  reason = 'pre-compact',
  sourceEvent = 'pre-compact',
  task = '',
  goal = '',
  userPrompts = [],
  editedFiles = [],
  tools = [],
  assistantNotes = [],
  commandHighlights = [],
  savedObsIds = [],
  memorixSessionId = '',
  sessionStartedAt = '',
  mergeExisting = undefined,
  compactGuidance = '',
  preserveTask = false,
  resetActivity = false,
  dataDir = undefined
} = {}) {
  try {
    const resolvedDataDir = getMemorixDataDir(dataDir);
    const { primaryId, projectIds, root } = resolveEffectiveProject({ cwd, resolvedDataDir });
    if (!primaryId) return { ok: false, reason: 'project-unresolved' };

    const cpDir = checkpointDirFor(resolvedDataDir);
    const effSessionId = String(sessionId || '').trim();
    const effAgent = String(agent || 'agent').trim() || 'agent';
    // Missing host session id = read-only: unnamed project-scoped checkpoints would bleed between
    // unrelated sessions (same repo, no session key), so never persist them.
    if (!effSessionId) return { ok: false, reason: 'no-session-id' };
    const sessBaseName = `sess-${hashShort(`${effAgent}:${effSessionId}`)}.json`;
    const shouldMerge = mergeExisting ?? (reason === 'post-compact-summary' || reason === 'manual-compact');
    const priorCandidate = readJsonSafe(path.join(cpDir, sessBaseName));
    const priorCapturedMs = priorCandidate ? Date.parse(priorCandidate.capturedAt || priorCandidate.sessionStartedAt || '') : NaN;
    const priorFresh = Boolean(priorCandidate)
      && (effSessionId ? true : (Number.isFinite(priorCapturedMs) && (Date.now() - priorCapturedMs) <= CHECKPOINT_MAX_AGE_MS));
    const validPrior = priorCandidate
      && priorFresh
      && isRecordInProject(priorCandidate, projectIds)
      && String(priorCandidate.sessionId || '') === effSessionId
      ? priorCandidate
      : null;
    const existingRec = shouldMerge ? validPrior : null;
    const existingTaskRec = existingRec || (preserveTask ? validPrior : null);
    const isWeakTaskText = (val) => Boolean(
      val && (
        isCompactCommandPrompt(val)
        || isSyntheticPrompt(val)
        || isTrivialPrompt(val)
        || isContinuationPrompt(val)
      )
    );

    const cleanedNewGuidance = redactSecrets(cleanUserPromptText(String(compactGuidance || '')));
    const rawNewGuidance = cleanedNewGuidance && !isWeakTaskText(compactGuidance) && !isWeakTaskText(cleanedNewGuidance)
      ? cleanedNewGuidance
      : '';
    const newGuidance = rawNewGuidance ? truncateText(rawNewGuidance, 180) : '';
    const cleanedExistingGuidance = existingTaskRec?.compactGuidance
      ? redactSecrets(cleanUserPromptText(String(existingTaskRec.compactGuidance)))
      : '';
    const existingGuidance = cleanedExistingGuidance && !isWeakTaskText(existingTaskRec.compactGuidance) && !isWeakTaskText(cleanedExistingGuidance)
      ? truncateText(cleanedExistingGuidance, 180)
      : '';
    const stripGuidancePrefix = (taskVal, ...guidanceCandidates) => {
      if (!taskVal) return '';
      const lowerTask = taskVal.toLowerCase();
      for (const cand of guidanceCandidates) {
        if (!cand) continue;
        const exactPrefix = `${cand} — `.toLowerCase();
        if (lowerTask.startsWith(exactPrefix)) {
          return taskVal.slice(exactPrefix.length).trim();
        }
        if (lowerTask === cand.toLowerCase()) {
          return '';
        }
        // Handle legacy checkpoint where guidance was truncated to "..." before prefixing
        if (cand.endsWith('...') && cand.length > 10) {
          const head = cand.slice(0, -3).trim().toLowerCase();
          if (head && lowerTask.startsWith(head)) {
            const dashIdx = lowerTask.indexOf(' — ', head.length);
            if (dashIdx >= head.length && dashIdx <= head.length + 120) {
              return taskVal.slice(dashIdx + 3).trim();
            }
          }
        }
      }
      return taskVal;
    };

    const cleanedRawTask = redactSecrets(cleanUserPromptText(String(task || '')));
    const rawStrippedNew = cleanedRawTask && !isWeakTaskText(task) && !isWeakTaskText(cleanedRawTask)
      ? stripGuidancePrefix(cleanedRawTask, rawNewGuidance, newGuidance)
      : '';
    const newBaseTask = rawStrippedNew && !isWeakTaskText(rawStrippedNew)
      ? truncateText(rawStrippedNew, 220)
      : '';

    const cleanedExistingBase = existingTaskRec?.baseTask
      ? redactSecrets(cleanUserPromptText(String(existingTaskRec.baseTask)))
      : '';
    const cleanedExistingTask = existingTaskRec?.task
      ? redactSecrets(cleanUserPromptText(String(existingTaskRec.task)))
      : '';
    const rawStrippedExisting = cleanedExistingBase && !isWeakTaskText(existingTaskRec.baseTask) && !isWeakTaskText(cleanedExistingBase)
      ? cleanedExistingBase
      : (cleanedExistingTask && !isWeakTaskText(existingTaskRec.task) && !isWeakTaskText(cleanedExistingTask)
          ? stripGuidancePrefix(cleanedExistingTask, existingGuidance)
          : '');
    const priorBaseTask = rawStrippedExisting && !isWeakTaskText(rawStrippedExisting)
      ? truncateText(rawStrippedExisting, 220)
      : '';

    const sameTaskText = (a, b) => {
      if (!a || !b) return false;
      const na = String(a).trim().toLowerCase();
      const nb = String(b).trim().toLowerCase();
      if (na === nb) return true;
      if (nb.endsWith('...') && nb.length > 18) {
        const prefix = nb.slice(0, -3).trim();
        if (prefix.length >= 16 && na.startsWith(prefix)) return true;
      }
      if (na.endsWith('...') && na.length > 18) {
        const prefix = na.slice(0, -3).trim();
        if (prefix.length >= 16 && nb.startsWith(prefix)) return true;
      }
      return false;
    };
    const taskUnchanged = !newBaseTask
      || sameTaskText(newBaseTask, priorBaseTask)
      || sameTaskText(newBaseTask, existingGuidance);
    const keepPriorGuidance = Boolean(
      !newGuidance
      && existingGuidance
      && taskUnchanged
      && (
        shouldMerge
        || reason === 'pre-compact'
        || reason === 'manual'
        || reason === 'auto'
        || reason === 'checkpoint-recovery'
        || reason === 'manual-compact'
        || reason === 'compaction'
        || String(sourceEvent || '').toLowerCase() === 'precompact'
      )
    );
    const cleanCompactGuidance = newGuidance || (keepPriorGuidance ? existingGuidance : '');

    const cleanBaseTask = newBaseTask || priorBaseTask;
    const cleanTask = cleanBaseTask || cleanCompactGuidance;

    const newFiles = (editedFiles || []).map((f) => normalizeCheckpointFilePath(f, root)).filter(Boolean);
    const taskChanged = Boolean(newBaseTask && (priorBaseTask || existingGuidance) && !taskUnchanged);
    const priorState = validPrior ? normalizeSessionRecord(validPrior) : null;
    const priorStateGoalRaw = String(priorState?.sessionGoal || existingTaskRec?.sessionGoal || '').trim();
    const priorStateGoal = priorStateGoalRaw && !isWeakTaskText(priorStateGoalRaw) ? truncateText(priorStateGoalRaw, 300) : '';
    const explicitPivot = Boolean(newBaseTask && priorStateGoal && PIVOT_EXPLICIT_RE.test(newBaseTask));
    const streakPivot = Boolean(
      newBaseTask
      && priorStateGoal
      && (Number(priorState?.lowOverlapStreak) || 0) >= 2
      && overlapRatio(priorStateGoal, newBaseTask) < 0.1
    );
    const sessionPivoted = Boolean(
      priorStateGoal
      && newBaseTask
      && (explicitPivot || streakPivot)
      && !sameTaskText(newBaseTask, priorStateGoal)
    );
    const mergeHistory = Boolean(existingRec && !sessionPivoted && !resetActivity);
    // A renamed active task is a new operating unit for activity (files/tools/notes) even when the session
    // goal stays put; directory history (userPrompts) follows the goal epoch instead.
    const mergeActivity = Boolean(mergeHistory && !taskChanged);

    const cleanPromptList = (rawList, maxCount = 6) => {
      const out = [];
      const seen = new Set();
      for (const raw of Array.isArray(rawList) ? rawList : []) {
        const cleanedRaw = redactSecrets(cleanUserPromptText(String(raw || '')));
        if (!cleanedRaw || isWeakTaskText(raw) || isWeakTaskText(cleanedRaw)) continue;
        const cleaned = stripGuidancePrefix(cleanedRaw, rawNewGuidance, newGuidance);
        if (!cleaned || isWeakTaskText(cleaned)) continue;
        const clipped = truncateText(cleaned, 240);
        const key = clipped.toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(clipped);
      }
      return out.slice(-maxCount);
    };
    const newPromptList = cleanPromptList(userPrompts, 12);
    const prevPromptList = mergeHistory && Array.isArray(existingRec?.userPrompts)
      ? cleanPromptList(existingRec.userPrompts, 6)
      : [];
    let cleanUserPrompts;
    if (sessionPivoted) {
      // Only a real goal pivot starts a new epoch; mere activeTask wording changes keep the session history.
      cleanUserPrompts = newPromptList.length > 0 ? cleanPromptList(newPromptList, 6) : [newBaseTask];
    } else {
      cleanUserPrompts = newPromptList.length > 0
        ? cleanPromptList([...prevPromptList, ...newPromptList], 6)
        : prevPromptList;
    }

    const cleanedRawGoal = redactSecrets(cleanUserPromptText(String(goal || '')));
    const rawStrippedGoal = cleanedRawGoal && !isWeakTaskText(goal) && !isWeakTaskText(cleanedRawGoal)
      ? stripGuidancePrefix(cleanedRawGoal, rawNewGuidance, newGuidance)
      : '';
    const newGoal = rawStrippedGoal && !isWeakTaskText(rawStrippedGoal)
      ? truncateText(rawStrippedGoal, 300)
      : '';
    const cleanedExistingGoal = existingTaskRec?.goal
      ? redactSecrets(cleanUserPromptText(String(existingTaskRec.goal)))
      : '';
    const priorGoal = cleanedExistingGoal && !isWeakTaskText(existingTaskRec.goal) && !isWeakTaskText(cleanedExistingGoal)
      ? truncateText(cleanedExistingGoal, 300)
      : '';
    const cleanGoal = sessionPivoted
      ? (newGoal || cleanBaseTask || priorStateGoal || priorGoal)
      : (priorStateGoal || priorGoal || newGoal || cleanBaseTask);
    const prevFiles = mergeActivity && Array.isArray(existingRec?.editedFiles)
      ? existingRec.editedFiles.map((f) => normalizeCheckpointFilePath(f, root)).filter(Boolean)
      : [];
    const mergedFiles = [...new Set([...prevFiles, ...newFiles])];
    const workspaceFiles = mergedFiles.filter((f) => !isScratchOrExternalPath(f));
    const externalFiles = mergedFiles.filter((f) => isScratchOrExternalPath(f));
    const keepWorkspace = workspaceFiles.slice(-15);
    const remainingSlots = Math.max(0, 15 - keepWorkspace.length);
    const cleanFiles = remainingSlots > 0
      ? [...keepWorkspace, ...externalFiles.slice(-remainingSlots)]
      : keepWorkspace;

    const newTools = (tools || []).map((t) => String(t || '').trim()).filter(Boolean);
    const prevTools = mergeActivity && Array.isArray(existingRec?.tools)
      ? existingRec.tools.map((t) => String(t || '').trim()).filter(Boolean)
      : [];
    const cleanTools = [...new Set([...prevTools, ...newTools])].slice(-12);

    const newNotes = (assistantNotes || []).map((n) => truncateText(redactSecrets(n), 320)).filter(Boolean);
    const prevNotes = mergeActivity && Array.isArray(existingRec?.assistantNotes)
      ? existingRec.assistantNotes.map((n) => truncateText(redactSecrets(n), 320)).filter(Boolean)
      : [];
    const cleanNotes = [...new Set([...prevNotes, ...newNotes])].slice(-6);

    const newCmds = (commandHighlights || []).map((c) => truncateText(redactSecrets(c), 100)).filter(Boolean);
    const prevCmds = mergeActivity && Array.isArray(existingRec?.commandHighlights)
      ? existingRec.commandHighlights.map((c) => truncateText(redactSecrets(c), 100)).filter(Boolean)
      : [];
    const cleanCmds = [...new Set([...prevCmds, ...newCmds])].slice(-6);

    const carryMetaSource = effSessionId ? validPrior : (mergeActivity ? existingRec : null);
    const prevSavedIds = Array.isArray(carryMetaSource?.savedObsIds) ? carryMetaSource.savedObsIds : [];
    const cleanSavedObsIds = [...new Set([...prevSavedIds, ...(savedObsIds || [])].map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))].slice(-20);
    const cleanMemorixSessionId = String(memorixSessionId || carryMetaSource?.memorixSessionId || '').trim();

    if (!cleanTask && !cleanCompactGuidance && !cleanGoal && cleanUserPrompts.length === 0 && cleanFiles.length === 0 && cleanNotes.length === 0 && cleanCmds.length === 0 && cleanSavedObsIds.length === 0 && !cleanMemorixSessionId) {
      return { ok: false, reason: 'empty' };
    }

    const nowIso = new Date().toISOString();
    const effectiveStartedAt = pickEarliestIso(sessionStartedAt, carryMetaSource?.sessionStartedAt, carryMetaSource?.capturedAt, nowIso) || nowIso;
    const lines = [];
    if (cleanTask) lines.push(`- Task: ${cleanTask}`);
    if (cleanGoal && !sameTaskText(cleanGoal, cleanTask)) lines.push(`- Goal: ${cleanGoal}`);
    if (cleanCompactGuidance && cleanBaseTask) lines.push(`- Focus: ${cleanCompactGuidance}`);
    if (cleanFiles.length > 0) {
      lines.push(`- Edited files (${cleanFiles.length}): ${joinBoundedItems(cleanFiles, ', ', 520, true)}`);
    }
    const olderRequests = cleanUserPrompts.filter((p) => !sameTaskText(p, cleanTask) && !sameTaskText(p, cleanGoal)).slice(-4);
    if (olderRequests.length > 0) {
      lines.push(`- Recent requests: ${joinBoundedItems(olderRequests.slice().reverse().map((p) => truncateText(p, 200)), ' | ', 900, true)}`);
    }
    if (cleanCmds.length > 0) {
      lines.push(`- Recent commands: ${joinBoundedItems(cleanCmds, ' | ', 360, false)}`);
    }
    if (cleanTools.length > 0 && cleanFiles.length === 0 && cleanCmds.length === 0) {
      lines.push(`- Tools: ${joinBoundedItems(cleanTools, ', ', 200, false)}`);
    }
    if (cleanNotes.length > 0) {
      lines.push(`- Latest notes: ${joinBoundedItems(cleanNotes.slice().reverse().map((n) => truncateText(n, 200)), ' || ', 1600, true)}`);
    }
    if (lines.length === 0 && cleanSavedObsIds.length > 0) {
      lines.push(`- Saved observations: ${cleanSavedObsIds.map((id) => `obs:${id}`).join(', ')}`);
    } else if (lines.length === 0 && cleanMemorixSessionId) {
      lines.push(`- Memorix session: ${cleanMemorixSessionId}`);
    }
    lines.push(`- Captured: ${nowIso} (${reason} via ${sourceEvent})`);
    const summary = lines.join('\n').slice(0, 4000);

    const priorLedger = Array.isArray(priorState?.ledger) ? priorState.ledger.map((it) => ({ ...it })) : [];
    if (sessionPivoted) {
      for (const it of priorLedger) {
        if (it.status === 'open') {
          it.status = 'deferred';
          it.deferredAt = nowIso;
        }
      }
    }

    const record = {
      version: 2,
      id: `gate-${hashShort(`${primaryId}:${effSessionId || 'latest'}:${effAgent}`)}`,
      projectId: primaryId,
      projectIds,
      sessionId: effSessionId,
      memorixSessionId: cleanMemorixSessionId,
      savedObsIds: cleanSavedObsIds,
      agent: effAgent,
      reason: String(reason || 'pre-compact'),
      sourceEvent: String(sourceEvent || 'pre-compact'),
      task: cleanTask,
      baseTask: cleanBaseTask,
      goal: cleanGoal,
      userPrompts: cleanUserPrompts,
      compactGuidance: cleanCompactGuidance,
      editedFiles: cleanFiles,
      tools: cleanTools,
      assistantNotes: cleanNotes,
      commandHighlights: cleanCmds,
      summary,
      sessionStartedAt: effectiveStartedAt,
      capturedAt: nowIso,
      sessionGoal: cleanGoal,
      activeTask: cleanTask,
      ledger: priorLedger,
      goalEpoch: sessionPivoted ? (Number(priorState?.goalEpoch) || 1) + 1 : (Number(priorState?.goalEpoch) || 1),
      servedObsIds: Array.isArray(priorState?.servedObsIds) ? priorState.servedObsIds : [],
      stopBlockState: priorState?.stopBlockState || { key: '', count: 0 },
      evidence: priorState?.evidence || normalizeEvidence({}),
      lowOverlapStreak: sessionPivoted ? 0 : (Number(priorState?.lowOverlapStreak) || 0),
      updatedAt: nowIso
    };

    fs.mkdirSync(cpDir, { recursive: true, mode: 0o700 });
    const cpFile = path.join(cpDir, sessBaseName);
    const finalRecord = normalizeSessionRecord({
      ...record,
      projectId: primaryId,
      projectIds,
      nextLedgerSeq: priorState?.nextLedgerSeq
    });
    const writeRecordNow = () => {
      writeJsonAtomicBestEffort(cpFile, finalRecord);
      if (sessBaseName) {
        writeTextAtomicBestEffort(cpFile.replace(/\.json$/, '.md'), renderGoalMarkdown(finalRecord));
      }
    };
    const wrote = withStateLock(cpFile, () => { writeRecordNow(); return true; });
    if (wrote !== true) return { ok: false, reason: 'lock-timeout' };
    if (sessBaseName && ['pre-compact', 'post-compact', 'post-compact-summary', 'compaction', 'manual-compact'].includes(String(reason))) {
      pruneExpiredSessionCheckpoints(cpDir, sessBaseName);
    }

    // Best-effort upsert into native Memorix compaction_checkpoints table when present (never creates or locks foreign DB schemas).
    const dbPath = path.join(resolvedDataDir, 'memorix.db');
    if (fs.existsSync(dbPath)) {
      let db;
      try {
        const { DatabaseSync } = await import('node:sqlite');
        db = new DatabaseSync(dbPath);
        db.exec('PRAGMA busy_timeout = 800;');
        const hasTable = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'compaction_checkpoints'").get()
        );
        if (hasTable) {
          const detailsJson = JSON.stringify({
            task: cleanTask,
            baseTask: cleanBaseTask,
            goal: cleanGoal,
            userPrompts: cleanUserPrompts,
            compactGuidance: cleanCompactGuidance,
            editedFiles: cleanFiles,
            tools: cleanTools,
            assistantNotes: cleanNotes,
            commandHighlights: cleanCmds,
            savedObsIds: cleanSavedObsIds,
            memorixSessionId: cleanMemorixSessionId,
            sessionStartedAt: effectiveStartedAt
          });
          db.prepare(`
            INSERT INTO compaction_checkpoints (
              id, project_id, session_id, agent, phase, capture_kind, reason,
              source_event, source_key, summary, details_json, transcript_available,
              status, pre_captured_at, completed_at, delivery_count, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, 0, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              phase = excluded.phase,
              reason = excluded.reason,
              source_event = excluded.source_event,
              summary = excluded.summary,
              details_json = excluded.details_json,
              status = 'active',
              completed_at = excluded.completed_at,
              updated_at = excluded.updated_at
            WHERE excluded.updated_at >= compaction_checkpoints.updated_at
          `).run(
            record.id,
            primaryId,
            record.sessionId || `latest-${effAgent}`,
            record.agent,
            reason === 'post-compact' ? 'post' : 'pre',
            'native-summary',
            record.reason,
            record.sourceEvent,
            `memorix-gate:${record.agent}`,
            record.summary,
            detailsJson,
            nowIso,
            nowIso,
            nowIso,
            nowIso
          );
        }
      } catch {} finally {
        try { db?.close?.(); } catch {}
      }
    }

    return { ok: true, id: record.id, projectId: primaryId, summary, editedFiles: cleanFiles };
  } catch (err) {
    return { ok: false, reason: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function loadLatestCheckpoint({ resolvedDataDir, primaryId, projectIds, sessionId = '', agent = '', db = null }) {
  const candidates = [];
  const cpDir = checkpointDirFor(resolvedDataDir);
  const effSessionId = String(sessionId || '').trim();
  const effAgent = String(agent || '').trim();

  if (effSessionId) {
    const sessAgent = effAgent || 'agent';
    const sessRec = readJsonSafe(path.join(cpDir, `sess-${hashShort(`${sessAgent}:${effSessionId}`)}.json`));
    if (sessRec && sessRec.sessionId === effSessionId && isRecordInProject(sessRec, projectIds)) {
      candidates.push({ rec: sessRec, sessionMatch: true, stateRecord: true });
    }
  } else if (!effSessionId && primaryId) {
    const projAgent = effAgent || 'agent';
    const projAgentRec = readJsonSafe(path.join(cpDir, `proj-${hashShort(`${primaryId}:${projAgent}`)}.json`));
    if (projAgentRec && !projAgentRec.sessionId && isRecordInProject(projAgentRec, projectIds)) {
      candidates.push({ rec: projAgentRec, sessionMatch: false });
    } else {
      const legacyProjRec = readJsonSafe(path.join(cpDir, `proj-${hashShort(primaryId)}.json`));
      if (legacyProjRec && !legacyProjRec.sessionId && isRecordInProject(legacyProjRec, projectIds) && (!effAgent || legacyProjRec.agent === effAgent)) {
        candidates.push({ rec: legacyProjRec, sessionMatch: false });
      }
    }
  }

  if (db && projectIds.length > 0) {
    try {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'compaction_checkpoints'").get()
      );
      if (hasTable) {
        const placeholders = projectIds.map(() => '?').join(', ');
        const params = [...projectIds];
        let scopeSql = '';
        if (effSessionId) {
          scopeSql += ' AND session_id = ?';
          params.push(effSessionId);
        } else if (effAgent) {
          scopeSql += ' AND (session_id = ? OR session_id = ?)';
          params.push('', `latest-${effAgent}`);
        } else {
          scopeSql += " AND (session_id = '' OR session_id LIKE 'latest-%')";
        }
        if (effAgent) {
          scopeSql += ' AND agent = ?';
          params.push(effAgent);
        }
        const rows = db.prepare(`
          SELECT id, project_id, session_id, agent, reason, source_event, summary, details_json, updated_at, pre_captured_at
          FROM compaction_checkpoints
          WHERE project_id IN (${placeholders})
            ${scopeSql}
            AND (status IS NULL OR status = 'active')
            AND summary IS NOT NULL AND TRIM(summary) != ''
          ORDER BY updated_at DESC
          LIMIT 4
        `).all(...params);
        for (const r of rows) {
          let details = {};
          try { details = JSON.parse(r.details_json || '{}') || {}; } catch {}
          const normDbSid = (typeof r.session_id === 'string' && !r.session_id.startsWith('latest-')) ? r.session_id.trim() : '';
          candidates.push({
            sessionMatch: Boolean(effSessionId && normDbSid === effSessionId),
            rec: {
              id: r.id,
              projectId: r.project_id,
              sessionId: normDbSid,
              memorixSessionId: typeof details.memorixSessionId === 'string' ? details.memorixSessionId : '',
              savedObsIds: Array.isArray(details.savedObsIds) ? details.savedObsIds : [],
              agent: r.agent,
              reason: r.reason,
              sourceEvent: r.source_event,
              task: details.task || '',
              baseTask: typeof details.baseTask === 'string' ? details.baseTask : '',
              goal: typeof details.goal === 'string' ? details.goal : '',
              userPrompts: Array.isArray(details.userPrompts) ? details.userPrompts : [],
              compactGuidance: typeof details.compactGuidance === 'string' ? details.compactGuidance : '',
              editedFiles: Array.isArray(details.editedFiles) ? details.editedFiles : [],
              summary: r.summary,
              sessionStartedAt: details.sessionStartedAt || r.pre_captured_at || r.updated_at || '',
              capturedAt: r.updated_at || r.pre_captured_at
            }
          });
        }
      }
    } catch {}
  }

  const now = Date.now();
  const valid = candidates.filter(({ rec, sessionMatch, stateRecord }) => {
    const hasStateCore = Boolean(rec && (rec.sessionGoal || rec.activeTask || rec.task || rec.sessionId) && (Array.isArray(rec.ledger) || rec.summary));
    if (!rec || (!rec.summary && !(stateRecord && hasStateCore))) return false;
    const recSid = String(rec.sessionId || '').trim();
    if (effSessionId && recSid !== effSessionId) return false;
    if (!effSessionId && recSid) return false;
    if (effAgent && rec.agent && rec.agent !== effAgent) return false;
    if (sessionMatch) return true;
    const ts = Date.parse(rec.capturedAt || '');
    return !Number.isFinite(ts) || (now - ts) <= CHECKPOINT_MAX_AGE_MS;
  });
  if (valid.length === 0) return null;

  valid.sort((a, b) => {
    if (a.sessionMatch !== b.sessionMatch) return a.sessionMatch ? -1 : 1;
    const ta = Date.parse(a.rec.capturedAt || '') || 0;
    const tb = Date.parse(b.rec.capturedAt || '') || 0;
    return tb - ta;
  });
  return valid[0].rec;
}

// ─────────────────────────────────────────────────────────────────────────────
// Session state v2 + Commitment Ledger (deterministic; no model tool-calls required)
// ─────────────────────────────────────────────────────────────────────────────
const LEDGER_STOP_CAP = 3;
const CORE_BLOCK_MAX_CHARS = 2000;
const BG_BLOCK_MAX_CHARS = 700;
const PIVOT_EXPLICIT_RE = /(?:thay\s+vào\s+đó|thay\s+vao\s+do|đổi\s+sang|doi\s+sang|chuyển\s+sang|chuyen\s+sang|bỏ\s+việc\s+cũ|bo\s+viec\s+cu|bỏ\s+task\s+cũ|bo\s+task\s+cu|task\s+mới|task\s+moi|việc\s+mới|viec\s+moi|instead\b|switch\s+to|pivot\s+to|new\s+task|scrap\s+that|forget\s+(?:that|the\s+old)|start\s+over\s+with)/i;
const LEDGER_CANCEL_RE = /(?<![\p{L}\p{N}_])(?:huỷ|hủy|huy|bỏ(?:\s+qua)?|bo(?:\s+qua)?|cancel|skip|drop|defer)\s+(L\d+)(?![\p{L}\p{N}_])/giu;
const LEDGER_CLEAR_RE = /^(?:clear\s+ledger|xóa\s+ledger|xoá\s+ledger|xoa\s+ledger|huỷ\s+(?:hết|toàn\s+bộ)\s+ledger|bỏ\s+(?:hết|toàn\s+bộ)\s+ledger)\b/i;
const COMMIT_HEADER_RE = /^(?:[-*•]\s*)?(?:chốt|chot|yêu\s+cầu|yeu\s+cau|requirements?|acceptance(?:\s+criteria)?|checklist|cần\s+làm|can\s+lam|phải\s+làm|phai\s+lam|todo|done\s+when)\s*[:：]\s*(.*)$/i;
const COMMIT_MODAL_RE = /\b(?:phải|phai|không\s+được|khong\s+duoc|bắt\s+buộc|bat\s+buoc|must\s+not|must|required)\b/i;
const PLAN_HEADER_RE = /(?:^|\n)\s*(?:#{1,4}\s*)?(?:plan|kế\s+hoạch|ke\s+hoach|các\s+bước|cac\s+buoc|checklist|sẽ\s+làm|se\s+lam|todo|steps?)\b/i;
const OPTION_MARKER_RE = /(?:^|\n)\s*(?:[-*•]|\d+[.)])?\s*(?:option|phương\s+án|phuong\s+an)\s*(?:[A-D]|[1-9])\b/i;
const APPROVAL_REPLY_RE = /^(?:ok(?:ay)?|oke|đồng\s+ý|dong\s+y|chốt|chot|làm\s+đi|lam\s+di|làm\s+thôi|lam\s+thoi|triển\s+khai|trien\s+khai|go|yes|yep|do\s+it|proceed|được|duoc|đúng|dung|fine|agreed|approve|approved)[!.?\s]*$/i;
const ACTION_PROMPT_RE = /(?<![\p{L}\p{N}_])(?:sửa|sua|fix|thêm|them|add|tạo|tao|create|viết|viet|write|implement|triển\s+khai|trien\s+khai|refactor|cập\s+nhật|cap\s+nhat|update|xoá|xóa|xoa|delete|remove|đổi|doi|rename|move|chuyển|chuyen|deploy|build|chạy|chay|run|test|patch|sửa\s+lỗi|sua\s+loi|bug)(?![\p{L}\p{N}_])/iu;
// Tools that actually mutate files. Read/Grep/Glob and other read-only tools must never produce edit evidence.
const EDIT_TOOL_RE = /(?:^|[_\-.])?(?:edit|write|multiedit|multi_edit|notebookedit|notebook_edit|apply_patch|edit_file|write_file|write_to_file|str_replace|str_replace_editor|create_file|delete_file|replace_in_file|replace_file_content|multi_replace_file_content|replace_[a-z_]*content|insert_text|patch)(?:$|[_\-.])|edit|write_file|apply_patch|replace_[a-z_]*content/i;
const EXIT_FAIL_RE = /(?:^|\n)\s*(?:Exit code|exit status|Command failed|Error|Process exited with code|Command exited with code|exited with code|exit code)[:=\s][^\n]*?(?<!\d)[1-9]\d*(?!\d)/i;
function isEditToolName(name) {
  const t = String(name || '').toLowerCase();
  if (!t) return false;
  if (/(?:^|[_-])(?:read|read_file|grep|glob|search|list|ls|find|cat|view|open_file|fetch|web)(?:$|[_-])/.test(t)) return false;
  return EDIT_TOOL_RE.test(t);
}
function commandTextFromInput(inp) {
  const raw = inp && typeof inp === 'object' ? (inp.command ?? inp.cmd ?? '') : '';
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? '')).join(' ').trim();
  return String(raw || '').trim();
}
const CMD_HINT_RE = /\b(?:npm\s+(?:run\s+\S+|test|install|ci)|pnpm\s+\S+|yarn\s+\S+|npx\s+\S+|node\s+(?:--test\s+)?\S+|pytest|jest|vitest|mocha|tsc|eslint|ruff|go\s+test|cargo\s+(?:test|build)|dotnet\s+\S+|mvn\s+\S+|gradle\s+\S+|pwsh?\s+\S+|bash\s+\S+|python\s+\S+)/;
const FILE_TARGET_RE = /(?:^|[\s`"'(])([\w./\\-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonc|ya?ml|toml|md|py|java|kt|cs|go|rs|php|rb|sh|ps1|sql|css|scss|less|html|vue|svelte|c|cc|cpp|h|hpp))(?=$|[\s`"'),.;:])/i;

function normalizeSessionRecord(raw) {
  const rec = raw && typeof raw === 'object' ? { ...raw } : {};
  const ledger = Array.isArray(rec.ledger)
    ? rec.ledger.filter((it) => it && typeof it === 'object' && typeof it.id === 'string' && typeof it.text === 'string')
    : [];
  const sessionGoal = typeof rec.sessionGoal === 'string' && rec.sessionGoal.trim()
    ? rec.sessionGoal
    : (typeof rec.goal === 'string' ? rec.goal : '');
  const activeTask = typeof rec.activeTask === 'string' && rec.activeTask.trim()
    ? rec.activeTask
    : (typeof rec.task === 'string' ? rec.task : '');
  const stopBlockStateRaw = rec.stopBlockState && typeof rec.stopBlockState === 'object' ? rec.stopBlockState : {};
  const evidenceRaw = rec.evidence && typeof rec.evidence === 'object' ? rec.evidence : {};
  rec.version = Math.max(Number(rec.version) || 1, 2);
  rec.sessionGoal = sessionGoal;
  rec.goal = sessionGoal;
  rec.activeTask = activeTask;
  rec.task = activeTask;
  rec.ledger = ledger;
  rec.nextLedgerSeq = Number.isInteger(rec.nextLedgerSeq) && rec.nextLedgerSeq > 0
    ? rec.nextLedgerSeq
    : ledger.reduce((mx, it) => {
        const n = Number.parseInt(String(it.id).replace(/^L/, ''), 10);
        return Number.isFinite(n) && n > mx ? n : mx;
      }, 0) + 1;
  rec.servedObsIds = Array.isArray(rec.servedObsIds)
    ? [...new Set(rec.servedObsIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    : [];
  rec.stopBlockState = {
    key: typeof stopBlockStateRaw.key === 'string' ? stopBlockStateRaw.key : '',
    count: Number.isInteger(stopBlockStateRaw.count) ? stopBlockStateRaw.count : 0
  };
  rec.evidence = normalizeEvidence(evidenceRaw);
  rec.lowOverlapStreak = Number.isInteger(rec.lowOverlapStreak) ? rec.lowOverlapStreak : 0;
  rec.goalEpoch = Number.isInteger(rec.goalEpoch) && rec.goalEpoch > 0 ? rec.goalEpoch : 1;
  rec.lastCapturedPrompt = typeof rec.lastCapturedPrompt === 'string' ? rec.lastCapturedPrompt : '';
  rec.lastCapturedTurnKey = typeof rec.lastCapturedTurnKey === 'string' ? rec.lastCapturedTurnKey : '';
  rec.evidenceLastTurnKey = typeof rec.evidenceLastTurnKey === 'string' ? rec.evidenceLastTurnKey : '';
  rec.lastMergedRelSeq = Number.isInteger(rec.lastMergedRelSeq) ? rec.lastMergedRelSeq : 0;
  rec.lastMergedRelEditSeq = Number.isInteger(rec.lastMergedRelEditSeq) ? rec.lastMergedRelEditSeq : -1;
  rec.reviewBypass = rec.reviewBypass === true;
  return rec;
}

function sessionStateFileFor({ cwd = process.cwd(), sessionId = '', agent = 'agent', dataDir = undefined } = {}) {
  const effSessionId = String(sessionId || '').trim();
  const effAgent = String(agent || 'agent').trim() || 'agent';
  const resolvedDataDir = getMemorixDataDir(dataDir);
  const effCwd = cwd || process.cwd();
  if (!effSessionId) return { file: '', mdFile: '', cpDir: '', resolvedDataDir, effSessionId: '', effAgent, cwd: effCwd };
  const cpDir = checkpointDirFor(resolvedDataDir);
  const base = `sess-${hashShort(`${effAgent}:${effSessionId}`)}.json`;
  return {
    file: path.join(cpDir, base),
    mdFile: path.join(cpDir, base.replace(/\.json$/, '.md')),
    cpDir,
    resolvedDataDir,
    effSessionId,
    effAgent,
    cwd: effCwd
  };
}

function withStateLock(filePath, fn) {
  const lockPath = `${filePath}.lock`;
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    let lastErr = null;
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        break;
      } catch (err) {
        lastErr = err;
        if (err?.code !== 'EEXIST') return null;
        try {
          const st = fs.lstatSync(lockPath);
          if ((Date.now() - st.mtimeMs) > 3000) {
            try { fs.unlinkSync(lockPath); } catch {}
            continue;
          }
        } catch {}
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); } catch {}
      }
    }
    if (fd === null) return null;
    return fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

function renderGoalMarkdown(rec) {
  const lines = [
    '# Session Goal',
    `- project: ${rec.projectId || ''}`,
    `- agent: ${rec.agent || ''}`,
    `- session: ${rec.sessionId || ''}`,
    `- updated: ${rec.updatedAt || rec.capturedAt || ''}`
  ];
  if (rec.sessionGoal) lines.push('', '## Goal', rec.sessionGoal);
  if (rec.activeTask && rec.activeTask !== rec.sessionGoal) lines.push('', '## Latest task', rec.activeTask);
  const prompts = Array.isArray(rec.userPrompts) ? rec.userPrompts.slice(-6) : [];
  if (prompts.length > 0) {
    lines.push('', '## Recent requests');
    for (const p of prompts) lines.push(`- ${p}`);
  }
  const open = (rec.ledger || []).filter((it) => it.status === 'open' || it.status === 'needs_user_ack');
  if (open.length > 0) {
    lines.push('', '## Open ledger');
    for (const it of open) lines.push(`- ${it.id} (${it.status}): ${it.text} [${it.verify?.kind || 'manual_ack'}]`);
  }
  if (Array.isArray(rec.editedFiles) && rec.editedFiles.length > 0) {
    lines.push('', '## Files');
    for (const f of rec.editedFiles.slice(-12)) lines.push(`- ${f}`);
  }
  return lines.join('\n').slice(0, 8000);
}

export function readSessionState({ cwd = process.cwd(), sessionId = '', agent = 'agent', dataDir = undefined } = {}) {
  try {
    const info = sessionStateFileFor({ cwd, sessionId, agent, dataDir });
    if (!info.file) return null;
    const raw = readJsonSafe(info.file);
    return raw ? normalizeSessionRecord(raw) : null;
  } catch {
    return null;
  }
}

export function updateSessionState({ cwd = process.cwd(), sessionId = '', agent = 'agent', dataDir = undefined } = {}, mutate) {
  try {
    const info = sessionStateFileFor({ cwd, sessionId, agent, dataDir });
    if (!info.file) return null;
    return withStateLock(info.file, () => {
      const raw = readJsonSafe(info.file) || {};
      const rec = normalizeSessionRecord(raw);
      if (!rec.sessionId) {
        const proj = resolveEffectiveProject({ cwd: cwd || process.cwd(), resolvedDataDir: info.resolvedDataDir });
        rec.projectId = rec.projectId || proj.primaryId || '';
        rec.projectIds = Array.isArray(rec.projectIds) && rec.projectIds.length > 0 ? rec.projectIds : proj.projectIds;
        rec.sessionId = info.effSessionId;
        rec.agent = rec.agent || info.effAgent;
        rec.sessionStartedAt = rec.sessionStartedAt || new Date().toISOString();
      }
      const beforeSnapshot = JSON.stringify(rec);
      if (typeof mutate === 'function') mutate(rec);
      const mutated = JSON.stringify(rec) !== beforeSnapshot;
      const existed = fs.existsSync(info.file);
      if (!mutated && existed) return rec;
      const nowIso = new Date().toISOString();
      rec.updatedAt = nowIso;
      if (!rec.capturedAt) rec.capturedAt = nowIso;
      rec.goal = rec.sessionGoal || rec.goal || '';
      rec.task = rec.activeTask || rec.task || '';
      writeJsonAtomicBestEffort(info.file, rec);
      writeTextAtomicBestEffort(info.mdFile, renderGoalMarkdown(rec));
      return rec;
    });
  } catch {
    return null;
  }
}

function tokenizeOverlap(text) {
  const folded = normalizeFoldText(text);
  const out = new Set();
  for (const m of folded.match(/[a-z0-9_.\-/]{3,}/g) || []) {
    if (STOPWORDS.has(m)) continue;
    out.add(m);
  }
  return out;
}

function overlapRatio(a, b) {
  const sa = tokenizeOverlap(a);
  const sb = tokenizeOverlap(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / Math.min(sa.size, sb.size);
}

function promptMentionsEditedFile(prompt, editedFiles) {
  const foldedPrompt = normalizeFoldText(prompt);
  for (const f of editedFiles || []) {
    const base = normalizeFoldText(path.posix.basename(String(f || '').replace(/\\/g, '/')));
    if (base && base.length >= 3 && foldedPrompt.includes(base)) return true;
  }
  return false;
}

function evaluateGoalUpdate(rec, prompt) {
  const newTask = truncateText(prompt, 300);
  const prevGoal = rec.sessionGoal || '';
  if (!prevGoal) return { pivoted: false, goal: newTask, lowOverlapStreak: 0 };
  if (PIVOT_EXPLICIT_RE.test(prompt)) return { pivoted: true, goal: newTask, lowOverlapStreak: 0 };
  const ratio = overlapRatio(prevGoal, newTask);
  const touchedOld = promptMentionsEditedFile(prompt, rec.editedFiles || []);
  if (ratio < 0.1 && !touchedOld) {
    const streak = (Number(rec.lowOverlapStreak) || 0) + 1;
    return { pivoted: streak >= 2, goal: newTask, lowOverlapStreak: streak };
  }
  return { pivoted: false, goal: prevGoal, lowOverlapStreak: 0 };
}

function stripNonActionableText(text) {
  let t = String(text || '');
  t = t.replace(/```[\s\S]*?```/g, ' ');
  t = t.replace(/(?:^|\n)\s*>.*(?=\n|$)/g, '\n');
  t = t.replace(/(?:^|\n)\s+at\s+.*(?=\n|$)/g, '\n');
  return t.trim();
}

function isQuestionLike(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/\?\s*$/.test(t)) return true;
  if (/^(?:tại\s+sao|vì\s+sao|sao\s+(?:lại|vậy|thế(?![\p{L}\p{N}_]))|why(?![\p{L}\p{N}_])|how(?![\p{L}\p{N}_])|what(?![\p{L}\p{N}_])|when(?![\p{L}\p{N}_])|where(?![\p{L}\p{N}_])|who(?![\p{L}\p{N}_])|which(?![\p{L}\p{N}_])|khi\s+nào|làm\s+sao|có\s+phải|phải\s+không|được\s+không|ok\s+chưa|xong\s+chưa)(?![\p{L}\p{N}_])/iu.test(t)) return true;
  return false;
}

function inferVerify(text) {
  const s = String(text || '');
  const cmdMatch = s.match(CMD_HINT_RE);
  if (cmdMatch) return { kind: 'cmd_evidence', target: cmdMatch[0].trim() };
  const fileMatch = s.match(FILE_TARGET_RE);
  if (fileMatch) return { kind: 'file_diff', target: fileMatch[1].trim() };
  if (/\b(?:test|kiểm\s+tra|kiem\s+tra|verify|xác\s+minh)\b/i.test(s)) return { kind: 'cmd_evidence', target: '' };
  return { kind: 'manual_ack', target: '' };
}

function addLedgerItem(rec, text, source, verifyOverride = null) {
  const cleanText = truncateText(redactSecrets(String(text || '').replace(/^[-*•\d.)\s]+/, '').trim()), 300);
  if (!cleanText || cleanText.length < 4) return null;
  const dup = rec.ledger.find((it) => it.status !== 'cancelled' && normalizeFoldText(it.text) === normalizeFoldText(cleanText));
  if (dup) return null;
  const seq = rec.nextLedgerSeq || 1;
  const item = {
    id: `L${seq}`,
    text: cleanText,
    status: 'open',
    verify: verifyOverride || inferVerify(cleanText),
    src: source || '',
    goalEpoch: Number(rec.goalEpoch) || 1,
    createdAt: new Date().toISOString(),
    evidenceSeq: normalizeEvidence(rec.evidence).seq
  };
  rec.nextLedgerSeq = seq + 1;
  rec.ledger.push(item);
  return item;
}

function extractPromptCommitments(rawPrompt) {
  const cleaned = stripNonActionableText(cleanUserPromptText(String(rawPrompt || '')));
  if (!cleaned || isQuestionLike(cleaned)) return [];
  const items = [];
  const seen = new Set();
  const push = (txt) => {
    const t = truncateText(redactSecrets(String(txt || '').replace(/^[-*•\d.)\s]+/, '').trim()), 300);
    if (!t || t.length < 4) return;
    const key = normalizeFoldText(t);
    if (seen.has(key)) return;
    seen.add(key);
    items.push(t);
  };
  let inSection = false;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const header = line.match(COMMIT_HEADER_RE);
    if (header) {
      inSection = true;
      const rest = String(header[1] || '').trim();
      if (rest && !isQuestionLike(rest)) push(rest);
      continue;
    }
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (bullet) {
      if ((inSection || COMMIT_MODAL_RE.test(line)) && !isQuestionLike(bullet[1])) push(bullet[1]);
      continue;
    }
    if (inSection) {
      if (/^[a-zà-ỹ].*[:：]$/i.test(line) && line.length < 80) {
        inSection = false;
        continue;
      }
      if (!isQuestionLike(line)) push(line);
      continue;
    }
    if (COMMIT_MODAL_RE.test(line) && !isQuestionLike(line)) {
      for (const clause of line.split(/[;.]\s+/)) {
        if (COMMIT_MODAL_RE.test(clause) && !isQuestionLike(clause)) push(clause);
      }
    }
  }
  return items.slice(0, 20);
}

function extractAssistantPlanCommitments(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const body = raw.slice(-8000);
  if (!PLAN_HEADER_RE.test(body) && !/(?:^|\n)\s*[-*]\s*\[[ xX]\]\s+/.test(body)) return [];
  if (OPTION_MARKER_RE.test(body)) return [];
  if (/\?\s*$/.test(body.trim())) return [];
  const items = [];
  const seen = new Set();
  for (const line of body.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:[-*•]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)$/);
    if (!m) continue;
    const t = truncateText(m[1].trim(), 300);
    if (t.length < 6) continue;
    const k = normalizeFoldText(t);
    if (seen.has(k)) continue;
    seen.add(k);
    items.push(t);
    if (items.length >= 12) break;
  }
  return items;
}

function applyLedgerCommands(prompt, rec) {
  const text = String(prompt || '').trim();
  if (!text) return false;
  let changed = false;
  const nowIso = new Date().toISOString();
  if (LEDGER_CLEAR_RE.test(text)) {
    for (const it of rec.ledger) {
      if (it.status === 'open' || it.status === 'needs_user_ack' || it.status === 'deferred') {
        it.status = 'cancelled';
        it.cancelledAt = nowIso;
        changed = true;
      }
    }
    return changed;
  }
  for (const m of text.matchAll(LEDGER_CANCEL_RE)) {
    const id = String(m[1] || '').toUpperCase();
    for (const it of rec.ledger) {
      if (it.id.toUpperCase() === id && it.status !== 'done' && it.status !== 'cancelled') {
        it.status = 'cancelled';
        it.cancelledAt = nowIso;
        changed = true;
      }
    }
  }
  return changed;
}

function deferOpenLedgerForPivot(rec, newGoal) {
  const nowIso = new Date().toISOString();
  for (const it of rec.ledger) {
    if (it.status === 'open') {
      it.status = 'deferred';
      it.deferredAt = nowIso;
    }
  }
  rec.goalEpoch = (Number(rec.goalEpoch) || 1) + 1;
  rec.sessionGoal = truncateText(newGoal, 300);
  rec.lowOverlapStreak = 0;
}

export function renderAnchorLine(state) {
  const rec = state && typeof state === 'object' && state.sessionGoal !== undefined
    ? state
    : normalizeSessionRecord(state || {});
  const goal = truncateText(rec.sessionGoal || rec.activeTask || '', 90);
  const open = (rec.ledger || []).filter((it) => it.status === 'open');
  let line = `[Memorix Goal] Mục tiêu: ${goal || '(chưa rõ)'}`;
  if (open.length > 0) {
    const ids = open.slice(0, 4).map((it) => it.id).join(',');
    line += ` · Ledger: còn ${open.length} mục (${ids}${open.length > 4 ? ',…' : ''})`;
  }
  return truncateText(line, 180);
}

export function renderLedgerStatus(state) {
  const rec = state && typeof state === 'object' && state.sessionGoal !== undefined
    ? state
    : normalizeSessionRecord(state || {});
  const items = (rec.ledger || []).filter((it) => it.status === 'open' || it.status === 'needs_user_ack' || it.status === 'deferred');
  if (items.length === 0) return '';
  const lines = [`[Memorix Ledger] Mục tiêu: ${truncateText(rec.sessionGoal || rec.activeTask || '', 120) || '(chưa rõ)'}`];
  for (const it of items) lines.push(`- ${it.id} (${it.status}): ${truncateText(it.text, 180)}`);
  return lines.join('\n');
}

export function renderCoreBlock(state, maxChars = CORE_BLOCK_MAX_CHARS, opts = {}) {
  const rec = state && typeof state === 'object' && state.sessionGoal !== undefined
    ? state
    : normalizeSessionRecord(state || {});
  const lines = ['### Trạng thái phiên (lõi)'];
  const goal = truncateText(rec.sessionGoal || '', 300);
  const task = truncateText(rec.activeTask || rec.task || '', 300);
  if (goal) lines.push(`- Mục tiêu: ${goal}`);
  if (task && task !== goal) lines.push(`- Việc hiện tại: ${task}`);
  const guidance = truncateText(rec.compactGuidance || '', 180);
  if (guidance) lines.push(`- Focus: ${guidance}`);
  const open = (rec.ledger || []).filter((it) => it.status === 'open' || it.status === 'needs_user_ack');
  if (open.length > 0) {
    const openCount = open.filter((it) => it.status === 'open').length;
    lines.push(`- Ledger: ${openCount} mục mở`);
    for (const it of open.slice(0, 12)) {
      lines.push(`  - ${it.id} (${it.status}): ${truncateText(it.text, 200)}`);
    }
  }
  const prompts = (Array.isArray(rec.userPrompts) ? rec.userPrompts : [])
    .filter((p) => p && normalizeFoldText(p) !== normalizeFoldText(goal) && normalizeFoldText(p) !== normalizeFoldText(task))
    .slice(-2);
  if (prompts.length > 0) {
    lines.push(`- Yêu cầu gần nhất: ${prompts.map((p) => truncateText(p, 160)).join(' | ')}`);
  }
  if (Array.isArray(rec.editedFiles) && rec.editedFiles.length > 0) {
    lines.push(`- Files: ${joinBoundedItems(rec.editedFiles.slice(-8), ', ', 400, true)}`);
  }
  const obsIds = Array.isArray(rec.savedObsIds) ? rec.savedObsIds.slice(-5) : [];
  if (obsIds.length > 0 && opts.includeObsIds !== false) lines.push(`- Ký ức phiên: ${obsIds.map((id) => `obs:${id}`).join(', ')}`);
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;
  return `${full.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function captureRealPrompt({ cwd = process.cwd(), sessionId = '', agent = 'agent', prompt = '', assistantText = '', dataDir = undefined, perStepMode = false, turnKey = '' } = {}) {
  try {
    const rawPrompt = String(prompt || '').trim();
    if (!rawPrompt) return null;
    if (isSyntheticPrompt(rawPrompt) || isGateFollowUpPrompt(rawPrompt) || isCompactCommandPrompt(rawPrompt)) return null;
    const cleanedPrompt = cleanUserPromptText(rawPrompt);
    if (!cleanedPrompt) return null;
    const approvalsEarly = cleanedPrompt.length <= 40 && APPROVAL_REPLY_RE.test(cleanedPrompt) && !isQuestionLike(cleanedPrompt);
    if (!approvalsEarly && isTrivialPrompt(rawPrompt)) return null;
    const info = sessionStateFileFor({ cwd, sessionId, agent, dataDir });
    if (!info.file) return null;
    const isContinuation = isContinuationPrompt(cleanedPrompt);
    const added = [];
    let pivot = false;
    let goalUpdated = false;
    let repeated = false;
    const promptKey = normalizeFoldText(cleanedPrompt);
    const perStep = perStepMode === true;
    const stepTurnKey = String(turnKey || '');
    const sameStepTurn = (rec) => !perStep || (rec.lastCapturedTurnKey || '') === stepTurnKey;
    if (perStep) {
      // Hot path for per-step hooks: read-only check first so a repeated step performs no lock/write at all.
      const preState = readSessionState({ cwd, sessionId, agent, dataDir });
      if (preState && preState.lastCapturedPrompt === promptKey && sameStepTurn(preState)) {
        return {
          anchor: renderAnchorLine(preState),
          state: preState,
          ledgerAdded: [],
          pivot: false,
          goalUpdated: false,
          repeated: true
        };
      }
    }
    const state = updateSessionState({ cwd, sessionId, agent, dataDir }, (rec) => {
      // Per-step hooks (Antigravity/OpenCode/DSH) replay the same user prompt on every model step;
      // only the first capture of a prompt may touch goal/streak/ledger.
      if (perStep && rec.lastCapturedPrompt && rec.lastCapturedPrompt === promptKey && sameStepTurn(rec)) {
        repeated = true;
        return;
      }
      rec.lastCapturedPrompt = promptKey;
      rec.lastCapturedTurnKey = stepTurnKey;
      if (isContinuation) {
        if (cleanedPrompt) rec.activeTask = rec.activeTask || truncateText(cleanedPrompt, 300);
        return;
      }
      const replyIsApproval = cleanedPrompt.length <= 40 && APPROVAL_REPLY_RE.test(cleanedPrompt) && !isQuestionLike(cleanedPrompt);
      if (replyIsApproval) {
        // Approval replies only freeze the pending plan checklist; they never move the goal/active task.
        const planItems = extractAssistantPlanCommitments(assistantText);
        for (const t of planItems) {
          const it = addLedgerItem(rec, t, 'approved-plan');
          if (it) added.push(it.id);
        }
        return;
      }
      if (isQuestionLike(cleanedPrompt)) return; // questions never move goal/task nor cancel items
      const hadCancelCommand = applyLedgerCommands(cleanedPrompt, rec);
      if (hadCancelCommand && cleanedPrompt.length <= 60) return; // pure cancel command must not move goal/task

      // New actionable user turn starts a new evidence window (keep the monotonic seq so stale evidence cannot pass).
      const prevEv = normalizeEvidence(rec.evidence);
      rec.evidence = { seq: prevEv.seq, lastEditSeq: -1, commands: [], editedFiles: [], fileEdits: [], reviewOk: false, reviewVerdict: '' };
      rec.evidenceLastTurnKey = '';
      rec.lastMergedRelSeq = 0;
      rec.lastMergedRelEditSeq = -1;
      rec.stopBlockState = { key: '', count: 0 };

      // 1) Goal engine first: a pivot defers the old epoch's open items BEFORE the new prompt is captured.
      const g = evaluateGoalUpdate(rec, cleanedPrompt);
      rec.lowOverlapStreak = Number(g.lowOverlapStreak) || 0;
      if (g.pivoted) {
        pivot = true;
        goalUpdated = true;
        deferOpenLedgerForPivot(rec, g.goal);
      } else if (!rec.sessionGoal) {
        rec.sessionGoal = g.goal || truncateText(cleanedPrompt, 300);
        goalUpdated = true;
      }
      rec.activeTask = truncateText(cleanedPrompt, 300);
      const entry = truncateText(cleanedPrompt, 240);
      const existing = Array.isArray(rec.userPrompts) ? rec.userPrompts : [];
      if (entry && !existing.some((p) => normalizeFoldText(p) === normalizeFoldText(entry))) {
        rec.userPrompts = [...existing, entry].slice(-6);
      }

      // 2) Commitments from this prompt (only when it is not a question).
      const promptItems = extractPromptCommitments(cleanedPrompt);
      for (const t of promptItems) {
        const it = addLedgerItem(rec, t, 'user-prompt');
        if (it) added.push(it.id);
      }
      if (promptItems.length === 0 && !isQuestionLike(cleanedPrompt) && !isContextGapPrompt(cleanedPrompt) && ACTION_PROMPT_RE.test(cleanedPrompt)) {
        const it = addLedgerItem(rec, cleanedPrompt, 'root-task', { kind: 'root_evidence', target: '' });
        if (it) added.push(it.id);
      }
    });
    if (!state) return null;
    return { anchor: renderAnchorLine(state), state, ledgerAdded: added, pivot, goalUpdated, repeated };
  } catch {
    return null;
  }
}

function normalizeEvidence(raw) {
  const ev = raw && typeof raw === 'object' ? raw : {};
  return {
    seq: Number.isInteger(ev.seq) ? ev.seq : 0,
    lastEditSeq: Number.isInteger(ev.lastEditSeq) ? ev.lastEditSeq : -1,
    commands: Array.isArray(ev.commands) ? ev.commands.filter((c) => c && typeof c === 'object') : [],
    editedFiles: Array.isArray(ev.editedFiles) ? ev.editedFiles.map(String).filter(Boolean) : [],
    fileEdits: Array.isArray(ev.fileEdits)
      ? ev.fileEdits.filter((x) => x && typeof x === 'object' && typeof x.path === 'string' && Number.isInteger(x.seq))
      : [],
    reviewOk: ev.reviewOk === true,
    reviewVerdict: typeof ev.reviewVerdict === 'string' ? ev.reviewVerdict : ''
  };
}

function mergeEvidence(a, b) {
  const base = normalizeEvidence(a);
  const inc = normalizeEvidence(b);
  const commands = [...base.commands];
  for (const c of inc.commands) {
    if (!commands.some((x) => x.seq === c.seq && x.cmd === c.cmd && x.ok === c.ok)) commands.push(c);
  }
  const fileEdits = [...base.fileEdits];
  for (const fe of inc.fileEdits) {
    if (!fileEdits.some((x) => x.seq === fe.seq && x.path === fe.path)) fileEdits.push(fe);
  }
  return {
    seq: Math.max(base.seq, inc.seq),
    lastEditSeq: Math.max(base.lastEditSeq, inc.lastEditSeq),
    commands: commands.slice(-30),
    editedFiles: [...new Set([...base.editedFiles, ...inc.editedFiles])].slice(-40),
    fileEdits: fileEdits.slice(-80),
    reviewOk: base.reviewOk || inc.reviewOk,
    reviewVerdict: inc.reviewVerdict || base.reviewVerdict || ''
  };
}

function collectPathsFromToolInput(inp) {
  const paths = [];
  if (!inp || typeof inp !== 'object') return paths;
  for (const k of ['file_path', 'filePath', 'path', 'file', 'notebook_path']) {
    if (typeof inp[k] === 'string' && inp[k].trim()) paths.push(inp[k].trim());
  }
  if (Array.isArray(inp.edits)) {
    for (const e of inp.edits) {
      if (e && typeof e === 'object') {
        for (const k of ['file_path', 'filePath', 'path']) {
          if (typeof e[k] === 'string' && e[k].trim()) paths.push(e[k].trim());
        }
      }
    }
  }
  for (const patchKey of ['patchText', 'patch', 'input']) {
    if (typeof inp[patchKey] === 'string') {
      for (const m of inp[patchKey].matchAll(/^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s+(.+)$/gm)) {
        if (m[1] && m[1].trim()) paths.push(m[1].trim());
      }
    }
  }
  return paths;
}

export function recordToolEvidence({ cwd = process.cwd(), sessionId = '', agent = 'agent', tool = '', input = null, resultText = '', isError = false, ok = undefined, dataDir = undefined } = {}) {
  try {
    const info = sessionStateFileFor({ cwd, sessionId, agent, dataDir });
    if (!info.file) return null;
    const t = String(tool || '').toLowerCase();
    const inp = input && typeof input === 'object' ? input : {};
    const editTool = isEditToolName(t);
    const shellLike = /(?:bash|shell|exec|run[_-]?command|terminal|powershell|pwsh)/i.test(t) || typeof inp.command !== 'undefined' || typeof inp.cmd !== 'undefined';
    // Read-only tools change nothing in the ledger evidence; skip lock + file writes entirely.
    if (!editTool && !shellLike) return null;
    return updateSessionState({ cwd, sessionId, agent, dataDir }, (rec) => {
      const ev = normalizeEvidence(rec.evidence);
      ev.seq += 1;
      const seq = ev.seq;
      if (editTool && !isError) {
        const paths = collectPathsFromToolInput(inp);
        if (paths.length > 0) {
          ev.lastEditSeq = seq;
          for (const p of paths) {
            if (!ev.editedFiles.includes(p)) ev.editedFiles.push(p);
            ev.fileEdits.push({ path: p, seq });
          }
          ev.editedFiles = ev.editedFiles.slice(-40);
          ev.fileEdits = ev.fileEdits.slice(-80);
        }
      }
      if (shellLike) {
        const cmd = commandTextFromInput(inp);
        if (cmd) {
          const text = String(resultText || '');
          const exitFail = EXIT_FAIL_RE.test(text);
          const passed = ok !== undefined ? Boolean(ok) : (!(isError === true) && !exitFail);
          ev.commands = [...ev.commands, { cmd: cmd.slice(0, 300), ok: passed, seq, at: new Date().toISOString() }].slice(-20);
        }
      }
      rec.evidence = ev;
    });
  } catch {
    return null;
  }
}

export function recordReviewEvidence({ cwd = process.cwd(), sessionId = '', agent = 'agent', ok = false, verdict = '', dataDir = undefined } = {}) {
  return updateSessionState({ cwd, sessionId, agent, dataDir }, (rec) => {
    const ev = normalizeEvidence(rec.evidence);
    ev.reviewOk = Boolean(ok);
    ev.reviewVerdict = String(verdict || '').slice(0, 400);
    rec.evidence = ev;
  });
}

function cmdMatchesTarget(cmd, target) {
  if (!target) return true;
  const c = normalizeFoldText(cmd);
  const t = normalizeFoldText(target);
  return c.includes(t) || t.includes(c);
}

function verifyItemSatisfied(item, evidence) {
  const v = item.verify || { kind: 'manual_ack' };
  const kind = v.kind || 'manual_ack';
  const createdSeq = Number.isInteger(item.evidenceSeq) ? item.evidenceSeq : -1;
  if (kind === 'review_pass') return evidence.reviewOk === true;
  if (kind === 'cmd_evidence') {
    return evidence.commands.some((c) => c && c.ok === true
      && Number(c.seq) > Number(evidence.lastEditSeq)
      && Number(c.seq) > createdSeq
      && cmdMatchesTarget(String(c.cmd || ''), String(v.target || '')));
  }
  if (kind === 'file_diff' || kind === 'root_evidence') {
    if (kind === 'root_evidence') {
      return evidence.lastEditSeq > createdSeq
        || evidence.commands.some((c) => c && c.ok === true && Number(c.seq) > createdSeq);
    }
    if (v.target) {
      if (!(evidence.lastEditSeq > createdSeq)) return false;
      const targetFold = normalizeFoldText(String(v.target).replace(/\\/g, '/'));
      const base = normalizeFoldText(path.posix.basename(String(v.target).replace(/\\/g, '/')));
      const matchesTarget = (f) => {
        const ff = normalizeFoldText(String(f).replace(/\\/g, '/'));
        return ff === targetFold || ff.endsWith(`/${targetFold}`) || (base.length >= 3 && path.posix.basename(ff) === base);
      };
      if (evidence.fileEdits.length > 0) {
        return evidence.fileEdits.some((fe) => fe && Number(fe.seq) > createdSeq && matchesTarget(fe.path));
      }
      return evidence.editedFiles.some(matchesTarget);
    }
    return evidence.lastEditSeq > createdSeq;
  }
  return false;
}

function applyPassiveVerify(rec, evidence) {
  const ev = normalizeEvidence(evidence);
  let changed = false;
  for (const it of rec.ledger || []) {
    if (!it || it.status !== 'open') continue;
    const kind = it.verify?.kind || 'manual_ack';
    if (kind === 'manual_ack') continue;
    if (verifyItemSatisfied(it, ev)) {
      it.status = 'done';
      it.doneAt = new Date().toISOString();
      it.doneBy = 'passive-verify';
      changed = true;
    }
  }
  return changed;
}

export function hasOpenMechanicalLedger({ cwd = process.cwd(), sessionId = '', agent = 'agent', dataDir = undefined } = {}) {
  if (process.env.MEMORIX_LEDGER_ENABLED === '0') return false;
  try {
    const rec = readSessionState({ cwd, sessionId, agent, dataDir });
    if (!rec) return false;
    // Cap is exhausted only after the release evaluation (count = CAP + 1); while count <= CAP the Stop is still blocked.
    if ((rec.stopBlockState?.count || 0) > LEDGER_STOP_CAP) return false;
    return rec.ledger.some((it) => it.status === 'open' && (it.verify?.kind || 'manual_ack') !== 'review_pass');
  } catch {
    return false;
  }
}

// Review-gate yield predicate: only yield once memorix-gate actually blocked a Stop for this ledger cycle.
// On the first Stop (count 0) review-gate proceeds, so a ledger verified later in that same Stop can never
// silently lose its independent review run due to parallel hook ordering.
export function shouldYieldReviewGateToLedger({ cwd = process.cwd(), sessionId = '', agent = 'agent', dataDir = undefined } = {}) {
  if (process.env.MEMORIX_LEDGER_ENABLED === '0') return false;
  try {
    const rec = readSessionState({ cwd, sessionId, agent, dataDir });
    if (!rec) return false;
    const count = Number(rec.stopBlockState?.count) || 0;
    if (count <= 0 || count > LEDGER_STOP_CAP) return false;
    return rec.ledger.some((it) => it.status === 'open' && (it.verify?.kind || 'manual_ack') !== 'review_pass');
  } catch {
    return false;
  }
}

// Review-gate calls this when it is about to honor stop_hook_active: returns true once after a ledger cycle released
// (verified or capped), so the review run is not silently skipped by stop_hook_active.
export function consumeReviewGateBypassStopActive({ cwd = process.cwd(), sessionId = '', agent = 'agent', dataDir = undefined } = {}) {
  if (process.env.MEMORIX_LEDGER_ENABLED === '0') return false;
  try {
    const info = sessionStateFileFor({ cwd, sessionId, agent, dataDir });
    if (!info.file) return false;
    let bypass = false;
    updateSessionState({ cwd, sessionId, agent, dataDir }, (rec) => {
      bypass = rec.reviewBypass === true;
      if (bypass) rec.reviewBypass = false;
    });
    return bypass;
  } catch {
    return false;
  }
}

function buildLedgerBlockReason(rec, open) {
  const lines = [
    `[Memorix Ledger] Còn ${open.length} mục đã chốt chưa hoàn tất (Mục tiêu: ${truncateText(rec.sessionGoal || rec.activeTask || '', 150) || '(chưa rõ)'}):`
  ];
  for (const it of open) {
    const kind = it.verify?.kind || 'manual_ack';
    const target = it.verify?.target ? ` — ${it.verify.target}` : '';
    lines.push(`- ${it.id} [${kind}${target}]: ${it.text}`);
  }
  lines.push('Làm nốt các mục trên và cung cấp bằng chứng kiểm được: mục cmd_evidence cần lệnh chạy exit code 0 SAU lần sửa cuối; file_diff cần sửa đúng file đích; mục manual_ack cần trình bày rõ kết quả. Không kết thúc khi còn mục mở; nếu người dùng đã huỷ một mục, ghi "huỷ L<id>".');
  return lines.join('\n');
}

export function evaluateLedgerStop({ cwd = process.cwd(), sessionId = '', agent = 'agent', dataDir = undefined, evidence = null, turnKey = '' } = {}) {
  if (process.env.MEMORIX_LEDGER_ENABLED === '0') return { block: false };
  try {
    const info = sessionStateFileFor({ cwd, sessionId, agent, dataDir });
    if (!info.file) return { block: false };
    const out = { block: false };
    updateSessionState({ cwd, sessionId, agent, dataDir }, (rec) => {
      let ev = normalizeEvidence(rec.evidence);
      const evTurnKey = `${turnKey || ''}`;
      if (evidence) {
        // Stop-hook transcript evidence has turn-relative seq: offset by the running seq and only merge entries
        // newer than what this turn already merged, so stale evidence never satisfies a fresh edit/commitment.
        const rel = normalizeEvidence(evidence);
        const sameTurn = rec.evidenceLastTurnKey === evTurnKey;
        const prevRelSeq = sameTurn ? (Number(rec.lastMergedRelSeq) || 0) : 0;
        const prevRelEdit = sameTurn ? (Number.isInteger(rec.lastMergedRelEditSeq) ? rec.lastMergedRelEditSeq : -1) : -1;
        if (rel.seq > prevRelSeq) {
          const base = ev.seq;
          const tailCommands = rel.commands.filter((c) => Number(c.seq) > prevRelSeq);
          const tailEdit = rel.lastEditSeq > prevRelEdit ? rel.lastEditSeq : -1;
          ev = mergeEvidence(ev, {
            ...rel,
            seq: base + rel.seq,
            lastEditSeq: tailEdit >= 0 ? base + tailEdit : -1,
            commands: tailCommands.map((c) => ({ ...c, seq: base + Number(c.seq) }))
          });
          rec.evidenceLastTurnKey = evTurnKey;
          rec.lastMergedRelSeq = rel.seq;
          rec.lastMergedRelEditSeq = Math.max(prevRelEdit, rel.lastEditSeq);
        }
      }
      rec.evidence = ev;
      applyPassiveVerify(rec, ev);
      // Key the cap counter on every item still in play (open + needs_user_ack), so converting manual_ack to
      // needs_user_ack does not reset the block counter mid-cycle.
      const inPlay = rec.ledger.filter((it) => it.status === 'open' || it.status === 'needs_user_ack');
      const openHash = hashShort(inPlay.map((it) => `${it.id}:${it.verify?.kind || ''}`).join('|'));
      const key = `${turnKey || ''}:${openHash}`;
      const prev = rec.stopBlockState || { key: '', count: 0 };
      const count = prev.key === key ? (Number(prev.count) || 0) + 1 : 1;
      for (const it of rec.ledger) {
        if (it.status === 'open' && (it.verify?.kind || 'manual_ack') === 'manual_ack' && it.manualAckAsked === true) {
          it.status = 'needs_user_ack';
          it.needsUserAckAt = new Date().toISOString();
        }
      }
      if (inPlay.length === 0) {
        if ((Number(prev.count) || 0) > 0) rec.reviewBypass = true;
        rec.stopBlockState = { key: '', count: 0 };
        out.block = false;
        out.statusText = '';
        return;
      }
      const open = rec.ledger.filter((it) => it.status === 'open' && (it.verify?.kind || 'manual_ack') !== 'review_pass');
      if (open.length === 0) {
        if ((Number(prev.count) || 0) > 0) rec.reviewBypass = true;
        rec.stopBlockState = { key: '', count: 0 };
        out.block = false;
        out.statusText = '';
        return;
      }
      rec.stopBlockState = { key, count };
      if (count > LEDGER_STOP_CAP) {
        rec.reviewBypass = true;
        out.block = false;
        out.escalated = true;
        out.statusText = renderLedgerStatus(rec);
        return;
      }
      for (const it of open) {
        if ((it.verify?.kind || 'manual_ack') === 'manual_ack') it.manualAckAsked = true;
      }
      out.block = true;
      out.reason = buildLedgerBlockReason(rec, open);
      out.statusText = renderLedgerStatus(rec);
    });
    return out;
  } catch {
    return { block: false };
  }
}

export function extractEvidenceFromToolCalls(toolCalls = [], opts = {}) {
  const ev = normalizeEvidence({});
  for (const call of toolCalls) {
    if (!call) continue;
    const seq = Number.isInteger(call.seq) ? call.seq : (ev.seq + 1);
    ev.seq = Math.max(ev.seq, seq);
    const t = String(call.name || '').toLowerCase();
    const inp = call.input && typeof call.input === 'object' ? call.input : {};
    const isError = call.isError === true;
    if (isEditToolName(t) && !isError) {
      const paths = collectPathsFromToolInput(inp);
      if (paths.length > 0) {
        ev.lastEditSeq = seq;
        for (const p of paths) {
          if (!ev.editedFiles.includes(p)) ev.editedFiles.push(p);
          ev.fileEdits.push({ path: p, seq });
        }
        ev.editedFiles = ev.editedFiles.slice(-40);
        ev.fileEdits = ev.fileEdits.slice(-80);
      }
    }
    const shellLike = /(?:bash|shell|exec|run[_-]?command|terminal|powershell|pwsh)/i.test(t) || typeof inp.command !== 'undefined';
    if (shellLike) {
      const cmd = commandTextFromInput(inp);
      if (cmd) {
        const text = String(call.resultText || '');
        const exitFail = EXIT_FAIL_RE.test(text);
        ev.commands.push({ cmd: cmd.slice(0, 300), ok: !isError && !exitFail, seq, at: new Date().toISOString() });
        ev.commands = ev.commands.slice(-30);
      }
    }
  }
  if (opts.reviewOk === true) {
    ev.reviewOk = true;
    ev.reviewVerdict = String(opts.reviewVerdict || 'OK').slice(0, 400);
  }
  return ev;
}

export async function recallBackgroundForPrompt({ cwd = process.cwd(), prompt = '', sessionId = '', agent = 'agent', dataDir = undefined, maxItems = 2, commit = true } = {}) {
  try {
    if (process.env.MEMORIX_AUTO_RECALL === '0') return '';
    const cleanPrompt = cleanUserPromptText(String(prompt || ''));
    if (!cleanPrompt) return '';
    const terms = extractSearchTerms(cleanPrompt, 6);
    if (terms.length < 2) return '';
    const resolvedDataDir = getMemorixDataDir(dataDir);
    const dbPath = path.join(resolvedDataDir, 'memorix.db');
    if (!fs.existsSync(dbPath)) return '';
    const { primaryId, projectIds } = resolveEffectiveProject({ cwd, resolvedDataDir });
    if (!primaryId || projectIds.length === 0) return '';
    const state = readSessionState({ cwd, sessionId, agent, dataDir });
    const served = new Set((state?.servedObsIds || []).map(Number));
    const ftsQuery = buildFtsQuery(terms.slice(0, 8));
    if (!ftsQuery) return '';
    let db = null;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 300;');
      const hasFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observations_fts'").get());
      if (!hasFts) return '';
      const placeholders = projectIds.map(() => '?').join(', ');
      let rows = [];
      try {
        const cols = db.prepare('PRAGMA table_info(observations)').all();
        const hasSourceDetail = cols.some((c) => c && c.name === 'sourceDetail');
        const hookClause = hasSourceDetail
          ? "AND (o.source IS NULL OR o.source != 'hook') AND (o.sourceDetail IS NULL OR o.sourceDetail != 'hook')"
          : "AND (o.source IS NULL OR o.source != 'hook')";
        rows = db.prepare(`
          SELECT o.id, o.entityName, o.type, o.title, o.narrative, o.projectId,
                 bm25(observations_fts, 2.0, 3.0, 1.0, 1.0, 0.8, 1.5, 0.3) AS rank
          FROM observations_fts
          JOIN observations o ON o.id = observations_fts.rowid
          WHERE observations_fts MATCH ?
            AND o.projectId IN (${placeholders})
            AND (o.status IS NULL OR o.status = 'active')
            AND (o.type IS NULL OR o.type != 'probe')
            AND (o.entityName IS NULL OR o.entityName != 'user-profile')
            ${hookClause}
          ORDER BY rank ASC, o.id DESC
          LIMIT 12
        `).all(ftsQuery, ...projectIds).filter((r) => !isNoiseRow(r));
      } catch {
        rows = [];
      }
      const picked = rows.filter((r) => !served.has(Number(r.id))).slice(0, maxItems);
      if (picked.length === 0) return '';
      const lines = picked.map((r) => `- \`obs:${r.id}\` [${r.type || 'note'}] ${truncateText(String(r.title || ''), 90)}: ${truncateText(String(r.narrative || '').replace(/\s+/g, ' '), 180)}`);
      const block = truncateText(`[Memorix nền — ký ức liên quan prompt này]\n${lines.join('\n')}`, BG_BLOCK_MAX_CHARS);
      if (sessionId && commit !== false) {
        const pickedIds = picked.map((r) => Number(r.id));
        updateSessionState({ cwd, sessionId, agent, dataDir }, (rec) => {
          rec.servedObsIds = [...new Set([...(rec.servedObsIds || []), ...pickedIds])].slice(-50);
        });
      }
      return block;
    } finally {
      try { db?.close?.(); } catch {}
    }
  } catch {
    return '';
  }
}

export async function recallProjectMemories({
  cwd = process.cwd(),
  prompt = '',
  fallbackTask = '',
  reason = 'session-start',
  sessionId = '',
  agent = '',
  maxMatched = undefined,
  maxRecent = undefined,
  maxProfile = undefined,
  maxChars = undefined,
  dataDir = undefined
} = {}) {
  const started = Date.now();
  const isPostCompact = reason === 'post-compact';
  const isContextGap = reason === 'context-gap';
  const postCompactFull = isPostCompact && ['1', 'true'].includes(String(process.env.MEMORIX_POST_COMPACT_FULL || '').trim().toLowerCase());
  const pointerPostCompact = isPostCompact && !postCompactFull;
  const effMaxMatched = maxMatched ?? (isPostCompact ? (pointerPostCompact ? 2 : 5) : 4);
  const effMaxRecent = maxRecent ?? (isPostCompact ? 0 : 4);
  const effMaxProfile = maxProfile ?? (isPostCompact ? 0 : 2);
  const effMaxChars = maxChars ?? (isPostCompact ? (pointerPostCompact ? 3400 : 12500) : 2600);
  const effSessionId = String(sessionId || '').trim();
  const resolvedDataDir = getMemorixDataDir(dataDir);
  const dbPath = path.join(resolvedDataDir, 'memorix.db');
  const { primaryId, projectIds, root } = resolveEffectiveProject({ cwd, resolvedDataDir });
  const hasDb = fs.existsSync(dbPath);
  const checkpointPreview = (isPostCompact || reason === 'context-gap')
    ? loadLatestCheckpoint({ resolvedDataDir, primaryId, projectIds, sessionId, agent, db: null })
    : null;

  if (!hasDb && !checkpointPreview) {
    return { ok: false, reason: 'db-missing', elapsedMs: Date.now() - started };
  }

  if (projectIds.length === 0) {
    return { ok: false, reason: 'project-unresolved', elapsedMs: Date.now() - started };
  }

  let db = null;
  if (hasDb) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 300;');
    } catch {
      try { db?.close?.(); } catch {}
      db = null;
      if (!checkpointPreview) {
        return { ok: false, reason: 'sqlite-unavailable', elapsedMs: Date.now() - started };
      }
    }
  }

  try {
    const rawCheckpoint = (isPostCompact || reason === 'context-gap')
      ? loadLatestCheckpoint({ resolvedDataDir, primaryId, projectIds, sessionId, agent, db })
      : null;
    const checkpoint = rawCheckpoint ? normalizeSessionRecord(rawCheckpoint) : null;

    const cleanedFb = redactSecrets(cleanUserPromptText(String(fallbackTask || '')));
    const effFallbackTask = (!cleanedFb || isSyntheticPrompt(fallbackTask) || isCompactCommandPrompt(fallbackTask) || isTrivialPrompt(fallbackTask) || isContinuationPrompt(fallbackTask))
      ? ''
      : cleanedFb;
    const rawPromptStr = String(prompt || '');
    const cleanedInputPrompt = cleanUserPromptText(rawPromptStr);
    const isWeakPromptInput = isSyntheticPrompt(rawPromptStr)
      || isCompactCommandPrompt(rawPromptStr)
      || isTrivialPrompt(rawPromptStr)
      || isContinuationPrompt(rawPromptStr)
      || isSyntheticPrompt(cleanedInputPrompt)
      || isCompactCommandPrompt(cleanedInputPrompt)
      || isTrivialPrompt(cleanedInputPrompt)
      || isContinuationPrompt(cleanedInputPrompt);
    const cleanBasePrompt = isPostCompact
      ? (isWeakPromptInput ? '' : cleanedInputPrompt)
      : ((isSyntheticPrompt(rawPromptStr) || isCompactCommandPrompt(rawPromptStr) || isSyntheticPrompt(cleanedInputPrompt) || isCompactCommandPrompt(cleanedInputPrompt)) ? '' : cleanedInputPrompt);
    const dedupTerms = (lists, maxOut) => {
      const seen = new Set();
      const out = [];
      for (const list of lists) {
        for (const t of list || []) {
          const clean = String(t || '').trim();
          const low = clean.toLowerCase();
          if (!clean || seen.has(low)) continue;
          seen.add(low);
          out.push(clean);
          if (out.length >= maxOut) return out;
        }
      }
      return out;
    };
    const effectiveAnchorTask = checkpoint?.baseTask || checkpoint?.task || effFallbackTask || '';
    const guidanceFull = isPostCompact && checkpoint?.compactGuidance
      ? extractPostCompactAnchorTerms(checkpoint.compactGuidance, 12)
      : [];
    const promptFull = isPostCompact && cleanBasePrompt
      ? extractPostCompactAnchorTerms(cleanBasePrompt, 12)
      : [];
    const taskFull = isPostCompact && effectiveAnchorTask
      ? extractPostCompactAnchorTerms(effectiveAnchorTask, 12)
      : [];
    const recentCpFiles = checkpoint?.editedFiles?.length
      ? prioritizeCheckpointFiles(checkpoint.editedFiles, 6)
      : [];
    const cpBasenameTerms = isPostCompact && recentCpFiles.length > 0
      ? recentCpFiles.flatMap((f) => extractPostCompactAnchorTerms(path.posix.basename(String(f).replace(/\\/g, '/')), 2))
      : [];
    const cpHintParts = checkpoint
      ? [effectiveAnchorTask, checkpoint.compactGuidance || '', ...recentCpFiles.map((f) => path.posix.basename(String(f).replace(/\\/g, '/')))]
      : (effFallbackTask ? [effFallbackTask] : []);
    const searchInputPrompt = [cleanBasePrompt, ...cpHintParts].filter(Boolean).join(' ');

    const placeholders = projectIds.map(() => '?').join(', ');
    const terms = isPostCompact
      ? dedupTerms([
          guidanceFull.slice(0, 5),
          promptFull.slice(0, 6),
          taskFull.slice(0, 12),
          guidanceFull,
          promptFull,
          cpBasenameTerms
        ], 16)
      : extractSearchTerms(searchInputPrompt, 10);
    const fileFtsTerms = isPostCompact && checkpoint?.editedFiles?.length
      ? extractCheckpointFileTerms(checkpoint.editedFiles, 6)
      : [];
    const combinedFtsTerms = dedupTerms([terms, fileFtsTerms], 20);
    const ftsQuery = buildFtsQuery(combinedFtsTerms);
    let cleanRecentAll = [];
    let matched = [];
    let recent = [];
    let profile = [];
    let savedObsRows = [];

    if (db) {
      let hasSourceDetail = false;
      let hasSessionIdCol = false;
      let hasUpdatedAtCol = false;
      try {
        const cols = db.prepare('PRAGMA table_info(observations)').all();
        hasSourceDetail = cols.some((c) => c && c.name === 'sourceDetail');
        hasSessionIdCol = cols.some((c) => c && c.name === 'sessionId');
        hasUpdatedAtCol = cols.some((c) => c && c.name === 'updatedAt');
      } catch {}
      const extraObsCols = `${hasSessionIdCol ? ', sessionId' : ''}${hasUpdatedAtCol ? ', updatedAt' : ''}`;
      const extraObsJoinCols = `${hasSessionIdCol ? ', o.sessionId' : ''}${hasUpdatedAtCol ? ', o.updatedAt' : ''}`;
      const excludeHookClause = (prefix = '') => (
        hasSourceDetail
          ? `AND (${prefix}source IS NULL OR ${prefix}source != 'hook') AND (${prefix}sourceDetail IS NULL OR ${prefix}sourceDetail != 'hook')`
          : `AND (${prefix}source IS NULL OR ${prefix}source != 'hook')`
      );

      const runRecent = (excludeHooks) => db.prepare(`
        SELECT id, entityName, type, title, narrative, filesModified, createdAt, projectId, source${extraObsCols}
        FROM observations
        WHERE projectId IN (${placeholders})
          AND (status IS NULL OR status = 'active')
          AND (type IS NULL OR type != 'probe')
          AND (entityName IS NULL OR entityName != 'user-profile')
          ${excludeHooks ? excludeHookClause() : ''}
        ORDER BY id DESC
        LIMIT 24
      `).all(...projectIds);

      try {
        cleanRecentAll = runRecent(true).filter((r) => !isNoiseRow(r));
      } catch {}

      const validSessionIds = new Set(
        [effSessionId, checkpoint?.memorixSessionId]
          .filter((s) => typeof s === 'string' && s.trim())
          .map((s) => s.trim())
      );
      const cpSavedObsIds = Array.isArray(checkpoint?.savedObsIds)
        ? [...new Set(checkpoint.savedObsIds.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
        : [];
      const cpSavedIdSet = new Set(cpSavedObsIds);
      const savedDisplayIds = new Set([...cpSavedObsIds].reverse().slice(0, 8));

      let directSessionRows = [];
      if (isPostCompact || reason === 'context-gap') {
        if (cpSavedObsIds.length > 0) {
          try {
            const idPh = cpSavedObsIds.map(() => '?').join(', ');
            const byIdRows = db.prepare(`
              SELECT id, entityName, type, title, narrative, filesModified, createdAt, projectId, source${extraObsCols}
              FROM observations
              WHERE id IN (${idPh})
                AND projectId IN (${placeholders})
                AND (status IS NULL OR status = 'active')
                AND (type IS NULL OR type != 'probe')
                AND (entityName IS NULL OR entityName != 'user-profile')
                ${excludeHookClause()}
              ORDER BY id DESC
            `).all(...cpSavedObsIds, ...projectIds).filter((r) => !isNoiseRow(r));
            directSessionRows.push(...byIdRows);
          } catch {}
        }
        if (hasSessionIdCol && validSessionIds.size > 0) {
          try {
            const sidList = [...validSessionIds];
            const sidPh = sidList.map(() => '?').join(', ');
            const bySidRows = db.prepare(`
              SELECT id, entityName, type, title, narrative, filesModified, createdAt, projectId, source${extraObsCols}
              FROM observations
              WHERE projectId IN (${placeholders})
                AND sessionId IN (${sidPh})
                AND (status IS NULL OR status = 'active')
                AND (type IS NULL OR type != 'probe')
                AND (entityName IS NULL OR entityName != 'user-profile')
                ${excludeHookClause()}
              ORDER BY id DESC
              LIMIT 10
            `).all(...projectIds, ...sidList).filter((r) => !isNoiseRow(r));
            for (const r of bySidRows) {
              if (!directSessionRows.some((x) => x.id === r.id)) directSessionRows.push(r);
            }
          } catch {}
        }
      }

      let ftsPool = [];
      if (ftsQuery) {
        try {
          const hasFts = Boolean(
            db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observations_fts'").get()
          );
          if (hasFts) {
            const runFts = (excludeHooks) => db.prepare(`
              SELECT o.id, o.entityName, o.type, o.title, o.narrative, o.filesModified, o.createdAt, o.projectId, o.source${extraObsJoinCols},
                     bm25(observations_fts, 2.0, 3.0, 1.0, 1.0, 0.8, 1.5, 0.3) AS rank
              FROM observations_fts
              JOIN observations o ON o.id = observations_fts.rowid
              WHERE observations_fts MATCH ?
                AND o.projectId IN (${placeholders})
                AND (o.status IS NULL OR o.status = 'active')
                AND (o.type IS NULL OR o.type != 'probe')
                AND (o.entityName IS NULL OR o.entityName != 'user-profile')
                ${excludeHooks ? excludeHookClause('o.') : ''}
              ORDER BY rank ASC, o.id DESC
              LIMIT 24
            `).all(ftsQuery, ...projectIds);

            const primaryRows = runFts(true).filter((r) => !isNoiseRow(r));
            // Never fall back to hook-sourced noise in post-compact; on normal turns only when 0 clean memories exist
            const pool = primaryRows.length > 0
              ? primaryRows
              : (!isPostCompact && cleanRecentAll.length === 0 ? runFts(false) : []);
            pool.sort((a, b) => {
              const pa = (TYPE_PRIORITY[a.type] || 1) * 0.15;
              const pb = (TYPE_PRIORITY[b.type] || 1) * 0.15;
              return (Number(a.rank || 0) - pa) - (Number(b.rank || 0) - pb);
            });
            ftsPool = pool;
          }
        } catch {}
      }

      if (isPostCompact) {
        // Strict session-scoped filtering after compaction: never pollute context with unrelated repo-wide recent memories.
        const fileMatchers = buildSessionFileMatchers(checkpoint, cleanBasePrompt, root);
        const hasSessionFiles = fileMatchers.fullSet.size > 0 || fileMatchers.dirRelSet.size > 0 || fileMatchers.bareSet.size > 0;
        const anchorTerms = dedupTerms([
          guidanceFull.slice(0, 5),
          promptFull.slice(0, 6),
          taskFull.slice(0, 12),
          guidanceFull,
          promptFull
        ], 16);
        const normMatchText = (s) => redactSecrets(String(s || '')).replace(/\s+/g, ' ').trim();
        const normCleanPrompt = normMatchText(cleanBasePrompt);
        const matchesCheckpointText = (candidate) => {
          const cleanCand = normMatchText(candidate);
          if (!cleanCand || !normCleanPrompt) return false;
          if (normCleanPrompt === cleanCand) return true;
          if (cleanCand.endsWith('...') && cleanCand.length > 19) {
            const prefix = cleanCand.slice(0, -3).trim();
            if (prefix.length >= 16 && normCleanPrompt.startsWith(prefix)) return true;
          }
          return false;
        };
        // `checkpoint.task` tracks the live activeTask (moved by captureRealPrompt each turn), so only
        // `baseTask` identifies the task the checkpoint was saved for; compare task only for legacy records
        // that predate baseTask.
        const sameAsCheckpointOrFallback = Boolean(
          normCleanPrompt
          && (matchesCheckpointText(checkpoint?.baseTask)
            || (!checkpoint?.baseTask && matchesCheckpointText(checkpoint?.task))
            || matchesCheckpointText(effFallbackTask))
        );
        const guidanceFilterTerms = guidanceFull;
        const freshPromptTerms = (cleanBasePrompt && !sameAsCheckpointOrFallback)
          ? promptFull
          : [];
        const { startMs: sessionStartMs, hasKnownStart } = resolveSessionStartMs(db, effSessionId, checkpoint);

        const scopedMap = new Map();
        const lowPrioritySavedRows = [];
        for (const r of directSessionRows) {
          if (savedDisplayIds.has(r.id)) continue;
          if (cpSavedIdSet.has(r.id)) {
            lowPrioritySavedRows.push(r);
            continue;
          }
          scopedMap.set(r.id, r);
        }

        const candidatePool = [...ftsPool];
        if (hasSessionFiles) {
          for (const r of cleanRecentAll) {
            if (!scopedMap.has(r.id) && !savedDisplayIds.has(r.id) && rowMatchesSessionFiles(r, fileMatchers, root)) {
              candidatePool.push(r);
            }
          }
        }

        for (const r of candidatePool) {
          if (scopedMap.has(r.id) || savedDisplayIds.has(r.id)) continue;
          if (cpSavedIdSet.has(r.id)) {
            if (!lowPrioritySavedRows.some((x) => x.id === r.id)) lowPrioritySavedRows.push(r);
            continue;
          }
          const rowSess = typeof r.sessionId === 'string' ? r.sessionId.trim() : '';
          const directHit = cpSavedIdSet.has(r.id) || (rowSess && validSessionIds.has(rowSess));
          if (rowSess && !directHit) {
            // Only skip another explicit sessionId if it doesn't match host or captured Memorix sessionId.
            if (checkpoint?.memorixSessionId || effSessionId) continue;
          }

          const fileMatch = hasSessionFiles && rowMatchesSessionFiles(r, fileMatchers, root);
          const rawTs = Date.parse(r.updatedAt || r.createdAt || '');
          const inSessionWindow = hasKnownStart && Number.isFinite(rawTs) && rawTs >= (sessionStartMs - 10 * 60_000);
          const { total: termHits, strong: strongHits } = countAnchorTermMatches(r, anchorTerms);
          const guidanceMatch = guidanceFilterTerms.length >= 2
            ? countAnchorTermMatches(r, guidanceFilterTerms)
            : { total: 0, strong: 0 };
          const freshPromptMatch = freshPromptTerms.length >= 2
            ? countAnchorTermMatches(r, freshPromptTerms)
            : { total: 0, strong: 0 };

          let keep = false;
          if (directHit) {
            keep = true;
          } else if (hasSessionFiles) {
            keep = fileMatch
              || (inSessionWindow && anchorTerms.length > 0 && termHits >= Math.min(2, anchorTerms.length))
              || (guidanceMatch.total >= 2 && guidanceMatch.strong >= 2)
              || (freshPromptMatch.total >= 2 && freshPromptMatch.strong >= 2);
          } else if (inSessionWindow && anchorTerms.length > 0 && termHits >= 1) {
            keep = true;
          } else if (anchorTerms.length >= 2) {
            keep = termHits >= 2 && strongHits >= 1;
          } else if (anchorTerms.length === 1) {
            const single = String(anchorTerms[0] || '');
            keep = strongHits >= 1 && (single.length >= 4 || /^[A-Z0-9_-]{3,}$/.test(single));
          }
          if (keep) scopedMap.set(r.id, r);
        }
        if (scopedMap.size < effMaxMatched) {
          for (const r of lowPrioritySavedRows) {
            if (scopedMap.size >= effMaxMatched) break;
            if (!scopedMap.has(r.id)) scopedMap.set(r.id, r);
          }
        }
        matched = [...scopedMap.values()].slice(0, effMaxMatched);
      } else {
        matched = ftsPool.slice(0, effMaxMatched);
      }

      const seenIds = new Set(matched.map((r) => r.id));

      if (cpSavedObsIds.length > 0) {
        const byId = new Map(directSessionRows.map((r) => [r.id, r]));
        for (const id of [...cpSavedObsIds].reverse()) {
          if (!savedDisplayIds.has(id)) continue;
          const row = byId.get(id);
          if (row) savedObsRows.push(row);
        }
        if (savedObsRows.length > 0) {
          for (const r of savedObsRows) seenIds.add(r.id);
          if (isPostCompact) {
            const savedIdSet = new Set(savedObsRows.map((r) => r.id));
            matched = matched.filter((r) => !savedIdSet.has(r.id));
          }
        }
      }

      if (effMaxRecent > 0) {
        try {
          const cleanUnseen = cleanRecentAll.filter((r) => !seenIds.has(r.id));
          // Never backfill hook noise into Recent when clean memories already exist (matched or recent)
          const picked = cleanUnseen.length > 0
            ? cleanUnseen
            : (matched.length === 0 && cleanRecentAll.length === 0
                ? runRecent(false).filter((r) => !seenIds.has(r.id))
                : []);
          recent = picked.slice(0, effMaxRecent);
          for (const r of recent) seenIds.add(r.id);
        } catch {}
      }

      if (effMaxProfile > 0) {
        try {
          const rows = db.prepare(`
            SELECT id, type, title, narrative, createdAt
            FROM observations
            WHERE entityName = 'user-profile'
              AND (status IS NULL OR status = 'active')
            ORDER BY id DESC
            LIMIT ?
          `).all(effMaxProfile + 2);
          profile = rows.filter((r) => !seenIds.has(r.id)).slice(0, effMaxProfile);
          for (const r of profile) seenIds.add(r.id);
        } catch {}
      }
    }

    // If this project has 0 project memories AND no compaction checkpoint, do not suppress fallback with only global user-profile
    if (matched.length + recent.length + savedObsRows.length === 0 && !checkpoint) {
      return { ok: false, reason: 'empty', projectId: primaryId, elapsedMs: Date.now() - started };
    }

    const elapsedMs = Date.now() - started;
    const footerLine = '> Cần đọc chi tiết đầy đủ một mục: gọi `memorix_detail({ typedRefs: ["obs:<id>"] })`. Chuyển sang mảng khác chưa có ở trên: gọi `memorix_search({ query: "<từ khóa>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa tức thì).';
    const bodySections = [];
    let renderedMatched = 0;
    let renderedRecent = 0;
    let renderedProfile = 0;
    let renderedSaved = 0;
    let hasCheckpointSection = false;

    // Reserve header + footer length so total formatted text stays strictly bounded
    const reservedChars = 220 + footerLine.length;
    const bodyBudget = Math.max(600, effMaxChars - reservedChars);
    let usedChars = 0;

    if (pointerPostCompact && checkpoint) {
      // Pointer/core mode: only the bounded mandatory core block is injected; full summaries stay on disk/DB.
      const core = renderCoreBlock(checkpoint, Math.min(CORE_BLOCK_MAX_CHARS, bodyBudget), { includeObsIds: savedObsRows.length === 0 });
      if (core) {
        bodySections.push('', ...core.split('\n'));
        usedChars += core.length + 1;
        hasCheckpointSection = true;
      }
    } else if (checkpoint && checkpoint.summary) {
      const cpHeading = '### Trạng thái phiên trước lúc compact';
      const cpMaxBudget = isContextGap
        ? Math.min(Math.floor(bodyBudget * 0.25), 560)
        : Math.min(bodyBudget, 4300);
      const cpLines = String(checkpoint.summary).split(/\r?\n/).filter(Boolean);
      const keptLines = [];
      let cpCost = cpHeading.length + 2;
      for (const l of cpLines) {
        if (cpCost + l.length + 1 <= cpMaxBudget) {
          keptLines.push(l);
          cpCost += l.length + 1;
        } else {
          const remaining = cpMaxBudget - cpCost - 1;
          if (remaining >= 40) {
            const clipped = truncateText(l, remaining);
            keptLines.push(clipped);
            cpCost += clipped.length + 1;
          }
          break;
        }
      }
      if (keptLines.length > 0) {
        bodySections.push('', cpHeading, ...keptLines);
        usedChars += cpCost;
        hasCheckpointSection = true;
      }
    }

    const renderSection = (heading, items, narrativeLen, counterCb, maxCost = null) => {
      if (!items || items.length === 0) return null;
      const sectionLines = [];
      const ids = new Set();
      let sectionCost = heading.length + 2;
      const limit = maxCost == null ? bodyBudget : Math.min(bodyBudget, usedChars + maxCost);
      for (const item of items) {
        let line = formatEntryLine(item, narrativeLen);
        const remaining = limit - (usedChars + sectionCost) - 1;
        if (remaining < 60) break;
        if (line.length > remaining) {
          if (sectionLines.length === 0 && remaining >= 80) {
            line = truncateText(line, remaining);
          } else {
            break;
          }
        }
        sectionLines.push(line);
        if (item && item.id != null) ids.add(item.id);
        sectionCost += line.length + 1;
        counterCb();
      }
      if (sectionLines.length === 0) return null;
      return { heading, lines: sectionLines, cost: sectionCost, ids };
    };
    const emitSection = (sec) => {
      if (!sec) return;
      bodySections.push('', sec.heading, ...sec.lines);
    };

    const matchedNarrLen = isPostCompact ? 210 : 165;
    const recentNarrLen = isPostCompact ? 185 : 140;
    const savedHeading = '### Ký ức đã lưu trong phiên hiện tại';
    const matchedHeading = '### Liên quan đến yêu cầu hiện tại';
    let savedSec = null;
    let matchedSec = null;
    if (pointerPostCompact) {
      // Background layer: compact 1-line index for saved observations (≤5) + at most 1-2 matched rows in ≤700 chars.
      const idxRows = savedObsRows.slice(0, 5);
      let idxCostUsed = 0;
      if (idxRows.length > 0) {
        const idxHeading = '### Ký ức phiên (chỉ số — memorix_detail khi cần)';
        const idxLines = idxRows.map((r) => `- \`obs:${r.id}\` [${r.type || 'note'}] ${truncateText(String(r.title || ''), 70)}`);
        const idxCost = idxHeading.length + idxLines.join('\n').length + 3;
        if (bodyBudget - usedChars >= idxCost) {
          bodySections.push('', idxHeading, ...idxLines);
          usedChars += idxCost;
          idxCostUsed = idxCost;
          renderedSaved += idxLines.length;
        }
      }
      // The whole background layer (index rows + matched rows) shares the 700-char cap.
      const bgBudget = Math.min(Math.max(0, BG_BLOCK_MAX_CHARS - idxCostUsed), Math.max(0, bodyBudget - usedChars));
      matchedSec = renderSection(matchedHeading, matched.slice(0, 2), 100, () => { renderedMatched += 1; }, bgBudget);
      if (matchedSec) usedChars += matchedSec.cost;
    } else if (isPostCompact) {
      // Reserve saved-observation budget first so long checkpoints + matched rows cannot starve full session memories.
      savedSec = renderSection(savedHeading, savedObsRows, 360, () => { renderedSaved += 1; }, 5000);
      if (savedSec) usedChars += savedSec.cost;
      matchedSec = renderSection(matchedHeading, matched, matchedNarrLen, () => { renderedMatched += 1; }, savedSec ? 2200 : null);
      if (matchedSec) usedChars += matchedSec.cost;
    } else {
      const savedBudget = isContextGap
        ? Math.min(Math.floor(bodyBudget * 0.20), 430)
        : 900;
      savedSec = renderSection(savedHeading, savedObsRows, 360, () => { renderedSaved += 1; }, savedBudget);
      if (savedSec) usedChars += savedSec.cost;
      const filteredMatched = savedSec && savedSec.ids.size > 0
        ? matched.filter((r) => !savedSec.ids.has(r.id))
        : matched;
      const matchedBudget = isContextGap
        ? Math.max(300, bodyBudget - usedChars - 450)
        : null;
      matchedSec = renderSection(matchedHeading, filteredMatched, matchedNarrLen, () => { renderedMatched += 1; }, matchedBudget);
      if (matchedSec) usedChars += matchedSec.cost;
    }
    emitSection(matchedSec);
    emitSection(savedSec);
    const recentSec = renderSection('### Ngữ cảnh gần nhất của dự án', recent, recentNarrLen, () => { renderedRecent += 1; });
    if (recentSec) usedChars += recentSec.cost;
    emitSection(recentSec);
    if (profile.length > 0) {
      const profileSec = renderSection('### Hồ sơ người dùng', profile, 120, () => { renderedProfile += 1; });
      if (profileSec) usedChars += profileSec.cost;
      emitSection(profileSec);
    }

    const totalCount = renderedSaved + renderedMatched + renderedRecent + renderedProfile;
    if (totalCount === 0 && !hasCheckpointSection) {
      return { ok: false, reason: 'empty', projectId: primaryId, elapsedMs };
    }

    const summaryCountText = hasCheckpointSection && totalCount === 0
      ? 'checkpoint trước lúc compact'
      : hasCheckpointSection
        ? `checkpoint trước lúc compact + ${totalCount} ký ức liên quan`
        : `${totalCount} ký ức liên quan`;
    const scopeNote = isPostCompact ? 'đúng phiên hiện tại, ' : '';
    const lines = [
      `[Memorix Recall — ${reason} | project: ${primaryId}]`,
      `Đã tự động nạp ${summaryCountText} từ bộ nhớ dự án (${scopeNote}SQLite read-only, ${elapsedMs}ms). Dùng trực tiếp trước khi phân tích lại codebase:`,
      ...bodySections,
      '',
      footerLine
    ];

    return {
      ok: true,
      projectId: primaryId,
      hasCheckpoint: hasCheckpointSection,
      matchedCount: renderedMatched,
      recentCount: renderedRecent,
      profileCount: renderedProfile,
      savedCount: renderedSaved,
      totalCount,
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
  if (reason === 'post-compact') {
    return '[Memorix] Vừa compact context xong — nếu cần tra lại ký ức đúng task đang làm, hãy gọi MCP `memorix_search({ query: "<từ khóa / file của task>" })` (hybrid semantic + FTS5; thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh) và dùng `memorix_detail({ typedRefs: ["obs:<id>"] })` để đọc chi tiết.';
  }
  const prefix = reason === 'context-gap'
    ? '[Memorix] Phát hiện yêu cầu liên quan ngữ cảnh cũ / thiếu context — hãy tra lại bộ nhớ dự án'
    : '[Memorix] Đầu session mới — hãy nạp ngữ cảnh dự án';
  const bindHint = includeAppBindHint
    ? ' (nếu chạy trên Antigravity App và báo lỗi chưa nhận diện được workspace root, gọi `memorix_session_start({ projectRoot: "<workspace>" })` trước)'
    : '';
  return `${prefix}: gọi MCP \`memorix_search({ query: "<từ khóa task>" })\` (hybrid semantic + FTS5; thêm \`quality: "fast"\` nếu chỉ cần tra từ khóa nhanh) hoặc \`memorix_project_context\` nếu cần tóm tắt nhanh trạng thái repo${bindHint}; dùng \`memorix_detail({ typedRefs: ["obs:<id>"] })\` để đọc sâu các mục quan trọng. Chỉ bỏ qua nếu là chào hỏi thuần túy.`;
}
