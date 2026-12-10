import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { parseJsonl, search, type Memory } from '../hooks/memory'

const FILE = '/home/me/.claude/recall/projects/-work-app/memories.jsonl'

/** Stands for the engine beneath the plugin: files in memory, one repo, a model. */
function world(on: On, reply: string) {
  const files = new Map<string, { text: string; version: number }>()
  const asked: string[] = []
  mock.env(on, { HOME: '/home/me' })
  mock.store(on)
  const clock = mock.clock(on)
  on('session.cwd', () => ({ value: '/work/app/src' }))
  on('vcs.detect', () => ({ vcs: 'git', root: '/work/app', mainRoot: '/work/app', revision: null, branch: 'main', defaultBranch: 'main', remote: null }))
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  on('ui.status', () => ({ value: undefined }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('session.redact', (_, e) => ({ value: e.text.replace(/sk-[a-z0-9]+/g, '[REDACTED]') }))
  on('fs.stat', (_, e) => {
    const f = files.get(e.path)
    if (!f) throw new Error('ENOENT')
    return { value: { kind: 'file', size: f.text.length, mtimeMs: 0, isLink: false, version: f.version } }
  })
  on('fs.read', (_, e) => {
    const f = files.get(e.path)
    if (!f) throw new Error('ENOENT')
    return { value: f.text }
  })
  on('fs.write', (_, e) => {
    const have = files.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== have) return { value: { isSet: false, version: have } }
    files.set(e.path, { text: e.text, version: have + 1 })
    return { value: { isSet: true, version: have + 1 } }
  })
  on('model.complete', (_, e) => {
    asked.push(e.prompt)
    return {
      value: {
        isAnswered: true,
        text: reply,
        model: 'claude-haiku',
        usage: { input_tokens: 400, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }
  })
  on('tool.call', () => ({ result: {}, text: 'ok' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__recall__${e.name}` } }))
  return { files, asked, clock }
}

const REPLY = JSON.stringify({
  memories: [
    {
      type: 'bugfix',
      title: 'Cache key must include the locale',
      summary: 'getCached keyed only on the path, so switching locale served stale pages; the key now includes the locale.',
      files: ['src/cache.ts'],
      tags: ['cache', 'i18n'],
    },
  ],
})

test('a working turn is summarized into the project file, secrets masked', async ($, on) => {
  const w = world(on, REPLY)
  await $.session.start({ cwd: '/work/app/src', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'fix the stale cache bug, key sk-abc123', turnId: 't1' })
  await $.tool.call({ tool: 'Read', file_path: '/work/app/src/cache.ts' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/app/src/cache.ts', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'Done.', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.advance(100)

  expect(w.asked.length).toBe(1)
  expect(w.asked[0]).toContain('Edit src/cache.ts')
  expect(w.asked[0]).not.toContain('sk-abc123')
  const saved = parseJsonl(w.files.get(FILE)?.text ?? '')
  expect(saved.length).toBe(1)
  expect(saved[0]?.title).toBe('Cache key must include the locale')
})

test('a read-only question turn costs no model call', async ($, on) => {
  const w = world(on, REPLY)
  await $.session.start({ cwd: '/work/app/src', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'what does this do?', turnId: 't2' })
  await $.tool.call({ tool: 'Read', file_path: '/work/app/a.ts' })
  await $.turn.complete({ answer: 'It…', durationMs: 10, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.advance(100)
  expect(w.asked.length).toBe(0)
})

test('the index rides the first message, and the tools serve details', async ($, on) => {
  const w = world(on, REPLY)
  const note: Memory = {
    id: 'mabc0',
    at: Date.UTC(2026, 11, 1),
    type: 'gotcha',
    title: 'Dev server port is 4417, not 3000',
    summary: 'The dev server listens on 4417; 3000 is taken by the docs site.',
    files: ['server.js'],
    tags: ['port'],
    source: 'auto',
  }
  w.files.set(FILE, { text: JSON.stringify(note) + '\n', version: 1 })
  await $.session.start({ cwd: '/work/app/src', surface: 'terminal', isInteractive: true })

  const ctx = await $.prompt.context({ blocks: [{ name: 'currentDate', text: 'today' }] })
  const block = ctx.blocks.find(b => b.name === 'recall')
  expect(block?.text).toContain('mabc0 2026-12-01 [gotcha] Dev server port is 4417, not 3000')

  const found = await $.tool.call({ tool: 'mcp__recall__search', query: 'port dev server' })
  expect(JSON.stringify(found.result)).toContain('mabc0')
  const full = await $.tool.call({ tool: 'mcp__recall__get', ids: ['mabc0'] })
  expect(JSON.stringify(full.result)).toContain('3000 is taken by the docs site')

  await $.tool.call({ tool: 'mcp__recall__save', title: 'Run migrations before seeding', summary: 'npm run seed fails on a fresh database unless npm run migrate ran first.' })
  expect(parseJsonl(w.files.get(FILE)?.text ?? '').length).toBe(2)
})

test('search ranks title and tag hits above summary hits', () => {
  const at = 1
  const base = { at, files: [], source: 'auto' as const, type: 'note' as const }
  const list: Memory[] = [
    { ...base, id: 'a', title: 'other', summary: 'mentions keyboard once', tags: [] },
    { ...base, id: 'b', title: 'Keyboard handling', summary: 'x', tags: ['keyboard'] },
  ]
  expect(search(list, 'keyboard', 5).map(m => m.id)).toEqual(['b', 'a'])
})
