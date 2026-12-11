import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, On, SessionMeasureInput, SessionUsage, TurnStepResult, TurnUsage } from 'claude-code'

const MIN = 60_000
const T0 = Date.UTC(2026, 11, 11, 12)
const SURFACES = ['terminal', 'desktop'] as const
const RESETS_5H = new Date(T0 + 2 * 60 * MIN).toISOString()
const RESETS_WK = new Date(T0 + 3 * 24 * 60 * MIN).toISOString()

const BAND = {
  plugin: 'emberclock',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 160,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'emberclock',
  component: 'Pane',
  requestId: 'emberclock',
  props: {
    title: 'Emberclock',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

type World = {
  toasts: string[]
  opened: string[]
  agents: AgentInfo[]
  usage: SessionUsage
  /** What the next model request answers with. */
  step: TurnUsage | null
  clock: ReturnType<typeof mock.clock>
}

/** The engine beneath the plugin: each hook here answers one of its calls. */
function world(on: On, store: Record<string, unknown> = {}): World {
  const w: World = {
    toasts: [],
    opened: [],
    agents: [],
    usage: { startedAt: T0, context: { window: 200_000 }, rateLimits: [] },
    step: null,
    clock: mock.clock(on, { now: T0 }),
  }
  mock.store(on, store)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: w.usage }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('agent.list', () => ({ value: w.agents }))
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.open', (_, e) => {
    w.opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('turn.step', async function* () {
    const result: TurnStepResult = { turnId: 't', index: 0, answer: '', toolUses: [], stopReason: 'end_turn', usage: w.step }

    return result
  })

  return w
}

async function start($: Engine): Promise<void> {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

function usage(fields: Partial<TurnUsage> = {}): TurnUsage {
  return {
    input_tokens: 1000,
    output_tokens: 2000,
    cache_read_input_tokens: 80_000,
    cache_creation_input_tokens: 4000,
    ephemeral_5m_input_tokens: 4000,
    model: 'claude-opus-5-5',
    ...fields,
  }
}

/** One model request of a turn, answered with `used`. */
async function step($: Engine, w: World, used: TurnUsage, agentId?: string): Promise<void> {
  w.step = used
  const stream = $.turn.step({ turnId: 't', index: 0, model: used.model, messageCount: 1, ...(agentId ? { agentId } : {}) })

  for await (const _ of stream) {
    // drain
  }
  await stream.result
}

async function measure($: Engine, fields: Partial<SessionMeasureInput>): Promise<void> {
  await $.session.measure({
    context: { tokens: 84_000, window: 200_000, percent: 42 },
    rateLimits: [],
    changed: ['context'],
    ...fields,
  })
}

async function command($: Engine, args: string): Promise<string> {
  const { text } = await $.command.run({
    command: 'emberclock',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })

  return text ?? ''
}

async function bandText($: Engine, surface: (typeof SURFACES)[number]): Promise<string | undefined> {
  const ui = await $.ui.mount({ ...BAND, surface })
  const texts = await ui.findAll({ type: 'Text' })
  await ui.unmount()

  return texts.length === 0 ? undefined : texts.map(t => t.text).join(' ')
}

test('the band shows context, limits, cache and cost on every surface', async ($, on) => {
  const w = world(on)
  await start($)
  await step($, w, usage())
  await measure($, {
    rateLimits: [
      { kind: 'five_hour', percentUsed: 30, resetsAt: RESETS_5H },
      { kind: 'seven_day', percentUsed: 12, resetsAt: RESETS_WK },
    ],
    cost: { usd: 1.234 },
    promptCache: { isWarm: true, expiresAt: T0 + 3 * MIN + 41_000, ttl: '5m', recacheTokens: 84_000 },
    changed: ['context', 'rateLimits', 'cost', 'promptCache'],
  })
  await w.clock.advance(10 * MIN)
  await measure($, {
    rateLimits: [
      { kind: 'five_hour', percentUsed: 40, resetsAt: RESETS_5H },
      { kind: 'seven_day', percentUsed: 12.5, resetsAt: RESETS_WK },
    ],
    cost: { usd: 1.234 },
    promptCache: { isWarm: true, expiresAt: T0 + 10 * MIN + 3 * MIN + 41_000, ttl: '5m', recacheTokens: 84_000 },
    changed: ['rateLimits'],
  })

  for (const surface of SURFACES) {
    const line = await bandText($, surface)

    expect(line).toContain('ctx 42% 84k')
    expect(line).toContain('5h 40% ⚠ full in 1h00m')
    expect(line).toContain('wk 12.5%')
    expect(line).toContain('cache 3:41')
    expect(line).toContain('~$1.23')
  }
})

test('before the first response the band waits', async ($, on) => {
  world(on)
  await start($)

  expect(await bandText($, 'desktop')).toContain('waiting for first response')
})

test('a limit crossing 80% toasts once, and not when another session claimed it', async ($, on) => {
  const claimed = `toast:seven_day:80:${RESETS_WK}`
  const w = world(on, { [claimed]: T0 - MIN })
  await start($)
  await measure($, {
    rateLimits: [
      { kind: 'five_hour', percentUsed: 81, resetsAt: RESETS_5H },
      { kind: 'seven_day', percentUsed: 82, resetsAt: RESETS_WK },
    ],
    changed: ['rateLimits'],
  })
  await measure($, {
    rateLimits: [
      { kind: 'five_hour', percentUsed: 82, resetsAt: RESETS_5H },
      { kind: 'seven_day', percentUsed: 83, resetsAt: RESETS_WK },
    ],
    changed: ['rateLimits'],
  })

  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toStartWith('5-hour limit at 80%')
})

test('/emberclock off hides the band, and on brings it back', async ($, on) => {
  const w = world(on)
  await start($)
  await step($, w, usage())
  await measure($, {})

  expect(await bandText($, 'desktop')).toContain('ctx 42%')
  expect(await command($, 'off')).toContain('hidden')
  expect(await bandText($, 'desktop') ?? '').not.toContain('ctx 42%')
  expect(await command($, 'on')).toContain('shown')
  expect(await bandText($, 'desktop')).toContain('ctx 42%')
})

test('the command prints the breakdown and answers bad arguments with usage', async ($, on) => {
  const w = world(on)
  await start($)
  await step($, w, usage())
  await measure($, {})

  const text = await command($, '')
  expect(text).toContain('Limits')
  expect(text).toContain('No plan limits on this account')
  expect(text).toContain('Subagents')
  expect(await command($, 'toasts cache off')).toBe('Cache-cold toast muted.')
  expect(await command($, 'sideways')).toStartWith('Usage: /emberclock')
})

test('finished subagents stay in the pane after the engine drops them', async ($, on) => {
  const w = world(on)
  await start($)
  w.agents = [
    {
      id: 'a1',
      description: 'map the call sites',
      type: 'Explore',
      status: 'running',
      kind: 'local_agent',
      taskStatus: 'running',
      label: 'Explore',
      startTime: T0,
      cwd: '/',
      tokenCount: 0,
      tokenSamples: [],
      hasRow: true,
    },
  ]
  await $.turn.start({ text: 'go', turnId: 'x', agentId: 'a1' })
  w.agents = [{ ...w.agents[0]!, status: 'completed', taskStatus: 'completed' }]
  await w.clock.advance(MIN)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'x', agentId: 'a1', reason: 'answer' })
  w.agents = []
  await w.clock.advance(MIN)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'y', reason: 'answer' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const row = await ui.find({ type: 'Text', text: /Explore: map the call sites/ })
  expect(row?.text).toContain('completed')
  await ui.unmount()
})

