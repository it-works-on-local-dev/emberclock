import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register, SessionMeasureInput, SessionUsage, Timer, TurnUsage } from 'claude-code'

import type { AgentSnapshot, Reading, Settings, Totals, UsageSnapshot } from '../types'
import {
  EMPTY_TOKENS,
  RECACHE_TOAST_MIN,
  ZERO,
  addTotals,
  amberStart,
  appendReadings,
  bandSegments,
  cacheExpiry,
  cardLines,
  claimToast,
  formatClock,
  formatTokens,
  isRunning,
  isStaleToastKey,
  layoutBand,
  limitToastText,
  mergeAgents,
  nextTtl,
  predict,
  pruneSteps,
  releasedToastKeys,
  readingsOf,
  reportLines,
  reportText,
  totalsOf,
} from './logic'
import type { Model } from './logic'

type $ = EngineInterface

const PANE = 'emberclock'
const PANE_TITLE = 'Emberclock'
const TICK_MS = 1000
const SETTINGS_EVERY = 5
const READINGS_EVERY = 15
const STORE_READINGS = 'readings'
const STORE_SETTINGS = 'settings'
const DEFAULT_SETTINGS: Settings = { isBandOff: false, isToastsOff: false, isCacheToastOff: false }

// Every value a drawing reads lives in $.state, so a hot reload keeps it.
// Change a `shape` tag when that value's fields change.
const tokens = atom({ plugin: 'emberclock', key: 'tokens' } as const, EMPTY_TOKENS, { shape: 'tokens-1' })
const steps = atom({ plugin: 'emberclock', key: 'steps' } as const, [], { shape: 'steps-1' })
const agents = atom({ plugin: 'emberclock', key: 'agents' } as const, {}, { shape: 'agents-1' })
const cacheFallback = atom({ plugin: 'emberclock', key: 'cacheFallback' } as const, {}, { shape: 'fallback-1' })
const cacheToast = atom({ plugin: 'emberclock', key: 'cacheToast' } as const, null, { shape: 'cache-toast-1' })
const usage = atom({ plugin: 'emberclock', key: 'usage' } as const, null, { shape: 'usage-1' })
const readings = atom({ plugin: 'emberclock', key: 'readings' } as const, [], { shape: 'readings-1' })
const settings = atom({ plugin: 'emberclock', key: 'settings' } as const, DEFAULT_SETTINGS, { shape: 'settings-1' })
const isContextStale = atom({ plugin: 'emberclock', key: 'isContextStale' } as const, false)
const isBusy = atom({ plugin: 'emberclock', key: 'isBusy' } as const, false)
const now = atom({ plugin: 'emberclock', key: 'now' } as const, 0)

// Timers stop at a hot reload; session.start (which a reload runs again) re-arms them.
let tick: Timer | undefined
let ticks = 0
let cacheTimer: Timer | undefined

// ── Reading and saving ──────────────────────────────────────────────────────

async function model($: $): Promise<Model> {
  return {
    tokens: await read($, tokens),
    steps: await read($, steps),
    agents: await read($, agents),
    cacheFallback: await read($, cacheFallback),
    usage: await read($, usage),
    readings: await read($, readings),
    isContextStale: await read($, isContextStale),
    isBusy: await read($, isBusy),
  }
}

function snapshotOf(e: Pick<SessionUsage, 'context' | 'rateLimits' | 'cost' | 'promptCache'>): UsageSnapshot {
  const cache = e.promptCache

  return {
    context: { tokens: e.context.tokens, window: e.context.window, percent: e.context.percent },
    rateLimits: e.rateLimits.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt })),
    cost: e.cost === undefined ? undefined : { usd: e.cost.usd, hasUnknownPrice: e.cost.hasUnknownPrice },
    promptCache:
      cache === undefined
        ? undefined
        : {
            isWarm: cache.isWarm,
            expiresAt: cache.expiresAt,
            ttl: cache.ttl,
            recacheTokens: cache.recacheTokens,
            lastMissCauses: cache.lastMissCauses === undefined ? undefined : [...cache.lastMissCauses],
          },
  }
}

function settingsOf(value: unknown): Settings {
  const v = typeof value === 'object' && value !== null ? (value as Partial<Settings>) : {}

  return {
    isBandOff: v.isBandOff === true,
    isToastsOff: v.isToastsOff === true,
    isCacheToastOff: v.isCacheToastOff === true,
  }
}

function readingsFrom(value: unknown): Reading[] {
  return Array.isArray(value)
    ? value.filter(
        (r): r is Reading =>
          typeof r === 'object' && r !== null && typeof r.at === 'number' && typeof r.kind === 'string' && typeof r.percentUsed === 'number',
      )
    : []
}

