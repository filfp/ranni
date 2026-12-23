import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../src/cli'
import { HostError, type HostService } from '../src/host/types'
import { WAITING_MARKER } from '../src/markers'
import { formatAge, renderHuman } from '../src/render'
import { buildStatus, parseId } from '../src/status'
import { fakeHost } from './fake-host'
import { fail, fakeRunner, ok } from './fakes'

const NOW = new Date('2026-06-10T12:00:00Z')
const DATE = '2026-06-01T12:00:00Z'
const repo = { host: 'example.test', owner: 'o', name: 'r' }

const issue = (number: number, extra: object = {}) => ({ number, createdAt: DATE, updatedAt: DATE, ...extra })
const pr = (number: number, extra: object = {}) => ({ number, updatedAt: DATE, ...extra })
const merged = { state: 'MERGED' as const, mergedAt: '2026-06-02T12:00:00Z' }
const branchLine = (name: string, date = DATE) => `refs/heads/${name}\ttip\t${date}\t`
const trailer = (sha: string, value: string, date = DATE) => `${sha}\x1f${date}\x1f${value}\x1e`

/** A repository at `/proj` with the given branch lines and log records. */
function git(o: { refs?: string[]; log?: string[] } = {}) {
  return fakeRunner({
    'git rev-parse --show-toplevel': ok('/proj\n'),
    'git for-each-ref': ok((o.refs ?? []).join('\n')),
    'git log': ok((o.log ?? []).join('\n')),
  })
}

const deps = (host: HostService, run = git()) => ({ run, now: NOW, cwd: '/proj', connect: async () => host })
const byNumber = <T extends { number: number }>(items: T[]) => new Map(items.map(i => [i.number, i]))

