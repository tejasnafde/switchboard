#!/usr/bin/env node
/**
 * Repeatable chat scroll and streaming benchmark against the built Electron app.
 *
 * Uses e2e/fixtures/demo-workspace.mjs + SB_DEMO_ADAPTER=1 + an isolated
 * SB_USER_DATA directory (never touches real user data or the running app).
 * Runs in the background (SB_E2E_BACKGROUND=1) without taking keyboard focus.
 *
 * Phases:
 *   1. scrollUp    - steady scroll up across cold rows and history prepends
 *   2. scrollDown  - steady scroll back to the bottom (revisited rows)
 *   3. fastFling   - rapid 600px/frame up-and-down sweep (remount + blank test)
 *   4. streamType  - 12 KB rich markdown reply streaming via real provider:event
 *                    IPC while following bottom and typing in the composer
 *
 * Env:
 *   SB_BENCH_JSON=<path>             write full JSON report
 *   SB_BENCH_SCREENSHOTS=<dir>       save dark & light screenshots (with prefix)
 *   SB_BENCH_SHOT_TAG=before|after   filename prefix for screenshots
 *   SB_BENCH_ASSERT_RENDERS=1        fail if render-count budgets are exceeded
 */
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
if (!existsSync(join(repoRoot, 'out/main/index.js'))) {
  console.error('out/main/index.js missing - run npm run build:fast first')
  process.exit(1)
}

// Keep temp dirs under main checkout's .switchboard/review/perf/ when available
// (never /tmp).
function defaultTempBase() {
  const worktreeMarker = `${join('.switchboard', 'worktrees')}`
  const idx = repoRoot.indexOf(worktreeMarker)
  const mainRoot = idx >= 0 ? repoRoot.slice(0, idx) : repoRoot
  const perfDir = join(mainRoot, '.switchboard', 'review', 'perf')
  mkdirSync(perfDir, { recursive: true })
  return perfDir
}

