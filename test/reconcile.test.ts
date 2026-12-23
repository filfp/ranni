import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../src/cli'
import { tiedIssues } from '../src/evidence'
import { HostError, type HostComment, type HostIssue, type HostPullRequest, type HostService } from '../src/host/types'
import type { Landing } from '../src/landing'
import { NOTE_MARKER, WAITING_MARKER } from '../src/markers'
import { waitItem } from '../src/item'
import { answerTo, judge, runReconcile, type Verdict, type WarningCode } from '../src/reconcile'
import { fakeHost } from './fake-host'
import { fail, fakeRunner, ok } from './fakes'

const NOW = new Date('2026-06-20T12:00:00Z')
const repo = { host: 'example.test', owner: 'o', name: 'r' }
const day = (n: number) => `2026-06-${String(n).padStart(2, '0')}T12:00:00Z`

const issue = (number: number, extra: object = {}) => ({ number, createdAt: day(1), updatedAt: day(1), ...extra })
const pr = (number: number, extra: object = {}) => ({ number, updatedAt: day(3), ...extra })
const merged = (number: number, extra: object = {}) =>
  pr(number, { state: 'MERGED', mergedAt: day(3), body: 'Closes #1', ...extra })

const noGit = () => fakeRunner({ 'git rev-parse --show-toplevel': ok('/proj\n') })
const deps = (host: HostService, run = noGit()) => ({ run, now: NOW, cwd: '/proj', connect: async () => host })
const reconcile = (host: HostService, dryRun = false) => runReconcile(deps(host), { dryRun })
const methods = (host: ReturnType<typeof fakeHost>) => host.writes.map(w => w.method)

