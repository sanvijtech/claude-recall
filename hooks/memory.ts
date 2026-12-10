// Pure helpers for the recall mod: no `$`, so the tests can call them directly.

export type MemoryType =
  | 'decision'
  | 'bugfix'
  | 'gotcha'
  | 'feature'
  | 'discovery'
  | 'change'
  | 'note'

export const MEMORY_TYPES: readonly MemoryType[] = [
  'decision',
  'bugfix',
  'gotcha',
  'feature',
  'discovery',
  'change',
  'note',
]

export type Memory = {
  id: string
  at: number
  type: MemoryType
  title: string
  summary: string
  files: string[]
  tags: string[]
  source: 'auto' | 'manual'
}

export type Observation = { tool: string; what: string; isError?: boolean }

/** Folder-safe key for a project root, the way Claude Code names project dirs. */
export function projectKey(root: string): string {
  return root.replace(/[^A-Za-z0-9]/g, '-')
}

export function relativize(path: string, root: string): string {
  if (!path) return path
  const base = root.endsWith('/') ? root : root + '/'
  return path.startsWith(base) ? path.slice(base.length) : path
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…'
}

/** Drops anything the person wrapped in <private>…</private>. */
export function stripPrivate(text: string): string {
  return text.replace(/<private>[\s\S]*?<\/private>/gi, '[private]')
}

/** One short line for a tool call, or undefined for calls not worth recording. */
export function observe(
  tool: string,
  input: Record<string, unknown>,
  root: string,
): string | undefined {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '')
  const file = relativize(s('file_path') || s('notebook_path') || s('path'), root)
  switch (tool) {
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return file || undefined
    case 'Bash':
      return clip(s('command'), 160) || undefined
    case 'Grep':
      return clip(`"${s('pattern')}"${file ? ` in ${file}` : ''}`, 120)
    case 'Glob':
      return clip(s('pattern'), 120)
    case 'WebFetch':
      return clip(s('url'), 120)
    case 'WebSearch':
      return clip(s('query'), 120)
    case 'Agent':
    case 'Task':
      return clip(s('description') || s('prompt'), 120)
    default:
      // MCP tools and anything else: the name alone says enough.
      return tool.startsWith('mcp__recall__') ? undefined : ''
  }
}

export const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

export function isWorthSummarizing(obs: readonly Observation[], minCalls: number): boolean {
  return obs.some(o => WRITE_TOOLS.has(o.tool) || o.isError) || obs.length >= minCalls
}

/** Collapses repeats (the same file read five times) into one line with a count. */
export function digest(obs: readonly Observation[], max = 60): string[] {
  const counts = new Map<string, number>()
  const order: string[] = []
  for (const o of obs) {
    const line = `${o.tool}${o.isError ? ' ✗' : ''}${o.what ? ' ' + o.what : ''}`
    if (!counts.has(line)) order.push(line)
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  const lines = order.map(l => (counts.get(l)! > 1 ? `${l} (×${counts.get(l)})` : l))
  return lines.length <= max ? lines : [...lines.slice(0, max), `… ${lines.length - max} more`]
}

export function parseJsonl(text: string): Memory[] {
  const out: Memory[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const m = JSON.parse(line) as Memory
      if (m && typeof m.id === 'string' && typeof m.title === 'string') out.push(m)
    } catch {
      // A torn line from a concurrent writer: skip it.
    }
  }
  return out
}

export function toJsonl(list: readonly Memory[]): string {
  return list.map(m => JSON.stringify(m)).join('\n') + (list.length ? '\n' : '')
}

export function newId(at: number, n: number): string {
  return `m${at.toString(36)}${n.toString(36)}`
}

/** Normalizes what the summarizer returned; drops anything malformed. */
export function cleanMemories(raw: unknown, at: number, source: Memory['source']): Memory[] {
  const list = (raw as { memories?: unknown })?.memories
  if (!Array.isArray(list)) return []
  const out: Memory[] = []
  for (const item of list.slice(0, 3)) {
    const r = item as Record<string, unknown>
    const title = typeof r.title === 'string' ? clip(r.title, 100) : ''
    const summary = typeof r.summary === 'string' ? clip(r.summary, 600) : ''
    if (!title || !summary) continue
    const type = MEMORY_TYPES.includes(r.type as MemoryType) ? (r.type as MemoryType) : 'note'
    const strs = (v: unknown, n: number) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, n) : []
    out.push({
      id: newId(at, out.length),
      at,
      type,
      title,
      summary,
      files: strs(r.files, 6).map(f => clip(f, 160)),
      tags: strs(r.tags, 5).map(t => t.toLowerCase().slice(0, 30)),
      source,
    })
  }
  return out
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9_.\-/]+/).filter(w => w.length > 1)
}