const tempBase = process.env.SB_BENCH_TMP ? resolve(process.env.SB_BENCH_TMP) : defaultTempBase()
mkdirSync(tempBase, { recursive: true })
const runRoot = mkdtempSync(join(tempBase, 'scroll-bench-'))
const cleanup = () => {
  try {
    rmSync(runRoot, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup
  }
}
process.once('exit', cleanup)
process.once('SIGINT', () => {
  cleanup()
  process.exit(130)
})
process.once('SIGTERM', () => {
  cleanup()
  process.exit(143)
})

const userData = join(runRoot, 'user-data')
const projectPath = join(runRoot, 'acme-console')
const sidePath = join(runRoot, 'notes-cli')
mkdirSync(userData, { recursive: true })
mkdirSync(projectPath, { recursive: true })
mkdirSync(sidePath, { recursive: true })
function seedDemoFiles(projectDir, sideDir) {
  mkdirSync(join(projectDir, 'src', 'api'), { recursive: true })
  mkdirSync(join(projectDir, 'src', 'components'), { recursive: true })
  mkdirSync(join(projectDir, 'tests'), { recursive: true })
  writeFileSync(
    join(projectDir, 'package.json'),
    JSON.stringify({ name: 'acme-console', private: true, scripts: { test: 'node tests/auth.test.mjs' } }, null, 2),
  )
  writeFileSync(
    join(projectDir, 'src', 'api', 'auth.ts'),
    'export async function exchangeCode(code: string) {\n  return fetch("/api/oauth/token", { method: "POST", body: JSON.stringify({ code }) })\n}\n',
  )
  writeFileSync(
    join(projectDir, 'src', 'api', 'state.ts'),
    'export function verifyState(token: string): boolean { return token.length > 0 }\n',
  )
  mkdirSync(join(sideDir, 'src'), { recursive: true })
  writeFileSync(join(sideDir, 'package.json'), JSON.stringify({ name: 'notes-cli', private: true }, null, 2))
}

seedDemoFiles(projectPath, sidePath)
const realProjectPath = realpathSync(projectPath)
const realSidePath = realpathSync(sidePath)
const dbPath = join(userData, 'data', 'switchboard.db')

const BENCH_CONV_ID = 'bench-long-chat'
const BENCH_TITLE = 'Long mixed chat benchmark'
const TOTAL_ROWS = 650

// Valid 1x1 blue PNG data URL (tiny, decodes fast, tests MessageImages layout & mount).
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVQI12NgQAX8DAwAABAAAc8G2L0AAAAASUVORK5CYII='

function bigCodeBlock(index, lines = 72) {
  const body = []
  body.push(`export class PipelineStage${index} {`)
  body.push(`  private readonly cache = new Map<string, { value: number; updatedAt: number }>()`)
  body.push(`  constructor(private readonly name: string, private readonly limit = ${lines * 4}) {}`)
  for (let i = 0; i < lines - 6; i++) {
    body.push(
      `  computeMetric${i}(input: number, scale = ${(1 + (i % 7) * 0.25).toFixed(2)}): number { return Math.round((input * scale + ${i * 13}) % this.limit) }`,
    )
  }
  body.push(`  summary(): string { return \`\${this.name}:\${this.cache.size}\` }`)
  body.push(`}`)
  return `\`\`\`ts title="src/api/stage-${index}.ts"\n${body.join('\n')}\n\`\`\``
}

function bigMarkdownTable(index, rows = 20) {
  const lines = [`| Stage | Module | P50 (ms) | P95 (ms) | Allocs | Delta |`, `| --- | --- | --- | --- | --- | --- |`]
  for (let r = 0; r < rows; r++) {
    const p50 = (4.2 + ((index * 7 + r * 3) % 19) * 0.4).toFixed(1)
    const p95 = (12.8 + ((index * 11 + r * 5) % 29) * 0.7).toFixed(1)
    const allocs = 120 + ((index + r * 17) % 900)
    const delta = `${r % 2 === 0 ? '-' : '+'}${(1 + ((r * 3) % 14)).toFixed(1)}%`
    lines.push(`| step-${r + 1} | \`src/api/auth.ts\` | ${p50} | ${p95} | ${allocs} | ${delta} |`)
  }
  return lines.join('\n')
}

function bigDiffAttachment(index, resolved) {
  const oldLines = []
  const newLines = []
  for (let i = 0; i < 45; i++) {
    oldLines.push(`const line_${i} = computeValue(${i}, ${index})`)
    if (i % 6 === 2) {
      newLines.push(`// Updated calculation for batch ${index} row ${i}`)
      newLines.push(`const line_${i} = computeNormalizedValue(${i}, ${index}, true)`)
    } else if (i % 9 === 4) {
      // deleted line
    } else {
      newLines.push(`const line_${i} = computeValue(${i}, ${index})`)
    }
  }
  return {
    fileDiff: {
      fileEditId: `edit-${index}:src/api/auth.ts`,
      repoRoot: realProjectPath,
      relPath: `src/api/stage-${index % 12}.ts`,
      changeKind: 'modify',
      oldContent: oldLines.join('\n') + '\n',
      newContent: newLines.join('\n') + '\n',
      status: resolved ? 'accepted' : 'pending',
    },
  }
}

function longProse(index) {
  return [
    `### Investigation Pass ${index}`,
    '',
    `Reviewed \`src/api/auth.ts:1-7\` and \`src/api/state.ts:1-6\` alongside the retry logs. When the request burst crosses ~${200 + (index % 80)} req/s, the state map lookup stays O(1), while downstream serialization allocates intermediate strings per frame.`,
    '',
    `- **Token validation**: check \`verifyState\` before calling \`exchangeCode\` so expired callbacks fail locally.`,
    `- **Backoff ceiling**: cap jitter before returning the delay in \`src/api/auth.ts\`.`,
    `- **Memory window**: keep the newest rows hot and avoid re-parsing static markdown blocks on remount.`,
    '',
    `> Note ${index}: Every metric below was captured against the isolated demo workspace with synthetic traffic only.`,
  ].join('\n')
}

function chartBlock(index) {
  const a = 40 + (index % 30)
  const b = 18 + (index % 15)
  return [
    '```chart',
    JSON.stringify({
      type: 'bar',
      title: `Pass ${index} frame budget`,
      labels: ['parse', 'layout', 'paint', 'script'],
      series: [
        { name: 'before', values: [a, a - 8, 12, b + 14] },
        { name: 'after', values: [Math.round(a * 0.35), Math.round((a - 8) * 0.4), 6, Math.round(b * 0.5)] },
      ],
      yTitle: 'ms',
    }),
    '```',
  ].join('\n')
}

function mermaidBlock(index) {
  return [
    '```mermaid',
    'flowchart LR',
    `  A[Input ${index}] --> B[Validate state]`,
    '  B --> C[Exchange token]',
    '  C --> D[Persist session]',
    '```',
  ].join('\n')
}

function seedLongChat(now) {
  const sql = (v) => (v == null ? 'NULL' : `'${String(v).replaceAll("'", "''")}'`)
  const stmts = [
    'BEGIN TRANSACTION;',
    `INSERT OR REPLACE INTO conversations (id, project_path, agent_type, title, created_at, updated_at, runtime_mode, sidebar_role) VALUES (${sql(BENCH_CONV_ID)}, ${sql(realProjectPath)}, 'claude-code', ${sql(BENCH_TITLE)}, ${now - TOTAL_ROWS * 5000}, ${now + 10000}, 'sandbox', 'managed');`,
    // Ensure diff cards are shown so diff rendering is actually measured.
    `INSERT OR REPLACE INTO settings (key, value) VALUES ('chat.showFileDiffs', 'true');`,
  ]

  let seq = 0
  const baseTs = now - TOTAL_ROWS * 5000
  const pushMsg = ({ role, content = '', toolCalls = null, images = null, attachments = null }) => {
    const id = `bench-m-${String(seq).padStart(4, '0')}`
    const ts = baseTs + seq * 5000
    seq++
    stmts.push(
      `INSERT OR REPLACE INTO messages (id, conversation_id, role, content, tool_calls, images, timestamp, attachments_json) VALUES (${sql(id)}, ${sql(BENCH_CONV_ID)}, ${sql(role)}, ${sql(content)}, ${toolCalls ? sql(JSON.stringify(toolCalls)) : 'NULL'}, ${images ? sql(JSON.stringify(images)) : 'NULL'}, ${ts}, ${attachments ? sql(JSON.stringify(attachments)) : 'NULL'});`,
    )
  }

  let turn = 0
  while (seq < TOTAL_ROWS) {
    // User prompt (occasionally with images)
    const withImages = turn % 9 === 0
    pushMsg({
      role: 'user',
      content: `Pass ${turn}: audit \`src/api/auth.ts\` and compare the latency table, code paths, and diffs for batch ${turn}.`,
      images: withImages
        ? [
            { url: TINY_PNG, mimeType: 'image/png', name: `trace-${turn}-a.png` },
            { url: TINY_PNG, mimeType: 'image/png', name: `trace-${turn}-b.png` },
          ]
        : null,
    })
    if (seq >= TOTAL_ROWS) break

    // Reasoning row
    if (turn % 2 === 0 && seq < TOTAL_ROWS - 1) {
      pushMsg({
        role: 'assistant',
        content: `Checking call sites across auth.ts, state.ts, and stage-${turn}.ts before summarizing findings for pass ${turn}.`,
        attachments: { reasoning: { durationMs: 1800 + (turn % 5) * 400 } },
      })
    }

    // Tool call burst (2-3 tool messages grouped into a WorkGroup)
    if (turn % 2 === 0 && seq < TOTAL_ROWS - 2) {
      pushMsg({
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: `tc-${turn}-1`,
            name: 'Read',
            input: JSON.stringify({ file_path: 'src/api/auth.ts' }),
            output: 'export async function exchangeCode(code: string) { ... }',
            status: 'completed',
            durationMs: 42,
          },
          {
            id: `tc-${turn}-2`,
            name: 'Grep',
            input: JSON.stringify({ pattern: 'verifyState', path: 'src/api' }),
            output: 'src/api/state.ts:3:export function verifyState',
            status: 'completed',
            durationMs: 88,
          },
        ],
      })
      pushMsg({
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: `tc-${turn}-3`,
            name: 'Bash',
            input: JSON.stringify({ command: 'npm test -- tests/auth.test.mjs' }),
            output: 'ok 1 - exchanges an OAuth code once\nok 2 - rejects an expired state token',
            status: 'completed',
            durationMs: 310,
          },
        ],
      })
    }
    if (seq >= TOTAL_ROWS) break

    // Heavy mixed assistant reply
    const kind = turn % 6
    let content = longProse(turn)
    if (kind === 0) {
      content += '\n\n' + bigCodeBlock(turn, 85) + '\n\n' + bigMarkdownTable(turn, 18)
    } else if (kind === 1) {
      content += '\n\n' + bigMarkdownTable(turn, 24) + '\n\n' + bigCodeBlock(turn, 55)
    } else if (kind === 2) {
      content += '\n\n' + bigCodeBlock(turn, 110) + '\n\n' + longProse(turn + 1000)
    } else if (kind === 3) {
      content += '\n\n' + chartBlock(turn) + '\n\n' + bigCodeBlock(turn, 50)
    } else if (kind === 4) {
      content += '\n\n' + mermaidBlock(turn) + '\n\n' + bigMarkdownTable(turn, 12)
    } else {
      content += '\n\n' + bigCodeBlock(turn, 65) + '\n\n' + bigCodeBlock(turn + 500, 65)
    }

    pushMsg({ role: 'assistant', content })
    if (seq >= TOTAL_ROWS) break

    // File diff row every 3rd turn (mix of pending expanded and accepted collapsed)
    if (turn % 3 === 0 && seq < TOTAL_ROWS) {
      pushMsg({
        role: 'assistant',
        content: '',
        attachments: bigDiffAttachment(turn, turn % 6 !== 0),
      })
    }
    turn++
  }

  stmts.push('COMMIT;')
  const seedFile = join(runRoot, 'bench-seed.sql')
  writeFileSync(seedFile, stmts.join('\n'))
  execFileSync('sqlite3', [dbPath, `.read ${seedFile}`])
}

