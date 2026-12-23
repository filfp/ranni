import { describe, expect, spyOn, test } from 'bun:test'
import { createGitHub, github, githubToken, toHostError } from '../src/host/github'
import { providerFor } from '../src/host/resolve'
import { HostError } from '../src/host/types'
import { fail, fakeRunner, ok } from './fakes'
import comments from './fixtures/github/comments.json'
import compareUnknownCommit from './fixtures/github/compare-unknown-commit.json'
import compare from './fixtures/github/compare.json'
import issuesByNumber from './fixtures/github/issues-by-number.json'
import issues from './fixtures/github/issues.json'
import noStack from './fixtures/github/no-stack.json'
import objects from './fixtures/github/objects.json'
import pullsDone from './fixtures/github/pulls-done.json'
import pullsOpen from './fixtures/github/pulls-open.json'
import repository from './fixtures/github/repository.json'

const REPO = { host: 'github.com', owner: 'o', name: 'r' }
const TOKEN = 'made-up-token-0000'

interface Sent { url: string; query: string; operation: string; variables: Record<string, any> }
type Reply = unknown | ((sent: Sent) => unknown)

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** A host whose `fetch` answers by GraphQL operation name. */
function hostWith(replies: Record<string, Reply>) {
  const sent: Sent[] = []
  const fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const { query, variables = {} } = JSON.parse(String(init?.body))
    const operation = /query (\w+)/.exec(query)?.[1] ?? ''
    const call = { url: String(url), query, operation, variables }
    sent.push(call)
    const reply = replies[operation]
    if (reply === undefined) throw new Error(`no reply for ${operation}`)
    const body = typeof reply === 'function' ? await reply(call) : reply
    return body instanceof Response ? body : json(body)
  }) as typeof globalThis.fetch
  return { host: createGitHub(REPO, TOKEN, fetch), sent }
}

const page = (connection: 'issues' | 'pullRequests', nodes: unknown[], endCursor?: string) => ({
  data: { repository: { [connection]: { pageInfo: { hasNextPage: endCursor !== undefined, endCursor: endCursor ?? 'end' }, nodes } } },
})

describe('githubToken', () => {
  test('GITHUB_TOKEN wins, trimmed, and gh is not called', async () => {
    const run = fakeRunner({})
    expect(await githubToken(run, { GITHUB_TOKEN: ' abc \n' })).toBe('abc')
    expect(run.calls).toEqual([])
  })

  test.each([{}, { GITHUB_TOKEN: '' }, { GITHUB_TOKEN: '  ' }])('asks gh when the variable is %p', async env => {
    const run = fakeRunner({ 'gh auth token': ok('from-gh\n') })
    expect(await githubToken(run, env)).toBe('from-gh')
    expect(run.calls).toEqual([{ cmd: 'gh', args: ['auth', 'token', '--hostname', 'github.com'] }])
  })

  test.each<Record<string, ReturnType<typeof ok>>>([{ 'gh auth token': fail('not logged in') }, { 'gh auth token': ok('\n') }, {}])(
    'no token is an auth error: %p',
    async replies => {
      const error = await githubToken(fakeRunner(replies), {}).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(HostError)
      expect(error).toMatchObject({ kind: 'auth', message: 'No GitHub token: set GITHUB_TOKEN or run `gh auth login`.' })
    },
  )
})

describe('provider', () => {
  test('github.com is GitHub, and nothing else is', async () => {
    expect(providerFor('github.com')).toBe(github)
    expect(() => providerFor('example.test')).toThrow('does not support')
    const host = await github.connect(REPO, { run: fakeRunner({}), env: { GITHUB_TOKEN: TOKEN } })
    expect(host.repo).toEqual(REPO)
    expect(host.limits).toEqual({ title: 256, body: 65536 })
  })
})

