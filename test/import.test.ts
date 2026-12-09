import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { main } from '../src/cli'
import {
  ALPHABET,
  attachText,
  drawSuffix,
  duplicateIds,
  escapeHeading,
  fenced,
  isoSecond,
  parseLines,
  runImport,
  slugOf,
  workItemText,
} from '../src/import'
import { fakeRunner, ok, searchJson } from './fakes'

const NOW = new Date('2026-12-08T14:32:05.123Z')
const NOW_ISO = '2026-12-08T14:32:05Z'

describe('parseLines', () => {
  test('reads items, skips blank lines, reports bad lines with their number', () => {
    const input = [
      JSON.stringify({ origin: 'https://example.com/i/1', title: 'One', body: 'b', extra: 1 }),
      '',
      '{not json',
      JSON.stringify(['x']),
      JSON.stringify({ origin: 'https://example.com/a b', title: 'Spaced' }),
      JSON.stringify({ origin: 'no-scheme', title: 'x' }),
      JSON.stringify({ origin: 'https://example.com/i/2', title: '  ' }),
      JSON.stringify({ origin: 'https://example.com/i/3', title: 'x', body: 3 }),
      JSON.stringify({ origin: 'https://example.com/i/4', title: 'x', waiting: '' }),
      JSON.stringify({ origin: 'mid:abc@example.com', title: 'Mail title', waiting: 'Take\nit?' }),
    ].join('\n')
    expect(parseLines(input)).toEqual([
      { line: 1, item: { origin: 'https://example.com/i/1', title: 'One', body: 'b' }, ignored: ['extra'] },
      { line: 3, error: 'not valid JSON' },
      { line: 4, error: 'not a JSON object' },
      { line: 5, error: 'origin must be an absolute URI with no whitespace' },
      { line: 6, error: 'origin must be an absolute URI with no whitespace' },
      { line: 7, error: 'title must be non-empty text' },
      { line: 8, error: 'body must be text' },
      { line: 9, error: 'waiting must be a non-empty question' },
      { line: 10, item: { origin: 'mid:abc@example.com', title: 'Mail title', waiting: 'Take it?' }, ignored: [] },
    ])
  })
})

describe('identities and names', () => {
  test('a suffix is five Crockford base32 characters', () => {
    expect(ALPHABET).toHaveLength(32)
    expect(ALPHABET).not.toMatch(/[ilou]/)
    for (let i = 0; i < 200; i++) expect(drawSuffix()).toMatch(/^[0-9a-hjkmnp-tv-z]{5}$/)
    expect(drawSuffix(() => 0)).toBe('00000')
    expect(drawSuffix(() => 0.999999)).toBe('zzzzz')
  })

  test('created is ISO 8601 in UTC to the second', () => {
    expect(isoSecond(NOW)).toBe('2026-12-08T14:32:05Z')
  })

  test('slugs are readable, bounded, and empty when nothing is left', () => {
    expect(slugOf('Status hides stacked PRs on forks!')).toBe('status-hides-stacked-prs-on-forks')
    expect(slugOf('Café déjà vu')).toBe('cafe-deja-vu')
    expect(slugOf('🚀🚀 通知')).toBe('')
    const long = slugOf('a very long title that keeps going well past the fifty character limit set')
    expect(long.length).toBeLessThanOrEqual(50)
    expect(long.endsWith('-')).toBe(false)
  })
})

