import { describe, expect, test } from 'bun:test'
import { createGitHub } from '../src/host/github'
import { runImport } from '../src/import'
import { HostError, type HostService } from '../src/host/types'
import { fakeRunner } from './fakes'
import { hostContract } from './host-contract'

const REPO = { host: 'github.com', owner: 'o', name: 'r' }
const TOKEN = 'made-up-token-0000'
const BASE = 'https://github.com/o/r'
const DOCS = 'https://docs.github.com/rest'

interface Sent { method: string; path: string; body?: any }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const problem = (status: number, message: string, errors?: unknown[]) =>
  json({ message, documentation_url: DOCS, ...(errors ? { errors } : {}) }, status)

/** A host whose `fetch` always answers with `reply`, and records what was asked of it. */
function hostAnswering(reply: () => Response | Promise<Response>) {
  const sent: Sent[] = []
  const fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    sent.push({ method: init?.method ?? 'GET', path: String(url).replace('https://api.github.com', ''), body })
    return reply()
  }) as unknown as typeof globalThis.fetch
  return { host: createGitHub(REPO, TOKEN, fetch), sent }
}

interface Issue {
  number: number; title: string; body: string; state: string; labels: string[]; createdAt: string; updatedAt: string
  comments: { body: string; createdAt: string; url: string }[]
}

/** The part of GitHub the contract touches, with state: the REST writes and the GraphQL reads. */
function statefulFetch() {
  const issues = new Map<number, Issue>()
  const labels = new Set<string>()
  let last = 0
  let time = Date.parse('2026-01-01T00:00:00Z')
  const now = () => new Date((time += 1000)).toISOString()

  const author = { __typename: 'User', login: 'dev' }
  const trust = { author, authorAssociation: 'OWNER', viewerDidAuthor: true }
  const node = (i: Issue) => ({
    number: i.number, title: i.title, body: i.body, url: `${BASE}/issues/${i.number}`, state: i.state,
    createdAt: i.createdAt, updatedAt: i.updatedAt, ...trust,
    labels: { nodes: i.labels.map(name => ({ name })) }, timelineItems: { nodes: [] },
  })
  const rest = (i: Issue) => ({
    number: i.number, title: i.title, body: i.body, html_url: `${BASE}/issues/${i.number}`,
    state: i.state.toLowerCase(), labels: i.labels.map(name => ({ name })), user: { login: 'dev', type: 'User' },
    author_association: 'OWNER', created_at: i.createdAt, updated_at: i.updatedAt,
  })
  const page = <T>(nodes: T[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes })

  function graphql({ query, variables }: { query: string; variables: Record<string, any> }) {
    const operation = /query (\w+)/.exec(query)?.[1]
    if (operation === 'Issues') {
      const open = [...issues.values()].filter(i => i.state === 'OPEN')
      return json({ data: { repository: { issues: page(open.map(node)) } } })
    }
    if (operation === 'Comments') {
      const comments = issues.get(variables.number)!.comments.map(c => ({ ...c, ...trust }))
      return json({ data: { repository: { issue: { comments: page(comments) } } } })
    }
    if (operation === 'IssuesByNumber') {
      const repository: Record<string, unknown> = {}
      const errors: unknown[] = []
      for (const [key, number] of Object.entries(variables).filter(([k]) => /^n\d+$/.test(k))) {
        const issue = issues.get(number)
        repository[`i${key.slice(1)}`] = issue ? node(issue) : null
        if (!issue) errors.push({ type: 'NOT_FOUND', path: ['repository', `i${key.slice(1)}`], message: 'Could not resolve' })
      }
      return json({ data: { repository }, ...(errors.length ? { errors } : {}) })
    }
    throw new Error(`no reply for ${operation}`)
  }

  function write(method: string, path: string, body: any) {
    if (path === '/labels' && method === 'POST') {
      if (labels.has(body.name)) {
        return problem(422, 'Validation Failed', [{ resource: 'Label', code: 'already_exists', field: 'name' }])
      }
      labels.add(body.name)
      return json(body, 201)
    }
    if (path === '/issues' && method === 'POST') {
      const createdAt = now()
      const issue: Issue = {
        number: ++last, title: body.title, body: body.body, state: 'OPEN', labels: body.labels ?? [],
        createdAt, updatedAt: createdAt, comments: [],
      }
      issues.set(issue.number, issue)
      return json(rest(issue), 201)
    }
    const [, number, sub, label] = /^\/issues\/(\d+)(?:\/(\w+)(?:\/([^/]+))?)?$/.exec(path) ?? []
    const issue = issues.get(Number(number))
    if (!issue) return problem(404, 'Not Found')
    if (!sub && method === 'PATCH') {
      if (body.body !== undefined) issue.body = body.body
      if (body.state) issue.state = body.state.toUpperCase()
      issue.updatedAt = now()
      return json(rest(issue))
    }
    if (sub === 'comments' && method === 'POST') {
      const createdAt = now()
      const url = `${BASE}/issues/${issue.number}#issuecomment-${issue.comments.length + 1}`
      issue.comments.push({ body: body.body, createdAt, url })
      issue.updatedAt = createdAt
      return json({ body: body.body, html_url: url, created_at: createdAt, user: { login: 'dev' } }, 201)
    }
    if (sub === 'labels' && method === 'POST') {
      issue.labels = [...new Set([...issue.labels, ...body.labels])]
      return json(issue.labels.map(name => ({ name })))
    }
    if (sub === 'labels' && method === 'DELETE') {
      const name = decodeURIComponent(label!)
      if (!issue.labels.includes(name)) return problem(404, 'Label does not exist')
      issue.labels = issue.labels.filter(l => l !== name)
      return json(issue.labels.map(l => ({ name: l })))
    }
    throw new Error(`no reply for ${method} ${path}`)
  }

  return (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const { pathname } = new URL(String(url))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (pathname === '/graphql') return graphql(body)
    return write(init!.method!, pathname.replace('/repos/o/r', ''), body)
  }) as unknown as typeof globalThis.fetch
}