describe('judge', () => {
  const full = (n: number, extra: object = {}): HostPullRequest => ({
    number: n, title: '', body: '', url: '', state: 'MERGED', head: `b${n}`, base: 'main', sameRepo: true, author: 'dev',
    authorIsBot: false, updatedAt: day(3), mergedAt: day(3), isDraft: false, reviewDecision: '', failingChecks: 0, ...extra,
  })
  const anIssue = (extra: Partial<HostIssue> = {}): HostIssue => ({
    number: 1, title: 'x', body: '', url: '', state: 'open', labels: [], author: 'dev', trusted: true,
    createdAt: day(1), updatedAt: day(1), ...extra,
  })
  const landed = (n: number, at: string | undefined = day(3)): [number, Landing] => [n, { state: 'landed', at, via: [n] }]
  const ties = (...prs: HostPullRequest[]) =>
    prs.flatMap(pr =>
      tiedIssues(pr, repo, { repo, issueUrl: fakeHost().issueUrl }).filter(t => t.number === 1).map(({ closes }) => ({ pr, closes })))
  const closes = (n: number, extra: object = {}) => full(n, { body: 'Closes #1', ...extra })
  const refs = (n: number, extra: object = {}) => full(n, { body: 'Refs #1', ...extra })
  const verdict = (prs: HostPullRequest[], landings: [number, Landing][], extra: Partial<HostIssue> = {}, elsewhere: string[] = []) =>
    judge(anIssue(extra), ties(...prs), new Map(landings), elsewhere)
  const warning = (code: WarningCode, prs: number[], elsewhere: string[] = []): Verdict => ({ action: 'warn', code, prs, elsewhere })

  test('close: every completing pull request landed', () => {
    expect(verdict([closes(9), closes(8)], [landed(9), [8, { state: 'landed', at: day(3), via: [8, 20, 21] }]])).toEqual({
      action: 'close', provedBy: [{ pr: 8, via: [20, 21] }, { pr: 9, via: [] }],
    })
  })

  test('none: a pull request merged into dev that has not landed', () => {
    expect(verdict([closes(9, { base: 'dev' })], [[9, { state: 'merged' }]])).toEqual({ action: 'none' })
    expect(verdict([refs(9, { base: 'dev' })], [[9, { state: 'merged' }]])).toEqual({ action: 'none' })
    expect(verdict([], [])).toEqual({ action: 'none' })
  })

  const none: Verdict = { action: 'none' }
  const notLanded: [string, HostPullRequest[], [number, Landing][]][] = [
    ['no pull request', [], []],
    ['completing work not landed yet', [closes(9, { base: 'dev' })], [[9, { state: 'merged' }]]],
    ['a doubt', [closes(9, { base: 'dev' })], [[9, { state: 'doubt', via: [9, 10] }]]],
    ['landed work that completes nothing', [refs(9)], [landed(9)]],
    ['a completing one closed without merging', [closes(9, { state: 'CLOSED' })], []],
  ]

  test('waiting, before anything else, once completing work landed', () => {
    expect(verdict([closes(9), refs(10, { state: 'OPEN' })], [landed(9)], { labels: ['Waiting'] })).toEqual(warning('waiting', []))
  })

  test.each(notLanded)('waiting with %s is the normal state of work', (_, prs, landings) => {
    expect(verdict(prs, landings, { labels: ['waiting'] })).toEqual(none)
  })

  test('open-pr: an open tied pull request, here or in a submodule, once completing work landed', () => {
    expect(verdict([closes(9), refs(10, { state: 'OPEN' })], [landed(9)])).toEqual(warning('open-pr', [10]))
    expect(verdict([closes(9)], [landed(9)], {}, ['o/sub#4'])).toEqual(warning('open-pr', [], ['o/sub#4']))
  })

  test.each(notLanded)('an open pull request with %s is the normal state of work', (_, prs, landings) => {
    expect(verdict([...prs, closes(20, { state: 'OPEN' })], landings)).toEqual(none)
    expect(verdict(prs, landings, {}, ['o/sub#4'])).toEqual(none)
  })

  test('closed-unmerged: its only pull requests were closed without merging', () => {
    expect(verdict([closes(9, { state: 'CLOSED' })], [])).toEqual(warning('closed-unmerged', [9]))
  })

  test('a closed one beside one that landed does not stop the close', () => {
    expect(verdict([closes(9), closes(10, { state: 'CLOSED' })], [landed(9)])).toMatchObject({ action: 'close' })
  })

  test('no-keyword: tied work landed and none says it completes the issue', () => {
    expect(verdict([refs(9)], [landed(9)])).toEqual(warning('no-keyword', [9]))
  })

  test('edited-after-merge: an edit at the merge time, or at an unknown time, counts', () => {
    expect(verdict([closes(9, { bodyEditedAt: day(3) })], [landed(9)])).toEqual(warning('edited-after-merge', [9]))
    expect(verdict([closes(9, { bodyEditedAt: 'unknown' })], [landed(9)])).toEqual(warning('edited-after-merge', [9]))
    expect(verdict([closes(9, { bodyEditedAt: day(2), mergedAt: undefined })], [landed(9)])).toEqual(warning('edited-after-merge', [9]))
  })

  test('edited-after-merge; edited before the merge, it closes', () => {
    expect(verdict([closes(9, { bodyEditedAt: day(4) })], [landed(9)])).toEqual(warning('edited-after-merge', [9]))
    expect(verdict([closes(9, { bodyEditedAt: day(2) })], [landed(9)])).toMatchObject({ action: 'close' })
  })

  test('doubt', () => {
    expect(verdict([closes(9)], [[9, { state: 'doubt', via: [9, 10] }]])).toEqual(warning('doubt', [9]))
  })

  test('partial: some completing pull requests landed, others did not', () => {
    expect(verdict([closes(9), closes(10, { base: 'dev' })], [landed(9), [10, { state: 'merged' }]])).toEqual(
      warning('partial', [10]),
    )
  })

  test('reopened after the work landed, or at an unknown landing time', () => {
    expect(verdict([closes(9)], [landed(9)], { reopenedAt: day(4) })).toEqual(warning('reopened', [9]))
    expect(verdict([closes(9)], [landed(9)], { reopenedAt: day(2) })).toMatchObject({ action: 'close' })
    expect(verdict([closes(9)], [[9, { state: 'landed', via: [9] }]], { reopenedAt: day(2) })).toEqual(warning('reopened', [9]))
  })
})