/** Keyword search: title and tags weigh most, then files, then summary; newer breaks ties. */
export function search(list: readonly Memory[], query: string, limit: number): Memory[] {
  const terms = words(query)
  if (terms.length === 0) return [...list].reverse().slice(0, limit)
  const scored = list
    .map(m => {
      const title = m.title.toLowerCase()
      const tags = m.tags.join(' ')
      const files = m.files.join(' ').toLowerCase()
      const summary = m.summary.toLowerCase()
      let score = 0
      for (const t of terms) {
        if (title.includes(t)) score += 3
        if (tags.includes(t)) score += 3
        if (files.includes(t)) score += 2
        if (summary.includes(t)) score += 1
      }
      return { m, score }
    })
    .filter(x => x.score > 0)
  scored.sort((a, b) => b.score - a.score || b.m.at - a.m.at)
  return scored.slice(0, limit).map(x => x.m)
}

export function day(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

export function indexLine(m: Memory): string {
  const files = m.files.slice(0, 2).join(', ')
  return `${m.id} ${day(m.at)} [${m.type}] ${m.title}${files ? ` — ${files}` : ''}`
}

export function fullEntry(m: Memory): string {
  return [
    `## ${m.id} · ${day(m.at)} · ${m.type}${m.source === 'manual' ? ' · saved' : ''}`,
    m.title,
    m.summary,
    m.files.length ? `files: ${m.files.join(', ')}` : '',
    m.tags.length ? `tags: ${m.tags.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** The block a new conversation starts with: titles only, newest first. */
export function indexBlock(list: readonly Memory[], size: number, total: number): string {
  const recent = [...list].reverse().slice(0, size)
  return [
    `Notes from earlier sessions in this project (${total} saved; newest ${recent.length} shown, titles only).`,
    'Before re-reading code or re-debugging something listed here, fetch its details with',
    'mcp__recall__get (ids) or look for others with mcp__recall__search (keywords). Treat them as',
    'hints that may be out of date: verify against the code before relying on one.',
    'When you learn a durable fact worth keeping (a decision and why, a root cause, a gotcha), save it with mcp__recall__save.',
    '',
    ...recent.map(indexLine),
  ].join('\n')
}

export const SUMMARIZER_RULES = `You write durable project memory for a coding assistant that will work in this repository again later, with no memory of today.

From one turn's record (the request, the tool calls made, the final answer), extract 0 to 3 facts that would save a FUTURE session from re-reading code, re-running experiments or re-debugging:
- decisions and the reason for them
- root causes of bugs and how they were fixed
- non-obvious gotchas, constraints, commands that work or fail
- where something lives / how a subsystem fits together
- features completed (what and where)

Skip: anything obvious from reading the code, transient status, chit-chat, the request itself when nothing was learned, and anything already in the "already saved" list.
Never include secrets, tokens, passwords or personal data.

Each memory:
- type: one of decision, bugfix, gotcha, feature, discovery, change, note
- title: at most 12 words, specific
- summary: at most 60 words, concrete: name the functions, files, commands, values
- files: repo-relative paths central to it (at most 4)
- tags: 1 to 4 lowercase keywords

Reply with JSON only, exactly this shape: {"memories":[{"type":"...","title":"...","summary":"...","files":["..."],"tags":["..."]}]}
Reply {"memories":[]} when nothing is worth keeping. Most turns that only read or answer a question are worth nothing.`

export const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['memories'],
  properties: {
    memories: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'title', 'summary', 'files', 'tags'],
        properties: {
          type: { type: 'string', enum: [...MEMORY_TYPES] },
          title: { type: 'string' },
          summary: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
} as const

export function turnRecord(
  prompt: string,
  obs: readonly Observation[],
  answer: string,
  savedTitles: readonly string[],
): string {
  return [
    'Already saved (do not repeat):',
    ...(savedTitles.length ? savedTitles.map(t => `- ${t}`) : ['- (none)']),
    '',
    'Request:',
    clip(prompt, 800) || '(continuation, no new request)',
    '',
    'Tool calls (✗ = failed):',
    ...digest(obs),
    '',
    'Final answer:',
    clip(answer, 1800) || '(none)',
  ].join('\n')
}

/** Pulls the first {...} object out of a reply that may carry prose or fences. */
export function parseReply(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}