describe('issueUrl', () => {
  const { issueUrl } = hostWith({}).host
  const match = (text: string) => issueUrl.exec(text)?.groups

  test.each([
    'https://github.com/o/r/issues/12',
    'https://github.com/o/r/issues/12#issuecomment-1',
    'https://github.com/o/r/issues/12?tab=x',
    'see https://github.com/o/r/issues/12, then',
  ])('matches %s', text => expect({ ...match(text) }).toEqual({ owner: 'o', name: 'r', number: '12' }))

  test.each([
    'http://github.com/o/r/issues/12',
    'https://example.test/o/r/issues/12',
    'https://github.com/o/r/pull/12',
    'https://github.com/o/sub/r/issues/12',
    'https://github.com/o/r/issues/12abc',
    'https://github.com/o/r/issues/12/events',
  ])('does not match %s', text => expect(match(text)).toBeUndefined())

  test.each([
    'https://github.com/' + 'a'.repeat(200_000),
    'https://github.com/o/' + 'a'.repeat(200_000),
    'https://github.com/o/r/issues/' + '1'.repeat(200_000) + 'x',
    'https://github.com/'.repeat(11_000),
  ])('stays linear on hostile text %#', text => {
    expect(text.length).toBeGreaterThanOrEqual(200_000)
    const start = performance.now()
    expect([...text.matchAll(new RegExp(issueUrl.source, 'gi'))]).toEqual([])
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

describe('issues', () => {
  test('readRepository', async () => {
    const { host, sent } = hostWith({ Repository: repository })
    expect(await host.readRepository()).toEqual({ defaultBranch: 'main', issuesEnabled: true })
    expect(sent[0]).toMatchObject({ url: 'https://api.github.com/graphql', variables: { owner: 'o', name: 'r' } })
  })

  test('maps trust, labels, authors and the last reopening', async () => {
    const { host, sent } = hostWith({ Issues: issues })
    const list = await host.listOpenIssues()
    expect(list.map(i => [i.number, i.trusted])).toEqual([[1, true], [2, true], [3, true], [4, true], [5, false], [6, false]])
    expect(list[0]).toEqual({
      number: 1, title: 'Reopened', body: 'Body', url: 'https://github.com/o/r/issues/1', state: 'open',
      labels: ['waiting'], author: 'owner-one', trusted: true, createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-05T00:00:00Z', reopenedAt: '2026-01-04T00:00:00Z',
    })
    expect(list[1]!.reopenedAt).toBeUndefined()
    expect(list[5]).toMatchObject({ author: '', state: 'closed' })
    expect(sent[0]!.query).toContain('issues(states: OPEN, first: 100')
    expect(sent[0]!.query).toContain('timelineItems(last: 1, itemTypes: [REOPENED_EVENT])')
  })

  test('reads every page', async () => {
    const node = issues.data.repository.issues.nodes[0]!
    const nodes = Array.from({ length: 101 }, (_, i) => ({ ...node, number: i + 1 }))
    const { host, sent } = hostWith({
      Issues: ({ variables }: Sent) =>
        variables.cursor === 'p2' ? page('issues', nodes.slice(100)) : page('issues', nodes.slice(0, 100), 'p2'),
    })
    expect((await host.listOpenIssues()).map(i => i.number)).toEqual(nodes.map(n => n.number))
    expect(sent).toHaveLength(2)
  })

  test('getIssues sends the numbers as variables and leaves unknown ones out', async () => {
    const { host, sent } = hostWith({ IssuesByNumber: issuesByNumber })
    const found = await host.getIssues([2, 99])
    expect([...found.keys()]).toEqual([2])
    expect(found.get(2)).toMatchObject({ state: 'closed', trusted: true })
    expect(sent[0]!.variables).toEqual({ owner: 'o', name: 'r', n0: 2, n1: 99 })
    expect(sent[0]!.query).not.toContain('99')
  })

  test('getIssues asks nothing for no numbers, and 50 at a time', async () => {
    const { host, sent } = hostWith({ IssuesByNumber: { data: { repository: {} } } })
    expect((await host.getIssues([])).size).toBe(0)
    expect(sent).toHaveLength(0)
    await host.getIssues(Array.from({ length: 51 }, (_, i) => i + 1))
    expect(sent.map(s => Object.keys(s.variables).length - 2)).toEqual([50, 1])
  })

  test('getIssues does not hide a missing repository', async () => {
    const { host } = hostWith({
      IssuesByNumber: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'], message: 'No repository.' }] },
    })
    await expect(host.getIssues([1])).rejects.toMatchObject({ kind: 'not-found' })
  })

  test('listComments', async () => {
    const { host, sent } = hostWith({ Comments: comments })
    expect(await host.listComments(1)).toEqual([
      { body: 'First', author: 'member-one', authorIsBot: false, trusted: true, createdAt: '2026-01-02T00:00:00Z', url: 'https://github.com/o/r/issues/1#issuecomment-1' },
      { body: 'Second', author: '', authorIsBot: false, trusted: false, createdAt: '2026-01-03T00:00:00Z', url: 'https://github.com/o/r/issues/1#issuecomment-2' },
    ])
    expect(sent[0]!.variables).toEqual({ owner: 'o', name: 'r', number: 1 })
  })

  test.each([
    { __typename: 'Bot', login: 'github-actions' },
    { __typename: 'User', login: 'helper[bot]' },
  ])('a comment by $login is a bot\'s', async author => {
    const node = { body: 'Stale.', url: 'u', createdAt: '2026-01-02T00:00:00Z', author, authorAssociation: 'NONE', viewerDidAuthor: true }
    const { host } = hostWith({ Comments: { data: { repository: { issue: { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } } } } } })
    expect(await host.listComments(1)).toMatchObject([{ authorIsBot: true, trusted: true }])
  })
})

describe('pull requests', () => {
  const done = (number: number, updatedAt: string) => ({ ...pullsDone.data.repository.pullRequests.nodes[0]!, number, updatedAt })
  const noOpen = page('pullRequests', [])

  test('maps open, squashed and merged ones', async () => {
    const { host, sent } = hostWith({ OpenPullRequests: pullsOpen, DonePullRequests: pullsDone })
    const { pullRequests, truncated } = await host.listPullRequests({ limit: 2 })
    expect(truncated).toBe(true)
    expect(pullRequests.map(p => p.number)).toEqual([10, 9, 8])
    expect(pullRequests[0]).toEqual({
      number: 10, title: 'Open work', body: 'Refs #1', url: 'https://github.com/o/r/pull/10', state: 'OPEN',
      head: 'issue/1-work', base: 'main', sameRepo: false, author: 'robot-one', authorIsBot: true,
      updatedAt: '2026-03-01T00:00:00Z', bodyEditedAt: '2026-02-01T00:00:00Z', isDraft: true,
      reviewDecision: 'CHANGES_REQUESTED', failingChecks: 2, unresolvedThreads: 1,
      stack: { number: 24, position: 3, size: 6, base: 'main' },
    })
    expect(pullRequests[1]).toEqual({
      number: 9, title: 'Squashed', body: 'Closes #1', url: 'https://github.com/o/r/pull/9', state: 'MERGED',
      head: 'issue/1-first', base: 'main', sameRepo: true, author: '', authorIsBot: false,
      updatedAt: '2026-02-09T00:00:00Z', mergedAt: '2026-02-09T00:00:00Z', mergeCommit: 'aaa', rewritten: true,
      isDraft: false, reviewDecision: '', failingChecks: 0,
    })
    expect(pullRequests[2]).toMatchObject({ mergeCommit: 'bbb', rewritten: false, base: 'development' })
    const open = sent.find(s => s.operation === 'OpenPullRequests')!
    expect(open.query).toContain('pullRequests(states: OPEN, first: 50')
    expect(sent.find(s => s.operation === 'DonePullRequests')!.query).toContain('orderBy: { field: UPDATED_AT, direction: DESC }')
  })

  test('stops at the first page that ends before `since`, and drops the older ones', async () => {
    const { host, sent } = hostWith({
      OpenPullRequests: noOpen,
      DonePullRequests: page('pullRequests', [done(2, '2026-03-02T00:00:00Z'), done(1, '2026-01-01T00:00:00Z')], 'next'),
    })
    const read = await host.listPullRequests({ limit: 2000, since: '2026-02-01T00:00:00Z' })
    expect(read.pullRequests.map(p => p.number)).toEqual([2])
    expect(read.truncated).toBe(false)
    expect(sent.filter(s => s.operation === 'DonePullRequests')).toHaveLength(1)
  })

  test.each<{ limit: number; pages: number; numbers: number[]; truncated: boolean }>([
    { limit: 4, pages: 2, numbers: [6, 5, 4, 3], truncated: true },
    { limit: 3, pages: 2, numbers: [6, 5, 4], truncated: true },
    { limit: 2, pages: 1, numbers: [6, 5], truncated: true },
    { limit: 6, pages: 3, numbers: [6, 5, 4, 3, 2, 1], truncated: false },
  ])('keeps at most $limit merged and closed ones', async ({ limit, pages, numbers, truncated }) => {
    const all = [6, 5, 4, 3, 2, 1].map(n => done(n, `2026-01-0${n}T00:00:00Z`))
    const { host, sent } = hostWith({
      OpenPullRequests: noOpen,
      DonePullRequests: ({ variables }: Sent) => {
        const from = Number(variables.cursor ?? 0)
        return page('pullRequests', all.slice(from, from + 2), from + 2 < all.length ? String(from + 2) : undefined)
      },
    })
    const read = await host.listPullRequests({ limit })
    expect(read.pullRequests.map(p => p.number)).toEqual(numbers)
    expect(read.truncated).toBe(truncated)
    expect(sent.filter(s => s.operation === 'DonePullRequests')).toHaveLength(pages)
  })

  test('one merged between the two reads is listed once, as merged', async () => {
    const { host } = hostWith({ OpenPullRequests: pullsOpen, DonePullRequests: page('pullRequests', [done(10, '2026-03-02T00:00:00Z')]) })
    const { pullRequests } = await host.listPullRequests({ limit: 10 })
    expect(pullRequests.map(p => [p.number, p.state])).toEqual([[10, 'MERGED']])
  })

  test('one merged between the two answers is not lost', async () => {
    let merged = false
    const node = done(10, '2026-03-02T00:00:00Z')
    // The merge happens right after the first answer; the open listing is the slow one.
    const answer = (nodes: unknown[]) => ((merged = true), page('pullRequests', nodes))
    const { host, sent } = hostWith({
      OpenPullRequests: async () => {
        await Bun.sleep(5)
        return answer(merged ? [] : pullsOpen.data.repository.pullRequests.nodes)
      },
      DonePullRequests: () => answer(merged ? [node] : []),
    })
    const { pullRequests } = await host.listPullRequests({ limit: 10 })
    expect(pullRequests.map(p => [p.number, p.state])).toEqual([[10, 'MERGED']])
    expect(sent.find(s => s.operation === 'OpenPullRequests')!.query).toContain('field: CREATED_AT')
  })

  test('open ones come newest update first', async () => {
    const node = pullsOpen.data.repository.pullRequests.nodes[0]!
    const open = [{ ...node, number: 12, updatedAt: '2026-01-01T00:00:00Z' }, { ...node, number: 11, updatedAt: '2026-02-01T00:00:00Z' }]
    const { host } = hostWith({ OpenPullRequests: page('pullRequests', open), DonePullRequests: noOpen })
    expect((await host.listPullRequests({ limit: 10 })).pullRequests.map(p => p.number)).toEqual([11, 12])
  })

  test.each<{ state: string; read: string[]; total: number; failing: number }>([
    { state: 'FAILURE', read: ['SUCCESS'], total: 101, failing: 1 },
    { state: 'ERROR', read: ['SUCCESS'], total: 101, failing: 1 },
    { state: 'FAILURE', read: ['FAILURE'], total: 101, failing: 1 },
    { state: 'PENDING', read: ['SUCCESS'], total: 101, failing: 0 },
    { state: 'FAILURE', read: ['CANCELLED', 'SKIPPED', 'SUCCESS'], total: 3, failing: 0 },
  ])('a $state rollup over $read of $total contexts counts $failing', async ({ state, read, total, failing }) => {
    const nodes = read.map(conclusion => ({ __typename: 'CheckRun', conclusion }))
    const rollup = { state, contexts: { totalCount: total, nodes } }
    const node = { ...pullsOpen.data.repository.pullRequests.nodes[0]!, commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] } }
    const { host, sent } = hostWith({ OpenPullRequests: page('pullRequests', [node]), DonePullRequests: noOpen })
    expect((await host.listPullRequests({ limit: 10 })).pullRequests[0]!.failingChecks).toBe(failing)
    const { query } = sent.find(s => s.operation === 'OpenPullRequests')!
    expect(query).toContain('statusCheckRollup { state contexts(first: 100) { totalCount')
  })

  test('a host without stacks repeats the open listing without them', async () => {
    const node: Record<string, unknown> = { ...pullsOpen.data.repository.pullRequests.nodes[0]! }
    delete node.stack
    delete node.stackEntry
    const { host, sent } = hostWith({
      OpenPullRequests: ({ query }: Sent) => (query.includes('stack') ? noStack : page('pullRequests', [node])),
      DonePullRequests: noOpen,
    })
    const [open] = (await host.listPullRequests({ limit: 10 })).pullRequests
    expect(open).toMatchObject({ number: 10, unresolvedThreads: 1 })
    expect(open!.stack).toBeUndefined()
    expect(sent.filter(s => s.operation === 'OpenPullRequests')).toHaveLength(2)
  })

  const light = { ...pullsDone.data.repository.pullRequests.nodes[0]!, labels: { nodes: [{ name: 'no-issue' }] } }
  const missing = (...path: string[]) => ({ type: 'NOT_FOUND', path, message: 'Could not resolve to a PullRequest.' })

  test('getPullRequest reads the light fields and the labels', async () => {
    const node = { ...light, number: 10, state: 'OPEN', mergedAt: null, mergeCommit: null, isDraft: true, reviewDecision: 'APPROVED' }
    const { host, sent } = hostWith({ PullRequest: { data: { repository: { pullRequest: node } } } })
    const pr = (await host.getPullRequest(10))!
    expect(pr).toMatchObject({ number: 10, state: 'OPEN', labels: ['no-issue'], failingChecks: 0, isDraft: true, reviewDecision: 'APPROVED' })
    expect(pr.unresolvedThreads).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.variables).toEqual({ owner: 'o', name: 'r', number: 10 })
    for (const field of ['isDraft', 'reviewDecision']) expect(sent[0]!.query).toContain(field)
    for (const field of ['statusCheckRollup', 'reviewThreads', 'stack']) expect(sent[0]!.query).not.toContain(field)
  })

  test('getPullRequest is undefined for an unknown number', async () => {
    const { host } = hostWith({
      PullRequest: { data: { repository: { pullRequest: null } }, errors: [missing('repository', 'pullRequest')] },
    })
    expect(await host.getPullRequest(404)).toBeUndefined()
  })

  test.each([
    ['another failure beside it', [missing('repository', 'pullRequest'), { type: 'FORBIDDEN', path: ['repository', 'pullRequest', 'commits'], message: 'No.' }], 'forbidden'],
    ['a deeper path', [missing('repository', 'pullRequest', 'commits')], 'not-found'],
    ['a missing repository', [missing('repository')], 'not-found'],
    ['a refusal alone', [{ type: 'FORBIDDEN', path: ['repository', 'pullRequest'], message: 'No.' }], 'forbidden'],
  ])('getPullRequest does not hide %s', async (_, errors, kind) => {
    const { host } = hostWith({ PullRequest: { data: { repository: { pullRequest: null } }, errors } })
    await expect(host.getPullRequest(1)).rejects.toMatchObject({ kind })
  })
})

