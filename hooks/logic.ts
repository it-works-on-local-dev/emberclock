// Emberclock's pure logic: no `$`, so every rule here is unit-tested.

import type {
  AgentSnapshot,
  CacheFallback,
  Reading,
  StepSample,
  TokenState,
  Totals,
  UsageSnapshot,
} from '../types'

export const WINDOW_MS = 15 * 60_000
export const MIN_SPAN_MS = 3 * 60_000
export const RECACHE_TOAST_MIN = 20_000
export const THRESHOLDS = [80, 95] as const
export const RED_AT = 90
export const READINGS_KEEP_MS = 60 * 60_000
export const WEEK_MS = 7 * 24 * 60 * 60_000
export const TTL_MS = { '5m': 5 * 60_000, '1h': 60 * 60_000 } as const
/** How long before expiry the cache clock turns amber, by TTL. */
export const AMBER_MS = { '5m': 60_000, '1h': 5 * 60_000 } as const

export type Tone = 'success' | 'warning' | 'error' | 'subtle'

export const ZERO: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

export function addTotals(a: Totals, b: Totals): Totals {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

/** The API's usage fields as Emberclock's totals. */
export function totalsOf(usage: {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}): Totals {
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
  }
}

/** Fresh tokens: uncached input, cache write and output; cache reads left out. */
export function freshOf(t: Totals): number {
  return t.input + t.cacheWrite + t.output
}

// ── Limit readings ──────────────────────────────────────────────────────────

/** The readings of one window, oldest first, from its current reset period only. */
export function readingsOf(readings: readonly Reading[], kind: string): Reading[] {
  const mine = readings.filter(r => r.kind === kind).sort((a, b) => a.at - b.at)
  const latest = mine.at(-1)

  if (latest === undefined) {
    return []
  }

  return mine.filter(r => r.resetsAt === latest.resetsAt)
}

/** Appends this measurement's readings and prunes the list to the last hour. */
export function appendReadings(
  stored: readonly Reading[],
  fresh: readonly Reading[],
  now: number,
): Reading[] {
  return [...stored, ...fresh].filter(r => r.at >= now - READINGS_KEEP_MS && r.at <= now)
}

/** True while the readings can't yet tell a pace: under 2, or under 3 minutes apart. */
export function isMeasuring(readings: readonly Reading[]): boolean {
  const first = readings[0]
  const last = readings.at(-1)

  return (
    readings.length < 2 ||
    first === undefined ||
    last === undefined ||
    last.at - first.at < MIN_SPAN_MS
  )
}

/**
 * Percent per millisecond over the window ending now, or undefined while
 * measuring. The baseline is the level standing at the window's start (the
 * last reading at or before it, else the first inside it), and the rise is
 * spread over the time from that baseline to now, so with no new readings the
 * rate decays toward zero.
 */
export function rollingRate(
  readings: readonly Reading[],
  now: number,
  windowMs: number = WINDOW_MS,
): number | undefined {
  if (isMeasuring(readings)) {
    return undefined
  }
  const start = now - windowMs
  const before = readings.filter(r => r.at <= start).at(-1)
  const baseline = before ?? readings.find(r => r.at > start)
  const latest = readings.at(-1)

  if (baseline === undefined || latest === undefined) {
    return 0
  }
  const from = Math.max(baseline.at, start)
  const elapsed = now - from

  if (elapsed <= 0) {
    return 0
  }

  return Math.max(0, latest.percentUsed - baseline.percentUsed) / elapsed
}

export type PredictionState = 'measuring' | 'safe' | 'hits' | 'limited'

export type Prediction = {
  state: PredictionState
  /** For `hits`, until the limit is reached; for `limited`, until reset. */
  inMs?: number
  /** Until the window resets, when known. */
  resetsInMs?: number
  percentUsed: number
  /** The pace the prediction used, in percent per hour. */
  ratePerHour?: number
  color: Tone
}

