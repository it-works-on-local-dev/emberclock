import { describe, expect, test } from 'claude-code/testing'

import type { AgentSnapshot, Reading } from '../types'
import {
  EMPTY_TOKENS,
  MIN_SPAN_MS,
  ZERO,
  bandSegments,
  cacheClock,
  claimToast,
  formatClock,
  formatDuration,
  formatTokens,
  formatUsd,
  freshRate,
  isStaleToastKey,
  layoutBand,
  mergeAgents,
  nextTtl,
  predict5h,
  predictWeekly,
  predictionText,
  releasedToastKeys,
  rollingRate,
  toastKey,
} from './logic'
import type { ClaimStore, Model, Segment } from './logic'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 11, 11, 12)

const at = (ms: number) => new Date(T0 + ms).toISOString()
const reading = (ms: number, percentUsed: number, kind = 'five_hour', resetsAt = at(2 * HOUR)): Reading => ({
  at: T0 + ms,
  kind,
  percentUsed,
  resetsAt,
})

describe('the rolling 15-minute rate', () => {
  test('is measuring with fewer than 2 readings', () => {
    expect(rollingRate([], T0)).toBeUndefined()
    expect(rollingRate([reading(0, 10)], T0 + 10 * MIN)).toBeUndefined()
    expect(predict5h([reading(0, 10)], T0 + 10 * MIN)?.state).toBe('measuring')
  })

  test('is measuring while the readings are under 3 minutes apart', () => {
    const close = [reading(0, 10), reading(MIN_SPAN_MS - 1, 12)]
    expect(rollingRate(close, T0 + 10 * MIN)).toBeUndefined()
    expect(predict5h(close, T0 + 10 * MIN)?.state).toBe('measuring')
    expect(rollingRate([reading(0, 10), reading(MIN_SPAN_MS, 12)], T0 + MIN_SPAN_MS)).toBeDefined()
  })

  test('decays while idle, until the prediction is safe until reset', () => {
    const readings = [reading(0, 10), reading(5 * MIN, 20)]
    const busy = rollingRate(readings, T0 + 5 * MIN) ?? 0
    const later = rollingRate(readings, T0 + 12 * MIN) ?? 0
    const idle = rollingRate(readings, T0 + 30 * MIN)

    expect(busy).toBeGreaterThan(later)
    expect(later).toBeGreaterThan(0)
    expect(idle).toBe(0)
    expect(predict5h(readings, T0 + 5 * MIN)?.state).toBe('hits')
    expect(predict5h(readings, T0 + 30 * MIN)?.state).toBe('safe')
  })
})

describe('predictions', () => {
  test('the 5-hour window projects the 15-minute rate', () => {
    // 30% → 40% in 10 minutes: 1% a minute, so 60 minutes to full, reset in 2h.
    const p = predict5h([reading(0, 30), reading(10 * MIN, 40)], T0 + 10 * MIN)

    expect(p?.state).toBe('hits')
    expect(Math.round((p?.inMs ?? 0) / MIN)).toBe(60)
    expect(p?.color).toBe('warning')
  })

  test('the weekly window projects the week’s average pace, not the burst', () => {
    // A steep 15 minutes (5% → 10%), but 10% over 6 days of a week that resets in 1 day.
    const resetsAt = at(10 * MIN + DAY)
    const readings = [reading(0, 5, 'seven_day', resetsAt), reading(10 * MIN, 10, 'seven_day', resetsAt)]
    const p = predictWeekly(readings, T0 + 10 * MIN)

    expect(predict5h(readings, T0 + 10 * MIN)?.state).toBe('hits')
    expect(p?.state).toBe('safe')
    expect(Math.abs((p?.ratePerHour ?? 0) - 10 / (6 * 24))).toBeLessThan(1e-6)
  })

  test('the weekly window warns when the average pace runs out before reset', () => {
    // 50% after 1 day of the week: full in about another day, reset in 6.
    const resetsAt = at(10 * MIN + 6 * DAY)
    const readings = [reading(0, 49, 'seven_day', resetsAt), reading(10 * MIN, 50, 'seven_day', resetsAt)]
    const p = predictWeekly(readings, T0 + 10 * MIN)

    expect(p?.state).toBe('hits')
    expect(Math.round((p?.inMs ?? 0) / HOUR)).toBe(24)
  })

  test('colours: red at 90% or more, amber when it hits before reset, else green', () => {
    expect(predict5h([reading(0, 91), reading(10 * MIN, 92)], T0 + 10 * MIN)?.color).toBe('error')
    expect(predict5h([reading(0, 30), reading(10 * MIN, 40)], T0 + 10 * MIN)?.color).toBe('warning')
    expect(predict5h([reading(0, 30), reading(10 * MIN, 30.5)], T0 + 10 * MIN)?.color).toBe('success')
    const limited = predict5h([reading(0, 99), reading(10 * MIN, 100)], T0 + 10 * MIN)
    expect(limited?.state).toBe('limited')
    expect(limited?.color).toBe('error')
    expect(predictionText(limited ?? { state: 'limited', percentUsed: 100, color: 'error' })).toBe('resets in 1h50m')
  })

  test('a limit past 100% with no reset time reads "limit reached", not "resets in 0s"', () => {
    const over = predict5h([{ at: T0, kind: 'spend_limit', percentUsed: 105 }], T0)

    expect(over?.state).toBe('limited')
    expect(predictionText(over ?? { state: 'limited', percentUsed: 105, color: 'error' })).toBe('limit reached')
  })
})

