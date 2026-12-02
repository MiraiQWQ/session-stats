import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Stats } from '../types'

const PANE = 'session-stats'
const empty: Stats = {
  turns: 0, steps: 0, tokens: 0, outTokens: 0, cacheRead: 0, cacheAll: 0,
  usd: 0, modelMs: 0, toolMs: 0, speeds: [], base: {}, tick: 0,
}
// 记录每个额度窗口在本会话首次看到时的已用百分比，用来算本会话消耗
const withBase = (base: Record<string, number>, ls: { kind: string; percentUsed: number }[]) => {
  const next = { ...base }
  for (const l of ls) if (next[l.kind] === undefined) next[l.kind] = l.percentUsed
  return next
}
const stats = atom({ plugin: 'session-stats', key: 'stats' } as const, empty, {
  shape: 'stats-3',
})

const fmtTok = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n)
const fmtDur = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s >= 60 ? `${Math.floor(s / 60)}分${s % 60}秒` : `${s}秒`
}
const BARS = '▁▂▃▄▅▆▇█'
const spark = (xs: number[]) => {
  if (xs.length === 0) return ''
  const lo = Math.min(...xs), hi = Math.max(...xs)
  return xs.map(x => BARS[hi === lo ? 3 : Math.round(((x - lo) / (hi - lo)) * 7)]).join('')
}