function resetsIn(latest: Reading, now: number): number | undefined {
  if (latest.resetsAt === undefined) {
    return undefined
  }
  const at = Date.parse(latest.resetsAt)

  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

function judge(
  latest: Reading,
  now: number,
  rate: number | undefined,
): Prediction {
  const percentUsed = latest.percentUsed
  const resetsInMs = resetsIn(latest, now)
  const isRed = percentUsed >= RED_AT

  if (percentUsed >= 100) {
    return { state: 'limited', inMs: resetsInMs, resetsInMs, percentUsed, color: 'error' }
  }
  const ratePerHour = rate === undefined ? undefined : rate * 3_600_000

  if (rate === undefined) {
    return { state: 'measuring', resetsInMs, percentUsed, color: isRed ? 'error' : 'success' }
  }

  if (rate <= 0) {
    return { state: 'safe', resetsInMs, percentUsed, ratePerHour, color: isRed ? 'error' : 'success' }
  }
  const inMs = (100 - percentUsed) / rate
  const isHit = resetsInMs === undefined || inMs < resetsInMs

  if (!isHit) {
    return { state: 'safe', resetsInMs, percentUsed, ratePerHour, color: isRed ? 'error' : 'success' }
  }

  return { state: 'hits', inMs, resetsInMs, percentUsed, ratePerHour, color: isRed ? 'error' : 'warning' }
}

/** The 5-hour window (and a gateway's spend limit): projected at the 15-minute rate. */
export function predict5h(readings: readonly Reading[], now: number): Prediction | undefined {
  const latest = readings.at(-1)

  return latest === undefined ? undefined : judge(latest, now, rollingRate(readings, now))
}

/**
 * The weekly window: projected at the week's average pace,
 * `percentUsed / (now − (resetsAt − 7d))`, since a 15-minute burst projected
 * over days assumes nonstop work.
 */
export function predictWeekly(readings: readonly Reading[], now: number): Prediction | undefined {
  const latest = readings.at(-1)

  if (latest === undefined) {
    return undefined
  }
  const resetsInMs = resetsIn(latest, now)

  if (isMeasuring(readings) || resetsInMs === undefined) {
    return judge(latest, now, undefined)
  }
  const elapsed = now - (now + resetsInMs - WEEK_MS)

  return judge(latest, now, elapsed > 0 ? latest.percentUsed / elapsed : undefined)
}

export function predict(kind: string, readings: readonly Reading[], now: number): Prediction | undefined {
  return kind === 'seven_day' ? predictWeekly(readings, now) : predict5h(readings, now)
}

// ── Cache clock ─────────────────────────────────────────────────────────────

/**
 * The TTL the fallback clock counts with after a main-conversation response:
 * 1h when it wrote to the 1-hour cache, 5m when it wrote only to the 5-minute
 * one, and otherwise (it only read the cache) the last known TTL.
 */
export function nextTtl(
  usage: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number },
  last: '5m' | '1h' | undefined,
): '5m' | '1h' | undefined {
  if ((usage.ephemeral_1h_input_tokens ?? 0) > 0) {
    return '1h'
  }

  if ((usage.ephemeral_5m_input_tokens ?? 0) > 0) {
    return '5m'
  }

  return last
}

export type CacheExpiry = { expiresAt: number; ttl: '5m' | '1h'; isEstimated: boolean }

/** When the cache goes cold: the engine's expiry, else the fallback estimate. */
export function cacheExpiry(
  promptCache: UsageSnapshot['promptCache'],
  fallback: CacheFallback,
): CacheExpiry | undefined {
  if (promptCache?.expiresAt !== undefined) {
    return { expiresAt: promptCache.expiresAt, ttl: promptCache.ttl, isEstimated: false }
  }

  if (fallback.lastStepAt === undefined) {
    return undefined
  }
  const ttl = fallback.ttl ?? '5m'

  return { expiresAt: fallback.lastStepAt + TTL_MS[ttl], ttl, isEstimated: true }
}

export type CacheClock = {
  text: string
  isEstimated: boolean
  color: Tone
  /** Milliseconds left; 0 once cold. */
  leftMs: number
  ttl: '5m' | '1h'
}

export function cacheClock(args: {
  promptCache: UsageSnapshot['promptCache']
  fallback: CacheFallback
  now: number
  isWorking: boolean
}): CacheClock | undefined {
  const expiry = cacheExpiry(args.promptCache, args.fallback)

  if (expiry === undefined) {
    return undefined
  }
  const { expiresAt, ttl, isEstimated } = expiry
  const leftMs = Math.max(0, expiresAt - args.now)

  if (args.isWorking) {
    return { text: 'warm', isEstimated, color: 'success', leftMs, ttl }
  }

  if (leftMs <= 0) {
    return { text: 'cold', isEstimated, color: 'subtle', leftMs: 0, ttl }
  }
  const color: Tone = leftMs <= AMBER_MS[ttl] ? 'warning' : 'success'

  return { text: `${isEstimated ? '~' : ''}${formatClock(leftMs)}`, isEstimated, color, leftMs, ttl }
}