describe('onBranch', () => {
  const sha = (n: number) => n.toString(16).padStart(40, '0')
  const shas = [0, 1, 2, 3, 4, 5].map(sha)
  const exists = ({ variables }: Sent) => ({
    data: {
      repository: Object.fromEntries(
        Object.keys(variables).filter(k => /^s\d+$/.test(k)).map(k => [`o${k.slice(1)}`, { __typename: 'Commit' }]),
      ),
    },
  })
  const level = ({ variables }: Sent) => ({
    data: {
      repository: {
        ref: Object.fromEntries(
          Object.keys(variables).filter(k => /^s\d+$/.test(k)).map(k => [`c${k.slice(1)}`, { status: 'IDENTICAL' }]),
        ),
      },
    },
  })
  const asked = (sent: Sent[], operation: string) =>
    sent.filter(s => s.operation === operation).map(s => Object.keys(s.variables).filter(k => /^s\d+$/.test(k)).length)

  test('compares only the commits GitHub knows; BEHIND and IDENTICAL are on the branch', async () => {
    const { host, sent } = hostWith({ Objects: objects, Compare: compare })
    expect([...(await host.onBranch(shas, 'main'))]).toEqual(
      [[sha(0), true], [sha(1), true], [sha(2), false], [sha(3), false]],
    )
    expect(sent.map(s => s.operation)).toEqual(['Objects', 'Compare'])
    expect(sent[0]!.query).toContain('o0: object(oid: $s0) { __typename }')
    expect(sent[1]!.variables).toEqual(
      { owner: 'o', name: 'r', ref: 'refs/heads/main', s0: sha(0), s1: sha(1), s2: sha(2), s3: sha(3) },
    )
  })

  test('a value that is not a full sha is left out without being sent', async () => {
    const bad = ['', 'abc123', 'g'.repeat(40), 'a'.repeat(41), 'a'.repeat(63), `${sha(1)}\n`, 'main']
    const long = 'A'.repeat(64)
    const { host, sent } = hostWith({ Objects: exists, Compare: level })
    expect([...(await host.onBranch(bad, 'main'))]).toEqual([])
    expect(sent).toHaveLength(0)
    expect([...(await host.onBranch([...bad, long], 'main')).keys()]).toEqual([long])
    expect(Object.values(sent[0]!.variables)).toEqual(['o', 'r', long])
  })

  test('no comparison when GitHub knows none of the commits', async () => {
    const { host, sent } = hostWith({ Objects: { data: { repository: { o0: null } } } })
    expect((await host.onBranch([sha(0)], 'main')).size).toBe(0)
    expect(sent.map(s => s.operation)).toEqual(['Objects'])
  })

  test('looks up 100 commits a query and compares 50', async () => {
    const { host, sent } = hostWith({ Objects: exists, Compare: level })
    expect((await host.onBranch(Array.from({ length: 101 }, (_, i) => sha(i)), 'main')).size).toBe(101)
    expect(asked(sent, 'Objects')).toEqual([100, 1])
    expect(asked(sent, 'Compare')).toEqual([50, 50, 1])
  })

  test('a missing branch is an error', async () => {
    const { host } = hostWith({ Objects: exists, Compare: { data: { repository: { ref: null } } } })
    await expect(host.onBranch([sha(0)], 'gone')).rejects.toMatchObject({ kind: 'not-found' })
  })

  test('a failed comparison is an error, never "not on the branch"', async () => {
    const { host } = hostWith({ Objects: exists, Compare: compareUnknownCommit })
    await expect(host.onBranch([sha(0)], 'main')).rejects.toMatchObject({ kind: 'other' })
  })

  test('a failed comparison with partial data is an error too', async () => {
    const { host } = hostWith({
      Objects: exists,
      Compare: { data: { repository: { ref: { c0: null } } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 'ref', 'c0'], message: 'No.' }] },
    })
    await expect(host.onBranch([sha(0)], 'main')).rejects.toBeInstanceOf(HostError)
  })
})