describe('the cache clock', () => {
  const now = T0

  test('uses the engine’s expiresAt when present, with no ~', () => {
    const clock = cacheClock({
      promptCache: { isWarm: true, expiresAt: now + 3 * MIN + 41_000, ttl: '5m' },
      fallback: { lastStepAt: now - 4 * MIN, ttl: '1h' },
      now,
      isWorking: false,
    })

    expect(clock?.text).toBe('3:41')
    expect(clock?.isEstimated).toBe(false)
  })

  test('falls back to the last main response plus its TTL, with a ~', () => {
    const fiveMin = cacheClock({ promptCache: undefined, fallback: { lastStepAt: now - MIN }, now, isWorking: false })
    const oneHour = cacheClock({ promptCache: undefined, fallback: { lastStepAt: now - MIN, ttl: '1h' }, now, isWorking: false })

    expect(fiveMin?.text).toBe('~4:00')
    expect(fiveMin?.isEstimated).toBe(true)
    expect(oneHour?.text).toBe('~59:00')
  })

  test('takes 1h after a 1-hour write, and keeps the last TTL after a read-only response', () => {
    expect(nextTtl({ ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 5 }, '5m')).toBe('1h')
    expect(nextTtl({ ephemeral_5m_input_tokens: 5 }, '1h')).toBe('5m')
    expect(nextTtl({}, '1h')).toBe('1h')
    expect(nextTtl({ ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, undefined)).toBeUndefined()
  })

  test('is hidden before anything is cached', () => {
    expect(cacheClock({ promptCache: undefined, fallback: {}, now, isWorking: false })).toBeUndefined()
  })

  test('shows warm during a turn, amber near the end, and cold after expiry', () => {
    const at5m = (left: number, isWorking = false) =>
      cacheClock({ promptCache: { isWarm: true, expiresAt: now + left, ttl: '5m' }, fallback: {}, now, isWorking })
    const at1h = (left: number) =>
      cacheClock({ promptCache: { isWarm: true, expiresAt: now + left, ttl: '1h' }, fallback: {}, now, isWorking: false })

    expect(at5m(30_000, true)?.text).toBe('warm')
    expect(at5m(61_000)?.color).toBe('success')
    expect(at5m(60_000)?.color).toBe('warning')
    expect(at1h(5 * MIN + 1000)?.color).toBe('success')
    expect(at1h(5 * MIN)?.color).toBe('warning')
    expect(at5m(-1)?.text).toBe('cold')
    expect(at5m(0)?.text).toBe('cold')
  })
})

describe('the band line', () => {
  const full: Segment[] = [
    { id: 'ctx', text: 'ctx 42% 84k', short: 'ctx 42%' },
    { id: 'five_hour', text: '5h 37% ⚠ full in 1h12m', short: '5h 37%' },
    { id: 'seven_day', text: 'wk 12% ✓', short: 'wk 12%' },
    { id: 'cache', text: 'cache 3:41' },
    { id: 'cost', text: '~$1.23' },
    { id: 'agents', text: '⚙2' },
  ]
  const texts = (columns: number) => layoutBand(full, columns).map(s => s.text)

  test('keeps everything when it fits', () => {
    expect(texts(200)).toEqual(['ctx 42% 84k', '5h 37% ⚠ full in 1h12m', 'wk 12% ✓', 'cache 3:41', '~$1.23', '⚙2'])
  })

  test('drops ⚙, cost, ctx tokens, weekly, then the 5h prediction, in that order', () => {
    // Widths: 76 whole, 71 without ⚙, 62 without cost, 58 with ctx short, 47 without wk, 31 with 5h short.
    expect(texts(75)).toEqual(['ctx 42% 84k', '5h 37% ⚠ full in 1h12m', 'wk 12% ✓', 'cache 3:41', '~$1.23'])
    expect(texts(70)).toEqual(['ctx 42% 84k', '5h 37% ⚠ full in 1h12m', 'wk 12% ✓', 'cache 3:41'])
    expect(texts(61)).toEqual(['ctx 42%', '5h 37% ⚠ full in 1h12m', 'wk 12% ✓', 'cache 3:41'])
    expect(texts(50)).toEqual(['ctx 42%', '5h 37% ⚠ full in 1h12m', 'cache 3:41'])
    expect(texts(30)).toEqual(['ctx 42%', '5h 37%', 'cache 3:41'])
  })

  test('never goes below ctx · 5h · cache', () => {
    expect(texts(5)).toEqual(['ctx 42%', '5h 37%', 'cache 3:41'])
  })

  test('waits for the first response', () => {
    const model: Model = {
      tokens: EMPTY_TOKENS,
      steps: [],
      agents: {},
      cacheFallback: {},
      usage: null,
      readings: [],
      isContextStale: false,
      isBusy: false,
    }

    expect(bandSegments(model, T0, false).map(s => s.text)).toEqual(['waiting for first response'])
  })
})

describe('toast claims', () => {
  test('of two sessions crossing 80% on one window, exactly one toasts', async () => {
    const held = new Map<string, number>()
    const store: ClaimStore = {
      set: async (key, value) => {
        await Promise.resolve()

        if (held.has(key)) {
          return { isSet: false }
        }
        held.set(key, value)

        return { isSet: true }
      },
    }
    const crossing = reading(0, 81)
    const [a, b] = await Promise.all([claimToast(store, crossing, T0), claimToast(store, crossing, T0)])

    expect([a, b].filter(won => won !== undefined)).toEqual([80])
    expect(held.has(toastKey('five_hour', 80, crossing.resetsAt))).toBe(true)
    // The same window at 95% toasts once more, and only once.
    const higher = reading(MIN, 96)
    const [c, d] = await Promise.all([claimToast(store, higher, T0), claimToast(store, higher, T0)])
    expect([c, d].filter(won => won !== undefined)).toEqual([95])
  })

  test('a window with no reset time releases its claims once it drops back below', () => {
    const spend = (percentUsed: number): Reading => ({ at: T0, kind: 'spend_limit', percentUsed })

    expect(releasedToastKeys(spend(96))).toEqual([])
    expect(releasedToastKeys(spend(85))).toEqual([toastKey('spend_limit', 95, undefined)])
    expect(releasedToastKeys(spend(10))).toEqual([toastKey('spend_limit', 80, undefined), toastKey('spend_limit', 95, undefined)])
    expect(releasedToastKeys(reading(0, 10))).toEqual([])
  })

  test('a key whose window reset over a day ago can be pruned', () => {
    expect(isStaleToastKey(toastKey('five_hour', 80, at(-2 * DAY)), T0)).toBe(true)
    expect(isStaleToastKey(toastKey('five_hour', 80, at(HOUR)), T0)).toBe(false)
    expect(isStaleToastKey('readings', T0)).toBe(false)
  })
})

describe('subagents', () => {
  const agent = (id: string, status: string): AgentSnapshot => ({
    id,
    type: 'Explore',
    description: 'find things',
    label: id,
    status,
    usage: ZERO,
    startTime: T0,
  })

  test('finished subagents stay after the engine drops them', () => {
    const first = mergeAgents({}, [agent('a', 'running')], T0 + MIN)
    const done = mergeAgents(first, [agent('a', 'completed')], T0 + 2 * MIN)
    const dropped = mergeAgents(done, [], T0 + 3 * MIN)

    expect(dropped.a?.status).toBe('completed')
    expect(dropped.a?.endTime).toBe(T0 + 2 * MIN)
  })

  test('one dropped while running is kept as completed', () => {
    const dropped = mergeAgents(mergeAgents({}, [agent('b', 'running')], T0), [], T0 + MIN)

    expect(dropped.b?.status).toBe('completed')
    expect(dropped.b?.endTime).toBe(T0 + MIN)
  })
})

describe('rates and formats', () => {
  test('fresh tokens leave cache reads out, and an empty window is idle', () => {
    const steps = [{ at: T0, input: 100, output: 200, cacheRead: 50_000, cacheWrite: 700 }]

    expect(freshRate(steps, T0 + 30_000)?.fresh).toBe(1000)
    expect(freshRate(steps, T0 + 16 * MIN)).toBeUndefined()
  })

  test('formats durations, clocks, tokens and dollars', () => {
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(12 * MIN)).toBe('12m')
    expect(formatDuration(72 * MIN)).toBe('1h12m')
    expect(formatDuration(3 * DAY + 4 * HOUR)).toBe('3d4h')
    expect(formatClock(3 * MIN + 41_000)).toBe('3:41')
    expect(formatClock(HOUR)).toBe('1:00:00')
    expect(formatTokens(842)).toBe('842')
    expect(formatTokens(8400)).toBe('8.4k')
    expect(formatTokens(84_000)).toBe('84k')
    expect(formatTokens(1_200_000)).toBe('1.2M')
    expect(formatUsd({ usd: 1.234 })).toBe('~$1.23')
    expect(formatUsd({ usd: 1.234, hasUnknownPrice: true })).toBe('~$1.23*')
  })
})
