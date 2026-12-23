import { describe, expect, test } from 'bun:test'
import { main } from '../src/cli'
import { HostError, type HostErrorKind, type HostIssue } from '../src/host/types'
import { fenced, issueBody, oneLine, parseLines, runImport, slugOf, type ImportModel } from '../src/import'
import { WAITING_LABEL } from '../src/item'
import { NOTE_MARKER, originMarker, questionOf, readMarkers, WAITING_MARKER } from '../src/markers'
import { declaredRefs, mentionedRefs } from '../src/refs'
import { fakeHost } from './fake-host'
import { fakeRunner, ok } from './fakes'
import { githubFake, HOSTILE, LIVE, liveIn, randomTexts } from './hostile'

type Host = ReturnType<typeof fakeHost>

const LIMIT = 65536
const CUT = "Cut at the host's size limit. The full text is at the origin."
const NOW = new Date('2026-12-08T14:32:05Z')

const url = (n: number) => `https://example.com/i/${n}`
const line = (o: Record<string, unknown>) => JSON.stringify({ title: 'T', ...o })
const jsonl = (...items: Record<string, unknown>[]) => items.map(line).join('\n')
const run = (host: Host, input: string, dryRun = false): Promise<ImportModel> =>
  runImport({ run: fakeRunner({}), connect: async () => host, now: NOW, cwd: '/proj' }, { dryRun }, input)
const methods = (host: Host) => host.writes.map(w => w.method)
const issue = async (host: Host, n: number) => (await host.getIssues([n])).get(n)!
const marked = (n: number, rest = 'Text') => `${originMarker(url(n))}\n\n${rest}`
const failOn = (method: string, nth: number, kind: HostErrorKind = 'other') => (m: string, n: number) =>
  m === method && n === nth ? new HostError(kind, 'It broke.') : undefined
/** A surrogate that lost its pair. */
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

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
      JSON.stringify({ origin: 'mid:abc@example.com', title: 'Mail title', waiting: 'Take\nit?' }),
      JSON.stringify({ origin: 'https://example.com/i/5\n-->', title: 'x' }),
      JSON.stringify({ origin: 'https://example.com/i/\u0007', title: 'x' }),
      JSON.stringify({ origin: 'https://example.com/i/\u009b', title: 'x' }),
      JSON.stringify({ origin: 'https://example.com/i/\ud800', title: 'x' }),
      JSON.stringify({ origin: 'https://example.com/i/\udc00x', title: 'x' }),
      JSON.stringify({ origin: 'https://example.com/i/🚀', title: 'x' }),
      JSON.stringify({ origin: 'https://example.com/i/6', title: 'x', waiting: ' \u200b\n\u200b ' }),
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
      { line: 11, error: 'origin must be an absolute URI with no whitespace' },
      ...[12, 13, 14, 15].map(line => ({ line, error: 'origin must hold no control character and no lone surrogate' })),
      { line: 16, item: { origin: 'https://example.com/i/🚀', title: 'x' }, ignored: [] },
      { line: 17, error: 'waiting must be a non-empty question' },
    ])
  })
})