hostContract('github', async () => createGitHub(REPO, TOKEN, statefulFetch()))

const ISSUE = {
  number: 7, title: 'T', body: null, html_url: `${BASE}/issues/7`, state: 'open',
  labels: [{ name: 'a' }, 'b'], user: { login: 'someone' }, author_association: 'NONE',
  created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-03T00:00:00Z',
}
const PULL = {
  number: 8, title: 'P', body: null, html_url: `${BASE}/pull/8`, state: 'open', draft: true,
  head: { ref: 'issue/7-x', repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } },
  user: { login: 'dev', type: 'User' }, updated_at: '2026-01-04T00:00:00Z',
}

describe('GitHub writes', () => {
  test('createIssue', async () => {
    const { host, sent } = hostAnswering(() => json(ISSUE, 201))
    expect(await host.createIssue({ title: 'T', body: 'B', labels: ['a', 'b'] })).toEqual({
      number: 7, title: 'T', body: '', url: `${BASE}/issues/7`, state: 'open', labels: ['a', 'b'],
      author: 'someone', trusted: true, createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-03T00:00:00Z',
    })
    expect(sent).toEqual([{ method: 'POST', path: '/repos/o/r/issues', body: { title: 'T', body: 'B', labels: ['a', 'b'] } }])
  })

  test('updateBody sends only the body', async () => {
    const { host, sent } = hostAnswering(() => json(ISSUE))
    await host.updateBody(7, 'New')
    expect(sent).toEqual([{ method: 'PATCH', path: '/repos/o/r/issues/7', body: { body: 'New' } }])
  })

  test.each([['completed', 'completed'], ['not-planned', 'not_planned']] as const)('closeIssue %s', async (reason, sentReason) => {
    const { host, sent } = hostAnswering(() => json(ISSUE))
    await host.closeIssue(7, reason)
    expect(sent).toEqual([{ method: 'PATCH', path: '/repos/o/r/issues/7', body: { state: 'closed', state_reason: sentReason } }])
  })

  test('addComment', async () => {
    const answer = { body: 'Hi', html_url: `${BASE}/issues/7#issuecomment-1`, created_at: '2026-01-02T00:00:00Z', user: { login: 'dev' } }
    const { host, sent } = hostAnswering(() => json(answer, 201))
    expect(await host.addComment(7, 'Hi')).toEqual({
      body: 'Hi', author: 'dev', authorIsBot: false, trusted: true, createdAt: answer.created_at, url: answer.html_url,
    })
    expect(sent).toEqual([{ method: 'POST', path: '/repos/o/r/issues/7/comments', body: { body: 'Hi' } }])
  })

  test.each([
    { login: 'github-actions', type: 'Bot' },
    { login: 'helper[bot]', type: 'User' },
  ])("a comment written as $login is a bot's", async user => {
    const answer = { body: 'Hi', html_url: 'u', created_at: '2026-01-02T00:00:00Z', user }
    const { host } = hostAnswering(() => json(answer, 201))
    expect(await host.addComment(7, 'Hi')).toMatchObject({ authorIsBot: true })
  })

  const LABEL = { name: 'waiting', color: 'ededed', description: 'A question' }

  test('ensureLabel creates the label', async () => {
    const { host, sent } = hostAnswering(() => json(LABEL, 201))
    await host.ensureLabel(LABEL)
    expect(sent).toEqual([{ method: 'POST', path: '/repos/o/r/labels', body: LABEL }])
  })

  test('ensureLabel leaves an existing label as it is', async () => {
    const { host, sent } = hostAnswering(() => problem(422, 'Validation Failed', [{ code: 'already_exists' }]))
    await expect(host.ensureLabel(LABEL)).resolves.toBeUndefined()
    expect(sent).toHaveLength(1)
  })

  test('ensureLabel fails on any other 422', async () => {
    const { host } = hostAnswering(() =>
      problem(422, 'Validation Failed', [{ resource: 'Label', code: 'invalid', field: 'color' }]),
    )
    await expect(host.ensureLabel(LABEL)).rejects.toThrow('GitHub failed: Validation Failed: Label color invalid')
  })

  test('addLabel', async () => {
    const { host, sent } = hostAnswering(() => json([{ name: 'waiting' }]))
    await host.addLabel(7, 'waiting')
    expect(sent).toEqual([{ method: 'POST', path: '/repos/o/r/issues/7/labels', body: { labels: ['waiting'] } }])
  })

  test('removeLabel encodes the name in the path', async () => {
    const { host, sent } = hostAnswering(() => json([]))
    await host.removeLabel(7, 'needs info/triage')
    expect(sent).toEqual([
      { method: 'DELETE', path: '/repos/o/r/issues/7/labels/needs%20info%2Ftriage', body: undefined },
    ])
  })

  test('removeLabel succeeds when the label is not there', async () => {
    const { host } = hostAnswering(() => problem(404, 'Label does not exist'))
    await expect(host.removeLabel(7, 'waiting')).resolves.toBeUndefined()
  })

  test('removeLabel fails when the issue or repository is not there', async () => {
    const { host } = hostAnswering(() => problem(404, 'Not Found'))
    await expect(host.removeLabel(7, 'waiting')).rejects.toMatchObject({ kind: 'not-found' })
  })

  test('createPullRequest', async () => {
    const { host, sent } = hostAnswering(() => json(PULL, 201))
    const input = { title: 'P', body: 'Closes #7', head: 'issue/7-x', base: 'main', draft: true }
    expect(await host.createPullRequest(input)).toStrictEqual({
      number: 8, title: 'P', body: '', url: `${BASE}/pull/8`, state: 'OPEN', head: 'issue/7-x', base: 'main',
      sameRepo: true, author: 'dev', authorIsBot: false, updatedAt: '2026-01-04T00:00:00Z', isDraft: true,
      reviewDecision: '', failingChecks: 0,
    })
    expect(sent).toEqual([{ method: 'POST', path: '/repos/o/r/pulls', body: input }])
  })

  test('createPullRequest knows a bot and a head in a fork', async () => {
    const answer = { ...PULL, user: { login: 'helper[bot]', type: 'Bot' }, head: { ref: 'x', repo: null } }
    const { host } = hostAnswering(() => json(answer, 201))
    const made = await host.createPullRequest({ title: 'P', body: '', head: 'x', base: 'main', draft: false })
    expect(made).toMatchObject({ authorIsBot: true, sameRepo: false })
  })

  test('updatePullRequestBody sends only the body', async () => {
    const { host, sent } = hostAnswering(() => json(PULL))
    await host.updatePullRequestBody(8, 'New')
    expect(sent).toEqual([{ method: 'PATCH', path: '/repos/o/r/pulls/8', body: { body: 'New' } }])
  })
})

