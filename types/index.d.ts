export type Stats = {
  turns: number
  steps: number
  tokens: number
  outTokens: number
  cacheRead: number
  cacheAll: number
  usd: number
  modelMs: number
  toolMs: number
  speeds: number[]
  base: Record<string, number>
  tick: number
}

declare module 'claude-code' {
  interface PluginState {
    'session-stats': { stats: Shaped<Stats> }
  }
}