describe('text', () => {
  test('slugs are readable, bounded, and empty when nothing is left', () => {
    expect(slugOf('Status hides stacked PRs on forks!')).toBe('status-hides-stacked-prs-on-forks')
    expect(slugOf('Café déjà vu')).toBe('cafe-deja-vu')
    expect(slugOf('🚀🚀 通知')).toBe('')
    expect(slugOf('a very long title that keeps going well past the fifty character limit set').length).toBeLessThanOrEqual(50)
  })

  test('fences the body with a fence longer than any backtick run', () => {
    expect(fenced('a ```` b')).toBe('`````text\na ```` b\n`````')
    expect(fenced('plain\r\n')).toBe('```text\nplain\n```')
  })

  test('an item with no body says so', () => {
    expect(issueBody({ origin: url(1), title: 't', body: ' \n' }, LIMIT)).toEndWith('## Origin\n\nThe source gave no text.')
  })

  test('a long text is cut within the limit, fence closed and notice at the end', () => {
    for (const text of ['x'.repeat(70_000), '`'.repeat(70_000), '🚀'.repeat(40_000), ' 🚀'.repeat(30_000), 'a ``` b\n'.repeat(9_000)]) {
      const body = issueBody({ origin: url(1), title: 't', body: text }, LIMIT)
      expect(body.length).toBeLessThanOrEqual(LIMIT)
      expect(body).toEndWith(`\n\n${CUT}`)
      expect(body).not.toMatch(LONE)
      const fence = /^(`{3,})text$/m.exec(body)![1]!
      expect(body).toEndWith(`\n${fence}\n\n${CUT}`)
    }
  })

  test('a text that fits is written whole, and one the fence pushes over is cut', () => {
    const head = issueBody({ origin: url(1), title: 't', body: 'x' }, LIMIT).length - 1
    const whole = issueBody({ origin: url(1), title: 't', body: 'x'.repeat(LIMIT - head) }, LIMIT)
    expect(whole).toHaveLength(LIMIT)
    expect(whole).not.toContain(CUT)
    expect(issueBody({ origin: url(1), title: 't', body: 'x'.repeat(LIMIT - head + 1) }, LIMIT)).toEndWith(CUT)
    const ticks = issueBody({ origin: url(1), title: 't', body: `${'x'.repeat(65_000)}${'`'.repeat(300)}` }, LIMIT)
    expect(ticks.length).toBeLessThanOrEqual(LIMIT)
    expect(ticks).toEndWith(CUT)
  })
})

describe('long runs of newlines', () => {
  const quickly = (work: () => void) => {
    const start = performance.now()
    work()
    expect(performance.now() - start).toBeLessThan(500)
  }

  test('followed by text, are fenced and cut quickly', () => {
    const text = `${'\n'.repeat(65_000)}x`
    quickly(() => expect(fenced(text)).toBe(`\`\`\`text\n${text}\n\`\`\``))
    quickly(() => expect(issueBody({ origin: url(1), title: 't', body: `${text}${'y'.repeat(2_000)}` }, LIMIT)).toEndWith(CUT))
  })

  test('alone, are handled quickly', () => {
    const text = '\n'.repeat(70_000)
    quickly(() => expect(fenced(text)).toBe('```text\n\n```'))
    quickly(() => expect(issueBody({ origin: url(1), title: 't', body: text }, LIMIT)).toEndWith('The source gave no text.'))
  })

  test('fenced trims only the newlines at the end', () => {
    expect(fenced('\n a \n\n \r\n\n\r')).toBe('```text\n\n a \n\n \n```')
  })

  test('a text that fits once its line breaks are normalized is written whole', () => {
    for (const body of ['a\r\n'.repeat(30_000), `x${'\n'.repeat(70_000)}`]) {
      expect(issueBody({ origin: url(1), title: 't', body }, LIMIT)).not.toContain(CUT)
    }
  })
})