describe('a failed write', () => {
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => undefined, e => e as HostError)
    expect(error).toBeInstanceOf(HostError)
    return error!
  }

  test.each([
    [500, 'other'],
    [403, 'forbidden'],
    [404, 'not-found'],
  ] as const)('a %d is thrown, and the write is not tried again', async (status, kind) => {
    const { host, sent } = hostAnswering(() => problem(status, 'No'))
    expect((await failure(host.addComment(7, 'Hi'))).kind).toBe(kind)
    expect(sent).toHaveLength(1)
  })

  test('no network is thrown, and the write is not tried again', async () => {
    const { host, sent } = hostAnswering(() => Promise.reject(new TypeError('fetch failed')))
    expect((await failure(host.createIssue({ title: 'T', body: 'B' }))).kind).toBe('network')
    expect(sent).toHaveLength(1)
  })

  test("a 422 says what GitHub's validation said, on one line and without tokens", async () => {
    const { host } = hostAnswering(() =>
      problem(422, 'Validation Failed', [
        { resource: 'PullRequest', code: 'custom', message: `A pull request\nalready exists for ${TOKEN}.` },
        { resource: 'PullRequest', code: 'missing_field', field: 'base' },
        'ghp_abc123 is not wanted',
      ]),
    )
    const error = await failure(host.createPullRequest({ title: 'P', body: '', head: 'x', base: 'main', draft: false }))
    expect(error).toMatchObject({
      kind: 'other',
      message:
        'GitHub failed: Validation Failed: A pull request already exists for [redacted].; PullRequest base missing_field; [redacted] is not wanted',
    })
  })

  test('a 422 without a list of errors keeps its message', async () => {
    const { host } = hostAnswering(() => problem(422, 'Body is too long'))
    expect((await failure(host.updateBody(7, 'B'))).message).toBe('GitHub failed: Body is too long')
  })
})