// Build a ~22 KB rich streaming payload (prose + 3 big code blocks + 2 big tables).
function buildStreamingReply() {
  return [
    '## Streaming Performance Analysis',
    '',
    'Audited `src/api/auth.ts:1-7` and `src/api/state.ts:1-6` under sustained load. Below are the proposed implementation, full benchmark tables, and follow-up rollout notes.',
    '',
    bigCodeBlock(901, 75),
    '',
    '### Latency Breakdown (Phase A)',
    '',
    bigMarkdownTable(901, 20),
    '',
    '### Guarded Implementation',
    '',
    bigCodeBlock(902, 75),
    '',
    '### Latency Breakdown (Phase B)',
    '',
    bigMarkdownTable(902, 18),
    '',
    '### Worker Fallback',
    '',
    bigCodeBlock(903, 60),
    '',
    longProse(904),
  ].join('\n')
}

async function launchApp() {
  const app = await electron.launch({
    args: ['.'],
    cwd: repoRoot,
    timeout: 30_000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '',
      SB_USER_DATA: userData,
      SB_DEMO_ADAPTER: '1',
      SB_E2E_BACKGROUND: '1',
      SB_E2E_LARGER_THAN_SCREEN: '1',
      SHELL: '/bin/sh',
    },
  })
  const context = app.context()
  // Install a minimal React DevTools hook BEFORE React loads so we can count
  // exact React commits and component renders (both mounts and re-renders, never
  // counting bailed-out fibers) even on unmodified HEAD builds.
  await context.addInitScript(() => {
    if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__) return
    let prevFibers = new WeakSet()
    const stats = {
      commits: 0,
      byComponent: Object.create(null),
      reset() {
        this.commits = 0
        this.byComponent = Object.create(null)
      },
    }
    window.__sbBenchReact = stats
    function fiberName(fiber) {
      const t = fiber.type
      if (!t || typeof t === 'string') return null
      if (typeof t === 'function') return t.displayName || t.name || null
      if (typeof t === 'object') {
        const inner = t.type || t.render
        return t.displayName || inner?.displayName || inner?.name || null
      }
      return null
    }
    function walk(rootFiber) {
      const nextFibers = new WeakSet()
      const stack = [rootFiber]
      while (stack.length > 0) {
        const f = stack.pop()
        if (!f) continue
        nextFibers.add(f)
        // In React Fiber double-buffering, a bailed-out fiber keeps the exact
        // same object reference across commits; a mounted or re-rendered fiber
        // is a fresh/swapped object not in prevFibers.
        if (!prevFibers.has(f)) {
          // Skip MemoComponent outer shell so memoized components are counted
          // once (on their inner FunctionComponent / SimpleMemoComponent render).
          const isMemoWrapper = f.tag === 14
          if (!isMemoWrapper) {
            const name = fiberName(f)
            if (name) stats.byComponent[name] = (stats.byComponent[name] || 0) + 1
          }
        }
        if (f.sibling) stack.push(f.sibling)
        if (f.child) stack.push(f.child)
      }
      prevFibers = nextFibers
    }
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      renderers: new Map(),
      inject(renderer) {
        const id = this.renderers.size + 1
        this.renderers.set(id, renderer)
        return id
      },
      onCommitFiberRoot(_id, root) {
        stats.commits++
        if (root && root.current) walk(root.current)
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      setStrictMode() {},
    }
  })

  const win = await app.firstWindow({ timeout: 25_000 })
  win.on('pageerror', (e) =>
    console.error('[bench pageerror]', e.message, e.stack?.split('\n').slice(0, 4).join(' | ')),
  )
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 25_000 })
  await win.evaluate(() =>
    Promise.all([
      window.api.settings.set('tour.autoplay', 'false'),
      window.api.settings.set('analytics.enabled', 'false'),
      window.api.settings.set('analytics.noticeSeen', 'true'),
    ]),
  )
  const skip = win.getByRole('button', { name: 'Skip tour' })
  if (await skip.isVisible().catch(() => false)) await skip.click()
  return { app, win }
}