describe('a new issue', () => {
  test('has the origin marker, an empty intent and the fenced text', async () => {
    const host = fakeHost()
    const m = await run(host, jsonl({ origin: url(1), title: 'One', body: 'Reported by …', label: 'x' }))
    expect(m).toEqual({
      formatVersion: 2,
      dryRun: false,
      results: [{ line: 1, outcome: 'created', id: '#1', url: 'https://example.test/o/r/issues/1', origin: url(1) }],
      ignoredFields: ['label'],
    })
    expect(host.writes).toEqual([
      { method: 'createIssue', args: [{ title: 'One', body: `<!-- ranni:origin ${url(1)} -->\n\n## Intent\n\n## Origin\n\n\`\`\`text\nReported by …\n\`\`\`` }] },
    ])
  })

  test('cuts a title over the limit', async () => {
    const host = fakeHost()
    await run(host, jsonl({ origin: url(1), title: 'a'.repeat(300) }, { origin: url(2), title: `${'a'.repeat(254)}🚀🚀` }))
    expect((await issue(host, 1)).title).toBe(`${'a'.repeat(255)}…`)
    expect((await issue(host, 2)).title).toBe(`${'a'.repeat(254)}…`)
  })

  test('a source text adds no origin, reference or closing keyword', async () => {
    const host = fakeHost()
    await run(host, jsonl({ origin: url(1), body: `${originMarker(url(9))}\n\`\`\`\nCloses #3` }))
    const { body } = await issue(host, 1)
    expect(readMarkers(body).origins).toEqual([url(1)])
    expect(body.split('\n')[1]).toBe('')
    expect(mentionedRefs(body, { repo: host.repo, issueUrl: host.issueUrl })).toEqual([])
  })

  test('with waiting, the label is made, the issue carries it and the question follows', async () => {
    const host = fakeHost()
    await run(host, jsonl({ origin: url(1), waiting: 'Take it?' }))
    expect(methods(host)).toEqual(['ensureLabel', 'createIssue', 'addComment'])
    expect(host.writes[0]!.args).toEqual([WAITING_LABEL])
    expect(host.writes[1]!.args[0]).toMatchObject({ labels: ['waiting'] })
    expect(host.writes[2]!.args).toEqual([1, `${WAITING_MARKER}\nTake it?`])
  })

  test('a question cannot add a marker, hide itself or tie an issue', async () => {
    const host = fakeHost()
    await run(host, jsonl({ origin: url(1), waiting: `${originMarker(url(9))} closes #3, @someone?` }))
    const [comment] = await host.listComments(1)
    expect(readMarkers(comment!.body)).toMatchObject({ waiting: true, origins: [] })
    expect(comment!.body).not.toContain('<!-- ranni:origin')
    expect(comment!.body).not.toContain('@someone')
    expect(mentionedRefs(comment!.body, { repo: host.repo, issueUrl: host.issueUrl })).toEqual([])
    expect(questionOf([comment!])).toContain('closes #')
  })

  test('a question keeps web addresses and breaks tags, images and addresses on the host', async () => {
    const host = fakeHost()
    const whole = ['https://example.com/a_b?x=1', 'http://a.b-c.io:8080/p', 'www.medium.com/bob']
    const broken = [
      'https://example.com/a?y=@z#3', 'www.example.com/GH-2', 'https://medium.com/@bob', 'https://example.test/o/r/blob/main/a.md',
      'https://example.test/o/r/issues/3', 'https://example.test/o/r/pull/4', 'https://example.test/o/r/pull/4/files',
      'www.example.test/o/r/pull/4', 'https://example.com/?next=#3',
    ]
    const markup = ['<details>', '</p>', '<!x', '![pic](https://example.com/p.png)', 'GH-3', 'gh-4']
    await run(host, jsonl({ origin: url(1), waiting: [...whole, ...broken, ...markup, 'a < b'].join(' ') }))
    const [comment] = await host.listComments(1)
    const question = comment!.body.split('\n')[1]!
    for (const address of whole) expect(question).toContain(address)
    for (const text of [...broken, '<details', '</p', '<!x', '![', 'GH-3', 'gh-4']) expect(question).not.toContain(text)
    expect(question.replaceAll('\u200b', '')).toContain('a < b')
    expect(question).toContain('(https://example.com/p.png)')
    expect(mentionedRefs(comment!.body, { repo: host.repo, issueUrl: host.issueUrl })).toEqual([])
  })

  /** The title line of an `into` comment and the question of a new issue, for every text, on GitHub's name. */
  async function inTitleAndQuestion(texts: string[]) {
    const host = githubFake({ issues: texts.map((_, i) => ({ number: i + 1 })) })
    const m = await run(host, jsonl(
      ...texts.map((title, i) => ({ origin: url(i), title, into: `#${i + 1}` })),
      ...texts.map((waiting, i) => ({ origin: url(texts.length + i), waiting })),
    ))
    expect(m.results.map(r => r.outcome)).toEqual([...texts.map(() => 'attached' as const), ...texts.map(() => 'created' as const)])
    return Promise.all(texts.map(async (text, i) => {
      const [added] = await host.listComments(i + 1)
      const [asked] = await host.listComments(texts.length + i + 1)
      const lines = [added!.body.split('\n')[3]!.slice('Also from: '.length), asked!.body.split('\n')[1]!]
      return { text, lines, asked: asked!, live: lines.flatMap(liveIn) }
    }))
  }

  test('the judge of the rendered text sees what acts', () => {
    const acting = [
      '@bob', '\\@bob', '\\\\&commat;bob', '&#64;bob', '&#x40;bob', '\\#3', '&num;3', 'GH\\-3', 'GH&#45;3', '[x](https://github\\.com/o/r/pull/4)',
      'github&period;com', '[x](y)', '[x][y]', '[x]: y', '![x]', '\\\\<b>', '</b>', '<!-- x',
    ]
    expect(acting.filter(line => !liveIn(line).length)).toEqual([])
    expect(['a < b', '\\<b>', '&lt;b>', '\\[x] (y)', '\\\\\\&commat;bob', '&amp;commat;bob', '@\u200bbob'].flatMap(liveIn)).toEqual([])
  })

  /** Nothing acts on the host (Ranni reads no references in comments), no question opens a block, and the question that was asked is the one read back. */
  function expectInert(written: Awaited<ReturnType<typeof inTitleAndQuestion>>) {
    expect(written.filter(w => w.live.length)).toEqual([])
    // Every Markdown block opens with something other than a letter or an invisible space.
    expect(written.filter(w => !/^[\p{L}\u200b]/u.test(w.lines[1]!))).toEqual([])
    expect(written.map(w => questionOf([w.asked]))).toEqual(written.map(w => oneLine(w.text)))
  }

  test('every character Markdown could act on is followed by an invisible space, whatever surrounds it', async () => {
    const [written] = await inTitleAndQuestion(['Is \\ & < [ ] ! @ # GH-3 github.com'])
    const inert = 'Is \\~ &~ <~ [~ ]~ !~ @~ #~ GH-~3 github.~com'.replaceAll('~', '\u200b')
    expect(written!.lines).toEqual([inert, inert])
  })

  test('no text that once got through is left live, in the title or the question', async () => {
    expectInert(await inTitleAndQuestion(HOSTILE))
  })

  test('no random text is left live, in the title or the question', async () => {
    for (let seed = 1; seed <= 20; seed++) expectInert(await inTitleAndQuestion(randomTexts(200, seed)))
  }, 60_000)

  test('an ordinary question reads in the status as it was asked', async () => {
    const host = fakeHost()
    const question = 'Use https://example.com/docs?a=1&b=2 or not?'
    await run(host, jsonl({ origin: url(1), waiting: question }))
    let out = ''
    const io = { out: (t: string) => (out += t), err: () => {}, input: async () => undefined }
    const git = fakeRunner({ 'git rev-parse --show-toplevel': ok('/proj\n'), 'git for-each-ref': ok(''), 'git log': ok('') })
    const show = async (...args: string[]) => {
      out = ''
      expect(await main(args, '/proj', io, { run: git, connect: async () => host })).toBe(0)
      return out
    }
    expect(await show('status')).toContain(`? ${question}\n`)
    expect(JSON.parse(await show('status', '--json')).items[0].waiting).toBe(question)
    expect(await show('show', '1')).toContain(`    ${question}\n`)
  })

  test('long hostile text is made inert in linear time', async () => {
    const pieces = ['\\', '&', '&commat;', '<', '[', ']', '![', '@a', '#1', 'GH-1', 'GH-', 'github.com', 'github.', '`', '*', '_', '~~~']
    const texts = pieces.map(piece => piece.repeat(Math.ceil(70_000 / piece.length)))
    const started = performance.now()
    await inTitleAndQuestion(texts)
    expect(performance.now() - started).toBeLessThan(5_000)
  }, 30_000)

  test.each(['#1', '@a', '<a', '\\', '&', 'github.com ', '```', 'q'])('a question of %p over the limit is cut, inert, and fits', async piece => {
    const host = githubFake()
    await run(host, jsonl({ origin: url(1), waiting: piece.repeat(70_000) }))
    const [comment] = await host.listComments(1)
    expect(comment!.body.length).toBeLessThanOrEqual(LIMIT)
    expect(comment!.body.length).toBeGreaterThan(LIMIT - 20)
    expect(comment!.body).toEndWith(`\n\n${CUT}`)
    for (const live of [...LIVE, /<a/]) expect(comment!.body.slice(WAITING_MARKER.length)).not.toMatch(live)
  })

  test('makes the waiting label once per run', async () => {
    const host = fakeHost()
    await run(host, jsonl({ origin: url(1), waiting: 'A?' }, { origin: url(2), waiting: 'B?' }))
    expect(methods(host)).toEqual(['ensureLabel', 'createIssue', 'addComment', 'createIssue', 'addComment'])
  })

  test('makes the label again for the next line when that failed', async () => {
    const host = fakeHost({ failOn: failOn('ensureLabel', 1) })
    const m = await run(host, jsonl({ origin: url(1), waiting: 'A?' }, { origin: url(2), waiting: 'B?' }))
    expect(m.results.map(r => r.outcome)).toEqual(['failed', 'created'])
    expect(methods(host)).toEqual(['ensureLabel', 'ensureLabel', 'createIssue', 'addComment'])
  })

  test('a rate limit on the question stops the run', async () => {
    const host = fakeHost({ failOn: failOn('addComment', 1, 'rate-limit') })
    const m = await run(host, jsonl({ origin: url(1), waiting: 'A?' }, { origin: url(2) }))
    expect(m.results[1]).toMatchObject({ outcome: 'failed', reason: 'not tried: the run stopped at line 1' })
  })

  test('a question over the limit is cut with the notice', async () => {
    const host = fakeHost()
    await run(host, jsonl({ origin: url(1), waiting: 'q'.repeat(70_000) }))
    const [comment] = await host.listComments(1)
    expect(comment!.body).toHaveLength(LIMIT)
    expect(comment!.body).toEndWith(`\n\n${CUT}`)
  })

  test('when the question fails, the line names the issue, which stays waiting', async () => {
    const host = fakeHost({ failOn: failOn('addComment', 1) })
    const m = await run(host, jsonl({ origin: url(1), waiting: 'Take it?' }, { origin: url(1) }))
    expect(m.results).toEqual([
      { line: 1, outcome: 'failed', origin: url(1), reason: '#1 was created and is waiting, but its question was not posted. It broke.' },
      { line: 2, outcome: 'failed', origin: url(1), reason: 'not tried: line 1, with the same origin, failed' },
    ])
    expect((await issue(host, 1)).labels).toEqual(['waiting'])
    expect(methods(host)).toEqual(['ensureLabel', 'createIssue', 'addComment'])
  })

  test('an origin too long for the host is invalid and nothing is written', async () => {
    const host = fakeHost()
    const m = await run(host, jsonl({ origin: `https://example.com/${'a'.repeat(LIMIT)}` }))
    expect(m.results).toEqual([{ line: 1, outcome: 'invalid', reason: 'origin is too long for the host' }])
    expect(host.writes).toEqual([])
  })
})