describe('answerTo', () => {
  const comment = (body: string, at: number, extra: Partial<HostComment> = {}): HostComment => ({
    body, createdAt: day(at), author: 'dev', authorIsBot: false, trusted: true, url: '', ...extra,
  })
  const question = comment(`${WAITING_MARKER}\nWhich?`, 3)

  test('a trusted reply after the question answers it', () => {
    const reply = comment('The first.', 4)
    expect(answerTo([question, reply, comment('And more.', 5)])).toEqual(reply)
  })

  test.each([
    ['an untrusted one', comment('The first.', 4, { trusted: false })],
    ['one before the question', comment('The first.', 2)],
    ['one with a Ranni marker', comment(`${NOTE_MARKER}\nThe first.`, 4)],
    ['an empty one', comment(' \n ', 4)],
    ["a bot's", comment('This issue is stale.', 4, { authorIsBot: true })],
    ["a stranger's newer question alone", comment(`${WAITING_MARKER}\nSure?`, 4, { trusted: false })],
  ])('%s does not', (_, reply) => {
    expect(answerTo([reply, question])).toBeUndefined()
  })

  test('with no marked question there is no answer', () => {
    expect(answerTo([comment('The first.', 4)])).toBeUndefined()
    expect(answerTo([comment(`${WAITING_MARKER}\nWhich?`, 3, { trusted: false }), comment('The first.', 4)])).toBeUndefined()
  })

  test('a reply after a newer question by a stranger is no answer', () => {
    const theirs = comment(`${WAITING_MARKER}\nSure?`, 4, { trusted: false })
    expect(answerTo([question, theirs, comment('Yes.', 5)])).toBeUndefined()
    expect(answerTo([{ ...theirs, createdAt: day(2) }, question, comment('Yes.', 5)])).toBeDefined()
  })

  test("a bot may ask the question", () => {
    expect(answerTo([{ ...question, authorIsBot: true }, comment('The first.', 4)])).toBeDefined()
  })

  test('the newest question counts', () => {
    expect(answerTo([question, comment('The first.', 4), comment(`${WAITING_MARKER}\nSure?`, 5)])).toBeUndefined()
  })
})