describe('errors', () => {
  const failing = (status: number, headers: Record<string, string> = {}) =>
    hostWith({ Repository: () => json({ message: `Bad request with ${TOKEN}` }, status, headers) }).host
  const caught = (read: Promise<unknown>) => read.then(() => expect.unreachable(), (e: unknown) => e as HostError)

  test.each([
    [401, {}, 'auth'],
    [403, { 'x-ratelimit-remaining': '0' }, 'rate-limit'],
    [403, { 'retry-after': '60' }, 'rate-limit'],
    [429, { 'x-ratelimit-remaining': '0' }, 'rate-limit'],
    [429, { 'retry-after': '60' }, 'rate-limit'],
    [403, { 'x-ratelimit-remaining': '12' }, 'forbidden'],
    [404, {}, 'not-found'],
    [500, {}, 'other'],
  ] as const)('status %i %p is %s', async (status, headers, kind) => {
    const error = await caught(failing(status, headers).readRepository())
    expect(error).toBeInstanceOf(HostError)
    expect(error.kind).toBe(kind)
    expect(error.message).not.toContain(TOKEN)
  })

  test.each([['NOT_FOUND', 'not-found'], ['FORBIDDEN', 'forbidden'], ['RATE_LIMITED', 'rate-limit'], ['OTHER', 'other']])(
    'a GraphQL %s is %s',
    async (type, kind) => {
      const { host } = hostWith({ Repository: { errors: [{ type, message: `No, ${TOKEN}` }] } })
      const error = await caught(host.readRepository())
      expect(error.kind).toBe(kind as HostError['kind'])
      expect(error.message).not.toContain(TOKEN)
    },
  )

  test.each([403, 429])('a %i about a secondary rate limit is rate-limit with no header', async status => {
    const { host } = hostWith({ Repository: () => json({ message: 'You have exceeded a secondary rate limit.' }, status) })
    expect((await caught(host.readRepository())).kind).toBe('rate-limit')
  })

  test.each<[string, () => unknown]>([
    ['no data', () => ({})],
    ['a null repository', () => ({ data: { repository: null } })],
    ['not JSON', () => new Response('<html>', { headers: { 'content-type': 'text/html' } })],
  ])('a success with %s is unexpected', async (_, reply) => {
    const { host } = hostWith({ Repository: reply, Issues: reply, PullRequest: reply })
    for (const read of [() => host.readRepository(), () => host.listOpenIssues(), () => host.getPullRequest(1)]) {
      const error = await caught(read())
      expect(error).toBeInstanceOf(HostError)
      expect(error).toMatchObject({ kind: 'other', message: 'GitHub answered something unexpected.' })
    }
  })

  test.each<[string[], HostError['kind']]>([
    [['NOT_FOUND', 'FORBIDDEN'], 'forbidden'],
    [['FORBIDDEN', 'NOT_FOUND'], 'forbidden'],
    [['NOT_FOUND', 'FORBIDDEN', 'RATE_LIMITED'], 'rate-limit'],
    [['OTHER', 'NOT_FOUND'], 'not-found'],
  ])('of the GraphQL errors %p the kind is %s', async (types, kind) => {
    const { host } = hostWith({ Repository: { errors: types.map(type => ({ type, message: type })) } })
    expect((await caught(host.readRepository())).kind).toBe(kind)
  })

  test('the message is that of the error the kind came from', async () => {
    const { host } = hostWith({ Repository: { errors: [{ type: 'OTHER', message: 'First.' }, { type: 'NOT_FOUND', message: 'No such thing.' }] } })
    expect((await caught(host.readRepository())).message).toContain('No such thing.')
  })

  test('a failed fetch is a network error', async () => {
    const { host } = hostWith({ Repository: () => { throw new TypeError(`fetch failed for ${TOKEN}`) } })
    const error = await caught(host.readRepository())
    expect(error.kind).toBe('network')
    expect(error.message).not.toContain(TOKEN)
  })

  test('toHostError keeps a HostError and reads anything else as other', () => {
    const own = new HostError('forbidden', 'No.')
    expect(toHostError(own)).toBe(own)
    expect(toHostError('boom')).toMatchObject({ kind: 'other' })
  })

  test('nothing is printed', async () => {
    const spies = (['debug', 'info', 'log', 'warn', 'error'] as const).map(m => spyOn(console, m))
    const { host } = hostWith({ Repository: () => json(repository, 200, { deprecation: 'true', sunset: 'soon' }) })
    await host.readRepository()
    await failing(404).readRepository().catch(() => {})
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled()
      spy.mockRestore()
    }
  })
})