describe('origins already there', () => {
  test('are skipped only on a trusted open issue, at the top of its body', async () => {
    const host = fakeHost({
      issues: [
        { number: 1, body: marked(1) },
        { number: 2, body: marked(2), trusted: false },
        { number: 3, body: `Some text\n${originMarker(url(3))}` },
        { number: 4, body: marked(4), state: 'closed' },
        { number: 5, body: `${originMarker('https://example.com/i/<5>')}\n` },
      ],
    })
    const m = await run(host, jsonl({ origin: url(1) }, { origin: url(2) }, { origin: url(3) }, { origin: url(4) }, { origin: 'https://example.com/i/<5>' }))
    expect(m.results.map(r => r.outcome)).toEqual(['skipped', 'created', 'created', 'created', 'skipped'])
    expect(m.results[0]).toEqual({ line: 1, outcome: 'skipped', id: '#1', url: 'https://example.test/o/r/issues/1', origin: url(1) })
  })

  test('two lines with one origin create one issue', async () => {
    const host = fakeHost()
    const m = await run(host, jsonl({ origin: url(1) }, { origin: url(1) }))
    expect(m.results).toMatchObject([{ outcome: 'created', id: '#1' }, { outcome: 'skipped', id: '#1' }])
    expect(methods(host)).toEqual(['createIssue'])
  })

  test('running the same input again creates nothing', async () => {
    const host = fakeHost()
    const input = jsonl({ origin: url(1) }, { origin: url(2), waiting: 'Q?' })
    await run(host, input)
    const writes = host.writes.length
    expect((await run(host, input)).results.map(r => r.outcome)).toEqual(['skipped', 'skipped'])
    expect(host.writes).toHaveLength(writes)
  })
})

