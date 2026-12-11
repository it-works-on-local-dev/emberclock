// Emberclock's $.state contract. Every value is session-only; what sessions
// share (limit readings, toast claims, settings) lives in $.store.

/** Token counts by type, as the API reports them. */
export type Totals = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** The session's token totals: the main conversation and its subagents. */
export type TokenState = {
  main: Totals
  agents: Totals
  /** Main-conversation responses since the session (or the last /clear) began. */
  responses: number
}

/** One response's tokens, kept for the rolling 15-minute rates. */
export type StepSample = Totals & { at: number }

/** A subagent as last seen in `$.agent.list()`, kept after the engine drops it. */
export type AgentSnapshot = {
  id: string
  type: string
  description: string
  label: string
  status: string
  model?: string
  usage: Totals
  usd?: number
  startTime: number
  /** When it finished, or when it left the engine's list. */
  endTime?: number
  parentId?: string
}

/** What the fallback cache clock counts from when the engine gives no expiry. */
export type CacheFallback = {
  /** When the last main-conversation request was sent. */
  lastStepAt?: number
  /** The TTL the last cache write was given. */
  ttl?: '5m' | '1h'
}

/** The engine's last measurement of the session, as `session.measure` pushed it. */
export type UsageSnapshot = {
  context: { tokens?: number; window: number; percent?: number }
  /** The limit windows the account reports; empty when it has none. */
  rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]
  cost?: { usd: number; hasUnknownPrice?: true }
  promptCache?: {
    isWarm: boolean
    expiresAt?: number
    ttl: '5m' | '1h'
    recacheTokens?: number
    lastMissCauses?: string[]
  }
}

/** One plan-limit reading, shared across sessions through $.store. */
export type Reading = {
  at: number
  kind: string
  percentUsed: number
  resetsAt?: string
}

/** The settings `/emberclock` saves in $.store, mirrored for drawing. */
export type Settings = {
  isBandOff: boolean
  isToastsOff: boolean
  isCacheToastOff: boolean
}

declare module 'claude-code' {
  interface PluginState {
    emberclock: {
      tokens: Shaped<TokenState>
      steps: Shaped<StepSample[]>
      agents: Shaped<Record<string, AgentSnapshot>>
      cacheFallback: Shaped<CacheFallback>
      /** The cache expiry already toasted, so one idle stretch toasts once. */
      cacheToast: Shaped<number | null>
      usage: Shaped<UsageSnapshot | null>
      readings: Shaped<Reading[]>
      settings: Shaped<Settings>
      /** True after /clear or a compaction, until the next main response. */
      isContextStale: boolean
      /** True while a model turn runs. */
      isBusy: boolean
      /** The 1-second tick, so drawings that read it redraw. */
      now: number
    }
  }
}