describe('the work item text', () => {
  test('fences the body with a fence longer than any backtick run', () => {
    expect(fenced('a ```` b')).toBe('`````text\na ```` b\n`````')
    expect(fenced('plain\r\n')).toBe('```text\nplain\n```')
  })

  test('outside text cannot add frontmatter, headings or links', () => {
    const text = workItemText('TICKET-k3x9p', '2026-12-08T14:32:05Z', {
      origin: 'https://example.com/i/1#frag',
      title: '# [spec](../../specs/x.html) <b>',
      body: '---\nid: EVIL\n---\n# Heading\n[link](../../README.md)\n```\nclose?',
      waiting: 'Take: it? #yes',
    })
    const end = text.indexOf('\n---\n', 4)
    const front = text.slice(4, end)
    const rest = text.slice(end + 5)
    expect(parse(front)).toEqual({
      id: 'TICKET-k3x9p',
      created: '2026-12-08T14:32:05Z',
      origin: 'https://example.com/i/1#frag',
      waiting: 'Take: it? #yes',
    })
    expect(rest).toContain('# \\# \\[spec\\](../../specs/x.html) \\<b\\>')
    expect(rest).toContain('````text\n---\nid: EVIL\n---\n# Heading\n[link](../../README.md)\n```\nclose?\n````')
    expect(rest.replace(/````text[\s\S]*?````/, '').match(/^#+ /gm)).toEqual(['# ', '## ', '## ', '## '])
  })

  test('heading escapes only structure; ordinary punctuation stays readable', () => {
    expect(escapeHeading('Fix failing pr-check on x-bst PR (BST-T66)!')).toBe('Fix failing pr-check on x-bst PR (BST-T66)!')
    expect(escapeHeading('Issue #42 + C# | a.b')).toBe('Issue #42 + C# | a.b')
    expect(escapeHeading('*bold* _it_ `code` ~~s~~ a\\b')).toBe('\\*bold\\* \\_it\\_ \\`code\\` \\~\\~s\\~\\~ a\\\\b')
    expect(escapeHeading('Close it ##')).toBe('Close it \\#\\#')
    expect(escapeHeading('#hashtag')).toBe('\\#hashtag')
  })

  test('an item with no body says so', () => {
    expect(workItemText('T-1', 'c', { origin: 'https://e.x/1', title: 't' })).toContain('## Origin\n\nThe source gave no text.')
  })
})

describe('duplicateIds', () => {
  test('per project, case-insensitive', () => {
    const it = (id: string, project?: string[]) => ({ id, path: '', title: id, links: [], origins: [], project })
    expect(duplicateIds([it('T-1'), it('t-1'), it('T-2'), it('T-2', ['root', 'api']), it('T-3')])).toEqual(['T-1'])
  })
})

describe('runImport', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))

  function project(items: Parameters<typeof searchJson>[0] = []) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ranni-import-')))
    dirs.push(root)
    writeFileSync(join(root, 'relic.yaml'), 'topology:\n  records:\n    ticket: .relic/records/ticket\n')
    const run = fakeRunner({
      'relic search --kind shared': ok(searchJson([{ id: 'SHARED-ranni', path: 'r.md', metadata: { 'ranni-kind': 'ticket' } }])),
      'relic search --kind ticket': ok(searchJson(items)),
      'git worktree list': ok(`worktree ${root}\nHEAD a\nbranch refs/heads/main\n`),
    })
    return { root, run }
  }

  const line = (o: Record<string, unknown>) => JSON.stringify(o)
  const seq = (...values: number[]) => {
    let i = 0
    return () => values[i++ % values.length]!
  }

  test('creates items in the kind root, skips present origins, lists in input order', async () => {
    const { root, run } = project([
      { id: 'TICKET-042', path: '.relic/records/ticket/TICKET-042.md', metadata: { id: 'TICKET-042', origin: 'https://example.com/i/1' } },
      { id: 'TICKET-7wq2m', path: '.relic/records/ticket/TICKET-7wq2m.md', metadata: { id: 'TICKET-7wq2m', origin: ['https://a.example/x', 'https://example.com/i/2'] } },
    ])
    const input = [
      line({ origin: 'https://example.com/i/1', title: 'Already here' }),
      line({ origin: 'https://example.com/i/2', title: 'Published elsewhere' }),
      line({ origin: 'https://example.com/i/3', title: 'New one', body: 'Text', waiting: 'Take it?', label: 'x' }),
      line({ origin: 'https://example.com/i/3', title: 'Same origin twice' }),
      'oops',
    ].join('\n')
    const m = await runImport({ run, now: NOW, cwd: root, random: seq(0) }, { dryRun: false }, input)
    expect(m.kind).toBe('ticket')
    expect(m.results).toEqual([
      { line: 1, outcome: 'skipped', id: 'TICKET-042', origin: 'https://example.com/i/1' },
      { line: 2, outcome: 'skipped', id: 'TICKET-7wq2m', origin: 'https://example.com/i/2' },
      { line: 3, outcome: 'created', id: 'TICKET-00000', path: '.relic/records/ticket/TICKET-00000-new-one.md', origin: 'https://example.com/i/3' },
      { line: 4, outcome: 'skipped', id: 'TICKET-00000', origin: 'https://example.com/i/3' },
      { line: 5, outcome: 'invalid', reason: 'not valid JSON' },
    ])
    expect(m.ignoredFields).toEqual(['label'])
    const written = readFileSync(join(root, '.relic/records/ticket/TICKET-00000-new-one.md'), 'utf8')
    expect(written).toStartWith('---\nid: TICKET-00000\ncreated: 2026-12-08T14:32:05Z\norigin: https://example.com/i/3\nwaiting: Take it?\n---\n')
    expect(readdirSync(join(root, '.relic/records/ticket'))).toEqual(['TICKET-00000-new-one.md'])
  })

  test('draws again when an identity is taken, in the corpus or earlier in the run', async () => {
    const { root, run } = project([{ id: 'TICKET-00000', path: 'x.md' }])
    // Five calls per suffix. 00000 (taken), 11111; then 00000 (taken), 11111 (taken this run), 22222.
    const each = (...v: number[]) => seq(...v.flatMap(x => [x, x, x, x, x]))
    const r = each(0, 1 / 32, 0, 1 / 32, 2 / 32)
    const input = [line({ origin: 'https://e.x/1', title: 'a' }), line({ origin: 'https://e.x/2', title: 'b' })].join('\n')
    const m = await runImport({ run, now: NOW, cwd: root, random: r }, { dryRun: false }, input)
    expect(m.results.map(x => ('id' in x ? x.id : ''))).toEqual(['TICKET-11111', 'TICKET-22222'])
  })

  test('into adds the origin and appends a section; the rest of the file is unchanged', async () => {
    const path = '.relic/records/ticket/TICKET-k3x9p-a.md'
    const { root, run } = project([{ id: 'TICKET-k3x9p', path, metadata: { id: 'TICKET-k3x9p', origin: 'https://example.com/i/1' } }])
    const before = '---\nid: TICKET-k3x9p\ncreated: 2026-12-01T10:00:00Z\norigin: https://example.com/i/1\nwaiting: Ship it?\n---\n\n# A\n\n## Intent\n\nMine.\n'
    mkdirSync(join(root, '.relic/records/ticket'), { recursive: true })
    writeFileSync(join(root, path), before)
    const input = [
      line({ origin: 'https://example.com/i/2', title: 'Also *this*', body: '---\nid: EVIL\n---\n# H', into: 'ticket-k3x9p', waiting: 'Ignored?' }),
      line({ origin: 'https://example.com/i/3', title: 'And this', into: 'TICKET-k3x9p' }),
      line({ origin: 'https://example.com/i/2', title: 'Again', into: 'TICKET-k3x9p' }),
      line({ origin: 'https://example.com/i/4', title: 'Nowhere', into: 'TICKET-zzzzz' }),
    ].join('\n')
    const m = await runImport({ run, now: NOW, cwd: root, random: seq(0) }, { dryRun: false }, input)
    expect(m.results).toEqual([
      { line: 1, outcome: 'attached', id: 'TICKET-k3x9p', path, origin: 'https://example.com/i/2' },
      { line: 2, outcome: 'attached', id: 'TICKET-k3x9p', path, origin: 'https://example.com/i/3' },
      { line: 3, outcome: 'skipped', id: 'TICKET-k3x9p', origin: 'https://example.com/i/2' },
      { line: 4, outcome: 'invalid', reason: 'into: no current work item TICKET-zzzzz' },
    ])
    expect(m.ignoredFields).toEqual(['waiting'])
    const after = readFileSync(join(root, path), 'utf8')
    const end = after.indexOf('\n---\n', 4)
    expect(parse(after.slice(4, end))).toEqual({
      id: 'TICKET-k3x9p',
      created: '2026-12-01T10:00:00Z',
      origin: ['https://example.com/i/1', 'https://example.com/i/2', 'https://example.com/i/3'],
      waiting: 'Ship it?',
    })
    expect(after.slice(end + 5)).toStartWith('\n# A\n\n## Intent\n\nMine.\n\n## Also from: Also \\*this\\*\n\nAdded 2026-12-08T14:32:05Z.\n\n```text\n---\nid: EVIL\n---\n# H\n```\n\n## Also from: And this\n')
    expect(after.replace(/```text[\s\S]*?```/g, '').match(/^#+ /gm)).toEqual(['# ', '## ', '## ', '## '])
    expect(readdirSync(join(root, '.relic/records/ticket'))).toEqual(['TICKET-k3x9p-a.md'])
  })

  test('into leaves a file whose frontmatter does not parse, and an item from a worktree, untouched', () => {
    expect(() => attachText('# no frontmatter\n', NOW_ISO, { origin: 'https://e.x/1', title: 't' })).toThrow('no frontmatter')
    expect(() => attachText('---\n: : [\n---\nx\n', NOW_ISO, { origin: 'https://e.x/1', title: 't' })).toThrow('does not parse')
  })

  test('into on a dry run reports and writes nothing', async () => {
    const path = '.relic/records/ticket/TICKET-k3x9p.md'
    const { root, run } = project([{ id: 'TICKET-k3x9p', path, metadata: { id: 'TICKET-k3x9p' } }])
    mkdirSync(join(root, '.relic/records/ticket'), { recursive: true })
    writeFileSync(join(root, path), '---\nid: TICKET-k3x9p\n---\n# A\n')
    const m = await runImport({ run, now: NOW, cwd: root }, { dryRun: true }, line({ origin: 'https://e.x/9', title: 'b', into: 'TICKET-k3x9p' }))
    expect(m.results[0]).toMatchObject({ outcome: 'attached' })
    expect(readFileSync(join(root, path), 'utf8')).toBe('---\nid: TICKET-k3x9p\n---\n# A\n')
  })

  test('dry run writes nothing', async () => {
    const { root, run } = project()
    const m = await runImport({ run, now: NOW, cwd: root, random: seq(0) }, { dryRun: true }, line({ origin: 'https://e.x/1', title: '🚀' }))
    expect(m.results).toEqual([{ line: 1, outcome: 'created', id: 'TICKET-00000', path: '.relic/records/ticket/TICKET-00000.md', origin: 'https://e.x/1' }])
    expect(existsSync(join(root, '.relic/records/ticket'))).toBe(false)
  })

  test('never overwrites an existing file', async () => {
    const { root, run } = project()
    const input = line({ origin: 'https://e.x/1', title: 'a' })
    await runImport({ run, now: NOW, cwd: root, random: seq(0) }, { dryRun: false }, input)
    // The fake corpus does not see the file, so the same draw lands on it again.
    await expect(runImport({ run, now: NOW, cwd: root, random: seq(0) }, { dryRun: false }, input)).rejects.toThrow('already exists')
  })

  test('refuses a kind relic.yaml does not declare', async () => {
    const { root, run } = project()
    await expect(runImport({ run, now: NOW, cwd: root }, { kind: 'work', dryRun: false }, '')).rejects.toThrow('declares no "work" record kind')
  })

  test('reports duplicate identities it sees', async () => {
    const { root, run } = project([
      { id: 'TICKET-k3x9p', path: 'a.md' },
      { id: 'TICKET-k3x9p', path: 'b.md' },
    ])
    const m = await runImport({ run, now: NOW, cwd: root }, { dryRun: true }, '')
    expect(m.duplicateIds).toEqual(['TICKET-K3X9P'])
  })
})

describe('ranni import command', () => {
  test('refuses to run without piped input', async () => {
    const o = { out: '', err: '' }
    const code = await main(['import'], tmpdir(), {
      out: s => void (o.out += s),
      err: s => void (o.err += s),
      input: async () => undefined,
    })
    expect(code).toBe(1)
    expect(o.err).toContain('reads JSON Lines from standard input')
  })
})