describe('the board', () => {
  const host = () =>
    fakeHost({
      issues: [
        issue(1, { labels: ['waiting'] }),
        issue(2),
        issue(3),
        issue(4),
        issue(5, { body: 'After #2, #1 and #3, not #5, #99 or other/repo#2.\n\n```\n#4\n```', title: 'Then #6' }),
        issue(6),
      ],
      comments: { 1: [{ body: `${WAITING_MARKER}\n\nWhich database?\nMore detail.` }] },
      pullRequests: [
        pr(11, { title: 'Ready (#2)', ...merged }),
        pr(12, { head: 'issue/3-x', reviewDecision: 'CHANGES_REQUESTED', failingChecks: 1, unresolvedThreads: 2 }),
        pr(13, { body: 'Closes #4', base: 'dev', mergeCommit: 'abc', ...merged }),
      ],
      onBranch: { abc: false },
    })

  test('gives one item per label, in board order', async () => {
    const m = await buildStatus(deps(host(), git({ refs: [branchLine('issue/5-y')] })), [])
    expect(m.items.map(i => [i.number, i.label])).toEqual([
      [1, 'waiting'], [2, 'ready-to-close'], [3, 'in-review'], [4, 'landing'], [5, 'in-flight'], [6, 'not-started'],
    ])
    expect(m).toMatchObject({ formatVersion: 2, root: '/proj', repo, defaultBranch: 'main', notes: [], untracked: [] })
    const by = byNumber(m.items)
    expect(by.get(1)!.waiting).toBe('Which database?')
    expect(by.get(2)!.waiting).toBeUndefined()
    expect(by.get(2)!.pullRequests).toMatchObject([{ number: 11, closes: false, landing: 'landed', baseRef: 'main' }])
    expect(by.get(4)!.pullRequests).toMatchObject([{ number: 13, closes: true, landing: 'merged', baseRef: 'dev' }])
    expect(by.get(5)!.links).toEqual([
      { id: '#2', title: 'Issue 2', label: 'ready-to-close' },
      { id: '#1', title: 'Issue 1', label: 'waiting' },
      { id: '#3', title: 'Issue 3', label: 'in-review' },
    ])
    expect(by.get(6)).toMatchObject({
      id: '#6', title: 'Issue 6', url: 'https://example.test/o/r/issues/6', author: 'dev', trusted: true,
      created: DATE, createdAgeSeconds: 9 * 86400, lastActivity: DATE, ageSeconds: 9 * 86400, branches: [], trailerCommits: 0,
    })

    const text = renderHuman(m)
    expect(text).toContain('o/r · 6 items · default branch main')
    expect(text).toContain('Waiting on you (1)\n  #1  Issue 1')
    expect(text).toContain('? Which database?')
    expect(text).toContain('PR #11 merged, does not say it completes this')
    expect(text).toContain('PR #12 changes requested · 2 unresolved threads · 1 failing check')
    expect(text).toContain('Landing (1)')
    expect(text).toContain('PR #13 via dev')
    expect(text).toContain('1 branch')
    expect(text).toContain('→ #3 in review')
    expect(text).not.toContain('from outside')
  })

  test('a landed pull request says so only when it does not complete the issue', async () => {
    const host = fakeHost({
      issues: [issue(1)],
      pullRequests: [pr(2, { title: 'Part (#1)', ...merged }), pr(3, { body: 'Closes #1', ...merged })],
    })
    const m = await buildStatus(deps(host), [])
    expect(m.items[0]!.label).toBe('ready-to-close')
    const lines = renderHuman(m).split('\n').map(l => l.trim())
    expect(lines).toContain('PR #2 merged, does not say it completes this')
    expect(lines).toContain('PR #3 merged')
  })

  test('a doubtful landing puts the item under landing and asks to check by hand', async () => {
    const host = fakeHost({
      issues: [issue(1)],
      pullRequests: [
        pr(2, { body: 'Refs #1', base: 'dev', mergeCommit: 'abc', ...merged }),
        pr(3, { head: 'dev', ...merged, mergedAt: '2026-06-03T12:00:00Z' }),
      ],
      onBranch: { abc: false },
    })
    const m = await buildStatus(deps(host), [])
    expect(m.items[0]).toMatchObject({ label: 'landing', pullRequests: [{ number: 2, landing: 'doubt' }] })
    expect(renderHuman(m)).toContain('PR #2 via dev · check by hand')
  })

  test('an open pull request beside a landed one reads in review', async () => {
    const host = fakeHost({ issues: [issue(1)], pullRequests: [pr(2, { body: 'Closes #1', ...merged }), pr(3, { body: 'Refs #1' })] })
    const m = await buildStatus(deps(host), [])
    expect(m.items[0]!.label).toBe('in-review')
  })

  test('a branch alone, or a commit trailer alone, is in flight', async () => {
    const host = fakeHost({ issues: [issue(12), issue(13)] })
    const run = git({ refs: [branchLine('issue/12-x', '2026-06-08T12:00:00Z')], log: [trailer('c', '#13', '2026-06-09T12:00:00Z')] })
    const m = await buildStatus(deps(host, run), [])
    expect(m.items.map(i => [i.number, i.label, i.lastActivity])).toEqual([
      [13, 'in-flight', '2026-06-09T12:00:00Z'],
      [12, 'in-flight', '2026-06-08T12:00:00Z'],
    ])
    expect(m.items[1]!.branches).toEqual([{ name: 'issue/12-x', remote: false, date: '2026-06-08T12:00:00Z' }])
    expect(m.items[0]!.trailerCommits).toBe(1)
    expect(renderHuman(m)).toContain('1 trailer commit')
  })

  test('last activity counts the tied pull requests and the issue itself', async () => {
    const host = fakeHost({
      issues: [issue(1, { updatedAt: '2026-06-05T12:00:00Z' }), issue(2)],
      pullRequests: [pr(3, { body: 'Refs #2', updatedAt: '2026-06-07T12:00:00Z' })],
    })
    const m = byNumber((await buildStatus(deps(host), [])).items)
    expect(m.get(1)!.lastActivity).toBe('2026-06-05T12:00:00Z')
    expect(m.get(2)!.lastActivity).toBe('2026-06-07T12:00:00Z')
  })

  test('the question is the newest trusted one, and empty when there is none', async () => {
    const host = fakeHost({
      issues: [issue(1, { labels: ['Waiting'] }), issue(2, { labels: ['waiting'] })],
      comments: {
        1: [
          { body: `${WAITING_MARKER}\nOld?`, createdAt: '2026-06-02T00:00:00Z' },
          { body: `${WAITING_MARKER}\nKept?`, createdAt: '2026-06-03T00:00:00Z' },
          { body: `${WAITING_MARKER}\nForged?`, trusted: false, createdAt: '2026-06-04T00:00:00Z' },
        ],
      },
    })
    const m = byNumber((await buildStatus(deps(host), [])).items)
    expect(m.get(1)).toMatchObject({ label: 'waiting', waiting: 'Kept?' })
    expect(m.get(2)).toMatchObject({ label: 'waiting', waiting: '' })
    expect(renderHuman(await buildStatus(deps(host), []))).toContain('(no question written)')
  })

  test('reads comments only of waiting issues, a few at a time, and fails when one cannot be read', async () => {
    const issues = Array.from({ length: 20 }, (_, i) => issue(i + 1, i < 12 ? { labels: ['waiting'] } : {}))
    const host = fakeHost({ issues })
    let running = 0
    let peak = 0
    const read: number[] = []
    const listComments = host.listComments
    host.listComments = async n => {
      read.push(n)
      peak = Math.max(peak, ++running)
      await Bun.sleep(1)
      running--
      return listComments(n)
    }
    await buildStatus(deps(host), [])
    expect(read.sort((a, b) => a - b)).toEqual(issues.slice(0, 12).map(i => i.number))
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(5)

    const failing = fakeHost({ issues, failOn: m => (m === 'listComments' ? new HostError('network', 'No network.') : undefined) })
    await expect(buildStatus(deps(failing), [])).rejects.toThrow('No network.')
  })

  test('origins and trust come from the issue author', async () => {
    const body = '<!-- ranni:origin https://e.x/1 -->\n<!-- ranni:origin https://e.x/2 -->\n\nText'
    const host = fakeHost({ issues: [issue(1, { body }), issue(2, { body, author: 'stranger', trusted: false })] })
    const m = await buildStatus(deps(host), [])
    const by = byNumber(m.items)
    expect(by.get(1)!.origins).toEqual(['https://e.x/1', 'https://e.x/2'])
    expect(by.get(2)).toMatchObject({ author: 'stranger', trusted: false })
    expect(by.get(2)!.origins).toBeUndefined()
    expect(renderHuman(m)).toMatch(/#2 {2}Issue 2 .*from outside/)
  })

  test('says when a pull request listing is truncated', async () => {
    const pullRequests = Array.from({ length: 201 }, (_, i) => pr(100 + i, { state: 'CLOSED' }))
    const m = await buildStatus(deps(fakeHost({ pullRequests })), [])
    expect(m.notes).toEqual(['The pull request listing of o/r stopped at 200, so older ones are missing and landed work may look unlanded.'])
  })

  test('strips control characters from text written by others', async () => {
    const evil = '\x1b]0;x\x07\x1b[2J\x9b31m\u202e'
    const host = fakeHost({
      issues: [issue(1, { title: `A${evil}B`, labels: ['waiting'] }), issue(2, { body: '#1' })],
      comments: { 1: [{ body: `${WAITING_MARKER}\nC${evil}D?` }] },
      pullRequests: [pr(3, { title: `E${evil}F`, head: `g${evil}h`, author: `i${evil}j` })],
    })
    const run = git({ refs: [branchLine(`issue/2-${evil}`)] })
    const text = renderHuman(await buildStatus(deps(host, run), []))
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/)
    expect(text).toContain('A]0;x[2J31mB')
    expect(text).toContain('C]0;x[2J31mD?')
    expect(text).toContain('E]0;x[2J31mF')
  })
})