async function refreshSettings($: $): Promise<void> {
  const stored = settingsOf(await $.store.get(STORE_SETTINGS))
  const shown = await read($, settings)

  if (JSON.stringify(stored) !== JSON.stringify(shown)) {
    await update($, settings, () => stored)
  }
}

// An engine before 2.1.341 has no versioned store: there a read answers the
// bare value and a conditional write writes unconditionally, answering nothing.
// These fall back to a plain read and write, which can lose a race between
// sessions but never breaks.

type Held = { value: unknown; version?: number }

function isStoreRead(held: unknown): held is { value: unknown; version: number } {
  return typeof held === 'object' && held !== null && 'version' in held && typeof held.version === 'number' && 'value' in held
}

async function readHeld($: $, key: string): Promise<Held> {
  const held: unknown = await $.store.get(key, { isVersioned: true })

  return isStoreRead(held) ? held : { value: await $.store.get(key) }
}

/** Writes while the key stands at `held`'s version; true when it was written. */
async function writeIf($: $, key: string, value: unknown, held: Held): Promise<boolean> {
  if (held.version === undefined) {
    await $.store.set(key, value)

    return true
  }
  const result: unknown = await $.store.set(key, value, { ifVersion: held.version })

  return typeof result === 'object' && result !== null && 'isSet' in result ? result.isSet === true : true
}

/** Saves a settings change for every session, compare-and-set. */
async function saveSettings($: $, patch: Partial<Settings>): Promise<Settings> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const held = await readHeld($, STORE_SETTINGS)
    const next = { ...settingsOf(held.value), ...patch }
    const isSet = await writeIf($, STORE_SETTINGS, next, held)

    if (isSet) {
      await update($, settings, () => next)

      return next
    }
  }
  throw new Error('the settings kept changing under another session')
}

async function refreshReadings($: $): Promise<void> {
  const t = await $.clock.now()
  const stored = appendReadings(readingsFrom(await $.store.get(STORE_READINGS)), [], t)
  await update($, readings, () => stored)
}

/** Appends this session's readings to the shared list, compare-and-set. */
async function shareReadings($: $, fresh: readonly Reading[], t: number): Promise<Reading[]> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const held = await readHeld($, STORE_READINGS)
    const next = appendReadings(readingsFrom(held.value), fresh, t)

    if (await writeIf($, STORE_READINGS, next, held)) {
      return next
    }
  }

  return appendReadings(await read($, readings), fresh, t)
}

function sumUsage(list: readonly TurnUsage[] | undefined): Totals {
  return (list ?? []).reduce<Totals>((acc, u) => addTotals(acc, totalsOf(u)), ZERO)
}

function agentOf(info: AgentInfo): AgentSnapshot {
  return {
    id: info.id,
    type: info.type,
    description: info.description,
    label: info.label,
    status: info.status,
    model: info.model,
    usage: sumUsage(info.usage),
    usd: info.cost?.usd,
    startTime: info.startTime,
    parentId: info.parentId,
  }
}

/** Snapshots the engine's agent list, keeping agents it has dropped. */
async function snapshotAgents($: $): Promise<void> {
  const listed = (await $.agent.list()).map(agentOf)
  const t = await $.clock.now()
  await update($, agents, held => mergeAgents(held, listed, t))
}

// ── Toasts ──────────────────────────────────────────────────────────────────

async function toastLimits($: $, fresh: readonly Reading[], shared: readonly Reading[], t: number): Promise<void> {
  if ((await read($, settings)).isToastsOff) {
    return
  }
  const store = {
    // Claims only while unset: version 0 on a versioned store.
    set: async (key: string, value: number) => {
      const held = await readHeld($, key)

      return { isSet: held.value === undefined && (await writeIf($, key, value, held)) }
    },
  }

  for (const reading of fresh) {
    const threshold = await claimToast(store, reading, t)

    if (threshold === undefined) {
      continue
    }
    const p = predict(reading.kind, readingsOf(shared, reading.kind), t)

    if (p !== undefined) {
      $.ui.toast(limitToastText(reading.kind, threshold, p), { timeoutMs: 8000 })
    }
  }
}

async function pruneToastKeys($: $, fresh: readonly Reading[], t: number): Promise<void> {
  for (const key of fresh.flatMap(releasedToastKeys)) {
    if ((await $.store.get(key)) !== undefined) {
      await $.store.delete(key)
    }
  }

  for (const key of await $.store.keys()) {
    if (isStaleToastKey(key, t)) {
      await $.store.delete(key)
    }
  }
}