describe('runReconcile', () => {
  test('closes, then comments with the proving pull requests', async () => {
    const host = fakeHost({
      issues: [issue(1), issue(2)],
      pullRequests: [
        merged(8, { base: 'dev', mergeCommit: 'abc' }),
        merged(9, { body: '', head: 'dev', title: 'Release', mergedAt: day(4) }),
        merged(10, { body: 'Closes #2' }),
      ],
      onBranch: { abc: true },
    })
    const m = await reconcile(host)
    expect(host.writes).toEqual([
      { method: 'closeIssue', args: [1, 'completed'] },
      { method: 'addComment', args: [1, '<!-- ranni:reconcile -->\nClosed by `ranni reconcile`: #8 reached `main` through #9.'] },
      { method: 'closeIssue', args: [2, 'completed'] },
      { method: 'addComment', args: [2, '<!-- ranni:reconcile -->\nClosed by `ranni reconcile`: #10 is on `main`.'] },
    ])
    expect(m).toEqual({
      formatVersion: 1, dryRun: false, answered: [], warnings: [], failed: [], notes: [],
      closed: [{ id: '#1', provedBy: [{ pr: 8, via: [9] }] }, { id: '#2', provedBy: [{ pr: 10, via: [] }] }],
    })
  })

  const answeredHost = () =>
    fakeHost({
      issues: [issue(1, { labels: ['Waiting'] }), issue(2, { labels: ['waiting'] })],
      comments: {
        1: [{ body: `${WAITING_MARKER}\nWhich?`, createdAt: day(2) }, { body: 'The first.', author: 'ana', createdAt: day(3) }],
        2: [{ body: `${WAITING_MARKER}\nWhich?`, createdAt: day(2) }],
      },
      pullRequests: [merged(9, { body: 'Closes #1\nCloses #2' })],
    })

  test('an answered issue loses the label and is judged as not waiting', async () => {
    const host = answeredHost()
    const m = await reconcile(host)
    expect(host.writes[0]).toEqual({ method: 'removeLabel', args: [1, 'Waiting'] })
    expect(m.answered).toEqual([{ id: '#1', by: 'ana' }])
    expect(m.closed.map(c => c.id)).toEqual(['#1'])
    expect(m.warnings.map(w => [w.id, w.code])).toEqual([['#2', 'waiting']])
  })

  test('a second run makes no write', async () => {
    const host = answeredHost()
    await reconcile(host)
    const writes = host.writes.length
    const again = await reconcile(host)
    expect(host.writes).toHaveLength(writes)
    expect(again).toMatchObject({ answered: [], closed: [], failed: [] })
  })

  test('a dry run writes nothing and reports the same', async () => {
    const host = answeredHost()
    const dry = await reconcile(host, true)
    expect(host.writes).toEqual([])
    const real = await reconcile(answeredHost())
    expect(dry).toEqual({ ...real, dryRun: true })
  })

  test('a label that cannot be removed fails the issue, which is not closed', async () => {
    const host = fakeHost({
      issues: [issue(1, { labels: ['waiting'] })],
      comments: { 1: [{ body: `${WAITING_MARKER}\nWhich?`, createdAt: day(2) }, { body: 'This.', createdAt: day(3) }] },
      pullRequests: [merged(9)],
      failOn: m => (m === 'removeLabel' ? new HostError('forbidden', 'No permission.') : undefined),
    })
    const m = await reconcile(host)
    expect(methods(host)).toEqual(['removeLabel'])
    expect(m).toMatchObject({ answered: [], closed: [], warnings: [] })
    expect(m.failed).toEqual([{ id: '#1', reason: 'The label waiting was not removed. No permission.' }])
  })

  const two = (failOn: (method: string, nth: number) => HostError | undefined) =>
    fakeHost({
      issues: [issue(1), issue(2), issue(3)],
      pullRequests: [merged(9, { body: 'Closes #1\nCloses #2' }), merged(10, { body: 'Refs #3' })],
      failOn,
    })

  test('one failing close leaves the others to close', async () => {
    const host = two((m, nth) => (m === 'closeIssue' && nth === 1 ? new HostError('forbidden', 'No permission.') : undefined))
    const m = await reconcile(host)
    expect(m.failed).toEqual([{ id: '#1', reason: 'No permission.' }])
    expect(m.closed.map(c => c.id)).toEqual(['#2'])
    expect(methods(host)).toEqual(['closeIssue', 'closeIssue', 'addComment'])
  })

  test.each(['rate-limit', 'auth', 'network', 'moved'] as const)('%s on a write stops the run; warnings are still reported', async kind => {
    const host = two(m => (m === 'closeIssue' ? new HostError(kind, 'Stop.') : undefined))
    const m = await reconcile(host)
    expect(methods(host)).toEqual(['closeIssue'])
    expect(m.failed).toEqual([
      { id: '#1', reason: 'Stop.' },
      { id: '#2', reason: 'Not tried: the run stopped. Stop.' },
    ])
    expect(m.warnings.map(w => w.id)).toEqual(['#3'])
  })

  test('a comment that fails after the close leaves the issue closed, with a note', async () => {
    const host = two((m, nth) => (m === 'addComment' && nth === 1 ? new HostError('other', 'Broke.') : undefined))
    const m = await reconcile(host)
    expect(m.closed).toMatchObject([{ id: '#1', commented: false }, { id: '#2' }])
    expect(m.failed).toEqual([])
    expect(m.notes).toEqual(['#1 was closed, but the comment saying why was not posted. Broke.'])
  })

  test('a comment stopped by the rate limit stops the run', async () => {
    const host = two(m => (m === 'addComment' ? new HostError('rate-limit', 'Later.') : undefined))
    const m = await reconcile(host)
    expect(m.closed.map(c => c.id)).toEqual(['#1'])
    expect(m.failed).toEqual([{ id: '#2', reason: 'Not tried: the run stopped. Later.' }])
  })

  test('a question or an open pull request before any work landed is neither closed nor warned', async () => {
    const host = fakeHost({
      issues: [issue(1, { labels: ['waiting'] }), issue(2)],
      pullRequests: [pr(9, { body: 'Closes #2' })],
    })
    expect(await reconcile(host)).toMatchObject({ closed: [], warnings: [], failed: [] })
    expect(host.writes).toEqual([])
  })

  test('asks for pull requests since the oldest open issue, and says when the listing stopped', async () => {
    const host = fakeHost({ issues: [issue(1, { createdAt: day(5) }), issue(2, { createdAt: day(2) })] })
    const asked: unknown[] = []
    const truncated: HostService = {
      ...host,
      listPullRequests: async o => (asked.push(o), { pullRequests: [], truncated: true }),
    }
    const m = await reconcile(truncated)
    expect(asked).toEqual([{ limit: 2000, since: day(2) }])
    expect(m.notes).toEqual([
      'The pull request listing of o/r stopped at 2000, so older merged ones are missing and some work may look unlanded.',
    ])
  })

  test('a closed issue that an open pull request still names is a warning, also with no open issue', async () => {
    const host = fakeHost({
      issues: [issue(1, { state: 'closed' }), issue(2, { state: 'closed' })],
      pullRequests: [
        pr(9, { body: 'Closes #1\nCloses #77' }),
        pr(10, { head: 'issue/1-more', title: 'More (#2)', body: 'Refs #2' }),
        merged(11, { body: 'Closes #2' }),
      ],
    })
    const m = await reconcile(host)
    expect(host.writes).toEqual([])
    expect(m.warnings).toMatchObject([{ id: '#1', code: 'closed-with-open-pr', prs: [9] }])
  })

  test('a pull request completing more than 50 issues that are not open is not looked up', async () => {
    const body = Array.from({ length: 51 }, (_, i) => `Closes #${i + 1}`).join('\n')
    const host = fakeHost({ issues: [issue(1, { state: 'closed' })], pullRequests: [pr(90, { body })] })
    const m = await reconcile(host)
    expect(m.warnings).toEqual([])
    expect(m.notes).toEqual([
      '#90 completes 51 issues that are not open, over the limit of 50, so they were not checked.',
    ])
  })
})