const MOVED = 'The repository has moved. Update the origin remote, then run it again.'

/**
 * GitHub after a rename: a write is answered with a redirect. Followed, as `fetch` does unless told not to,
 * it ends in a 200 that says nothing was wrong.
 */
const redirect = (status: number, init?: { redirect?: string }) =>
  init?.redirect === 'manual'
    ? new Response(JSON.stringify({ message: 'Moved Permanently' }), {
        status, headers: { 'content-type': 'application/json', location: 'https://api.github.com/repositories/1' },
      })
    : json(ISSUE)

const WRITES: [string, (host: HostService) => Promise<unknown>][] = [
  ['createIssue', h => h.createIssue({ title: 'T', body: 'B' })],
  ['updateBody', h => h.updateBody(7, 'B')],
  ['addComment', h => h.addComment(7, 'Hi')],
  ['ensureLabel', h => h.ensureLabel({ name: 'waiting', color: 'ededed', description: 'A question' })],
  ['addLabel', h => h.addLabel(7, 'waiting')],
  ['removeLabel', h => h.removeLabel(7, 'waiting')],
  ['closeIssue', h => h.closeIssue(7, 'completed')],
  ['createPullRequest', h => h.createPullRequest({ title: 'P', body: '', head: 'x', base: 'main', draft: false })],
  ['updatePullRequestBody', h => h.updatePullRequestBody(8, 'B')],
]