test('a subagent response does not move the fallback cache clock', async ($, on) => {
  const w = world(on)
  await start($)
  await step($, w, usage())
  await measure($, {})
  await w.clock.advance(2 * MIN)
  await step($, w, usage(), 'a1')
  await w.clock.advance(1000)

  // 5 minutes from the main response, 2:01 later: 2:59 left, estimated.
  expect(await bandText($, 'desktop')).toContain('cache ~2:59')
})

test('the band’s Details button opens the pane', async ($, on) => {
  const w = world(on)
  await start($)
  await step($, w, usage())
  await measure($, {})

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    await ui.press({ key: 'details' })
    await ui.unmount()
  }

  expect(w.opened).toEqual(['emberclock', 'emberclock'])
})

test('the cache-cold toast fires once, at the start of the amber zone', async ($, on) => {
  const w = world(on)
  const promptCache = { isWarm: true, expiresAt: T0 + 5 * MIN, ttl: '5m' as const, recacheTokens: 84_000 }
  w.usage = { ...w.usage, context: { tokens: 84_000, window: 200_000, percent: 42 }, promptCache }
  await start($)
  await step($, w, usage())
  await measure($, { promptCache, changed: ['promptCache'] })
  await w.clock.advance(3 * MIN + 59_000)

  expect(w.toasts).toEqual([])
  await w.clock.advance(1000)
  expect(w.toasts).toEqual(['Prompt cache goes cold in 1:00: the next message re-caches ~84k tokens'])
  await measure($, { promptCache, changed: ['promptCache'] })
  await w.clock.advance(30_000)
  expect(w.toasts).toHaveLength(1)
})

test('no cache-cold toast when the re-cache is small', async ($, on) => {
  const w = world(on)
  const small = { isWarm: true, expiresAt: T0 + 5 * MIN, ttl: '5m' as const, recacheTokens: 5000 }
  w.usage = { ...w.usage, promptCache: small }
  await start($)
  await step($, w, usage())
  await measure($, { promptCache: small, changed: ['promptCache'] })
  await w.clock.advance(4 * MIN + 30_000)

  expect(w.toasts).toEqual([])
})

test('a spend limit with no reset time toasts again after it drops back below 80%', async ($, on) => {
  const w = world(on)
  await start($)
  const spend = async (percentUsed: number) =>
    measure($, { rateLimits: [{ kind: 'spend_limit', percentUsed }], changed: ['rateLimits'] })
  await spend(81)
  await spend(82)
  await spend(20)
  await spend(85)

  expect(w.toasts).toEqual(['Spend limit at 80%', 'Spend limit at 80%'])
})

test('a measurement whose limits did not change adds no shared reading', async ($, on) => {
  const w = world(on)
  await start($)
  await step($, w, usage())
  await measure($, { rateLimits: [{ kind: 'five_hour', percentUsed: 30, resetsAt: RESETS_5H }], changed: ['rateLimits'] })
  await w.clock.advance(4 * MIN)
  // Re-stamped, this would be a second reading 4 minutes on, ending "measuring…".
  await measure($, { rateLimits: [{ kind: 'five_hour', percentUsed: 30, resetsAt: RESETS_5H }], changed: ['context'] })

  expect(await bandText($, 'desktop')).toContain('5h 30% measuring…')
})