describe('the limit of looked up numbers', () => {
  test('at most 500 in one run, and a note names the pull requests left out', async () => {
    const closes = (i: number) => Array.from({ length: 50 }, (_, n) => `Closes #${1000 + i * 50 + n}`).join('\n')
    const host = fakeHost({
      issues: [issue(1000, { state: 'closed' }), issue(1500, { state: 'closed' })],
      pullRequests: Array.from({ length: 11 }, (_, i) =>
        pr(i + 1, { body: closes(i), updatedAt: `2026-06-03T12:00:${String(59 - i).padStart(2, '0')}Z` })),
    })
    const asked: number[][] = []
    const getIssues = host.getIssues
    host.getIssues = numbers => (asked.push(numbers), getIssues(numbers))
    const m = await reconcile(host)
    expect(asked.flat()).toHaveLength(500)
    expect(m.warnings.map(w => w.id)).toEqual(['#1000'])
    expect(m.notes).toEqual([
      'One run looks up at most 500 issue numbers from pull requests, so those of #11 were not looked up. Closed issues they complete were not checked.',
    ])
  })
})

describe('what happens during a run is not overwritten', () => {
  type Fake = ReturnType<typeof fakeHost>
  const asked = { body: `${WAITING_MARKER}\nWhich?`, createdAt: day(2) }
  const answered = [asked, { body: 'The first.', createdAt: day(3) }]
  const two = (second: object = {}, comments: Partial<HostComment>[] = []) =>
    fakeHost({
      issues: [issue(1), issue(2, second)],
      comments: { 2: comments },
      pullRequests: [merged(9, { body: 'Closes #1\nCloses #2' })],
    })
  /** Runs `during` right after the run closed #1. */
  const meanwhile = (host: Fake, during: () => Promise<unknown>): HostService => ({
    ...host,
    closeIssue: async (n, reason) => {
      await host.closeIssue(n, reason)
      if (n === 1) await during()
    },
  })
  const writesOn2 = (host: Fake) => host.writes.filter(w => w.args[0] === 2).map(w => w.method)

  test('a question asked during the run keeps the issue open', async () => {
    const host = two()
    const m = await reconcile(meanwhile(host, () => waitItem(host, 2, 'Which?', 'Two options.')))
    expect(writesOn2(host)).toEqual(['addComment', 'addLabel'])
    expect(m.closed.map(c => c.id)).toEqual(['#1'])
    expect(m.warnings).toMatchObject([{ id: '#2', code: 'waiting' }])
  })

  test('a second question on an answered issue keeps its label', async () => {
    const host = two({ labels: ['waiting'] }, answered)
    const m = await reconcile(meanwhile(host, () => host.addComment(2, `${WAITING_MARKER}\nSure?`)))
    expect(writesOn2(host)).toEqual(['addComment'])
    expect(m).toMatchObject({ answered: [], failed: [] })
    expect(m.warnings).toMatchObject([{ id: '#2', code: 'waiting' }])
  })

  test.each([
    ['', {}, []],
    ['answered ', { labels: ['waiting'] }, answered],
  ])('an %sissue a person closed during the run is left as it is', async (_, second, comments) => {
    const host = two(second, comments)
    const m = await reconcile(meanwhile(host, () => host.closeIssue(2, 'not-planned')))
    expect(host.writes.filter(w => w.args[0] === 2)).toEqual([{ method: 'closeIssue', args: [2, 'not-planned'] }])
    expect(m).toMatchObject({ answered: [], warnings: [], failed: [] })
    expect(m.closed.map(c => c.id)).toEqual(['#1'])
    expect(m.notes).toEqual(['#2 was closed or removed during the run, so it was left as it is.'])
  })

  test('a reopening during the run is judged', async () => {
    const host = two()
    let reopened = false
    const wrapped: HostService = {
      ...meanwhile(host, async () => (reopened = true)),
      getIssues: async numbers => {
        const found = await host.getIssues(numbers)
        if (reopened) found.get(2)!.reopenedAt = day(4)
        return found
      },
    }
    const m = await reconcile(wrapped)
    expect(writesOn2(host)).toEqual([])
    expect(m.warnings).toMatchObject([{ id: '#2', code: 'reopened' }])
  })

  test.each([
    ['', {}, []],
    ['answered ', { labels: ['waiting'] }, answered],
  ])('an overlapping run does nothing twice, with an %sissue', async (_, second, comments) => {
    const host = two(second, comments)
    let started = false
    const slow: HostService = {
      ...host,
      // The other run happens whole, after this one read everything and before it writes.
      getIssues: async numbers => {
        if (!started) {
          started = true
          await reconcile(host)
        }
        return host.getIssues(numbers)
      },
    }
    const m = await reconcile(slow)
    expect(methods(host).filter(x => x === 'closeIssue')).toHaveLength(2)
    expect(methods(host).filter(x => x === 'addComment')).toHaveLength(2)
    expect(methods(host).filter(x => x === 'removeLabel').length).toBeLessThanOrEqual(1)
    expect(m).toMatchObject({ answered: [], closed: [], failed: [] })
  })

  test('a label still there after its removal keeps the issue waiting', async () => {
    const host = two({ labels: ['waiting'] }, answered)
    const m = await reconcile({ ...host, removeLabel: async () => {} })
    expect(writesOn2(host)).toEqual([])
    expect(m.closed.map(c => c.id)).toEqual(['#1'])
    expect(m.warnings).toMatchObject([{ id: '#2', code: 'waiting' }])
  })
})