/** Arms the cache-cold toast for the start of the current expiry's amber zone. */
async function armCacheToast($: $): Promise<void> {
  cacheTimer?.cancel()
  cacheTimer = undefined
  const expiry = cacheExpiry((await read($, usage))?.promptCache, await read($, cacheFallback))

  if (expiry === undefined) {
    return
  }
  const t = await $.clock.now()

  if (expiry.expiresAt <= t) {
    return
  }
  cacheTimer = $.clock.after(Math.max(0, amberStart(expiry) - t), () => {
    void fireCacheToast($, expiry.expiresAt)
  })
}

async function fireCacheToast($: $, expiresAt: number): Promise<void> {
  cacheTimer = undefined
  const fresh = await $.session.usage().catch(() => undefined)

  if (fresh !== undefined) {
    const snapshot = snapshotOf(fresh)
    await update($, usage, () => snapshot)
  }
  const shown = await read($, usage)
  const expiry = cacheExpiry(shown?.promptCache, await read($, cacheFallback))

  if (expiry === undefined) {
    return
  }

  if (expiry.expiresAt !== expiresAt) {
    // A request moved the expiry: wait for the new amber zone instead.
    return armCacheToast($)
  }
  const recache = shown?.promptCache?.recacheTokens
  const mutes = await read($, settings)

  if (
    (await read($, isBusy)) ||
    mutes.isToastsOff ||
    mutes.isCacheToastOff ||
    recache === undefined ||
    recache < RECACHE_TOAST_MIN ||
    (await read($, cacheToast)) === expiresAt
  ) {
    return
  }
  await update($, cacheToast, () => expiresAt)
  const left = expiresAt - (await $.clock.now())
  $.ui.toast(`Prompt cache goes cold in ${formatClock(left)}: the next message re-caches ~${formatTokens(recache)} tokens`, {
    timeoutMs: 8000,
  })
}

// ── Resets ──────────────────────────────────────────────────────────────────

/** After /clear or a compaction the totals start over and the context meter waits. */
async function startOver($: $): Promise<void> {
  await update($, tokens, () => EMPTY_TOKENS)
  await update($, steps, () => [])
  await update($, agents, () => ({}))
  await update($, cacheFallback, () => ({}))
  await update($, cacheToast, () => null)
  await update($, isContextStale, () => true)
}

// ── The command ─────────────────────────────────────────────────────────────

const HELP = [
  'Usage: /emberclock [on | off | pane | toasts [cache] on|off]',
  '  /emberclock               the breakdown, as text',
  '  /emberclock off | on      hide or show the band in every session',
  '  /emberclock pane          open the live pane',
  '  /emberclock toasts off    mute every Emberclock toast',
  '  /emberclock toasts cache off   mute only the cache-cold toast',
].join('\n')

async function runCommand($: $, args: string): Promise<string> {
  const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const [first, second, third] = words

  if (words.length === 0) {
    return reportText(await model($), await $.clock.now())
  }

  if (words.length === 1 && (first === 'on' || first === 'off')) {
    await saveSettings($, { isBandOff: first === 'off' })

    return first === 'off'
      ? 'Emberclock band hidden in every session. Toasts and the pane still work; /emberclock on brings it back.'
      : 'Emberclock band shown.'
  }

  if (words.length === 1 && first === 'pane') {
    const opened = await $.ui.open({ id: PANE, title: PANE_TITLE })

    return opened.isPlaced === false ? `No surface here shows panes${opened.reason ? `: ${opened.reason}` : '.'}` : 'Emberclock pane opened.'
  }

  if (first === 'toasts' && words.length === 2 && (second === 'on' || second === 'off')) {
    await saveSettings($, { isToastsOff: second === 'off' })

    return `Emberclock toasts ${second === 'off' ? 'muted' : 'on'}.`
  }

  if (first === 'toasts' && second === 'cache' && words.length === 3 && (third === 'on' || third === 'off')) {
    await saveSettings($, { isCacheToastOff: third === 'off' })

    return `Cache-cold toast ${third === 'off' ? 'muted' : 'on'}.`
  }

  return HELP
}