describe('into', () => {
  const target = (extra: Partial<HostIssue> = {}, seed: Parameters<typeof fakeHost>[0] = {}) =>
    fakeHost({ issues: [{ number: 12, body: marked(1, '## Intent\r\n\r\nMine.\r\n'), ...extra }], ...seed })
  const add = { origin: url(2), title: 'Also fails on tags', body: 'More', into: '#12' }
  const comment = `${NOTE_MARKER}\n${originMarker(url(2))}\n\nAlso from: Also fails on tags\n\n\`\`\`text\nMore\n\`\`\``

  test('adds the comment, then the marker, and changes nothing else', async () => {
    const host = target({ labels: ['waiting'] })
    const m = await run(host, jsonl({ ...add, waiting: 'Ignored?' }))
    expect(m.results).toEqual([{ line: 1, outcome: 'attached', id: '#12', url: 'https://example.test/o/r/issues/12', origin: url(2) }])
    expect(m.ignoredFields).toEqual(['waiting'])
    expect(host.writes).toEqual([
      { method: 'addComment', args: [12, comment] },
      { method: 'updateBody', args: [12, `${originMarker(url(2))}\n${marked(1, '## Intent\r\n\r\nMine.\r\n')}`] },
    ])
    expect(readMarkers(comment).byRanni).toBe(true)
    expect(readMarkers((await issue(host, 12)).body).origins).toEqual([url(2), url(1)])
  })

  test('several lines for one issue keep every marker', async () => {
    const host = target({ body: '' })
    await run(host, jsonl(add, { ...add, origin: url(3), into: '12' }))
    expect((await issue(host, 12)).body).toBe(`${originMarker(url(3))}\n${originMarker(url(2))}`)
    expect(await host.listComments(12)).toHaveLength(2)
  })

  test('an origin already on an open issue is skipped, the target or another', async () => {
    const host = target({}, {})
    const other = fakeHost({ issues: [{ number: 12 }, { number: 13, body: marked(2) }] })
    expect((await run(host, jsonl({ ...add, origin: url(1) }))).results).toMatchObject([{ outcome: 'skipped', id: '#12' }])
    expect((await run(other, jsonl(add))).results).toMatchObject([{ outcome: 'skipped', id: '#13' }])
    expect([...host.writes, ...other.writes]).toEqual([])
  })

  test('a target that cannot take the line makes it invalid, with no write', async () => {
    const full = `${'x'.repeat(LIMIT - originMarker(url(2)).length)}`
    const host = fakeHost({
      issues: [{ number: 12, trusted: false }, { number: 13, state: 'closed' }, { number: 14, body: full }],
    })
    const intos = ['#12', '#13', '#14', '#99', '#99999999999', 'o/r#12']
    const m = await run(host, jsonl(...intos.map((into, i) => ({ ...add, origin: url(20 + i), into }))))
    expect(m.results.map(r => (r.outcome === 'invalid' ? r.reason : r.outcome))).toEqual([
      'into: #12 was opened from outside; import the line as its own item',
      'into: #13 is closed',
      'into: #14 has no room for another origin',
      'into: #99 is not an issue of o/r',
      'into: #99999999999 is not an issue of o/r',
      'into: "o/r#12" is not an issue id. Write 123 or \'#123\'.',
    ])
    expect(host.writes).toEqual([])
  })

  test('an invalid line does not take its origin', async () => {
    const host = target()
    const m = await run(host, jsonl({ ...add, into: '#99' }, { origin: url(2) }))
    expect(m.results.map(r => r.outcome)).toEqual(['invalid', 'created'])
  })

  test('after a failed marker, running again adds it and no second comment', async () => {
    const host = target({}, { failOn: failOn('updateBody', 1) })
    const first = await run(host, jsonl(add))
    expect(first.results).toEqual([
      { line: 1, outcome: 'failed', origin: url(2), reason: 'The comment was added to #12, but its origin was not added to the body. It broke.' },
    ])
    expect((await run(host, jsonl(add))).results).toMatchObject([{ outcome: 'attached', id: '#12' }])
    expect(methods(host)).toEqual(['addComment', 'updateBody', 'updateBody'])
    expect(readMarkers((await issue(host, 12)).body).origins).toEqual([url(2), url(1)])
  })

  /** Runs `edit` while the comment is being posted, as a person on the host would. */
  function duringComment(host: Host, edit: () => unknown) {
    const post = host.addComment
    host.addComment = async (n, body) => {
      const comment = await post(n, body)
      await edit()
      return comment
    }
  }

  test('keeps an edit made while the comment was posted', async () => {
    const host = target()
    duringComment(host, () => host.updateBody(12, 'Rewritten.'))
    expect((await run(host, jsonl(add))).results).toMatchObject([{ outcome: 'attached' }])
    expect((await issue(host, 12)).body).toBe(`${originMarker(url(2))}\nRewritten.`)
  })

  test('writes nothing more when the marker appeared meanwhile', async () => {
    const host = target()
    duringComment(host, () => host.updateBody(12, `${originMarker(url(2))}\nTheirs.`))
    expect((await run(host, jsonl(add))).results).toMatchObject([{ outcome: 'attached' }])
    expect(methods(host)).toEqual(['addComment', 'updateBody'])
    expect((await issue(host, 12)).body).toBe(`${originMarker(url(2))}\nTheirs.`)
  })

  const posted = 'The comment was added to #12, but its origin was not added to the body.'
  const distrust = (host: Host) => {
    const get = host.getIssues
    host.getIssues = async numbers => new Map([...(await get(numbers))].map(([n, i]) => [n, { ...i, trusted: false }]))
  }
  test.each([
    ['is closed', (host: Host) => host.closeIssue(12, 'completed'), 'into: #12 is closed'],
    ['has no room', (host: Host) => host.updateBody(12, 'x'.repeat(LIMIT)), 'into: #12 has no room for another origin'],
    ['is no longer trusted', distrust, 'into: #12 was opened from outside; import the line as its own item'],
  ])('fails, saying the comment is posted, when the issue meanwhile %s', async (_, edit, why) => {
    const host = target()
    duringComment(host, () => edit(host))
    const m = await run(host, jsonl(add))
    expect(m.results).toEqual([{ line: 1, outcome: 'failed', origin: url(2), reason: `${posted} ${why}` }])
    expect((await issue(host, 12)).body).not.toContain(url(2))
    expect(await host.listComments(12)).toHaveLength(1)
  })

  test('an untrusted comment with the same marker does not count', async () => {
    const host = target({}, { comments: { 12: [{ body: comment, trusted: false }] } })
    await run(host, jsonl(add))
    expect(methods(host)).toEqual(['addComment', 'updateBody'])
  })

  test('a long text is cut in the comment too', async () => {
    const host = target()
    await run(host, jsonl({ ...add, body: 'y'.repeat(70_000) }))
    const [added] = await host.listComments(12)
    expect(added!.body.length).toBeLessThanOrEqual(LIMIT)
    expect(added!.body).toEndWith(`\n\`\`\`\n\n${CUT}`)
  })

  test('the title keeps a web address whole and clickable', async () => {
    const host = target()
    await run(host, jsonl({ ...add, title: 'See https://example.com/a_b?x=1#top, _now_' }))
    const [added] = await host.listComments(12)
    expect(added!.body.split('\n')[3]).toBe('Also from: See https://example.com/a_b?x=1#\u200btop, _now_')
  })

  test.each([
    ['<!-- x'],
    ['Closes #3'],
    ['fixes o/r#3 and https://example.test/o/r/issues/4'],
    ['```'],
    ['<!-- ranni:origin https://example.com/i/9 -->'],
    ['&#35;3 `code @someone'],
    ['GH-3 <img src=x> ![p](https://example.test/o/r/pull/4)'],
  ])('the title %p stays one inert line', async title => {
    const host = target()
    await run(host, jsonl({ ...add, title, body: 'Kept visible' }))
    const [added] = await host.listComments(12)
    const ctx = { repo: host.repo, issueUrl: host.issueUrl }
    const heading = added!.body.split('\n')[3]!
    expect(heading).toStartWith('Also from: ')
    expect(heading).not.toContain('<!--')
    expect(heading).not.toContain('@someone')
    expect(heading).not.toContain('https://example.test')
    expect(heading).not.toContain('GH-3')
    expect(heading).not.toContain('<img')
    expect(heading).not.toContain('![')
    expect(mentionedRefs(added!.body, ctx)).toEqual([])
    expect(declaredRefs(added!.body, ctx)).toEqual([])
    expect(readMarkers(added!.body).origins).toEqual([url(2)])
    expect(added!.body.split('\n').slice(4)).toEqual(['', '```text', 'Kept visible', '```'])
  })
})

