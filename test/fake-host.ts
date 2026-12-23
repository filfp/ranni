import {
  HostError,
  type HostComment,
  type HostIssue,
  type HostPullRequest,
  type HostService,
  type RepoRef,
} from '../src/host/types'

type PullRequest = HostPullRequest & { labels: string[] }

/**
 * An in-memory host. It acts as the current user, `dev`, who is trusted. `writes` records every
 * write call, also one that `failOn` or a missing issue makes fail.
 */
export function fakeHost(seed: {
  repo?: RepoRef; defaultBranch?: string; issues?: Partial<HostIssue>[]; comments?: Record<number, Partial<HostComment>[]>
  pullRequests?: Partial<PullRequest>[]; onBranch?: Record<string, boolean>
  failOn?: (method: string, nth: number) => HostError | undefined
} = {}): HostService & { writes: { method: string; args: unknown[] }[] } {
  const given = structuredClone({ ...seed, failOn: undefined })
  const repo = given.repo ?? { host: 'example.test', owner: 'o', name: 'r' }
  const defaultBranch = given.defaultBranch ?? 'main'
  const base = `https://${repo.host}/${repo.owner}/${repo.name}`
  const writes: { method: string; args: unknown[] }[] = []
  const calls = new Map<string, number>()

  // A clock that starts after every seeded date, so whatever is written is the newest.
  const seeded = [...(given.issues ?? []), ...Object.values(given.comments ?? {}).flat(), ...(given.pullRequests ?? [])]
  let time = Math.max(
    Date.parse('2026-01-01T00:00:00Z'),
    ...seeded.flatMap(s => Object.entries(s).filter(([k]) => k.endsWith('At')).map(([, v]) => Date.parse(String(v)))),
  )
  const now = () => new Date((time += 1000)).toISOString()

  // Issues and pull requests share one numbering.
  let last = Math.max(0, ...[...(given.issues ?? []), ...(given.pullRequests ?? [])].map(x => x.number ?? 0))

  const newIssue = (i: Partial<HostIssue>): HostIssue => {
    const number = i.number ?? ++last
    const createdAt = i.createdAt ?? now()
    return {
      title: `Issue ${number}`, body: '', url: `${base}/issues/${number}`, state: 'open', labels: [],
      author: 'dev', trusted: true, updatedAt: createdAt, ...i, number, createdAt,
    }
  }
  const newPullRequest = (p: Partial<PullRequest>): PullRequest => {
    const number = p.number ?? ++last
    return {
      title: `PR ${number}`, body: '', url: `${base}/pull/${number}`, state: 'OPEN', head: `branch-${number}`,
      base: defaultBranch, sameRepo: true, author: 'dev', authorIsBot: false, updatedAt: now(), isDraft: false,
      reviewDecision: '', failingChecks: 0, labels: [], ...p, number,
    }
  }
  const newComment = (issue: number, c: Partial<HostComment>, index: number): HostComment => ({
    body: '', author: 'dev', authorIsBot: false, trusted: true, createdAt: now(), url: `${base}/issues/${issue}#comment-${index + 1}`, ...c,
  })

  const issues = new Map((given.issues ?? []).map(newIssue).map(i => [i.number, i]))
  const pullRequests = new Map((given.pullRequests ?? []).map(newPullRequest).map(p => [p.number, p]))
  const comments = new Map(
    Object.entries(given.comments ?? {}).map(([n, list]) => [Number(n), list.map((c, i) => newComment(Number(n), c, i))]),
  )
  const labels = new Set((given.issues ?? []).flatMap(i => i.labels ?? []))
  const limits = { title: 256, body: 65536 }

  const issueAt = (n: number): HostIssue => {
    const issue = issues.get(n)
    if (!issue) throw new HostError('not-found', `There is no issue #${n}.`)
    return issue
  }
  /** The labels of an issue or a pull request. */
  const labelled = (n: number): { labels: string[]; updatedAt: string } => pullRequests.get(n) ?? issueAt(n)
  const checkLength = (text: { title?: string; body?: string }) => {
    for (const field of ['title', 'body'] as const) {
      if ((text[field]?.length ?? 0) > limits[field]) throw new HostError('other', `The ${field} is over ${limits[field]} characters.`)
    }
  }
  const checkLabel = (name: string) => {
    if (!labels.has(name)) throw new HostError('not-found', `There is no label ${name}.`)
  }
  const withoutLabels = ({ labels: _, ...p }: PullRequest): HostPullRequest => p

  /** Counts the call, lets `failOn` fail it, and copies what comes out. */
  const call = async <T>(method: string, body: () => T): Promise<T> => {
    const nth = (calls.get(method) ?? 0) + 1
    calls.set(method, nth)
    const error = seed.failOn?.(method, nth)
    if (error) throw error
    return structuredClone(body())
  }
  const write = <T>(method: string, args: unknown[], body: () => T): Promise<T> => {
    writes.push({ method, args: structuredClone(args) })
    return call(method, body)
  }

  return {
    repo,
    limits,
    issueUrl: new RegExp(`https://${repo.host.replaceAll('.', '\\.')}/(?<owner>[\\w./-]+)/(?<name>[\\w.-]+)/issues/(?<number>\\d+)`),
    writes,
    readRepository: () => call('readRepository', () => ({ defaultBranch, issuesEnabled: true })),
    listOpenIssues: () => call('listOpenIssues', () => [...issues.values()].filter(i => i.state === 'open')),
    getIssues: numbers =>
      call('getIssues', () => new Map(numbers.flatMap(n => (issues.has(n) ? [[n, issues.get(n)!] as const] : [])))),
    listComments: issue =>
      call('listComments', () => {
        issueAt(issue)
        return [...(comments.get(issue) ?? [])].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      }),
    listPullRequests: ({ limit, since }) =>
      call('listPullRequests', () => {
        const newest = [...pullRequests.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        const done = newest.filter(p => p.state !== 'OPEN' && (!since || Date.parse(p.updatedAt) >= Date.parse(since)))
        return {
          pullRequests: [...newest.filter(p => p.state === 'OPEN'), ...done.slice(0, limit)].map(withoutLabels),
          truncated: done.length > limit,
        }
      }),
    onBranch: (shas, branch) =>
      call('onBranch', () => {
        // The seeded answers are about the default branch only.
        if (branch !== defaultBranch) throw new HostError('other', `fakeHost knows nothing about the branch ${branch}.`)
        const known = given.onBranch ?? {}
        return new Map(shas.flatMap(s => (Object.hasOwn(known, s) ? [[s, known[s]!] as const] : [])))
      }),
    createIssue: input =>
      write('createIssue', [input], () => {
        checkLength(input)
        input.labels?.forEach(checkLabel)
        const issue = newIssue({ title: input.title, body: input.body, labels: [...new Set(input.labels)] })
        issues.set(issue.number, issue)
        return issue
      }),
    updateBody: (issue, body) =>
      write('updateBody', [issue, body], () => {
        checkLength({ body })
        Object.assign(issueAt(issue), { body, updatedAt: now() })
      }),
    addComment: (issue, body) =>
      write('addComment', [issue, body], () => {
        checkLength({ body })
        const target = issueAt(issue)
        const list = comments.get(issue) ?? []
        const comment = newComment(issue, { body }, list.length)
        comments.set(issue, [...list, comment])
        target.updatedAt = comment.createdAt
        return comment
      }),
    ensureLabel: label =>
      write('ensureLabel', [label], () => {
        labels.add(label.name)
      }),
    addLabel: (issue, name) =>
      write('addLabel', [issue, name], () => {
        const target = labelled(issue)
        checkLabel(name)
        if (target.labels.includes(name)) return
        target.labels.push(name)
        target.updatedAt = now()
      }),
    removeLabel: (issue, name) =>
      write('removeLabel', [issue, name], () => {
        const target = labelled(issue)
        if (!target.labels.includes(name)) return
        target.labels = target.labels.filter(l => l !== name)
        target.updatedAt = now()
      }),
    closeIssue: (issue, reason) =>
      write('closeIssue', [issue, reason], () => {
        Object.assign(issueAt(issue), { state: 'closed', updatedAt: now() })
      }),
    getPullRequest: n => call('getPullRequest', () => pullRequests.get(n)),
    createPullRequest: input =>
      write('createPullRequest', [input], () => {
        checkLength(input)
        const { draft, ...fields } = input
        if ([...pullRequests.values()].some(p => p.state === 'OPEN' && p.sameRepo && p.head === fields.head && p.base === fields.base)) {
          throw new HostError('other', `A pull request from ${fields.head} into ${fields.base} is already open.`)
        }
        const pullRequest = newPullRequest({ ...fields, isDraft: draft })
        pullRequests.set(pullRequest.number, pullRequest)
        return withoutLabels(pullRequest)
      }),
    updatePullRequestBody: (n, body) =>
      write('updatePullRequestBody', [n, body], () => {
        checkLength({ body })
        const pullRequest = pullRequests.get(n)
        if (!pullRequest) throw new HostError('not-found', `There is no pull request #${n}.`)
        const at = now()
        Object.assign(pullRequest, { body, bodyEditedAt: at, updatedAt: at })
      }),
  }
}