// ── Hooks ───────────────────────────────────────────────────────────────────

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'emberclock',
        description: 'Token usage, plan-limit predictions and the prompt-cache clock',
        argumentHint: '[on | off | pane | toasts [cache] on|off]',
      })
    } catch {
      // The band and the pane work without the command.
    }
    tick?.cancel()
    ticks = 0
    tick = $.clock.every(TICK_MS, () => {
      void onTick($)
    })
    await Promise.allSettled([refreshSettings($), refreshReadings($)])

    try {
      const snapshot = snapshotOf(await $.session.usage())
      await update($, usage, () => snapshot)
    } catch {
      // The first session.measure fills it in.
    }
    await armCacheToast($).catch(() => undefined)

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await startOver($)
    }

    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined && e.trigger !== 'precompute' && result.skip === undefined) {
      await startOver($)
    }

    return result
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    const sentAt = await $.clock.now()
    const result = yield* next(e)
    const used = result.usage

    if (used !== null) {
      const t = totalsOf(used)
      const isMain = e.agentId === undefined
      const at = await $.clock.now()
      await update($, tokens, held => ({
        main: isMain ? addTotals(held.main, t) : held.main,
        agents: isMain ? held.agents : addTotals(held.agents, t),
        responses: held.responses + (isMain ? 1 : 0),
      }))
      await update($, steps, held => pruneSteps([...held, { at, ...t }], at))

      // Only the main conversation's requests move the fallback cache clock.
      if (isMain) {
        await update($, cacheFallback, held => ({ lastStepAt: sentAt, ttl: nextTtl(used, held.ttl) }))
        await update($, isContextStale, () => false)
      }
    }

    return result
  })

  // A main-conversation turn running is what "busy" means for the cache clock.
  on('turn.start', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined) {
      await update($, isBusy, () => true)
    } else {
      await snapshotAgents($).catch(() => undefined)
    }

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined) {
      await update($, isBusy, () => false)
    }
    await snapshotAgents($).catch(() => undefined)

    if (e.agentId === undefined) {
      await armCacheToast($).catch(() => undefined)
    }

    return result
  })

  on('session.measure', async ($, e, next) => {
    await onMeasure($, e)

    return next(e)
  })

  on('command.run', { command: 'emberclock' }, async ($, e) => ({ text: await runCommand($, e.args) }))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, settings)).isBandOff) {
      return next(e)
    }
    await read($, now)
    const t = await $.clock.now()
    const m = await model($)
    const { Box, Button, Text } = $.ui.resolve(e)
    const detailsWidth = 12
    const kept = layoutBand(bandSegments(m, t, e.props.isWorking), Math.max(20, e.props.bodyColumns - detailsWidth))
    const card = cardLines(m, t)

    return (
      <Box key="emberclock-band" flexDirection="row" justifyContent="space-between">
        <Text>
          <Text color="claude">◆ </Text>
          {kept.map((s, i) => (
            <Text>
              {i > 0 ? <Text dimColor>{' · '}</Text> : ''}
              {s.color === undefined ? <Text>{s.text}</Text> : <Text color={s.color}>{s.text}</Text>}
            </Text>
          ))}
        </Text>
        <Button key="details" label="Details" dimColor onPress={() => $.ui.open({ id: PANE, title: PANE_TITLE })} />
        <Box
          position="absolute"
          bottom={1}
          left={0}
          display="none"
          hover={{ display: 'flex' }}
          flexDirection="column"
          borderStyle="round"
          paddingX={1}
        >
          {card.map(line => (
            <Text>{line}</Text>
          ))}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await read($, now)
    const t = await $.clock.now()
    const lines = reportLines(await model($), t, e.props.bodyColumns)
    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {lines.map(line =>
          line.isHeading ? (
            <Text bold>{line.text}</Text>
          ) : line.color !== undefined ? (
            <Text color={line.color}>{line.text}</Text>
          ) : (
            <Text dimColor={line.isDim === true}>{line.text}</Text>
          ),
        )}
      </Box>
    )
  })
}

async function onTick($: $): Promise<void> {
  ticks += 1
  const t = await $.clock.now()
  await update($, now, () => t)

  if (ticks % SETTINGS_EVERY === 0) {
    await refreshSettings($).catch(() => undefined)
  }

  if (ticks % READINGS_EVERY === 0) {
    await refreshReadings($).catch(() => undefined)
  }

  if (Object.values(await read($, agents)).some(isRunning)) {
    await snapshotAgents($).catch(() => undefined)
  }
}

async function onMeasure($: $, e: SessionMeasureInput): Promise<void> {
  const snapshot = snapshotOf(e)
  await update($, usage, () => snapshot)
  const t = await $.clock.now()

  // Only a measurement whose limits moved is a new reading: re-stamping
  // unchanged figures would pass old values off as fresh to other sessions.
  if (e.changed.includes('rateLimits') && e.rateLimits.length > 0) {
    const fresh: Reading[] = e.rateLimits.map(r => ({ at: t, kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt }))
    const shared = await shareReadings($, fresh, t).catch(() => appendReadings([], fresh, t))
    await update($, readings, () => shared)
    await toastLimits($, fresh, shared, t).catch(() => undefined)
    await pruneToastKeys($, fresh, t).catch(() => undefined)
  }
  await armCacheToast($).catch(() => undefined)
}