function summarizeFrames(deltas) {
  if (deltas.length === 0) {
    return { frames: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, over17: 0, over33: 0, over50: 0 }
  }
  const sorted = [...deltas].sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
  const sum = deltas.reduce((acc, v) => acc + v, 0)
  return {
    frames: deltas.length,
    avgMs: Number((sum / deltas.length).toFixed(2)),
    p50Ms: Number(at(50).toFixed(2)),
    p95Ms: Number(at(95).toFixed(2)),
    p99Ms: Number(at(99).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    over17: deltas.filter((d) => d > 17.5).length,
    over33: deltas.filter((d) => d > 33.5).length,
    over50: deltas.filter((d) => d > 50).length,
  }
}

async function getCdpMetrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics')
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]))
  return {
    layoutCount: map.LayoutCount ?? 0,
    layoutMs: (map.LayoutDuration ?? 0) * 1000,
    recalcStyleCount: map.RecalcStyleCount ?? 0,
    recalcStyleMs: (map.RecalcStyleDuration ?? 0) * 1000,
    scriptMs: (map.ScriptDuration ?? 0) * 1000,
    taskMs: (map.TaskDuration ?? 0) * 1000,
    nodes: map.Nodes ?? 0,
    jsHeapMB: (map.JSHeapUsedSize ?? 0) / (1024 * 1024),
  }
}