describe('a failing host', () => {
  const five = jsonl(...[1, 2, 3, 4, 5].map(n => ({ origin: url(n) })), { origin: 'nope' })

  test.each(['rate-limit', 'auth', 'network', 'moved'] as const)('%s stops the run; the same input again creates the rest', async kind => {
    const host = fakeHost({ failOn: failOn('createIssue', 3, kind) })
    const m = await run(host, five)
    expect(m.results.map(r => r.outcome)).toEqual(['created', 'created', 'failed', 'failed', 'failed', 'invalid'])
    expect(m.results.slice(2, 5).map(r => (r.outcome === 'failed' ? r.reason : ''))).toEqual([
      'It broke.',
      'not tried: the run stopped at line 3',
      'not tried: the run stopped at line 3',
    ])
    expect(host.writes).toHaveLength(3)
    const again = await run(host, five)
    expect(again.results.map(r => r.outcome)).toEqual(['skipped', 'skipped', 'created', 'created', 'created', 'invalid'])
    expect(await host.listOpenIssues()).toHaveLength(5)
  })

  test('any other error fails only its line', async () => {
    const host = fakeHost({ failOn: failOn('createIssue', 1, 'forbidden') })
    expect((await run(host, jsonl({ origin: url(1) }, { origin: url(2) }))).results.map(r => r.outcome)).toEqual(['failed', 'created'])
  })

  test('nothing is written after a read that stops the run', async () => {
    const host = fakeHost({ issues: [{ number: 12 }], failOn: failOn('listComments', 1, 'rate-limit') })
    const m = await run(host, jsonl({ origin: url(1), into: '#12' }, { origin: url(2) }))
    expect(m.results.map(r => r.outcome)).toEqual(['failed', 'failed'])
    expect(host.writes).toEqual([])
  })
})

