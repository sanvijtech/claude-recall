import type { EngineInterface, Register } from 'claude-code'

import {
  type Memory,
  type Observation,
  MEMORY_TYPES,
  SUMMARIZER_RULES,
  SUMMARY_SCHEMA,
  clip,
  cleanMemories,
  fullEntry,
  indexBlock,
  indexLine,
  isWorthSummarizing,
  observe,
  parseJsonl,
  parseReply,
  projectKey,
  search,
  stripPrivate,
  toJsonl,
  turnRecord,
} from './memory'

type Engine = EngineInterface

// Tuning. The index is what every new conversation pays for, so it stays small.
const INDEX_SIZE = 25 // titles injected at the start of a conversation
const MIN_CALLS = 4 // a turn with fewer tool calls and no edit/error is not summarized
const MAX_MEMORIES = 1000 // per project; oldest dropped first
const SUMMARY_MODEL = 'haiku'
const BLOCK = 'recall'

type Turn = { id: string; prompt: string; obs: Observation[] }

// Module variables start over on a reload: losing a turn in flight is fine.
let turn: Turn | undefined
let rootCache: { cwd: string; root: string } | undefined

async function projectRoot($: Engine): Promise<string> {
  const cwd = await $.session.cwd()
  if (rootCache?.cwd === cwd) return rootCache.root
  let root = cwd
  try {
    const copy = await $.vcs.detect({ path: cwd })
    // mainRoot: worktrees of one repository share their memory.
    if (copy) root = copy.mainRoot ?? copy.root
  } catch {
    // No VCS answer: the working directory is the project.
  }
  rootCache = { cwd, root }
  return root
}

