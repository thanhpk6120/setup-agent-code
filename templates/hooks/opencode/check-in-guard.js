// @opencode-plugin: check-in-guard
// Never kills processes; blocks pure sleep-polling on shell actions,
// tracks running process-tool jobs, and prompts once per user turn for check-in on session idle.
import { Plugin } from "@opencode/plugin"

const PURE_SLEEP_RE = /^\s*(?:sleep\s+\d+(?:\.\d+)?[smhd]?|start-sleep(?:\s+-(?:s|seconds|m|milliseconds))?\s+\d+|timeout\s+\/t\s+\d+(?:\s+\/nobreak)?)\s*$/i
const JOB_RUN_RE = /(?:^|[_:])(?:proc|job)_run$/i
const JOB_CHECK_RE = /(?:^|[_:])(?:proc|job)_(?:wait|status)$/i
const JOB_STOP_RE = /(?:^|[_:])(?:proc|job)_stop$/i
const JOB_LIST_RE = /(?:^|[_:])(?:proc|job)_list$/i
const JOB_ANY_RE = /(?:^|[_:])(?:proc|job)_(?:run|wait|status|stop|list)$/i
const NOT_FOUND_RE = /job not found/i
const GATE_FOLLOWUP_RE = /^(?:Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\])/i
const BLOCK_REASON = "[CHECK-IN REQUIRED] Khong dung lenh sleep de cho/poll tien trinh! Hay dung MCP process-tool (proc_run / proc_wait) de kiem tra theo chu ky ma khong kill tien trinh."

function isDisabled(event) {
  if (process.env.REVIEW_GATE_READONLY === "1" || process.env.REVIEW_GATE_READONLY === "true") return true
  const raw = event?.agent
  const agent = raw && typeof raw === "object" ? String(raw.id || raw.name || "") : String(raw || "")
  return agent.trim().toLowerCase() === "advisor-readonly"
}

function extractText(val, depth = 0) {
  if (val == null || depth > 5) return ""
  if (typeof val === "string") return val
  if (Array.isArray(val)) return val.map((item) => extractText(item, depth + 1)).filter(Boolean).join("\n")
  if (typeof val === "object") {
    if (typeof val.text === "string") return val.text
    if (typeof val.content === "string") return val.content
    if (Array.isArray(val.content)) return extractText(val.content, depth + 1)
    if (val.output != null) return extractText(val.output, depth + 1)
    if (val.result != null) return extractText(val.result, depth + 1)
    try { return JSON.stringify(val) } catch { return "" }
  }
  return ""
}

function extractLatestUserPrompt(event) {
  if (typeof event?.prompt === "string" && event.prompt.trim()) return event.prompt.trim()
  const messages = Array.isArray(event?.messages) ? event.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    const role = String(msg?.info?.role || msg?.role || "").toLowerCase()
    if (role !== "user") continue
    const text = extractText(msg?.parts ?? msg?.content ?? msg?.text).trim()
    if (text) return text
  }
  return ""
}

function parseJsonObject(text) {
  if (!text) return null
  const trimmed = text.trim()
  try {
    const obj = JSON.parse(trimmed)
    if (obj && typeof obj === "object") return obj
  } catch {}
  const m = trimmed.match(/\{[\s\S]*\}/)
  if (m) {
    try {
      const obj = JSON.parse(m[0])
      if (obj && typeof obj === "object") return obj
    } catch {}
  }
  return null
}