describe('a read that fails', () => {
  const host = (failOn: (method: string, nth: number) => HostError | undefined) =>
    fakeHost({
      issues: [issue(1, { labels: ['waiting'] }), issue(2, { labels: ['waiting'] }), issue(3), issue(4, { state: 'closed' })],
      pullRequests: [merged(9, { body: 'Closes #3' }), pr(10, { body: 'Closes #4' })],
      comments: { 1: [{ body: 'x' }] },
      failOn,
    })
  const broke = (method: string, nth: number, kind: 'other' | 'rate-limit' = 'other') =>
    (m: string, n: number) => (m === method && n === nth ? new HostError(kind, 'Broke.') : undefined)

  test('of comments fails that issue, and the run goes on', async () => {
    const h = host(broke('listComments', 1))
    const m = await reconcile(h)
    expect(m.failed).toEqual([{ id: '#1', reason: 'Broke.' }])
    expect(m.closed.map(c => c.id)).toEqual(['#3'])
    expect(m.warnings).toMatchObject([{ id: '#4' }])
  })

  test('at the rate limit stops the run and reports what is known', async () => {
    const h = host(broke('listComments', 1, 'rate-limit'))
    const m = await reconcile(h)
    expect(h.writes).toEqual([])
    expect(m.failed).toEqual([
      { id: '#1', reason: 'Broke.' },
      { id: '#2', reason: 'Not tried: the run stopped. Broke.' },
      { id: '#3', reason: 'Not tried: the run stopped. Broke.' },
    ])
    expect(m.notes).toEqual(['Closed issues named by open pull requests were not checked. Not tried: the run stopped. Broke.'])
  })

  test('of the closed issues is a note', async () => {
    const h = host(broke('getIssues', 1))
    const m = await reconcile(h)
    expect(m.notes).toEqual(['Closed issues named by open pull requests were not checked. Broke.'])
    expect(m.closed.map(c => c.id)).toEqual(['#3'])
    expect(m.failed).toEqual([])
  })

  test.each(['other', 'rate-limit'] as const)('again before a close (%s) fails that issue, which stays open', async kind => {
    const h = host(broke('getIssues', 2, kind))
    const m = await reconcile(h)
    expect(h.writes).toEqual([])
    expect(m.failed).toEqual([{ id: '#3', reason: 'Broke.' }])
  })

  test('again before a label is removed fails that issue, which keeps it', async () => {
    const h = fakeHost({
      issues: [issue(1, { labels: ['waiting'] })],
      comments: { 1: [{ body: `${WAITING_MARKER}\nWhich?`, createdAt: day(2) }, { body: 'This.', createdAt: day(3) }] },
      failOn: broke('listComments', 2),
    })
    const m = await reconcile(h)
    expect(h.writes).toEqual([])
    expect(m).toMatchObject({ answered: [], failed: [{ id: '#1', reason: 'Broke.' }] })
  })
})