describe('a moved repository', () => {
  describe.each([301, 302, 307, 308])('answering %d', status => {
    test.each(WRITES)('%s follows no redirect and fails', async (_, write) => {
      let requests = 0
      const fetch = (async (_url: unknown, init?: { redirect?: string }) => {
        requests++
        return redirect(status, init)
      }) as unknown as typeof globalThis.fetch
      await expect(write(createGitHub(REPO, TOKEN, fetch))).rejects.toMatchObject({ kind: 'moved', message: MOVED })
      expect(requests).toBe(1)
    })
  })

  test('a read may follow a redirect', async () => {
    const asked: (string | undefined)[] = []
    const fetch = (async (_url: unknown, init?: { redirect?: string }) => {
      asked.push(init?.redirect)
      return json({ data: { repository: { defaultBranchRef: { name: 'main' }, hasIssuesEnabled: true } } })
    }) as unknown as typeof globalThis.fetch
    await createGitHub(REPO, TOKEN, fetch).readRepository()
    expect(asked).toEqual([undefined])
  })

  test('an import with into writes nothing, and its line fails', async () => {
    const stored = statefulFetch()
    let moved = false
    const writes: string[] = []
    const fetch = (async (url: unknown, init?: { method?: string; body?: unknown; redirect?: string }) => {
      if (String(url).endsWith('/graphql')) {
        if (String(init?.body).includes('hasIssuesEnabled')) {
          return json({ data: { repository: { defaultBranchRef: { name: 'main' }, hasIssuesEnabled: true } } })
        }
      } else if (moved) {
        writes.push(`${init!.method} ${new URL(String(url)).pathname}`)
        return redirect(301, init)
      }
      return stored(url as string, init as RequestInit)
    }) as unknown as typeof globalThis.fetch
    const host = createGitHub(REPO, TOKEN, fetch)
    const { number } = await host.createIssue({ title: 'T', body: 'As it was' })
    moved = true
    const line = (n: number) => JSON.stringify({ origin: `https://example.com/i/${n}`, title: 'More', into: `#${number}` })
    const deps = { run: fakeRunner({}), connect: async () => host, now: new Date(), cwd: '/proj' }
    const model = await runImport(deps, { dryRun: false }, `${line(1)}\n${line(2)}`)
    expect(model.results).toMatchObject([
      { line: 1, outcome: 'failed', reason: MOVED },
      { line: 2, outcome: 'failed', reason: 'not tried: the run stopped at line 1' },
    ])
    expect(writes).toEqual([`POST /repos/o/r/issues/${number}/comments`])
    expect((await host.getIssues([number])).get(number)!.body).toBe('As it was')
    expect(await host.listComments(number)).toEqual([])
  })
})

describe('a write that creates', () => {
  test.each(WRITES.filter(([name]) => ['createIssue', 'addComment', 'createPullRequest'].includes(name)))(
    '%s takes only 201 for done', async (_, write) => {
      const { host } = hostAnswering(() => json(ISSUE, 200))
      await expect(write(host)).rejects.toMatchObject({ kind: 'other', message: 'GitHub answered 200 where 201 was expected.' })
    })
})

describe('errors that are not a list', () => {
  const LABEL = { name: 'waiting', color: 'ededed', description: 'A question' }

  test.each([
    ['text', 'name is taken', 'GitHub failed: Validation Failed: name is taken'],
    ['one object', { resource: 'Label', code: 'invalid', field: 'color' }, 'GitHub failed: Validation Failed: Label color invalid'],
    ['null', null, 'GitHub failed: Validation Failed'],
    ['a list holding null', [null, 'x'], 'GitHub failed: Validation Failed: x'],
  ])('%s', async (_, errors, message) => {
    const { host } = hostAnswering(() => json({ message: 'Validation Failed', errors }, 422))
    await expect(host.ensureLabel(LABEL)).rejects.toMatchObject({ kind: 'other', message })
  })

  test('one object saying the label exists is enough', async () => {
    const { host } = hostAnswering(() => json({ message: 'Validation Failed', errors: { code: 'already_exists' } }, 422))
    await expect(host.ensureLabel(LABEL)).resolves.toBeUndefined()
  })
})