function diffCdp(before, after) {
  return {
    layoutCount: Math.round(after.layoutCount - before.layoutCount),
    layoutMs: Number((after.layoutMs - before.layoutMs).toFixed(1)),
    recalcStyleCount: Math.round(after.recalcStyleCount - before.recalcStyleCount),
    recalcStyleMs: Number((after.recalcStyleMs - before.recalcStyleMs).toFixed(1)),
    scriptMs: Number((after.scriptMs - before.scriptMs).toFixed(1)),
    taskMs: Number((after.taskMs - before.taskMs).toFixed(1)),
    nodesEnd: Math.round(after.nodes),
    jsHeapMB: Number(after.jsHeapMB.toFixed(1)),
  }
}

async function startPhaseMonitors(win) {
  await win.evaluate(() => {
    window.__sbEnableRenderCounts?.(true)
    window.__sbResetRenderCounts?.()
    window.__sbBenchReact?.reset()
    const state = {
      active: true,
      deltas: [],
      lastTs: 0,
      longTasks: [],
      loafs: [],
      blankFrames: 0,
      maxDomNodes: 0,
      maxListNodes: 0,
      maxTurnsMounted: 0,
      sampleCount: 0,
    }
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.longTasks.push(entry.duration)
      }
    })
    try {
      obs.observe({ type: 'longtask', buffered: false })
    } catch {
      // ignore
    }
    const loafObs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.loafs.push({
          duration: Math.round(entry.duration),
          blocking: Math.round(entry.blockingDuration ?? 0),
        })
      }
    })
    try {
      loafObs.observe({ type: 'long-animation-frame', buffered: false })
    } catch {
      // ignore
    }
    state.obs = obs
    state.loafObs = loafObs
    const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
    const tick = (ts) => {
      if (!state.active) return
      if (state.lastTs > 0) state.deltas.push(ts - state.lastTs)
      state.lastTs = ts
      state.sampleCount++
      if (list && state.sampleCount % 4 === 0) {
        const listRect = list.getBoundingClientRect()
        const turns = list.querySelectorAll('[data-virtual-turn]')
        if (turns.length > state.maxTurnsMounted) state.maxTurnsMounted = turns.length
        let hasVisible = false
        for (const t of turns) {
          const r = t.getBoundingClientRect()
          if (r.bottom > listRect.top + 4 && r.top < listRect.bottom - 4 && r.height > 4) {
            hasVisible = true
            break
          }
        }
        if (!hasVisible) state.blankFrames++
        const listNodes = list.getElementsByTagName('*').length
        if (listNodes > state.maxListNodes) state.maxListNodes = listNodes
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    window.__sbBenchPhase = state
  })
}

async function stopPhaseMonitors(win) {
  return await win.evaluate(() => {
    const state = window.__sbBenchPhase
    state.active = false
    state.obs?.disconnect()
    state.loafObs?.disconnect()
    const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
    const domNodesEnd = document.getElementsByTagName('*').length
    const listNodesEnd = list ? list.getElementsByTagName('*').length : 0
    const turnsEnd = list ? list.querySelectorAll('[data-virtual-turn]').length : 0
    const hook = window.__sbBenchReact
    const trackedComponents = [
      'ChatPanel',
      'MessageList',
      'MeasuredTurn',
      'TurnRow',
      'MessageBubble',
      'MessageMarkdown',
      'MarkdownWithCopyControls',
      'AtomicMarkdownRoot',
      'WorkGroup',
      'FileDiffCard',
      'FullFileDiffCard',
      'ForwardMenu',
      'ChatInput',
    ]
    const hookRenders = {}
    if (hook) {
      for (const name of trackedComponents) {
        if (hook.byComponent[name]) hookRenders[name] = hook.byComponent[name]
      }
    }
    const builtInRenders = window.__sbRenderCounts ? window.__sbRenderCounts() : null
    return {
      deltas: state.deltas,
      longTasks: state.longTasks,
      loafs: state.loafs,
      blankFrames: state.blankFrames,
      domNodesEnd,
      listNodesEnd,
      maxListNodes: Math.max(state.maxListNodes, listNodesEnd),
      turnsEnd,
      maxTurnsMounted: Math.max(state.maxTurnsMounted, turnsEnd),
      reactCommits: hook ? hook.commits : 0,
      hookRenders,
      builtInRenders,
    }
  })
}

function summarizeCpuProfile(profile) {
  if (!profile?.nodes || !profile?.samples || !profile?.timeDeltas) return []
  const byId = new Map(profile.nodes.map((n) => [n.id, n]))
  const selfUs = new Map()
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i]
    const dt = profile.timeDeltas[i] ?? 0
    selfUs.set(id, (selfUs.get(id) ?? 0) + dt)
  }
  const byFn = new Map()
  for (const [id, us] of selfUs) {
    const node = byId.get(id)
    const cf = node?.callFrame
    if (!cf) continue
    const name = cf.functionName || '(anonymous)'
    if (name === '(idle)' || name === '(program)') continue
    const url = cf.url ? cf.url.split('/').pop() : ''
    const key = url ? `${name} (${url}:${cf.lineNumber})` : name
    byFn.set(key, (byFn.get(key) ?? 0) + us)
  }
  return [...byFn.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([fn, us]) => ({ fn, selfMs: Number((us / 1000).toFixed(1)) }))
}