async function memoryFile($: Engine): Promise<string> {
  const configDir =
    (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${(await $.env.get('HOME')) ?? ''}/.claude`
  return `${configDir}/recall/projects/${projectKey(await projectRoot($))}/memories.jsonl`
}

async function load($: Engine): Promise<{ path: string; list: Memory[]; version: number }> {
  const path = await memoryFile($)
  try {
    const { version } = await $.fs.stat(path)
    return { path, list: parseJsonl(await $.fs.read(path)), version: version ?? 0 }
  } catch {
    return { path, list: [], version: 0 }
  }
}

/** Rewrites the file from `change(list)`, retrying when another session wrote meanwhile. */
async function modify($: Engine, change: (list: Memory[]) => Memory[]): Promise<Memory[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { path, list, version } = await load($)
    const next = change(list).slice(-MAX_MEMORIES)
    const { isSet } = await $.fs.write(path, toJsonl(next), { ifVersion: version })
    if (isSet) return next
  }
  throw new Error('recall: the memory file kept changing; gave up')
}

type Stats = { calls: number; saved: number; input: number; output: number; cacheRead: number }

async function addStats($: Engine, add: Partial<Stats>): Promise<void> {
  const now = ((await $.store.get('stats')) as Stats | undefined) ?? {
    calls: 0,
    saved: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
  }
  for (const k of Object.keys(add) as (keyof Stats)[]) now[k] += add[k] ?? 0
  await $.store.set('stats', now)
}

async function summarize($: Engine, done: Turn, answer: string): Promise<void> {
  const { list } = await load($)
  const savedTitles = list.slice(-15).map(m => m.title)
  const record = await $.session.redact(
    clip(stripPrivate(turnRecord(done.prompt, done.obs, stripPrivate(answer), savedTitles)), 20000),
  )
  const reply = await $.model.complete({
    model: SUMMARY_MODEL,
    system: [{ text: SUMMARIZER_RULES, cache: true }],
    prompt: record,
    schema: SUMMARY_SCHEMA,
    maxTokens: 900,
    effort: 'low',
    timeoutMs: 60000,
  })
  const u = reply.usage
  await addStats($, {
    calls: 1,
    input: (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0),
    cacheRead: u?.cache_read_input_tokens ?? 0,
    output: u?.output_tokens ?? 0,
  })
  if (!reply.isAnswered) return
  const fresh = cleanMemories(parseReply(reply.text), Date.now(), 'auto')
  if (fresh.length === 0) return
  await modify($, l => [...l, ...fresh])
  await addStats($, { saved: fresh.length })
  void $.ui.status(`recall: saved ${fresh.length} note${fresh.length > 1 ? 's' : ''}`)
}

/** A tool answer the model reads as plain text. */
function reply(text: string) {
  return { result: text, content: [{ type: 'text' as const, text }] }
}

async function isPaused($: Engine): Promise<boolean> {
  return (await $.store.get('paused')) === true
}

const HELP = [
  '/recall              this project’s notes: count, file, recent titles',
  '/recall search <q>   find notes by keyword',
  '/recall show <id…>   print notes in full',
  '/recall forget <id…> delete notes',
  '/recall stats        summarizer calls and tokens (all projects)',
  '/recall pause | resume   stop or restart automatic note-taking',
].join('\n')

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'recall',
      description: 'Project memory: list, search, show, forget, stats, pause, resume',
    })
    await $.tool.register({
      name: 'search',
      title: 'Recall search',
      description:
        'Search notes saved from earlier sessions in this project (decisions, bug root causes, gotchas, where things live). Returns one line per match: id, date, type, title, files. Use before re-exploring code that may already have been studied.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords: names, files, topics' },
          limit: { type: 'number', description: 'At most this many (default 10)' },
        },
        required: ['query'],
      },
      isDeferred: false,
      isReadOnly: true,
      isConcurrencySafe: true,
    })
    await $.tool.register({
      name: 'get',
      title: 'Recall get',
      description: 'Fetch saved project notes in full by id (ids come from the session-start index or recall search).',
      inputSchema: {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'string' } } },
        required: ['ids'],
      },
      isDeferred: false,
      isReadOnly: true,
      isConcurrencySafe: true,
    })
    await $.tool.register({
      name: 'save',
      title: 'Recall save',
      description:
        'Save one durable fact about this project for future sessions: a decision and its reason, a root cause, a gotcha, where something lives. Not for transient status. Use when the user asks to remember something, or when you learn something costly to rediscover.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: [...MEMORY_TYPES] },
          title: { type: 'string', description: 'At most 12 words' },
          summary: { type: 'string', description: 'At most 60 words, concrete' },
          files: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'summary'],
      },
      isDeferred: false,
    })
    return next(e)
  })

  // The index rides the first message of each conversation (and again after a compaction).
  on('prompt.context', async ($, e, next) => {
    const base = await next(e)
    try {
      const { list } = await load($)
      if (list.length === 0) return base
      return {
        ...base,
        blocks: [
          ...base.blocks.filter(b => b.name !== BLOCK),
          { name: BLOCK, text: indexBlock(list, INDEX_SIZE, list.length) },
        ],
      }
    } catch {
      return base
    }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) turn = { id: e.turnId, prompt: e.text, obs: [] }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    try {
      const current = turn
      if (current && current.obs.length < 200) {
        const input = e as unknown as Record<string, unknown>
        const what = observe(String(e.tool), input, await projectRoot($))
        if (what !== undefined) {
          const isError = ran.deny !== undefined || ran.isError === true
          const tail = isError && ran.text ? ` → ${clip(String(ran.text).slice(-240), 240)}` : ''
          current.obs.push({ tool: String(e.tool), what: what + tail, isError })
        }
      }
    } catch {
      // Recording is best effort; the call's result stands either way.
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    const done = turn
    turn = undefined
    if (!done || done.id !== e.turnId || e.reason !== 'answer') return result
    if (!isWorthSummarizing(done.obs, MIN_CALLS)) return result
    if (await isPaused($)) return result
    // Off the turn's dispatch: the summary runs in the background on the small model.
    const work = new Promise<void>(resolve => {
      $.clock.after(50, () => {
        summarize($, done, e.answer)
          .catch(() => void $.ui.status('recall: summary failed'))
          .finally(resolve)
      })
    })
    // A headless run (claude -p) waits for it before exiting (30 s at most).
    $.session.waitUntil(work)
    return result
  })

  on('tool.run', { tool: 'mcp__recall__search' }, async ($, e) => {
    const input = e as unknown as { query?: string; limit?: number }
    const { list } = await load($)
    const hits = search(list, String(input.query ?? ''), Math.min(Number(input.limit) || 10, 30))
    const text = hits.length
      ? hits.map(indexLine).join('\n')
      : list.length
        ? 'No saved notes match.'
        : 'No notes saved for this project yet.'
    return reply(text)
  })

  on('tool.run', { tool: 'mcp__recall__get' }, async ($, e) => {
    const ids = (e as unknown as { ids?: unknown }).ids
    const want = new Set(Array.isArray(ids) ? ids.map(String) : [])
    const { list } = await load($)
    const found = list.filter(m => want.has(m.id))
    const missing = [...want].filter(id => !found.some(m => m.id === id))
    const text = [
      ...found.map(fullEntry),
      ...(missing.length ? [`Not found: ${missing.join(', ')}`] : []),
    ].join('\n\n')
    return reply(text)
  })

  on('tool.run', { tool: 'mcp__recall__save' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const masked: Record<string, unknown> = { ...input }
    for (const k of ['title', 'summary'] as const) {
      if (typeof input[k] === 'string') masked[k] = await $.session.redact(input[k] as string)
    }
    const [m] = cleanMemories({ memories: [masked] }, Date.now(), 'manual')
    if (!m) return { deny: 'A note needs a title and a summary.' }
    await modify($, l => [...l, m])
    return reply(`Saved ${m.id}: ${m.title}`)
  })

  on('command.run', { command: 'recall' }, async ($, e) => {
    const [sub = '', ...rest] = e.args.trim().split(/\s+/).filter(Boolean)
    const arg = rest.join(' ')
    switch (sub) {
      case '': {
        const { path, list } = await load($)
        const paused = (await isPaused($)) ? ' (automatic note-taking paused)' : ''
        if (list.length === 0) return { text: `No notes yet for this project${paused}.\n${path}\n\n${HELP}` }
        const recent = [...list].reverse().slice(0, 15).map(indexLine)
        return { text: `${list.length} notes${paused}\n${path}\n\n${recent.join('\n')}\n\n${HELP}` }
      }
      case 'search': {
        const { list } = await load($)
        const hits = search(list, arg, 20)
        return { text: hits.length ? hits.map(indexLine).join('\n') : 'No notes match.' }
      }
      case 'show': {
        const want = new Set(rest)
        const { list } = await load($)
        const found = list.filter(m => want.has(m.id))
        return { text: found.length ? found.map(fullEntry).join('\n\n') : 'No such note.' }
      }
      case 'forget': {
        const want = new Set(rest)
        if (want.size === 0) return { text: 'Usage: /recall forget <id> [id…]' }
        let removed = 0
        await modify($, l => {
          const kept = l.filter(m => !want.has(m.id))
          removed = l.length - kept.length
          return kept
        })
        return { text: `Forgot ${removed} note${removed === 1 ? '' : 's'}.` }
      }
      case 'stats': {
        const s = ((await $.store.get('stats')) as Stats | undefined) ?? undefined
        if (!s) return { text: 'No summaries made yet.' }
        return {
          text: [
            `Summarizer (${SUMMARY_MODEL}) calls: ${s.calls}, notes saved: ${s.saved}`,
            `Tokens: ${s.input} in, ${s.cacheRead} from cache, ${s.output} out (all projects; counts from the API, cost not computed)`,
          ].join('\n'),
        }
      }
      case 'pause':
        await $.store.set('paused', true)
        return { text: 'Automatic note-taking paused (the index and tools still work).' }
      case 'resume':
        await $.store.delete('paused')
        return { text: 'Automatic note-taking resumed.' }
      default:
        return { text: HELP }
    }
  })
}