let timer: { cancel: () => void } | undefined
let warned = false
let compacting = false
let timeMode = 0 // 额度时间：0 剩余倒计时 / 1 重置时刻
let unitMode = 0 // 上下文单位：0 k / 1 M / 2 万
const WEEK = ['日', '一', '二', '三', '四', '五', '六']
const p2 = (n: number) => String(n).padStart(2, '0')
const hm = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`
const fmtCtx = (n: number, unit: number) =>
  unit === 0 ? `${Math.round(n / 1e3)}k` : unit === 1 ? `${(n / 1e6).toFixed(2)}M` : `${(n / 1e4).toFixed(1)}万`
const WARN = 80 // 提醒阈值：占自动压缩窗口的百分比
const SHOW = 60 // 面板里出现“立即压缩”按钮的起点

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'session-stats', description: '打开会话统计面板' })
    void $.ui.open({ id: PANE, title: '会话统计' })
    // 每 3 秒重绘一次：额度、上下文、倒计时都在渲染时现读，不依赖事件
    timer?.cancel()
    timer = $.clock.every(3000, () => {
      void update($, stats, s => ({ ...s, tick: s.tick + 1 }))
    })
    try {
      const u = await $.session.usage()
      await update($, stats, s => ({ ...s, base: withBase(s.base, u.rateLimits) }))
    } catch {}
    return next(e)
  })

  on('command.run', { command: 'session-stats' }, async $ => {
    await $.ui.open({ id: PANE, title: '会话统计' })
    return { text: '会话统计面板已打开。' }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await update($, stats, s => ({ ...s, turns: s.turns + 1 }))
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const t0 = await $.clock.now()
    const r = yield* next(e)
    const dt = (await $.clock.now()) - t0
    const u = r.usage
    let usd: number | undefined
    let rl: { kind: string; percentUsed: number }[] = []
    try {
      const u = await $.session.usage()
      usd = u.cost?.usd
      rl = u.rateLimits
    } catch {}
    await update($, stats, s => {
      const out = u?.output_tokens ?? 0
      const cr = u?.cache_read_input_tokens ?? 0
      const all = u ? u.input_tokens + cr + u.cache_creation_input_tokens : 0
      const speed = dt > 0 && out > 0 ? out / (dt / 1000) : 0
      return {
        ...s,
        steps: s.steps + 1,
        tokens: s.tokens + all + out,
        outTokens: s.outTokens + out,
        cacheRead: s.cacheRead + cr,
        cacheAll: s.cacheAll + all,
        usd: usd ?? s.usd,
        base: withBase(s.base, rl),
        modelMs: s.modelMs + dt,
        speeds: speed > 0 ? [...s.speeds, speed].slice(-50) : s.speeds,
      }
    })
    return r
  })

  on('tool.call', async ($, e, next) => {
    const t0 = await $.clock.now()
    const r = await next(e)
    const dt = (await $.clock.now()) - t0
    await update($, stats, s => ({ ...s, toolMs: s.toolMs + dt }))
    return r
  })

  on('session.measure', async ($, e, next) => {
    await update($, stats, s => ({ ...s, tick: s.tick + 1 }))
    // 上下文超过压缩窗口的 80% 时弹一次提醒，降到 60% 以下后重新武装
    try {
      if (e.changed.includes('context')) {
        const u = await $.session.usage({ breakdown: 'summary' })
        const win = u.context.breakdown?.rawMaxTokens ?? u.context.window
        const pct = u.context.tokens !== undefined && win > 0 ? (u.context.tokens / win) * 100 : 0
        if (pct >= WARN && !warned) {
          warned = true
          void $.ui.toast(`上下文已用 ${Math.round(pct)}%，可在「会话统计」面板点“立即压缩”`, { timeoutMs: 8000 })
        } else if (pct < 60) warned = false
      }
    } catch {}
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const s = await read($, stats)
    const doCompact = async () => {
      if (compacting) return
      compacting = true
      void update($, stats, x => ({ ...x, tick: x.tick + 1 }))
      try {
        const r = await $.session.compact()
        void $.ui.toast(r.skip !== undefined ? `未压缩：${r.skip}` : '已压缩上下文')
      } catch {
        // 桌面版这类宿主不开放直接压缩（headless）。先试 $.command.run，
        // 它等同于用户输入 /compact，会在会话空闲后由引擎执行。
        try {
          await $.command.run({ command: 'compact' })
          void $.ui.toast('已发起 /compact，会话空闲后自动执行')
          compacting = false
          void update($, stats, x => ({ ...x, tick: x.tick + 1 }))
          return
        } catch {}
        // 仍不行：把 /compact 填进输入框；填不进就复制到剪贴板，回车即可。
        try {
          const f = await $.prompt.fill({ text: '/compact' })
          if (f.isFilled) {
            void $.ui.toast('已把 /compact 填入输入框，按回车执行', { timeoutMs: 6000 })
          } else {
            const c = await $.ui.copy({ text: '/compact', surface: e.surface })
            void $.ui.toast(
              c.isCopied
                ? '已复制 /compact，粘贴到输入框回车即可'
                : '此环境不能代为压缩，请在输入框输入 /compact',
              { timeoutMs: 8000 },
            )
          }
        } catch {
          void $.ui.toast('此环境不能代为压缩，请在输入框输入 /compact', { timeoutMs: 8000 })
        }
      }
      compacting = false
      void update($, stats, x => ({ ...x, tick: x.tick + 1 }))
    }
    let limits: { kind: string; percentUsed: number; resetsAt?: string }[] = []
    let ctx: { percent?: number; tokens?: number; window: number } | undefined
    try {
      // summary 只在本地估算，不发请求；rawMaxTokens 即自动压缩窗口（如 40 万）
      const u = await $.session.usage({ breakdown: 'summary' })
      limits = u.rateLimits
      const bd = u.context.breakdown
      const win = bd?.rawMaxTokens ?? u.context.window
      const tokens = u.context.tokens ?? bd?.totalTokens
      ctx = {
        window: win,
        tokens,
        percent: tokens !== undefined && win > 0 ? Math.min(100, (tokens / win) * 100) : u.context.percent,
      }
    } catch {}
    const now = await $.clock.now()

    const sp = s.speeds
    const avg = s.modelMs > 0 ? s.outTokens / (s.modelMs / 1000) : 0
    const peak = sp.length ? Math.max(...sp) : 0
    const last = sp[sp.length - 1] ?? 0
    const recent = sp.slice(-10)
    const recentAvg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0
    const hit = s.cacheAll > 0 ? (s.cacheRead / s.cacheAll) * 100 : 0
    const width = 8 // 一行进度条，固定 10 格，窄窗格也不换行

    const tone = (p: number) => (p >= 90 ? 'red' : p >= 70 ? 'yellow' : 'green')
    const Bar = (p: { pct: number }) => {
      const pct = Math.max(0, Math.min(100, p.pct))
      const fill = Math.round((pct / 100) * width)
      return (
        <Text>
          <Text color={tone(pct)}>{'━'.repeat(fill)}</Text>
          <Text dimColor>{'━'.repeat(width - fill)}</Text>
        </Text>
      )
    }
    const countdown = (iso?: string) => {
      if (!iso) return ''
      const ms = Date.parse(iso) - now
      if (!(ms > 0)) return '即将重置'
      const m = Math.floor(ms / 60000)
      const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60
      return d > 0 ? `${d}d${h}h` : h > 0 ? `${h}h${mm}m` : `${mm}m`
    }
    const when = (iso?: string) => {
      if (timeMode === 0) return countdown(iso)
      if (!iso) return ''
      const t = new Date(Date.parse(iso)), n = new Date(now)
      return t.toDateString() === n.toDateString() ? hm(t) : `周${WEEK[t.getDay()]}${hm(t)}`
    }
    const cycle = (set: () => void) => () => {
      set()
      void update($, stats, x => ({ ...x, tick: x.tick + 1 }))
    }
    const label = (k: string) =>
      k === 'five_hour' ? '5h' : k === 'seven_day' ? '周' : k === 'spend_limit' ? '额度' : k
    const Title = (p: { text: string; color?: string }) => (
      <Box marginTop={1}>
        <Text color={p.color ?? 'blue'}>● </Text>
        <Text bold>{p.text}</Text>
      </Box>
    )
    const Row = (p: { k: string; v: string; color?: string }) => (
      <Box justifyContent="space-between">
        <Text dimColor>{p.k}</Text>
        <Text bold color={p.color}>{p.v}</Text>
      </Box>
    )

    return (
      <Box flexDirection="column" paddingX={1}>
        <Title text="额度使用" />
        {limits.length === 0 && <Text dimColor>暂无额度数据（订阅账号首次响应后出现）</Text>}
        {limits.map(l => (
          <Box>
            <Text dimColor>{label(l.kind).padEnd(3)}</Text>
            <Bar pct={l.percentUsed} />
            <Text bold color={tone(l.percentUsed)}> {String(Math.round(l.percentUsed)).padStart(3)}%</Text>
            <Text> </Text>
            <Button plain dimColor onPress={cycle(() => { timeMode = (timeMode + 1) % 2 })}>
              {when(l.resetsAt)}
            </Button>
          </Box>
        ))}
        {ctx && ctx.percent !== undefined && (
          <Box>
            <Text dimColor>上下文 </Text>
            <Bar pct={ctx.percent} />
            <Text bold color={tone(ctx.percent)}> {String(Math.round(ctx.percent)).padStart(3)}%</Text>
            <Text> </Text>
            <Button plain dimColor onPress={cycle(() => { unitMode = (unitMode + 1) % 3 })}>
              {`${fmtCtx(ctx.tokens ?? 0, unitMode)}/${fmtCtx(ctx.window, unitMode)}`}
            </Button>
          </Box>
        )}
        <Box marginTop={1}>
          {(ctx?.percent ?? 0) >= WARN ? (
            <Text color="red">上下文快满了 </Text>
          ) : (ctx?.percent ?? 0) >= SHOW ? (
            <Text color="yellow">上下文偏高 </Text>
          ) : null}
          <Button variant="primary" onPress={() => void doCompact()}>
            {compacting ? '压缩中…' : '立即压缩'}
          </Button>
        </Box>

        <Title text="会话统计" color="magenta" />
        <Row k="轮次 / 步骤" v={`${s.turns} / ${s.steps}`} />
        <Row k="累计 Token" v={fmtTok(s.tokens)} />
        <Row k="API 参考费用" v={`$${s.usd.toFixed(2)}`} />
        <Row k="缓存命中" v={`${hit.toFixed(1)}%`} color={hit >= 70 ? 'green' : undefined} />
        {limits.map(l => {
          const used = l.percentUsed - (s.base[l.kind] ?? l.percentUsed)
          return (
            <Row
              k={`额度消耗 ${label(l.kind)}`}
              v={`${used >= 0 ? '+' : ''}${used.toFixed(1)}%`}
              color={used >= 5 ? 'yellow' : undefined}
            />
          )
        })}

        <Title text="速度" color="cyan" />
        <Row k="平均速度" v={`${avg.toFixed(1)} tok/s`} />
        <Row k="峰值速度" v={`${peak.toFixed(1)} tok/s`} />
        <Row k="最近速度" v={`${last.toFixed(1)} tok/s`} />
        <Box flexDirection="column" borderStyle="round" paddingX={1} marginTop={1}>
          <Box justifyContent="space-between">
            <Text dimColor>吞吐</Text>
            <Text dimColor>均值{recentAvg.toFixed(1)}</Text>
          </Box>
          <Text color="blue">{spark(recent) || '—'}</Text>
        </Box>

        <Title text="用时" color="yellow" />
        <Row k="模型用时" v={fmtDur(s.modelMs)} />
        <Row k="工具用时" v={fmtDur(s.toolMs)} />
        <Box marginTop={1}>
          <Text dimColor>费用为本地估算，非账单</Text>
        </Box>
      </Box>
    )
  })
}