async function runPhase(win, cdp, name, actionFn, { cpuProfile = false } = {}) {
  const cdpBefore = await getCdpMetrics(cdp)
  if (cpuProfile) await cdp.send('Profiler.start')
  await startPhaseMonitors(win)
  const t0 = Date.now()
  const extra = (await actionFn()) ?? {}
  const wallMs = Date.now() - t0
  const mon = await stopPhaseMonitors(win)
  let topCpu = undefined
  if (cpuProfile) {
    const { profile } = await cdp.send('Profiler.stop')
    topCpu = summarizeCpuProfile(profile)
  }
  const cdpAfter = await getCdpMetrics(cdp)
  const longTaskTotalMs = Number(mon.longTasks.reduce((a, b) => a + b, 0).toFixed(1))
  const longTaskMaxMs = mon.longTasks.length ? Number(Math.max(...mon.longTasks).toFixed(1)) : 0
  return {
    name,
    wallMs,
    frames: summarizeFrames(mon.deltas),
    longTasks: { count: mon.longTasks.length, totalMs: longTaskTotalMs, maxMs: longTaskMaxMs },
    loafs: {
      count: mon.loafs.length,
      totalMs: mon.loafs.reduce((a, b) => a + b.duration, 0),
      maxMs: mon.loafs.length ? Math.max(...mon.loafs.map((l) => l.duration)) : 0,
    },
    cdp: diffCdp(cdpBefore, cdpAfter),
    dom: {
      domNodesEnd: mon.domNodesEnd,
      listNodesEnd: mon.listNodesEnd,
      maxListNodes: mon.maxListNodes,
      turnsEnd: mon.turnsEnd,
      maxTurnsMounted: mon.maxTurnsMounted,
      blankFrames: mon.blankFrames,
    },
    react: {
      commits: mon.reactCommits,
      hookRenders: mon.hookRenders,
      builtInRenders: mon.builtInRenders,
    },
    ...(topCpu ? { topCpu } : {}),
    ...extra,
  }
}

async function setTheme(win, themeName) {
  await win.evaluate((theme) => window.api.settings.set('ui.theme', theme), themeName)
  await win.evaluate((theme) => {
    document.documentElement.classList.remove('theme-dark', 'theme-light', 'theme-translucent')
    document.documentElement.classList.add(`theme-${theme}`)
  }, themeName)
  await win.waitForTimeout(250)
}

// 1. Bootstrap empty DB schema once, close, seed fixture + 650-row long chat.
let { app, win } = await launchApp()
await app.close()

const now = Date.now()
seedDatabase(dbPath, realProjectPath, realSidePath, { now, showFileDiffs: true })
seedLongChat(now)

// 2. Launch with seeded data.
;({ app, win } = await launchApp())
const cdp = await win.context().newCDPSession(win)
await cdp.send('Performance.enable')
await cdp.send('Profiler.enable')

const report = {
  timestamp: new Date().toISOString(),
  totalSeededRows: TOTAL_ROWS,
  phases: {},
}