describe('narrowing by id', () => {
  const host = () => fakeHost({ issues: [issue(11), issue(12, { body: '#11' }), issue(9, { state: 'closed' })], pullRequests: [pr(20)] })

  test('takes 12 or #12, shows one item and no untracked pull requests', async () => {
    for (const id of ['12', '#12']) {
      const m = await buildStatus(deps(host()), [parseId(id)])
      expect(m.items.map(i => i.number)).toEqual([12])
      expect(m.items[0]!.links.map(l => l.id)).toEqual(['#11'])
      expect(m.untracked).toEqual([])
    }
  })
  test('a closed or unknown number fails', async () => {
    for (const n of [9, 77]) {
      await expect(buildStatus(deps(host()), [n])).rejects.toThrow(`#${n} is not an open issue of o/r.`)
    }
  })
  test('parseId refuses anything else', () => {
    expect(parseId('#123')).toBe(123)
    for (const bad of ['', '#', '0', '12a', '##1', '-1', 'TICKET-1', '9'.repeat(30)]) {
      expect(() => parseId(bad)).toThrow(/not an issue id/)
    }
  })
})

describe('pull requests tied to no issue', () => {
  test('are the open ones by people whose ties name no issue, newest first', async () => {
    const host = fakeHost({
      issues: [issue(1), issue(2, { state: 'closed' })],
      pullRequests: [
        pr(10, { title: 'Tied (#1)' }),
        pr(11, { body: 'Closes #2' }),
        pr(12, { title: 'Fixes item #500', head: 'fix/login', author: 'bia', reviewDecision: 'APPROVED', unresolvedThreads: 1, updatedAt: '2026-06-09T12:00:00Z' }),
        pr(13, { title: 'Older', isDraft: true, author: 'caio' }),
        pr(14, { title: 'Bump', authorIsBot: true }),
        pr(15, { title: 'Landed', ...merged }),
        pr(16, { title: 'Thrown away', state: 'CLOSED' }),
        pr(17, { title: 'Huge #99999999999' }),
      ],
    })
    const asked: number[][] = []
    const getIssues = host.getIssues
    host.getIssues = numbers => (asked.push(numbers), getIssues(numbers))
    const m = await buildStatus(deps(host), [])
    expect(m.untracked.map(p => p.number)).toEqual([12, 13, 17])
    expect(m.untracked[0]).toMatchObject({ author: 'bia', head: 'fix/login', reviewDecision: 'APPROVED', unresolvedThreads: 1, ageSeconds: 86400 })
    expect(m.untracked[0]).not.toHaveProperty('body')
    expect(m.untracked[0]).not.toHaveProperty('repo')
    expect(asked.map(a => a.toSorted((x, y) => x - y))).toEqual([[2, 500]])
    const text = renderHuman(m)
    expect(text).toContain('Pull requests with no issue (3)')
    expect(text).toContain('#12  Fixes item #500  ·  @bia  ·  1d')
    expect(text).toContain('fix/login  ·  approved · 1 unresolved thread')
    expect(text).toContain('(draft)')
  })

  const naming = (from: number, count: number) => Array.from({ length: count }, (_, i) => `#${from + i}`).join(' ')
  const spied = (host: ReturnType<typeof fakeHost>) => {
    const asked: number[][] = []
    const getIssues = host.getIssues
    host.getIssues = numbers => (asked.push(numbers), getIssues(numbers))
    return asked
  }

  test('one that names more than 50 numbers is listed without any lookup, and still counts where it is tied', async () => {
    const host = fakeHost({
      issues: [issue(1)],
      pullRequests: [pr(9001, { title: naming(100, 8000) }), pr(9002, { title: `#1 ${naming(100, 60)}` })],
    })
    const asked = spied(host)
    const m = await buildStatus(deps(host), [])
    expect(asked).toEqual([])
    expect(m.untracked.map(p => p.number)).toEqual([9001])
    expect(m.items[0]!.pullRequests.map(p => p.number)).toEqual([9002])
    expect(m.notes).toEqual([])
  })

  test('at most 500 numbers are looked up in one run, and a note names the pull requests left out', async () => {
    // Newest first: 1 to 10 fill the limit, 11 and 12 do not fit, 13 repeats numbers already asked.
    const listed = (number: number, title: string) =>
      pr(number, { title, updatedAt: `2026-06-01T12:00:${String(60 - number).padStart(2, '0')}Z` })
    const host = fakeHost({
      issues: [issue(1000, { state: 'closed' }), issue(1500, { state: 'closed' })],
      pullRequests: [
        ...Array.from({ length: 12 }, (_, i) => listed(i + 1, naming(1000 + i * 50, 50))),
        listed(13, naming(1000, 3)),
      ],
    })
    const asked = spied(host)
    const m = await buildStatus(deps(host), [])
    expect(asked.flat()).toHaveLength(500)
    // #1 and #11 name a closed issue; only the first was looked up.
    expect(m.untracked.map(p => p.number)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(m.notes).toEqual([
      'One run looks up at most 500 issue numbers from pull requests, so those of #11 and #12 were not looked up. They are listed with no issue.',
    ])
  })

  test('show even with no open issue', async () => {
    const m = await buildStatus(deps(fakeHost({ pullRequests: [pr(1)] })), [])
    expect(renderHuman(m)).toContain('No open issues.')
    expect(renderHuman(m)).toContain('Pull requests with no issue (1)')
  })
})

describe('submodules', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))

  function setup(o: { checkedOut?: boolean; sub?: HostService } = {}) {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'ranni-sub-')))
    dirs.push(top)
    writeFileSync(join(top, '.gitmodules'), '')
    const dir = join(top, 'apps/backend')
    mkdirSync(dir, { recursive: true })
    const root = fakeHost({ issues: [issue(12), issue(13), issue(14)] })
    const sub =
      o.sub ??
      fakeHost({
        repo: { ...repo, name: 'backend' },
        defaultBranch: 'master',
        pullRequests: [
          pr(8, { body: 'Closes o/r#12', base: 'master', ...merged }),
          pr(9, { body: 'Closes #13', head: 'issue/13-own' }),
          pr(10, { title: 'Loose', base: 'master' }),
        ],
      })
    const run = fakeRunner({
      'git config -z --file .gitmodules': ok('submodule.backend.path\napps/backend\0'),
      'git rev-parse --show-toplevel': (_a, cwd) => ok(cwd === dir && o.checkedOut !== false ? `${dir}\n` : `${top}\n`),
      'git for-each-ref': (_a, cwd) => ok(cwd === dir ? branchLine('issue/14-own') : ''),
      'git log': (_a, cwd) => ok(cwd === dir ? [trailer('a', '#13'), trailer('b', 'o/r#14')].join('\n') : ''),
    })
    const connected: string[] = []
    const connect = async (cwd: string) => (connected.push(cwd), cwd === dir ? sub : root)
    return { deps: { run, now: NOW, cwd: top, connect }, connected, dir }
  }

  test('a full reference to the root counts its work; its own numbers do not', async () => {
    const m = await buildStatus(setup().deps, [])
    const by = byNumber(m.items)
    expect(by.get(12)).toMatchObject({ label: 'ready-to-close', pullRequests: [{ number: 8, repo: 'apps/backend', closes: true, landing: 'landed' }] })
    expect(by.get(13)).toMatchObject({ label: 'not-started', pullRequests: [], branches: [] })
    expect(by.get(14)).toMatchObject({ label: 'in-flight', trailerCommits: 1, branches: [] })
    // #9 names only the submodule's own issue, so this board does not track it.
    expect(m.untracked.map(p => [p.number, p.repo])).toEqual([[9, 'apps/backend'], [10, 'apps/backend']])
    expect(m.notes).toEqual([])
    expect(renderHuman(m)).toContain('PR apps/backend#8 merged')
  })

  test('one that is not checked out is a note, and is never asked about', async () => {
    const s = setup({ checkedOut: false })
    const m = await buildStatus(s.deps, [])
    expect(m.notes).toEqual(['Submodule apps/backend is not checked out, so its branches, commits and pull requests are missing.'])
    expect(s.connected).toEqual([s.deps.cwd])
    expect(s.deps.run.calls.filter(c => c.args[0] === 'log')).toHaveLength(1)
  })

  test('one whose host fails is a note, and exit status 0', async () => {
    for (const method of ['readRepository', 'listPullRequests']) {
      const sub = fakeHost({ failOn: m => (m === method ? new HostError('forbidden', 'No access.') : undefined) })
      const s = setup({ sub })
      let out = ''
      const code = await main(['status', '--json'], s.deps.cwd, { out: t => (out += t), err: () => {} }, { run: s.deps.run, connect: s.deps.connect })
      expect(code).toBe(0)
      expect(JSON.parse(out).notes).toEqual(['Submodule apps/backend: its branches, commits and pull requests are missing. No access.'])
    }
  })
})