describe('dry run', () => {
  test('reports the same outcomes and writes nothing', async () => {
    const host = fakeHost({ issues: [{ number: 12, body: marked(1) }] })
    const input = jsonl(
      { origin: url(1) }, { origin: url(2), waiting: 'Q?' }, { origin: url(2) }, { origin: url(3), into: '#12' }, { origin: url(4), into: '#99' },
    )
    const m = await run(host, input, true)
    expect(m.results).toEqual([
      { line: 1, outcome: 'skipped', id: '#12', url: 'https://example.test/o/r/issues/12', origin: url(1) },
      { line: 2, outcome: 'created', origin: url(2) },
      { line: 3, outcome: 'skipped', origin: url(2) },
      { line: 4, outcome: 'attached', id: '#12', url: 'https://example.test/o/r/issues/12', origin: url(3) },
      { line: 5, outcome: 'invalid', reason: 'into: #99 is not an issue of o/r' },
    ])
    expect(host.writes).toEqual([])
  })

  test('counts the markers it would add when it looks for room', async () => {
    const room = originMarker(url(2)).length + 1
    const host = fakeHost({ issues: [{ number: 12, body: 'x'.repeat(LIMIT - room) }] })
    const m = await run(host, jsonl({ origin: url(2), into: '#12' }, { origin: url(3), into: '#12' }), true)
    expect(m.results.map(r => r.outcome)).toEqual(['attached', 'invalid'])
  })
})