try {
  // Set fixed window size 1280x720 for repeatable layout & screenshots.
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Switchboard')
    if (main) main.setContentSize(1280, 720)
  })
  await win.waitForTimeout(200)

  // Open the long chat
  await win.getByTestId('app-sidebar').getByText(BENCH_TITLE, { exact: true }).first().click()
  const lastRowId = `bench-m-${String(TOTAL_ROWS - 1).padStart(4, '0')}`
  await win.locator(`[data-message-id="${lastRowId}"]`).first().waitFor({ timeout: 20_000 })
  await win.waitForTimeout(1000)

  // Optional screenshots (Dark & Light) showing both diff card (bottom) and rich markdown+code+table turn
  if (process.env.SB_BENCH_SCREENSHOTS) {
    const shotsDir = resolve(process.env.SB_BENCH_SCREENSHOTS)
    mkdirSync(shotsDir, { recursive: true })
    const tag = process.env.SB_BENCH_SHOT_TAG || 'run'
    await setTheme(win, 'dark')
    await win.screenshot({ path: join(shotsDir, `${tag}-dark.png`) })
    await setTheme(win, 'light')
    await win.screenshot({ path: join(shotsDir, `${tag}-light.png`) })
    // Scroll up 1400px to frame a rich markdown + code block + table turn
    await win.evaluate(async () => {
      const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
      list.scrollTop = Math.max(0, list.scrollTop - 1400)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    await win.waitForTimeout(250)
    await setTheme(win, 'dark')
    await win.screenshot({ path: join(shotsDir, `${tag}-rich-dark.png`) })
    await setTheme(win, 'light')
    await win.screenshot({ path: join(shotsDir, `${tag}-rich-light.png`) })
    await setTheme(win, 'dark')
    // Return to bottom before benchmark phases
    await win.evaluate(async () => {
      const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
      list.scrollTop = list.scrollHeight - list.clientHeight
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    await win.waitForTimeout(300)
  }

  const wantProfile = process.env.SB_BENCH_PROFILE === '1'

  // Phase 1: Scroll Up steadily (340px per frame, up to 280 frames -> crosses at least 1 history prepend)
  report.phases.scrollUp = await runPhase(
    win,
    cdp,
    'scrollUp',
    async () => {
      return await win.evaluate(async () => {
        const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
        const frame = () => new Promise((r) => requestAnimationFrame(() => r()))
        const startTop = list.scrollTop
        const startHeight = list.scrollHeight
        let steps = 0
        let prependsObserved = 0
        let prevMaxIdx = 0
        let afterPrependSteps = 0
        for (let i = 0; i < 280; i++) {
          list.scrollTop = Math.max(0, list.scrollTop - 340)
          steps++
          await frame()
          const rows = list.querySelectorAll('[data-virtual-turn]')
          const maxIdx = rows.length ? Number(rows[rows.length - 1].getAttribute('data-index') ?? 0) : 0
          if (prevMaxIdx > 0 && maxIdx > prevMaxIdx + 40) prependsObserved++
          prevMaxIdx = maxIdx
          if (prependsObserved >= 1) {
            afterPrependSteps++
            if (afterPrependSteps >= 35) break
          }
          if (list.scrollTop <= 0 && i > 20) break
        }
        // Let any in-flight measurement settle for 10 frames
        for (let i = 0; i < 10; i++) await frame()
        return {
          steps,
          startTop,
          endTop: Math.round(list.scrollTop),
          startHeight,
          endHeight: list.scrollHeight,
          prependsObserved,
        }
      })
    },
    { cpuProfile: wantProfile },
  )

  // Phase 2: Scroll Down steadily back to the bottom (revisited rows!)
  report.phases.scrollDown = await runPhase(
    win,
    cdp,
    'scrollDown',
    async () => {
      return await win.evaluate(async () => {
        const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
        const frame = () => new Promise((r) => requestAnimationFrame(() => r()))
        let steps = 0
        for (let i = 0; i < 240; i++) {
          const maxScroll = list.scrollHeight - list.clientHeight
          if (list.scrollTop >= maxScroll - 2) break
          list.scrollTop = Math.min(maxScroll, list.scrollTop + 260)
          steps++
          await frame()
        }
        for (let i = 0; i < 10; i++) await frame()
        return { steps, endTop: Math.round(list.scrollTop), scrollHeight: list.scrollHeight }
      })
    },
    { cpuProfile: wantProfile },
  )

  // Phase 3: Fast fling up & down (large 700px jumps every frame to stress remounting)
  report.phases.fastFling = await runPhase(
    win,
    cdp,
    'fastFling',
    async () => {
      return await win.evaluate(async () => {
        const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
        const frame = () => new Promise((r) => requestAnimationFrame(() => r()))
        for (let pass = 0; pass < 2; pass++) {
          for (let i = 0; i < 35; i++) {
            list.scrollTop = Math.max(0, list.scrollTop - 700)
            await frame()
          }
          for (let i = 0; i < 35; i++) {
            const maxScroll = list.scrollHeight - list.clientHeight
            list.scrollTop = Math.min(maxScroll, list.scrollTop + 700)
            await frame()
          }
        }
        list.scrollTop = list.scrollHeight - list.clientHeight
        for (let i = 0; i < 8; i++) await frame()
        return { endTop: Math.round(list.scrollTop) }
      })
    },
    { cpuProfile: wantProfile },
  )

  // Phase 4: Heavy Streaming + Concurrent Typing in composer
  // Ensure pinned to bottom first.
  await win.evaluate(async () => {
    const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
    list.scrollTop = list.scrollHeight - list.clientHeight
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  const streamText = buildStreamingReply()
  // Split into ~160 realistic token chunks (~75 chars each)
  const chunkSize = Math.max(40, Math.ceil(streamText.length / 160))
  const chunks = []
  for (let i = 0; i < streamText.length; i += chunkSize) {
    chunks.push(streamText.slice(i, i + chunkSize))
  }
  const streamMsgId = `bench-stream-${Date.now()}`

  // Focus composer before phase 4 so typing tests live input responsiveness
  const editor = win.locator('[data-chat-panel] [contenteditable="true"]').first()
  await editor.click()

  report.phases.streamAndType = await runPhase(
    win,
    cdp,
    'streamAndType',
    async () => {
      const keyLatencies = []
      // Drive real provider:event IPC from main process at ~14ms per chunk
      const sendEvent = (event) =>
        app.evaluate(({ BrowserWindow }, payload) => {
          const main = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Switchboard')
          main?.webContents.send('provider:event', payload)
        }, event)

      await sendEvent({ type: 'status', threadId: BENCH_CONV_ID, status: 'running' })
      const sampleText = 'Checking scroll and typing smoothness.'
      let typedIdx = 0

      for (let i = 0; i < chunks.length; i++) {
        await sendEvent({
          type: 'content',
          threadId: BENCH_CONV_ID,
          messageId: streamMsgId,
          streamKind: 'assistant',
          text: chunks[i],
          append: i > 0,
        })
        // Every 5th chunk, type a character and measure keystroke round-trip
        if (i > 10 && i % 5 === 0 && typedIdx < sampleText.length) {
          const ch = sampleText[typedIdx++]
          const kt0 = performance.now()
          await win.keyboard.type(ch)
          keyLatencies.push(performance.now() - kt0)
        } else {
          await win.waitForTimeout(14)
        }
      }
      await sendEvent({ type: 'turn.completed', threadId: BENCH_CONV_ID, durationMs: 3200, numTurns: 1 })
      await sendEvent({ type: 'status', threadId: BENCH_CONV_ID, status: 'idle' })
      await win.waitForTimeout(250)

      const sortedKeys = [...keyLatencies].sort((a, b) => a - b)
      const keyP95 = sortedKeys.length ? sortedKeys[Math.floor(sortedKeys.length * 0.95)] : 0
      const keyMax = sortedKeys.length ? sortedKeys[sortedKeys.length - 1] : 0
      const pinnedAtBottom = await win.evaluate(() => {
        const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
        return list ? list.scrollHeight - list.scrollTop - list.clientHeight <= 80 : false
      })
      return {
        streamBytes: streamText.length,
        chunks: chunks.length,
        typedChars: typedIdx,
        keyP95Ms: Number(keyP95.toFixed(1)),
        keyMaxMs: Number(keyMax.toFixed(1)),
        pinnedAtBottom,
      }
    },
    { cpuProfile: wantProfile },
  )

  // Phase 5: Idle Typing in a long chat (no streaming) - tests typing jitter & unnecessary list re-renders!
  report.phases.idleTyping = await runPhase(win, cdp, 'idleTyping', async () => {
    const keyLatencies = []
    const text = 'Typing a follow-up question while a 650-message chat is open.'
    for (const ch of text) {
      const kt0 = performance.now()
      await win.keyboard.type(ch)
      keyLatencies.push(performance.now() - kt0)
    }
    await win.waitForTimeout(150)
    const sorted = [...keyLatencies].sort((a, b) => a - b)
    return {
      typedChars: text.length,
      keyP50Ms: Number(sorted[Math.floor(sorted.length * 0.5)].toFixed(1)),
      keyP95Ms: Number(sorted[Math.floor(sorted.length * 0.95)].toFixed(1)),
      keyMaxMs: Number(sorted[sorted.length - 1].toFixed(1)),
    }
  })

  // Optional render-count regression gate (extra idea b)
  if (process.env.SB_BENCH_ASSERT_RENDERS === '1') {
    const failures = []
    const idleRenders = report.phases.idleTyping.react.builtInRenders ?? report.phases.idleTyping.react.hookRenders
    const streamRenders =
      report.phases.streamAndType.react.builtInRenders ?? report.phases.streamAndType.react.hookRenders
    const scrollDownRenders =
      report.phases.scrollDown.react.builtInRenders ?? report.phases.scrollDown.react.hookRenders

    // Typing in an idle chat must NEVER re-render MessageList or MessageBubble rows.
    if ((idleRenders.MessageList ?? 0) > 1) {
      failures.push(`idleTyping re-rendered MessageList ${idleRenders.MessageList} times (max 1)`)
    }
    if ((idleRenders.MessageBubble ?? 0) > 0) {
      failures.push(`idleTyping re-rendered MessageBubble ${idleRenders.MessageBubble} times (max 0)`)
    }
    // Streaming 160 chunks into 1 message must NOT re-render sibling MessageBubble rows!
    // Expect <= 1.2 * MessageList commits (only the 1 streaming bubble should render per commit).
    const streamListRenders = Math.max(1, streamRenders.MessageList ?? report.phases.streamAndType.react.commits)
    const streamBubbles = streamRenders.MessageBubble ?? 0
    if (streamBubbles > streamListRenders * 2 + 10) {
      failures.push(
        `streamAndType rendered MessageBubble ${streamBubbles} times for ${streamListRenders} MessageList renders (expected <= ${streamListRenders * 2 + 10})`,
      )
    }
    // Scrolling down should not re-render already-mounted unchanged bubbles on every scroll frame.
    const scrollDownBubbles = scrollDownRenders.MessageBubble ?? 0
    if (scrollDownBubbles > 450) {
      failures.push(`scrollDown rendered MessageBubble ${scrollDownBubbles} times (max 450)`)
    }
    report.renderGate = { passed: failures.length === 0, failures }
    if (failures.length > 0) {
      console.error('RENDER COUNT GATE FAILED:')
      for (const f of failures) console.error('  -', f)
    }
  }
} finally {
  await app.close().catch(() => {})
}

if (process.env.SB_BENCH_JSON) {
  const outPath = resolve(process.env.SB_BENCH_JSON)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(report, null, 2))
}

console.log(JSON.stringify(report, null, 2))
if (report.renderGate && !report.renderGate.passed) {
  process.exit(1)
}