describe('failed Git reads', () => {
  test('a failed log is a note', async () => {
    const run = fakeRunner({
      'git rev-parse --show-toplevel': ok('/proj\n'),
      'git for-each-ref': ok(branchLine('issue/1-x')),
      'git log': fail('fatal: bad object', 128),
    })
    const m = await buildStatus(deps(fakeHost({ issues: [issue(1)] }), run), [])
    expect(m.notes).toEqual(['Git evidence unavailable: git log failed, so commits are missing (fatal: bad object).'])
    expect(m.items[0]!.label).toBe('in-flight')
  })

  function project(replies: Parameters<typeof fakeRunner>[0], hosts: (dir: string) => HostService, paths = ['apps/backend']) {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'ranni-proj-')))
    afterAll(() => rmSync(top, { recursive: true, force: true }))
    writeFileSync(join(top, '.gitmodules'), '')
    for (const p of paths) mkdirSync(join(top, p), { recursive: true })
    const run = fakeRunner({
      'git config': ok(paths.map(p => `submodule.${p}.path\n${p}\0`).join('')),
      'git rev-parse --show-toplevel': (_a, cwd) => ok(`${cwd}\n`),
      'git for-each-ref': ok(''),
      'git log': ok(''),
      ...replies,
    })
    return { run, now: NOW, cwd: top, connect: async (cwd: string) => hosts(cwd.slice(top.length + 1)) }
  }
  const sub = (name: string, extra: Parameters<typeof fakeHost>[0] = {}) => fakeHost({ repo: { ...repo, name }, ...extra })

  test("a submodule's failed Git read is a note naming it", async () => {
    const root = fakeHost()
    const backend = sub('backend')
    const d = project(
      { 'git for-each-ref': (_a, cwd) => (cwd?.endsWith('backend') ? fail('fatal: broken', 128) : ok('')) },
      dir => (dir ? backend : root),
    )
    expect((await buildStatus(d, [])).notes).toEqual(['Submodule apps/backend: Git evidence unavailable: not a Git repository (fatal: broken).'])
  })

  test('a .gitmodules Git cannot read is a note', async () => {
    const root = fakeHost()
    const d = project({ 'git config': fail('fatal: bad config line 1', 128) }, () => root)
    expect((await buildStatus(d, [])).notes).toEqual([
      'Submodules could not be listed, so their evidence is missing: git could not read .gitmodules (fatal: bad config line 1).',
    ])
  })

  test('a repository read twice counts its pull requests once, and the root wins', async () => {
    const root = fakeHost({ issues: [issue(1)], pullRequests: [pr(2, { body: 'Refs #1' }), pr(3)] })
    const same = fakeHost({ repo: { ...repo, owner: 'O', name: 'R' }, pullRequests: [pr(2, { body: 'Refs #1' }), pr(3)] })
    const lib = () => sub('lib', { pullRequests: [pr(4, { body: 'Refs o/r#1' }), pr(5)] })
    const hosts: Record<string, HostService> = { '': root, mirror: same, one: lib(), two: lib() }
    const m = await buildStatus(project({}, dir => hosts[dir]!, ['mirror', 'one', 'two']), [])
    expect(m.items[0]!.pullRequests.map(p => [p.number, p.repo])).toEqual([[2, undefined], [4, 'one']])
    expect(m.untracked.map(p => [p.number, p.repo]).sort()).toEqual([[3, undefined], [5, 'one']])
  })

  test("a stack names its target unless it is the repository's own default branch", async () => {
    const stacked = (number: number, base: string, target: string, extra: object = {}) =>
      pr(number, { head: `h${number}`, base, stack: { number: 7, position: 2, size: 3, base: target }, ...extra })
    const root = fakeHost({
      issues: [issue(1)],
      pullRequests: [stacked(2, 'part', 'main', { body: 'Refs #1' }), stacked(3, 'dev', 'dev', { body: 'Refs #1' }), stacked(4, 'part', 'main')],
    })
    const backend = sub('backend', {
      defaultBranch: 'master',
      pullRequests: [stacked(5, 'part', 'master', { body: 'Refs o/r#1' }), stacked(6, 'main', 'main', { body: 'Refs o/r#1' }), stacked(8, 'part', 'master')],
    })
    const m = await buildStatus(project({}, dir => (dir ? backend : root)), [])
    const lines = renderHuman(m).split('\n').map(l => l.trim())
    expect(lines).toContain('PR #2 stack #7 2 of 3')
    expect(lines).toContain('PR #3 stack #7 2 of 3 onto dev')
    expect(lines).toContain('PR apps/backend#5 stack #7 2 of 3')
    expect(lines).toContain('PR apps/backend#6 stack #7 2 of 3 onto main')
    expect(lines).toContain('h4  ·  stack #7 2 of 3')
    expect(lines).toContain('h8  ·  stack #7 2 of 3')
  })
})

