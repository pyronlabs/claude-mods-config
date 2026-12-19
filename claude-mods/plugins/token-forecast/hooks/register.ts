import type { EngineInterface, Register } from 'claude-code'

// ─── History: what one model request of yours usually costs and takes ──────

type Bucket = { hour: number; units: number; raw: number; n: number }
type History = { buckets: Bucket[]; activeSec: number; gaps: number; at: number }
type Calibration = { weekUnitsPerPct?: number; fiveUnitsPerPct?: number; at: number }
type Phase = { name: string; requests: number; agents: number; requestsPerAgent: number }
type Plan = { summary: string; phases: Phase[]; confidence: 'low' | 'medium' | 'high'; risks: string[] }

const SPREAD = { high: [0.75, 1.4], medium: [0.6, 1.8], low: [0.5, 2.5] } as const
const HOUR = 3_600_000
const FALLBACK = { unitsPerReq: 38_000, rawPerReq: 240_000, secPerReq: 18 }

let history: History | undefined
let scanning: Promise<History | undefined> | undefined

const scan = ($: EngineInterface) => {
  if (scanning) return scanning
  scanning = (async () => {
    const dir = await $.process.run(['sh', '-c', 'printf %s "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"'])
    const projects = String(dir.stdout).trim()
    const run = await $.process.run(
      ['find', projects, '-name', '*.jsonl', '-mtime', '-8', '-exec', 'awk', '-f',
        `${$.plugin.root}/scripts/scan.awk`, '{}', '+'],
      { timeoutMs: 180_000 },
    )
    const byHour = new Map<number, Bucket>()
    let activeSec = 0
    let gaps = 0
    for (const line of String(run.stdout).split('\n')) {
      const f = line.split(' ')
      if (f[0] === 'H') {
        const hour = Date.parse(`${f[1]}:00:00Z`)
        const b = byHour.get(hour) ?? { hour, units: 0, raw: 0, n: 0 }
        b.units += Number(f[2]); b.raw += Number(f[3]); b.n += Number(f[4])
        byHour.set(hour, b)
      } else if (f[0] === 'G') {
        activeSec += Number(f[1]); gaps += Number(f[2])
      }
    }
    history = { buckets: [...byHour.values()], activeSec, gaps, at: Date.now() }
    return history
  })()
    .catch(() => undefined)
    .finally(() => { scanning = undefined })
  return scanning
}

// ─── Formatting ─────────────────────────────────────────────────────────────

const tok = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`
const dur = (sec: number) => {
  const m = Math.round(sec / 60)
  if (m < 1) return '<1 min'
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, '0')}m`
}
const pct = (p: number) =>
  p < 0.01 ? '<0.01%' : p < 1 ? `${p.toFixed(2)}%` : p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`
const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length))
const lpad = (s: string, n: number) => (s.length >= n ? s : ' '.repeat(n - s.length) + s)
const when = (iso?: string) => {
  if (!iso) return ''
  const d = new Date(iso)
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${days[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1} ${hh}:${mm}`
}
const wrap = (text: string, width: number) => {
  const out: string[] = []
  let line = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if ((line + ' ' + word).trim().length > width) { if (line) out.push(line); line = word }
    else line = (line + ' ' + word).trim()
  }
  if (line) out.push(line)
  return out
}
const bar = (used: number, lo: number, hi: number, width: number) => {
  const cell = (p: number) => Math.max(0, Math.min(width, Math.round((p / 100) * width)))
  const a = cell(used)
  const b = Math.max(cell(used + lo), a + (lo > 0 ? 1 : 0))
  const c = Math.max(cell(used + hi), b)
  return '█'.repeat(a) + '▓'.repeat(Math.min(width, b) - a) + '▒'.repeat(Math.min(width, c) - Math.min(width, b)) +
    '░'.repeat(Math.max(0, width - Math.max(a, b, c)))
}

// ─── The planner ────────────────────────────────────────────────────────────

const PLANNER = `You estimate how much agentic work a Claude Code task will take BEFORE it runs.
Count "requests": one request = one model call in the agent loop (each tool call round-trip is one request: reading a file, running a command, editing, searching, a web fetch). Typical: a small bug fix 8-20, a feature across a few files 30-80, a broad refactor or research report 100-300, a multi-agent workflow far more.
Break the task into 2-7 phases. For phases that fan out to parallel subagents, give agents (how many) and requestsPerAgent; otherwise 0 and 0.
Be realistic, include verification/testing/fix-up loops, and do not pad.
Reply with ONLY minified JSON:
{"summary":"<=12 words","phases":[{"name":"<=5 words","requests":N,"agents":N,"requestsPerAgent":N}],"confidence":"low|medium|high","risks":["<=10 words", "..."]}`