describe('ranni import command', () => {
  async function ranni(host: Host, args: string[], stdin?: string) {
    let out = ''
    let err = ''
    const io = { out: (t: string) => (out += t), err: (t: string) => (err += t), input: async () => stdin }
    const code = await main(['import', ...args], '/proj', io, { run: fakeRunner({}), connect: async () => host })
    return { code, out, err }
  }

  test('reports each line and exits 0', async () => {
    const r = await ranni(fakeHost(), [], jsonl({ origin: url(1) }, { origin: url(1) }))
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(r.out).toBe(
      `created  #1  https://example.test/o/r/issues/1  ${url(1)}\nskipped  ${url(1)}  already #1\n1 created, 1 skipped, 0 invalid.\n`,
    )
  })

  test('says a dry run wrote nothing', async () => {
    const r = await ranni(fakeHost(), ['--dry-run'], jsonl({ origin: url(1) }, { origin: url(1) }))
    expect(r.out).toBe(
      `would create  ${url(1)}\nskipped  ${url(1)}  same origin as an earlier line\n1 to create, 1 skipped, 0 invalid.\nDry run: nothing was written.\n`,
    )
  })

  test('exits 1 on an invalid or failed line', async () => {
    expect((await ranni(fakeHost(), [], 'oops')).code).toBe(1)
    const r = await ranni(fakeHost({ failOn: failOn('createIssue', 1) }), [], jsonl({ origin: url(1) }))
    expect(r.code).toBe(1)
    expect(r.out).toContain(`failed  line 1  ${url(1)}: It broke.\n0 created, 0 skipped, 0 invalid, 1 failed.\n`)
  })

  test('--json escapes what could reorder or drive a terminal', async () => {
    const origin = 'https://example.com/i/\u202e\u2066'
    const r = await ranni(fakeHost(), ['--json'], jsonl({ origin }))
    expect(r.out).toContain('\\u202e\\u2066')
    expect(JSON.parse(r.out)).toMatchObject({ formatVersion: 2, results: [{ outcome: 'created', origin }] })
    const human = await ranni(fakeHost(), [], jsonl({ origin, ['\u001b[2J']: 1 }))
    expect(human.out).not.toMatch(/[\u001b\u202e\u2066]/)
  })

  test('--kind is gone', async () => {
    const host = fakeHost()
    const r = await ranni(host, ['--kind', 'work'], jsonl({ origin: url(1) }))
    expect(r.code).toBe(1)
    expect(r.err).toContain('Unknown option --kind')
    expect(host.writes).toEqual([])
  })

  test('refuses to run without piped input', async () => {
    const r = await ranni(fakeHost(), [])
    expect(r.code).toBe(1)
    expect(r.err).toContain('reads JSON Lines from standard input')
  })
})