/** When the amber zone of the current expiry starts. */
export function amberStart(expiry: CacheExpiry): number {
  return expiry.expiresAt - AMBER_MS[expiry.ttl]
}

// ── Token rates ─────────────────────────────────────────────────────────────

export type Rates = {
  /** Per minute, by type and fresh in all. */
  fresh: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Keeps the samples inside the window. */
export function pruneSteps(steps: readonly StepSample[], now: number): StepSample[] {
  return steps.filter(s => s.at > now - WINDOW_MS && s.at <= now)
}

/**
 * Tokens per minute over the last 15 minutes of responses, subagents included,
 * spread over the time since the window's first response (at least a minute).
 * Undefined when the window holds none: idle.
 */
export function freshRate(steps: readonly StepSample[], now: number): Rates | undefined {
  const inWindow = pruneSteps(steps, now)
  const first = inWindow[0]

  if (first === undefined) {
    return undefined
  }
  const minutes = Math.max(1, (now - Math.min(...inWindow.map(s => s.at))) / 60_000)
  const sum = inWindow.reduce<Totals>((acc, s) => addTotals(acc, s), ZERO)

  return {
    fresh: freshOf(sum) / minutes,
    input: sum.input / minutes,
    output: sum.output / minutes,
    cacheRead: sum.cacheRead / minutes,
    cacheWrite: sum.cacheWrite / minutes,
  }
}

// ── Band layout ─────────────────────────────────────────────────────────────

export type SegmentId = 'ctx' | 'five_hour' | 'seven_day' | 'spend_limit' | 'cache' | 'cost' | 'agents'

export type Segment = {
  id: SegmentId
  text: string
  /** The shorter form a narrow band falls back to. */
  short?: string
  color?: Tone
}

/**
 * What a narrow band gives up, in order. It never goes below
 * `ctx · 5h · cache`.
 */
const SHED: readonly ({ drop: SegmentId } | { shorten: SegmentId })[] = [
  { drop: 'agents' },
  { drop: 'cost' },
  { shorten: 'ctx' },
  { drop: 'spend_limit' },
  { drop: 'seven_day' },
  { shorten: 'five_hour' },
]

export const BAND_PREFIX = '◆ '
export const BAND_SEP = ' · '

export function bandWidth(segments: readonly Segment[]): number {
  const text = segments.reduce((sum, s) => sum + s.text.length, 0)

  return BAND_PREFIX.length + text + BAND_SEP.length * Math.max(0, segments.length - 1)
}

/** Drops and shortens segments by priority until the line fits `columns`. */
export function layoutBand(segments: readonly Segment[], columns: number): Segment[] {
  let kept = [...segments]

  for (const step of SHED) {
    if (bandWidth(kept) <= columns) {
      break
    }

    if ('drop' in step) {
      kept = kept.filter(s => s.id !== step.drop)
    } else {
      kept = kept.map(s => (s.id === step.shorten && s.short !== undefined ? { ...s, text: s.short } : s))
    }
  }

  return kept
}

// ── Toasts ──────────────────────────────────────────────────────────────────

export function toastKey(kind: string, threshold: number, resetsAt: string | undefined): string {
  return `toast:${kind}:${threshold}:${resetsAt ?? 'none'}`
}

/** The thresholds a level has crossed, highest first. */
export function crossed(percentUsed: number): number[] {
  return THRESHOLDS.filter(t => percentUsed >= t).sort((a, b) => b - a)
}

/** The part of a shared store that claiming needs: a compare-and-set write. */
export type ClaimStore = {
  set: (key: string, value: number, options: { ifVersion: 0 }) => Promise<{ isSet: boolean }>
}

/**
 * Claims every crossed threshold of one window for this session. Answers the
 * highest one it won, which this session toasts, or undefined when another
 * session already holds them all.
 */
export async function claimToast(
  store: ClaimStore,
  reading: Reading,
  now: number,
): Promise<number | undefined> {
  let won: number | undefined

  for (const threshold of crossed(reading.percentUsed)) {
    const { isSet } = await store.set(toastKey(reading.kind, threshold, reading.resetsAt), now, { ifVersion: 0 })

    if (isSet && won === undefined) {
      won = threshold
    }
  }

  return won
}

/**
 * The claims to release for a window that reports no reset time (a gateway's
 * spend limit): those of every threshold the reading is back below, so the
 * next crossing toasts again. A window with a reset time gets new keys anyway.
 */
export function releasedToastKeys(reading: Reading): string[] {
  if (reading.resetsAt !== undefined) {
    return []
  }

  return THRESHOLDS.filter(t => reading.percentUsed < t).map(t => toastKey(reading.kind, t, undefined))
}

/** A toast key whose window reset more than a day ago, so it can go. */
export function isStaleToastKey(key: string, now: number): boolean {
  const match = /^toast:[^:]+:\d+:(.+)$/.exec(key)
  const at = match?.[1] === undefined ? Number.NaN : Date.parse(match[1])

  return !Number.isNaN(at) && at < now - 24 * 60 * 60_000
}

export function limitName(kind: string): string {
  return kind === 'five_hour' ? '5-hour' : kind === 'seven_day' ? 'Weekly' : kind === 'spend_limit' ? 'Spend' : kind
}

export function bandName(kind: string): string {
  return kind === 'five_hour' ? '5h' : kind === 'seven_day' ? 'wk' : kind === 'spend_limit' ? 'spend' : kind
}

export function limitToastText(kind: string, threshold: number, p: Prediction): string {
  const head = `${limitName(kind)} limit at ${threshold}%`
  const resets = p.resetsInMs === undefined ? '' : ` (resets in ${formatDuration(p.resetsInMs)})`

  if (p.state === 'hits' && p.inMs !== undefined) {
    return `${head}: full in ${formatDuration(p.inMs)} at this pace${resets}`
  }

  if (p.state === 'safe') {
    return `${head}: on pace to last until reset${resets}`
  }

  return `${head}${resets}`
}

// ── Predictions as words ────────────────────────────────────────────────────

/** The prediction as the band shows it after the percentage. */
export function predictionText(p: Prediction): string {
  switch (p.state) {
    case 'measuring':
      return 'measuring…'
    case 'safe':
      return '✓'
    case 'hits':
      return `⚠ full in ${formatDuration(p.inMs ?? 0)}`
    case 'limited':
      return p.resetsInMs === undefined ? 'limit reached' : `resets in ${formatDuration(p.resetsInMs)}`
  }
}

/** The prediction in words, for the pane and the command. */
export function predictionWords(p: Prediction): string {
  switch (p.state) {
    case 'measuring':
      return 'measuring…'
    case 'safe':
      return 'safe until reset'
    case 'hits':
      return `⚠ full in ${formatDuration(p.inMs ?? 0)}`
    case 'limited':
      return 'limit reached'
  }
}

export function contextColor(percent: number | undefined): Tone | undefined {
  if (percent === undefined) {
    return undefined
  }

  return percent >= RED_AT ? 'error' : percent >= 80 ? 'warning' : undefined
}

// ── Subagents ───────────────────────────────────────────────────────────────

const RUNNING = new Set(['pending', 'running', 'waiting'])

export function isRunning(agent: AgentSnapshot): boolean {
  return agent.endTime === undefined && RUNNING.has(agent.status)
}

/** Running first, then finished newest first; each child right after its parent. */
export function orderAgents(agents: Readonly<Record<string, AgentSnapshot>>): { agent: AgentSnapshot; depth: number }[] {
  const all = Object.values(agents)
  const ids = new Set(all.map(a => a.id))
  const rank = (a: AgentSnapshot) => (isRunning(a) ? 0 : 1)
  const sorted = [...all].sort((a, b) =>
    rank(a) !== rank(b) ? rank(a) - rank(b) : rank(a) === 0 ? a.startTime - b.startTime : (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime),
  )
  const out: { agent: AgentSnapshot; depth: number }[] = []
  const visit = (agent: AgentSnapshot, depth: number) => {
    out.push({ agent, depth })
    for (const child of sorted.filter(c => c.parentId === agent.id)) {
      visit(child, depth + 1)
    }
  }

  for (const root of sorted.filter(a => a.parentId === undefined || !ids.has(a.parentId))) {
    visit(root, 0)
  }

  return out
}

/** Merges a fresh `$.agent.list()` into the snapshots; one that left the list keeps its last state. */
export function mergeAgents(
  snapshots: Readonly<Record<string, AgentSnapshot>>,
  listed: readonly AgentSnapshot[],
  now: number,
): Record<string, AgentSnapshot> {
  const next: Record<string, AgentSnapshot> = { ...snapshots }
  const seen = new Set<string>()

  for (const agent of listed) {
    seen.add(agent.id)
    const before = snapshots[agent.id]
    const isDone = !RUNNING.has(agent.status)
    next[agent.id] = {
      ...agent,
      endTime: isDone ? (before?.endTime ?? now) : undefined,
    }
  }

  for (const [id, agent] of Object.entries(snapshots)) {
    if (!seen.has(id) && agent.endTime === undefined) {
      next[id] = { ...agent, status: RUNNING.has(agent.status) ? 'completed' : agent.status, endTime: now }
    }
  }

  return next
}

// ── Formatters ──────────────────────────────────────────────────────────────

/** `45s`, `12m`, `1h12m`, `3d4h`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))

  if (s < 60) {
    return `${s}s`
  }
  const m = Math.floor(s / 60)

  if (m < 60) {
    return `${m}m`
  }
  const h = Math.floor(m / 60)

  if (h < 24) {
    return `${h}h${String(m % 60).padStart(2, '0')}m`
  }

  return `${Math.floor(h / 24)}d${h % 24}h`
}

/** `3:41`, or `1:00:00` from an hour up. */
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')

  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** `842`, `8.4k`, `84k`, `1.2M`. */
export function formatTokens(n: number): string {
  if (n < 1000) {
    return String(Math.round(n))
  }

  if (n < 10_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  }

  if (n < 1_000_000) {
    return `${Math.round(n / 1000)}k`
  }

  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** `~$1.23`, with `*` when a model's price was unknown. */
export function formatUsd(cost: { usd: number; hasUnknownPrice?: true }): string {
  return `~$${cost.usd.toFixed(2)}${cost.hasUnknownPrice ? '*' : ''}`
}

export function formatPercent(p: number): string {
  return `${Number.isInteger(p) ? p : p.toFixed(1)}%`
}

/** A bar of `width` cells, `█` for the used part. */
export function bar(percent: number, width: number): string {
  const w = Math.max(1, width)
  const full = Math.min(w, Math.max(0, Math.round((percent / 100) * w)))

  return '█'.repeat(full) + '░'.repeat(w - full)
}

// ── What the band, the pane and the command show ──────────────────────────

export type Model = {
  tokens: TokenState
  steps: StepSample[]
  agents: Record<string, AgentSnapshot>
  cacheFallback: CacheFallback
  usage: UsageSnapshot | null
  readings: Reading[]
  isContextStale: boolean
  isBusy: boolean
}

export const EMPTY_TOKENS: TokenState = { main: ZERO, agents: ZERO, responses: 0 }

const KIND_ORDER = ['five_hour', 'seven_day', 'spend_limit']

/** The limit windows to show: the account's, as the engine last reported them. */
export function limitKinds(model: Model): string[] {
  const kinds = model.usage !== null ? model.usage.rateLimits.map(r => r.kind) : model.readings.map(r => r.kind)
  const unique = [...new Set(kinds)]
  const rank = (k: string) => (KIND_ORDER.includes(k) ? KIND_ORDER.indexOf(k) : KIND_ORDER.length)

  return unique.sort((a, b) => rank(a) - rank(b))
}

/** One window's readings, falling back to the engine's last figure. */
export function limitReadings(model: Model, kind: string, now: number): Reading[] {
  const shared = readingsOf(model.readings, kind)

  if (shared.length > 0) {
    return shared
  }
  const own = model.usage?.rateLimits.find(r => r.kind === kind)

  return own === undefined ? [] : [{ at: now, ...own }]
}

export function hasResponse(model: Model): boolean {
  return model.tokens.responses > 0 || model.usage?.context.tokens !== undefined
}

function contextPercent(usage: UsageSnapshot): number | undefined {
  const { tokens, window, percent } = usage.context

  if (percent !== undefined) {
    return percent
  }

  return tokens === undefined || window <= 0 ? undefined : Math.round((tokens / window) * 100)
}

export function runningAgents(model: Model): AgentSnapshot[] {
  return Object.values(model.agents).filter(isRunning)
}

function toneOf(tone: Tone | undefined): { color?: Tone } {
  return tone === undefined ? {} : { color: tone }
}

/** The band's segments, before layout. */
export function bandSegments(model: Model, now: number, isWorking: boolean): Segment[] {
  if (!hasResponse(model) || model.usage === null) {
    return [{ id: 'ctx', text: 'waiting for first response' }]
  }
  const usage = model.usage
  const segments: Segment[] = []
  const percent = contextPercent(usage)

  if (model.isContextStale || usage.context.tokens === undefined || percent === undefined) {
    segments.push({ id: 'ctx', text: 'ctx —' })
  } else {
    segments.push({
      id: 'ctx',
      text: `ctx ${percent}% ${formatTokens(usage.context.tokens)}`,
      short: `ctx ${percent}%`,
      ...toneOf(contextColor(percent)),
    })
  }

  for (const kind of limitKinds(model)) {
    const p = predict(kind, limitReadings(model, kind, now), now)

    if (p === undefined) {
      continue
    }
    const head = `${bandName(kind)} ${formatPercent(p.percentUsed)}`
    const id: SegmentId = kind === 'seven_day' ? 'seven_day' : kind === 'five_hour' ? 'five_hour' : 'spend_limit'
    segments.push({ id, text: `${head} ${predictionText(p)}`, short: head, color: p.color })
  }
  const clock = cacheClock({ promptCache: usage.promptCache, fallback: model.cacheFallback, now, isWorking })

  if (clock !== undefined) {
    segments.push({ id: 'cache', text: `cache ${clock.text}`, color: clock.color })
  }

  if (usage.cost !== undefined) {
    segments.push({ id: 'cost', text: formatUsd(usage.cost) })
  }
  const running = runningAgents(model).length

  if (running > 0) {
    segments.push({ id: 'agents', text: `⚙${running}` })
  }

  return segments
}

/** The hover card's lines: token counts, burn rates, resets, running subagents. */
export function cardLines(model: Model, now: number): string[] {
  const all = addTotals(model.tokens.main, model.tokens.agents)
  const rates = freshRate(model.steps, now)
  const lines = [
    `tokens   in ${formatTokens(all.input)} · out ${formatTokens(all.output)} · read ${formatTokens(all.cacheRead)} · write ${formatTokens(all.cacheWrite)}`,
    `burn     ${rates === undefined ? 'idle' : `${formatTokens(rates.fresh)} fresh/min · ${formatTokens(rates.output)} out/min`}`,
  ]
  const resets = limitKinds(model)
    .map(kind => {
      const p = predict(kind, limitReadings(model, kind, now), now)

      return p?.resetsInMs === undefined ? undefined : `${bandName(kind)} in ${formatDuration(p.resetsInMs)}`
    })
    .filter((s): s is string => s !== undefined)

  if (resets.length > 0) {
    lines.push(`resets   ${resets.join(' · ')}`)
  }
  const running = runningAgents(model)

  if (running.length > 0) {
    lines.push(`agents   ${running.map(a => `${a.type} ${formatDuration(now - a.startTime)}`).join(' · ')}`)
  }

  return lines
}

export type Line = { text: string; color?: Tone; isHeading?: boolean; isDim?: boolean }

/** The full breakdown: the pane's five sections, and the command's text. */
export function reportLines(model: Model, now: number, width: number): Line[] {
  const lines: Line[] = []
  const barWidth = Math.max(8, Math.min(30, width - 28))
  const push = (text: string, extra: Omit<Line, 'text'> = {}) => lines.push({ text, ...extra })

  push('Limits', { isHeading: true })
  const kinds = limitKinds(model)

  if (kinds.length === 0) {
    push('  No plan limits on this account', { isDim: true })
  }

  for (const kind of kinds) {
    const readings = limitReadings(model, kind, now)
    const p = predict(kind, readings, now)

    if (p === undefined) {
      continue
    }
    push(`  ${limitName(kind).padEnd(7)} ${bar(p.percentUsed, barWidth)} ${formatPercent(p.percentUsed)}  ${predictionWords(p)}`, { color: p.color })
    const parts: string[] = []

    if (p.resetsInMs !== undefined) {
      parts.push(`resets in ${formatDuration(p.resetsInMs)}`)
    }
    const rolling = rollingRate(readings, now)

    if (kind === 'seven_day' && p.ratePerHour !== undefined) {
      parts.push(`avg pace ${p.ratePerHour.toFixed(1)}%/h`)
    }

    if (rolling !== undefined) {
      parts.push(`15m ${(rolling * 3_600_000).toFixed(1)}%/h`)
    }

    if (parts.length > 0) {
      push(`          ${parts.join(' · ')}`, { isDim: true })
    }
  }

  push('Context', { isHeading: true })
  const usage = model.usage

  if (!hasResponse(model) || usage === null) {
    push('  waiting for first response', { isDim: true })
  } else if (model.isContextStale || usage.context.tokens === undefined) {
    push(`  — of ${formatTokens(usage.context.window)} (until the next response)`, { isDim: true })
  } else {
    const percent = contextPercent(usage) ?? 0
    push(
      `  ${bar(percent, barWidth)} ${percent}%  ${formatTokens(usage.context.tokens)} of ${formatTokens(usage.context.window)}`,
      toneOf(contextColor(percent)),
    )
  }

  push('Tokens', { isHeading: true })
  const row = (name: string, t: Totals) =>
    `  ${name.padEnd(10)} in ${formatTokens(t.input)} · out ${formatTokens(t.output)} · read ${formatTokens(t.cacheRead)} · write ${formatTokens(t.cacheWrite)}`
  push(row('main', model.tokens.main))
  push(row('subagents', model.tokens.agents))
  const rates = freshRate(model.steps, now)
  push(
    rates === undefined
      ? '  per min    idle'
      : `  per min    fresh ${formatTokens(rates.fresh)} · in ${formatTokens(rates.input)} · out ${formatTokens(rates.output)} · read ${formatTokens(rates.cacheRead)} · write ${formatTokens(rates.cacheWrite)}`,
    rates === undefined ? { isDim: true } : {},
  )

  if (usage?.cost !== undefined) {
    push(`  cost       ${formatUsd(usage.cost)} (an estimate, not a bill)`)
  }

  push('Cache', { isHeading: true })
  const clock = cacheClock({ promptCache: usage?.promptCache, fallback: model.cacheFallback, now, isWorking: model.isBusy })

  if (clock === undefined) {
    push('  nothing cached yet', { isDim: true })
  } else {
    const state = clock.text === 'warm' ? 'warm (a turn is running)' : clock.text === 'cold' ? 'cold' : `${clock.text} left`
    push(`  ${state} · ${clock.ttl} TTL${clock.isEstimated ? ' · estimated' : ''}`, { color: clock.color })
    const recache = usage?.promptCache?.recacheTokens

    if (recache !== undefined) {
      push(`  re-caches ~${formatTokens(recache)} tokens once cold`, { isDim: true })
    }
    const causes = usage?.promptCache?.lastMissCauses

    if (causes !== undefined && causes.length > 0) {
      push(`  last miss: ${causes.join(', ')}`, { isDim: true })
    }
  }

  push('Subagents', { isHeading: true })
  const agents = orderAgents(model.agents)

  if (agents.length === 0) {
    push('  none yet', { isDim: true })
  }

  for (const { agent, depth } of agents) {
    const indent = '  '.repeat(depth + 1)
    const running = isRunning(agent)
    const age = formatDuration((agent.endTime ?? now) - agent.startTime)
    const name = agent.description === '' ? agent.type : `${agent.type}: ${agent.description}`
    push(`${indent}${running ? '●' : '○'} ${name} · ${running ? 'running' : agent.status} · ${age}`, running ? {} : { isDim: true })
    const facts = [agent.model, `${formatTokens(freshOf(agent.usage) + agent.usage.cacheRead)} tokens`]

    if (agent.usd !== undefined) {
      facts.push(formatUsd({ usd: agent.usd }))
    }
    push(`${indent}  ${facts.filter(Boolean).join(' · ')}`, { isDim: true })
  }

  return lines
}

/** The breakdown as plain text, for `/emberclock`. */
export function reportText(model: Model, now: number): string {
  return reportLines(model, now, 64)
    .map(l => l.text)
    .join('\n')
}