describe('submodules', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))

  function setup(o: { sub?: HostService; checkedOut?: boolean; config?: ReturnType<typeof fail> } = {}) {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'ranni-rec-')))
    dirs.push(top)
    writeFileSync(join(top, '.gitmodules'), '')
    const dir = join(top, 'apps/backend')
    mkdirSync(dir, { recursive: true })
    const root = fakeHost({ issues: [issue(12)], pullRequests: [merged(20, { body: 'Closes #12' })] })
    const run = fakeRunner({
      'git config': o.config ?? ok('submodule.backend.path\napps/backend\0'),
      'git rev-parse --show-toplevel': (_a, cwd) => ok(cwd === dir && o.checkedOut !== false ? `${dir}\n` : `${top}\n`),
    })
    const connected: string[] = []
    const connect = async (cwd: string) => (connected.push(cwd), cwd === dir ? o.sub! : root)
    let out = ''
    const io = { out: (s: string) => (out += s), err: (s: string) => (out += s) }
    const cli = (...args: string[]) => main(['reconcile', ...args], top, io, { run, connect })
    return { deps: { run, now: NOW, cwd: top, connect }, root, connected, top, cli, output: () => out }
  }
  const sub = (pullRequests: object[], extra: Parameters<typeof fakeHost>[0] = {}) =>
    fakeHost({ repo: { ...repo, name: 'backend' }, pullRequests, ...extra })

  test.each(['Closes o/r#12', 'Refs o/r#12'])('an open pull request saying %s stops the close', async body => {
    const s = setup({ sub: sub([pr(4, { body }), pr(5, { body: 'Closes #12' })]) })
    const m = await runReconcile(s.deps, { dryRun: false })
    expect(s.root.writes).toEqual([])
    expect(m.closed).toEqual([])
    expect(m.warnings).toMatchObject([{ id: '#12', code: 'open-pr', prs: [] }])
    expect(m.warnings[0]!.text).toContain('o/backend#4')
    expect(m.warnings[0]!.text).not.toContain('o/backend#5')
  })

  test('a merged one there changes nothing', async () => {
    const s = setup({ sub: sub([merged(4, { body: 'Closes o/r#12' })]) })
    const m = await runReconcile(s.deps, { dryRun: false })
    expect(m).toMatchObject({ closed: [{ id: '#12' }], warnings: [], notes: [] })
  })

  test('one whose host fails is a note, and the issue still closes', async () => {
    const failing = sub([], { failOn: () => new HostError('auth', 'No access.') })
    const s = setup({ sub: failing })
    expect(await s.cli()).toBe(0)
    expect(s.root.writes.map(w => w.method)).toEqual(['closeIssue', 'addComment'])
    expect(s.output()).toContain('! Submodule apps/backend: its open pull requests could not be read. No access.')
  })

  test('one not checked out is a note, and the root is read once', async () => {
    const s = setup({ checkedOut: false })
    expect(await s.cli()).toBe(0)
    expect(s.connected).toEqual([s.top])
    expect(s.output()).toContain('! Submodule apps/backend is not checked out')
    expect(s.output()).toContain('#12  Closed: the work landed in #20.')
  })

  test('submodules that cannot be listed are a note', async () => {
    const s = setup({ config: fail('bad config', 128) })
    const m = await runReconcile(s.deps, { dryRun: false })
    expect(m.notes).toEqual(['Submodules could not be listed, so their open pull requests are missing: git could not read .gitmodules (bad config).'])
    expect(m.closed).toHaveLength(1)
  })

  test('notes come in path order, whatever answers first', async () => {
    const s = setup({ config: ok('submodule.b.path\napps/b\0submodule.a.path\napps/a\0') })
    for (const p of ['apps/a', 'apps/b']) mkdirSync(join(s.top, p), { recursive: true })
    const run = fakeRunner({
      'git config': ok('submodule.b.path\napps/b\0submodule.a.path\napps/a\0'),
      'git rev-parse --show-toplevel': (_a, cwd) => ok(`${cwd}\n`),
    })
    const connect = async (cwd: string) => {
      if (cwd === s.top) return s.root
      if (cwd.endsWith('a')) await Bun.sleep(5)
      throw new HostError('auth', 'No access.')
    }
    const m = await runReconcile({ run, now: NOW, cwd: s.top, connect }, { dryRun: true })
    expect(m.notes.map(n => n.split(':')[0])).toEqual(['Submodule apps/a', 'Submodule apps/b'])
  })

  test('a submodule that is the root repository is skipped', async () => {
    const same = fakeHost({ repo: { ...repo, owner: 'O' }, pullRequests: [pr(4, { body: 'Refs #12' })] })
    const s = setup({ sub: same })
    const m = await runReconcile(s.deps, { dryRun: false })
    expect(m).toMatchObject({ closed: [{ id: '#12' }], warnings: [], notes: [] })
  })
})