export default Plugin.define({
  id: "check-in-guard",
  async setup(ctx) {
    const pendingBySession = new Map()
    const warnedBySession = new Map()

    const clearWarnedId = (sid, jid) => {
      const warned = warnedBySession.get(sid)
      if (!warned) return
      warned.delete(jid)
      if (warned.size === 0) warnedBySession.delete(sid)
    }

    await ctx.permission.hook("evaluate", (event) => {
      if (event.action !== "shell") return
      const resources = event.resources ?? []
      if (!resources.some((r) => typeof r === "string" && PURE_SLEEP_RE.test(r))) return
      event.effect = "deny"
      event.message = BLOCK_REASON
    })

    if (ctx?.session?.hook) {
      await ctx.session.hook("context", async (event) => {
        if (isDisabled(event) || !event?.sessionID) return
        const prompt = extractLatestUserPrompt(event)
        if (prompt && !GATE_FOLLOWUP_RE.test(prompt)) {
          warnedBySession.delete(event.sessionID)
        }
      })
    }

    if (ctx?.tool?.hook) {
      await ctx.tool.hook("execute.after", async (event) => {
        if (isDisabled(event) || event?.status !== "completed" || !event?.sessionID) return
        const tool = String(event.tool || "").trim()
        if (!JOB_ANY_RE.test(tool)) return

        const sid = event.sessionID
        const list = pendingBySession.get(sid) || []
        const rawOut = event.output ?? event.result ?? event.metadata?.output
        const rawOutObj = rawOut && typeof rawOut === "object" && !Array.isArray(rawOut) ? rawOut : null
        const text = extractText(rawOut)
        const isErr = event?.isError === true || event?.error != null || event?.ok === false || rawOutObj?.isError === true || rawOutObj?.error != null || /^Error:/i.test(text.trim())
        const parsed = isErr ? null : parseJsonObject(text)

        if (JOB_RUN_RE.test(tool)) {
          if (!isErr && parsed?.jobId && parsed.status === "running") {
            if (!list.includes(parsed.jobId)) {
              list.push(parsed.jobId)
              pendingBySession.set(sid, list)
            }
            clearWarnedId(sid, parsed.jobId)
          }
          return
        }
        if (JOB_CHECK_RE.test(tool)) {
          const jid = parsed?.jobId || event?.input?.jobId
          if (!jid) return
          if ((isErr || parsed === null) && NOT_FOUND_RE.test(text)) {
            const next = list.filter((id) => id !== jid)
            if (next.length > 0) pendingBySession.set(sid, next)
            else pendingBySession.delete(sid)
            clearWarnedId(sid, jid)
          } else if (!isErr && parsed !== null && typeof parsed.status === "string") {
            if (parsed.status === "running") {
              if (!list.includes(jid)) {
                list.push(jid)
                pendingBySession.set(sid, list)
              }
            } else {
              const next = list.filter((id) => id !== jid)
              if (next.length > 0) pendingBySession.set(sid, next)
              else pendingBySession.delete(sid)
              clearWarnedId(sid, jid)
            }
          }
          return
        }
        if (JOB_STOP_RE.test(tool)) {
          const jid = parsed?.jobId || event?.input?.jobId
          const hasJobShape = parsed !== null && (typeof parsed.jobId === "string" || typeof parsed.stopped === "boolean")
          const stillRunning = parsed?.status === "running" && parsed?.stopped === false
          if (jid && (((isErr || parsed === null) && NOT_FOUND_RE.test(text)) || (!isErr && hasJobShape && !stillRunning))) {
            const next = list.filter((id) => id !== jid)
            if (next.length > 0) pendingBySession.set(sid, next)
            else pendingBySession.delete(sid)
            clearWarnedId(sid, jid)
          }
          return
        }
        if (JOB_LIST_RE.test(tool) && !isErr && Array.isArray(parsed?.jobs) && list.length > 0) {
          const runningIds = new Set(parsed.jobs.filter((j) => j?.status === "running" && j?.jobId).map((j) => j.jobId))
          const next = list.filter((id) => runningIds.has(id))
          if (next.length > 0) pendingBySession.set(sid, next)
          else pendingBySession.delete(sid)
          const warned = warnedBySession.get(sid)
          if (warned) {
            for (const id of [...warned]) {
              if (!runningIds.has(id)) warned.delete(id)
            }
            if (warned.size === 0) warnedBySession.delete(sid)
          }
        }
      })
    }

    if (ctx?.session?.hook) {
      await ctx.session.hook("experimental.idle", async (event) => {
        if (isDisabled(event) || !event?.sessionID) return
        if (Array.isArray(event.background) && event.background.length > 0) return
        const sid = event.sessionID
        const list = pendingBySession.get(sid)
        if (!list || list.length === 0) return
        let warned = warnedBySession.get(sid)
        if (!warned) { warned = new Set(); warnedBySession.set(sid, warned) }
        const unwarned = list.filter((id) => !warned.has(id))
        if (unwarned.length === 0) return
        for (const id of unwarned) warned.add(id)
        if (typeof ctx.session.synthetic === "function") {
          await ctx.session.synthetic({
            sessionID: sid,
            text: `[CHECK-IN REQUIRED] Con process-tool dang chay chua kiem tra (${unwarned.join(", ")}). Khong kill tien trinh, nhung hay goi proc_wait / proc_status de kiem tra truoc khi ket thuc turn.`
          })
        }
      })
    }
  },
})