const parsePlan = (text: string): Plan | undefined => {
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return undefined
  try {
    const j = JSON.parse(m[0])
    const n = (v: unknown) => Math.max(0, Math.round(Number(v) || 0))
    const phases: Phase[] = (Array.isArray(j.phases) ? j.phases : []).slice(0, 8).map((p: any) => ({
      name: String(p?.name ?? 'Phase'),
      requests: n(p?.requests),
      agents: n(p?.agents),
      requestsPerAgent: n(p?.requestsPerAgent),
    }))
    if (phases.length === 0) return undefined
    const confidence = ['low', 'medium', 'high'].includes(j.confidence) ? j.confidence : 'medium'
    return {
      summary: String(j.summary ?? ''),
      phases,
      confidence,
      risks: (Array.isArray(j.risks) ? j.risks : []).slice(0, 3).map(String),
    }
  } catch {
    return undefined
  }
}

// ─── The module ─────────────────────────────────────────────────────────────

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'estimate',
      description: 'Forecast time and weekly-limit % for a task before running it: /estimate <task>',
    })
    void $.clock.after(3_000, () => { void scan($) })
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits') && e.rateLimits.length > 0) {
      await $.store.set('limits', { list: e.rateLimits, at: Date.now() })
    }
    return next(e)
  })

  on('command.run', { command: 'estimate' }, async ($, e) => {
    const width = Math.max(50, Math.min(78, e.presentation.columns - 2))
    const inner = width - 2

    // 1. What to estimate: the argument, else the recent conversation.
    let task = e.args.trim()
    let source = 'your description'
    if (!task) {
      const msgs = await $.session.messages()
      const recent = msgs.slice(-6).map(m => `${m.role.toUpperCase()}: ${m.text}`).join('\n\n')
      task = recent.slice(-8000)
      source = 'the recent conversation'
      if (!task.trim()) {
        return { text: 'Usage: /estimate <describe the task or workflow>\n(or run it bare after discussing a plan, and it estimates that plan)', isTextDisplayOnly: true }
      }
    }

    // 2. In parallel: history, live limits, and the planner's breakdown.
    const fresh = history && Date.now() - history.at < 15 * 60_000 ? history : undefined
    const [hist, reply] = await Promise.all([
      fresh ?? scan($),
      $.model.complete({
        model: 'sonnet',
        system: PLANNER,
        prompt: `Task (from ${source}):\n\n${task}`,
        maxTokens: 1200,
        timeoutMs: 90_000,
      }),
    ])
    if (!reply.isAnswered) {
      return { text: `Token forecast: the planner model did not answer (${reply.reason}). Try again.`, isTextDisplayOnly: true }
    }
    const plan = parsePlan(reply.text)
    if (!plan) {
      return { text: 'Token forecast: could not read the planner\'s breakdown. Try rephrasing the task.', isTextDisplayOnly: true }
    }

    // Read limits after the planner's reply, which carries a fresh reading;
    // fall back to the last reading any session stored, while its window lasts.
    const usage = await $.session.usage()
    let rateLimits = usage.rateLimits
    let limitsNote = ''
    if (rateLimits.length === 0) {
      const last = (await $.store.get('limits')) as { list: typeof rateLimits; at: number } | undefined
      rateLimits = (last?.list ?? []).filter(r => !r.resetsAt || Date.parse(r.resetsAt) > Date.now())
      if (rateLimits.length && last) limitsNote = ` (reading from ${when(new Date(last.at).toISOString())})`
    }

    // 3. Per-request averages from your own history.
    const all = hist?.buckets ?? []
    const nReq = all.reduce((s, b) => s + b.n, 0)
    const unitsPerReq = nReq > 200 ? all.reduce((s, b) => s + b.units, 0) / nReq : FALLBACK.unitsPerReq
    const rawPerReq = nReq > 200 ? all.reduce((s, b) => s + b.raw, 0) / nReq : FALLBACK.rawPerReq
    const secPerReq = hist && hist.gaps > 200 ? hist.activeSec / hist.gaps : FALLBACK.secPerReq

    // 4. Calibrate: how many weighted units your local history spent per 1% of each window.
    const saved = ((await $.store.get('calibration')) ?? { at: 0 }) as Calibration
    const week = rateLimits.find(r => r.kind === 'seven_day')
    const five = rateLimits.find(r => r.kind === 'five_hour')
    const unitsSince = (ms: number) => all.filter(b => b.hour + HOUR > ms).reduce((s, b) => s + b.units, 0)
    const perPct = (w: typeof week, spanMs: number, minPct: number) => {
      if (!w?.resetsAt || w.percentUsed < minPct) return undefined
      const units = unitsSince(Date.parse(w.resetsAt) - spanMs)
      return units > 0 ? units / w.percentUsed : undefined
    }
    const weekNow = perPct(week, 7 * 24 * HOUR, 3)
    const fiveNow = perPct(five, 5 * HOUR, 5)
    const cal: Calibration = {
      weekUnitsPerPct: weekNow ?? saved.weekUnitsPerPct,
      fiveUnitsPerPct: fiveNow ?? saved.fiveUnitsPerPct,
      at: Date.now(),
    }
    if (weekNow || fiveNow) await $.store.set('calibration', cal)

    // 5. Totals.
    const [lo, hi] = SPREAD[plan.confidence]
    const rows = plan.phases.map(p => {
      const reqs = p.requests + p.agents * p.requestsPerAgent
      const wall = p.requests + (p.agents > 0 ? p.requestsPerAgent : 0) // subagents run in parallel
      return { ...p, reqs, sec: wall * secPerReq }
    })
    const reqs = rows.reduce((s, r) => s + r.reqs, 0)
    const sec = rows.reduce((s, r) => s + r.sec, 0)
    const units = reqs * unitsPerReq
    const raw = reqs * rawPerReq

    // 6. Draw.
    const out: string[] = []
    const line = (s = '') => out.push('│ ' + pad(s, inner - 1) + '│')
    const rule = (label = '') => out.push('├' + (label ? `─ ${label} ` : '') + '─'.repeat(Math.max(0, width - 2 - (label ? label.length + 3 : 0))) + '┤')
    out.push('┌─ Token forecast ' + '─'.repeat(width - 19) + '┐')
    for (const l of wrap(plan.summary || task, inner - 9)) line((out.length === 1 ? 'Task   ' : '       ') + l)
    rule('Phases')
    const nameW = inner - 1 - 24
    line(pad('', nameW) + lpad('requests', 10) + lpad('agents', 7) + lpad('time', 7))
    rows.forEach((r, i) =>
      line(
        pad(`${i + 1}. ${r.name}`, nameW) +
          lpad(String(r.reqs), 10) +
          lpad(r.agents ? `×${r.agents}` : '–', 7) +
          lpad(dur(r.sec).replace(' min', 'm'), 7),
      ),
    )
    rule('Estimate')
    const range = (f: (x: number) => string, v: number) => `~${f(v)}`.replace("~<", "<").padEnd(10) + `(${f(v * lo)} – ${f(v * hi)})`
    line(pad('Time', 15) + range(dur, sec))
    line(pad('Requests', 15) + range(n => String(Math.round(n)), reqs))
    line(pad('Tokens', 15) + range(tok, raw))

    const limitRow = (label: string, w: typeof week, per?: number) => {
      if (!w) return
      if (!per) {
        line(pad(label, 15) + `now ${pct(w.percentUsed)} used · still calibrating`)
        return
      }
      const est = units / per
      const after = w.percentUsed + est
      line(pad(label, 15) + range(pct, est))
      const b = bar(w.percentUsed, est * lo, est * hi, Math.max(10, inner - 33))
      line(pad('', 15) + `${b} ${pct(w.percentUsed)}→${pct(after)}`)
      if (w.percentUsed + est * hi >= 100) line(pad('', 15) + `⚠ may hit this limit (resets ${when(w.resetsAt)})`)
      else if (w.resetsAt) line(pad('', 15) + `resets ${when(w.resetsAt)}`)
    }
    if (rateLimits.length === 0) {
      line(pad('Limits', 15) + 'none reported (API key, or no reply yet)')
    } else {
      limitRow(`Weekly limit`, week, cal.weekUnitsPerPct)
      limitRow('5-hour limit', five, cal.fiveUnitsPerPct)
      if (limitsNote) line(pad('', 15) + limitsNote.trim())
    }
    rule()
    line(`Confidence ${plan.confidence} · ${nReq ? `${nReq.toLocaleString()} past requests` : 'default averages'}, ` +
      `~${Math.round(secPerReq)}s and ~${tok(rawPerReq)} tokens each`)
    for (const r of plan.risks) for (const [i, l] of wrap(r, inner - 9).entries()) line((i ? '       ' : 'Risk · ') + l)
    out.push('└' + '─'.repeat(width - 2) + '┘')
    out.push('█ used now  ▓ likely  ▒ worst case. Estimate only; usage on other devices or claude.ai can push % higher.')

    return { text: out.join('\n'), isTextDisplayOnly: true }
  })
}