describe('ranni reconcile', () => {
  async function cli(host: HostService, ...args: string[]) {
    let out = ''
    const io = { out: (s: string) => (out += s), err: (s: string) => (out += s) }
    const code = await main(['reconcile', ...args], '/proj', io, { run: noGit(), connect: async () => host })
    return { code, out }
  }
  const host = (failOn?: (method: string) => HostError | undefined) =>
    fakeHost({
      issues: [issue(1), issue(3)],
      pullRequests: [merged(9), merged(11, { body: 'Closes #3' }), pr(10, { body: 'Refs #3' })],
      failOn,
    })

  test('names each issue on a line; warnings alone exit 0', async () => {
    const { code, out } = await cli(host())
    expect(code).toBe(0)
    expect(out).toBe(
      '#1  Closed: the work landed in #9.\n' +
        '#3  #10 is still open for it. Merge or close it, or take the reference to this issue out of it.\n',
    )
  })

  test('--dry-run says nothing was written', async () => {
    const h = host()
    const { code, out } = await cli(h, '--dry-run')
    expect(code).toBe(0)
    expect(h.writes).toEqual([])
    expect(out).toContain('#1  Would close: the work landed in #9.')
    expect(out).toContain('Dry run: nothing was written.')
  })

  test('--json gives the model', async () => {
    const { out } = await cli(host(), '--json')
    expect(JSON.parse(out)).toMatchObject({ formatVersion: 1, dryRun: false, closed: [{ id: '#1' }] })
  })

  test.each(['closeIssue', 'addComment'])('a failing %s exits 1', async method => {
    const { code, out } = await cli(host(m => (m === method ? new HostError('other', 'Broke.') : undefined)))
    expect(code).toBe(1)
    expect(out).toContain('Broke.')
  })

  test('nothing to do says so', async () => {
    const { code, out } = await cli(fakeHost())
    expect(code).toBe(0)
    expect(out).toBe('Nothing to close, and nothing needs attention.\n')
  })

  test('is in the help', async () => {
    let out = ''
    await main(['--help'], '/proj', { out: s => (out += s), err: () => {} })
    expect(out).toContain('ranni reconcile [--dry-run] [--json]')
  })
})