describe('the status command', () => {
  async function status(args: string[], host: HostService) {
    let out = ''
    let err = ''
    const code = await main(['status', ...args], '/proj', { out: t => (out += t), err: t => (err += t) }, { run: git(), connect: async () => host })
    return { code, out, err }
  }

  test('a failing root host exits 1 with its message only', async () => {
    const host = fakeHost({ failOn: m => (m === 'listOpenIssues' ? new HostError('auth', 'No token.') : undefined) })
    expect(await status([], host)).toEqual({ code: 1, out: '', err: 'ranni: No token.\n' })
  })
  test('turned off issues say so', async () => {
    const host = fakeHost()
    host.readRepository = async () => ({ defaultBranch: 'main', issuesEnabled: false })
    expect(await status([], host)).toEqual({ code: 1, out: '', err: 'ranni: Issues are turned off in o/r.\n' })
  })
  test('narrows by id and rejects --kind', async () => {
    const host = fakeHost({ issues: [issue(1), issue(2)] })
    const r = await status(['#2', '--json'], host)
    expect(JSON.parse(r.out).items.map((i: { id: string }) => i.id)).toEqual(['#2'])
    expect((await status(['--kind', 'work'], host)).err).toBe('ranni: Unknown option --kind.\n')
    expect((await status(['--kind=work'], host)).err).toBe('ranni: Unknown option --kind=work.\n')
  })
  test('--json escapes what a terminal would act on, without changing the data', async () => {
    const title = 'a\x7f\x80\x9b\x9f\u061c\u200e\u200f\u202a\u202e\u2066\u2069\x1bz é'
    const r = await status(['--json'], fakeHost({ issues: [issue(1, { title })] }))
    expect(r.out).not.toMatch(/[\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/)
    expect(r.out).toContain('a\\u007f\\u0080\\u009b')
    expect(JSON.parse(r.out).items[0].title).toBe(title)
  })
  test('formats ages', () => {
    expect(formatAge(30)).toBe('now')
    expect(formatAge(3 * 3600)).toBe('3h')
    expect(formatAge(3 * 86400)).toBe('3d')
    expect(formatAge(30 * 86400)).toBe('4w')
  })
})
