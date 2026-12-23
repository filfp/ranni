import { Octokit } from '@octokit/core'
import { paginateGraphQL } from '@octokit/plugin-paginate-graphql'
import type { Runner } from '../runner'
import {
  COMMENTS_QUERY,
  compareQuery,
  DONE_PULL_REQUESTS_QUERY,
  ISSUES_QUERY,
  isBot,
  issuesByNumberQuery,
  objectsQuery,
  openPullRequestsQuery,
  PULL_REQUEST_QUERY,
  REPOSITORY_QUERY,
  toComment,
  toIssue,
  toPullRequest,
  type CommentNode,
  type IssueNode,
  type PullRequestNode,
} from './github-queries'
import {
  HostError,
  type HostComment,
  type HostIssue,
  type HostProvider,
  type HostPullRequest,
  type HostService,
  type RepoRef,
} from './types'

const Client = Octokit.plugin(paginateGraphQL)

const MOVED = 'The repository has moved. Update the origin remote, then run it again.'

const isRedirect = (status: number) => status >= 300 && status < 400

/** How many aliased lookups one query carries. */
const BATCH = 50
/** Looking an object up is cheaper than comparing it. */
const OBJECT_BATCH = 100
/** A full commit sha; GitHub refuses a whole query over a value that is not an object id. */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

interface GraphqlError { type?: string; message?: string; path?: (string | number)[] }
/** What Octokit throws: an HTTP failure has a `status`, a GraphQL one has `errors` and maybe partial `data`. */
interface OctokitFailure {
  name?: string
  message?: string
  status?: number
  response?: { headers?: Record<string, unknown>; data?: unknown }
  headers?: Record<string, unknown>
  errors?: GraphqlError[]
  data?: unknown
}

const graphqlErrors = (e: unknown): GraphqlError[] => {
  const failure = e as OctokitFailure | undefined
  return failure?.name === 'GraphqlResponseError' ? (failure.errors ?? []) : []
}

/** Of several errors in one answer, the kind that says most about what to do. */
const PRECEDENCE: HostError['kind'][] = ['rate-limit', 'auth', 'forbidden', 'not-found']

const GRAPHQL_KINDS: Record<string, HostError['kind']> = {
  NOT_FOUND: 'not-found', FORBIDDEN: 'forbidden', INSUFFICIENT_SCOPES: 'forbidden', RATE_LIMITED: 'rate-limit', RATE_LIMIT: 'rate-limit',
}

/** The first line of a message, without anything shaped like a token. */
const detail = (message: unknown) =>
  String(message ?? '').split('\n')[0]!.replace(/\b(?:gh[a-z]_|github_pat_)\w+/g, '[redacted]')

function hostError(kind: HostError['kind'], message?: unknown): HostError {
  const text: Record<HostError['kind'], string> = {
    'no-remote': 'This repository has no GitHub remote.',
    unsupported: 'Ranni does not support this host.',
    auth: 'GitHub refused the token: set GITHUB_TOKEN or run `gh auth login`.',
    forbidden: 'GitHub does not allow this token to do that.',
    'not-found': `GitHub did not find it: ${detail(message)}`,
    'rate-limit': "GitHub's rate limit is reached. Try again later.",
    network: 'No network to reach GitHub.',
    moved: MOVED,
    other: `GitHub failed: ${detail(message)}`,
  }
  return new HostError(kind, text[kind])
}

interface ValidationError { resource?: string; field?: string; code?: string; message?: string }
/** The body of a refused request. */
interface Problem { message?: string; errors?: (ValidationError | string)[] }

/** `errors` is a list, whatever GitHub sent: one entry alone, or nothing. */
const problem = (e: unknown): Problem => {
  const data = (e as OctokitFailure | undefined)?.response?.data
  if (typeof data !== 'object' || data === null) return {}
  const { message, errors } = data as { message?: string; errors?: unknown }
  return { message, errors: [errors].flat().filter(x => typeof x === 'string' || (typeof x === 'object' && x !== null)) as Problem['errors'] }
}

/** Whether GitHub refused the request with this status. */
const refused = (e: unknown, status: number) => (e as OctokitFailure | undefined)?.status === status

/** What GitHub's validation said, on one line. */
function validationMessage({ message, errors }: Problem): string | undefined {
  if (!message) return undefined
  const each = (errors ?? []).map(x =>
    typeof x === 'string' ? x : (x.message ?? [x.resource, x.field, x.code].filter(Boolean).join(' ')),
  )
  return [message, each.join('; ')].filter(Boolean).join(': ').replace(/\s+/g, ' ')
}

export function toHostError(e: unknown): HostError {
  if (e instanceof HostError) return e
  const failure = (e ?? {}) as OctokitFailure
  const headers = failure.response?.headers ?? failure.headers ?? {}
  const limited = String(headers['x-ratelimit-remaining']) === '0' || headers['retry-after'] !== undefined
  const errors = graphqlErrors(e)
  if (errors.length) {
    for (const kind of PRECEDENCE) {
      const found = errors.find(x => GRAPHQL_KINDS[x.type ?? ''] === kind)
      if (found) return hostError(kind, found.message)
    }
    return hostError(limited ? 'rate-limit' : 'other', errors[0]!.message)
  }
  if (failure.name === 'AbortError') return hostError('network')
  // Anything else comes from reading an answer that did not have the shape asked for.
  if (failure.name !== 'HttpError') return new HostError('other', 'GitHub answered something unexpected.')
  const { status } = failure
  // Octokit reports a fetch that failed as status 500 with no response.
  if (!failure.response) return hostError('network')
  // 304 is the one redirect Octokit throws itself.
  if (status !== undefined && isRedirect(status)) return hostError('moved')
  if (status === 401) return hostError('auth')
  const secondary = /secondary rate limit/i.test(failure.message ?? '')
  if (status === 429 || (status === 403 && (limited || secondary))) return hostError('rate-limit')
  if (status === 403) return hostError('forbidden')
  const said = status === 422 ? validationMessage(problem(e)) : undefined
  return hostError(status === 404 ? 'not-found' : 'other', said ?? failure.message)
}

/** Whether the failure is only that lookups under `repository`, named as `lookup` accepts, found nothing. */
function onlyMissing(e: unknown, lookup: (name: string) => boolean = () => true): boolean {
  const errors = graphqlErrors(e)
  return errors.length > 0 && errors.every(
    x => x.type === 'NOT_FOUND' && x.path?.length === 2 && x.path[0] === 'repository' && lookup(String(x.path[1])),
  )
}

/** The data of a query whose only errors are aliased lookups that found nothing; any other failure is thrown. */
function foundData<T>(e: unknown): T {
  const { data } = e as OctokitFailure
  if (!onlyMissing(e) || !data) throw e
  return data as T
}

/** A host without stacked pull requests rejects their fields; the query is then repeated without them. */
async function withStacks<T>(read: (stacks: boolean) => Promise<T>): Promise<T> {
  try {
    return await read(true)
  } catch (e) {
    const missing = /Field ['"]stack(?:Entry)?['"] doesn't exist|Cannot query field ['"]stack(?:Entry)?['"]/
    if (!graphqlErrors(e).some(x => missing.test(x.message ?? ''))) throw e
    return read(false)
  }
}

const batches = <T>(list: T[], size = BATCH): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))

interface RestIssue {
  number: number; title: string; body?: string | null; html_url: string; state: string
  labels: (string | { name?: string })[]
  user: { login: string } | null
  created_at: string; updated_at: string
}

interface RestComment { body?: string; html_url: string; created_at: string; user: { login: string; type: string } | null }

interface RestPullRequest {
  number: number; title: string; body: string | null; html_url: string; state: string; draft?: boolean
  head: { ref: string; repo: { id: number | bigint } | null }
  base: { ref: string; repo: { id: number | bigint } }
  user: { login: string; type: string } | null
  updated_at: string
}

// The answers to a write. What the current token has just written is trusted.

const writtenIssue = (answer: RestIssue): HostIssue => ({
  number: answer.number,
  title: answer.title,
  body: answer.body ?? '',
  url: answer.html_url,
  state: answer.state === 'open' ? 'open' : 'closed',
  labels: answer.labels.map(l => (typeof l === 'string' ? l : (l.name ?? ''))),
  author: answer.user?.login ?? '',
  trusted: true,
  createdAt: answer.created_at,
  updatedAt: answer.updated_at,
})

function writtenComment(answer: RestComment): HostComment {
  const author = answer.user?.login ?? ''
  return {
    body: answer.body ?? '',
    author,
    authorIsBot: isBot(answer.user?.type, author),
    trusted: true,
    createdAt: answer.created_at,
    url: answer.html_url,
  }
}

/** A pull request just opened: it has no review and no checks yet. */
function openedPullRequest(answer: RestPullRequest): HostPullRequest {
  const author = answer.user?.login ?? ''
  return {
    number: answer.number,
    title: answer.title,
    body: answer.body ?? '',
    url: answer.html_url,
    state: 'OPEN',
    head: answer.head.ref,
    base: answer.base.ref,
    sameRepo: answer.head.repo?.id === answer.base.repo.id,
    author,
    authorIsBot: isBot(answer.user?.type, author),
    updatedAt: answer.updated_at,
    isDraft: answer.draft === true,
    reviewDecision: '',
    failingChecks: 0,
  }
}

export function createGitHub(repo: RepoRef, token: string, fetch?: typeof globalThis.fetch): HostService {
  const silent = () => {}
  const log = { debug: silent, info: silent, warn: silent, error: silent }
  const octokit = new Client({ auth: token, log, request: { fetch, log } })
  const at = { owner: repo.owner, name: repo.name }
  /** The same repository, as the REST paths name it. */
  const path = { owner: repo.owner, repo: repo.name }

  /** Every failure leaves as a `HostError` that cannot hold the token. */
  const guarded = async <T>(body: () => Promise<T>): Promise<T> => {
    try {
      return await body()
    } catch (e) {
      const error = toHostError(e)
      if (!error.message.includes(token)) throw error
      throw new HostError(error.kind, error.message.replaceAll(token, '[redacted]'))
    }
  }

  /**
   * Sends a write, following no redirect: GitHub may answer one on a renamed repository, and `fetch` turns a
   * redirected POST into a GET, whose 200 would pass for the write.
   */
  const write = (async (route: string, parameters: Record<string, unknown>) => {
    const answer = await octokit.request(route, { ...parameters, request: { redirect: 'manual' } })
    const status = answer.status as number
    if (isRedirect(status)) throw hostError('moved')
    return answer
  }) as typeof octokit.request

  /** A write that creates something: only 201 says it was made. */
  const create = (async (route: string, parameters: Record<string, unknown>) => {
    const answer = await write(route, parameters)
    const status = answer.status as number
    if (status !== 201) throw new HostError('other', `GitHub answered ${status} where 201 was expected.`)
    return answer
  }) as typeof octokit.request

  async function doneSince(limit: number, since?: string) {
    const floor = since ? Date.parse(since) : -Infinity
    const found: PullRequestNode[] = []
    type Page = { repository: { pullRequests: { pageInfo: { hasNextPage: boolean }; nodes: PullRequestNode[] } } }
    for await (const page of octokit.graphql.paginate.iterator<Page>(DONE_PULL_REQUESTS_QUERY, at)) {
      const { nodes, pageInfo } = page.repository.pullRequests
      const recent = nodes.filter(n => Date.parse(n.updatedAt) >= floor)
      found.push(...recent)
      // Newest first, so nothing after an older one is recent.
      const more = pageInfo.hasNextPage && recent.length === nodes.length
      if (found.length > limit || (found.length === limit && more)) return { nodes: found.slice(0, limit), truncated: true }
      if (!more) break
    }
    return { nodes: found, truncated: false }
  }

  return {
    repo,
    limits: { title: 256, body: 65536 },
    issueUrl: /https:\/\/github\.com\/(?<owner>[\w.-]+)\/(?<name>[\w.-]+)\/issues\/(?<number>\d+)(?!\w|\/\w)/,

    readRepository: () =>
      guarded(async () => {
        const data = await octokit.graphql<{ repository: { defaultBranchRef: { name: string } | null; hasIssuesEnabled: boolean } }>(
          REPOSITORY_QUERY, at,
        )
        // An empty repository has no default branch.
        return { defaultBranch: data.repository.defaultBranchRef?.name ?? '', issuesEnabled: data.repository.hasIssuesEnabled }
      }),

    listOpenIssues: () =>
      guarded(async () => {
        const data = await octokit.graphql.paginate<{ repository: { issues: { nodes: IssueNode[] } } }>(ISSUES_QUERY, at)
        return data.repository.issues.nodes.map(toIssue)
      }),

    getIssues: numbers =>
      guarded(async () => {
        type Data = { repository: Record<string, IssueNode | null> }
        const found = new Map<number, HostIssue>()
        for (const batch of batches(numbers)) {
          const variables = { ...at, ...Object.fromEntries(batch.map((n, i) => [`n${i}`, n])) }
          const data = await octokit
            .graphql<Data>(issuesByNumberQuery(batch.length), variables)
            .catch(e => foundData<Data>(e))
          for (const node of Object.values(data.repository)) if (node) found.set(node.number, toIssue(node))
        }
        return found
      }),

    listComments: issue =>
      guarded(async () => {
        const data = await octokit.graphql.paginate<{ repository: { issue: { comments: { nodes: CommentNode[] } } } }>(
          COMMENTS_QUERY, { ...at, number: issue },
        )
        return data.repository.issue.comments.nodes.map(toComment)
      }),

    listPullRequests: ({ limit, since }) =>
      guarded(async () => {
        type Data = { repository: { pullRequests: { nodes: PullRequestNode[] } } }
        // One after the other: read together, one merged between the two answers would be in neither.
        const open = await withStacks(stacks => octokit.graphql.paginate<Data>(openPullRequestsQuery(stacks), at))
        const done = await doneSince(limit, since)
        const newest = open.repository.pullRequests.nodes.toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        // One merged in between is in both; the later state wins.
        const nodes = new Map([...newest, ...done.nodes].map(n => [n.number, n]))
        return {
          pullRequests: [...nodes.values()].map(toPullRequest),
          truncated: done.truncated,
        }
      }),

    onBranch: (shas, branch) =>
      guarded(async () => {
        // One unknown commit fails a whole comparison query with no data, so ask which exist first.
        type Objects = { repository: Record<string, { __typename: string } | null> }
        const commits: string[] = []
        for (const batch of batches(shas.filter(s => SHA.test(s)), OBJECT_BATCH)) {
          const variables = { ...at, ...Object.fromEntries(batch.map((s, i) => [`s${i}`, s])) }
          const { repository } = await octokit.graphql<Objects>(objectsQuery(batch.length), variables)
          commits.push(...batch.filter((_, i) => repository[`o${i}`]?.__typename === 'Commit'))
        }

        type Compared = { repository: { ref: Record<string, { status: string } | null> | null } }
        const on = new Map<string, boolean>()
        for (const batch of batches(commits)) {
          const variables = { ...at, ref: `refs/heads/${branch}`, ...Object.fromEntries(batch.map((s, i) => [`s${i}`, s])) }
          const { repository } = await octokit.graphql<Compared>(compareQuery(batch.length), variables)
          if (!repository.ref) throw new HostError('not-found', `There is no branch ${branch} on GitHub.`)
          for (const [i, sha] of batch.entries()) {
            const status = repository.ref[`c${i}`]?.status
            // The commit is the head of the comparison: behind or level means the branch holds it.
            if (status) on.set(sha, status === 'BEHIND' || status === 'IDENTICAL')
          }
        }
        return on
      }),

    getPullRequest: n =>
      guarded(async () => {
        type Data = { repository: { pullRequest: PullRequestNode } }
        try {
          const { repository } = await octokit.graphql<Data>(PULL_REQUEST_QUERY, { ...at, number: n })
          const node = repository.pullRequest
          return { ...toPullRequest(node), labels: node.labels!.nodes.map(l => l.name) }
        } catch (e) {
          if (onlyMissing(e, name => name === 'pullRequest')) return undefined
          throw e
        }
      }),

    // No write is tried twice: one that failed may still have been made.
    createIssue: ({ title, body, labels }) =>
      guarded(async () => {
        const { data } = await create('POST /repos/{owner}/{repo}/issues', { ...path, title, body, labels })
        return writtenIssue(data)
      }),

    updateBody: (issue, body) =>
      guarded(async () => {
        await write('PATCH /repos/{owner}/{repo}/issues/{issue_number}', { ...path, issue_number: issue, body })
      }),

    addComment: (issue, body) =>
      guarded(async () => {
        const { data } = await create('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
          ...path, issue_number: issue, body,
        })
        return writtenComment(data)
      }),

    ensureLabel: ({ name, color, description }) =>
      guarded(async () => {
        try {
          await write('POST /repos/{owner}/{repo}/labels', { ...path, name, color, description })
        } catch (e) {
          const exists = problem(e).errors?.some(x => typeof x !== 'string' && x.code === 'already_exists')
          if (!(refused(e, 422) && exists)) throw e
        }
      }),

    addLabel: (issue, name) =>
      guarded(async () => {
        await write('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
          ...path, issue_number: issue, labels: [name],
        })
      }),

    removeLabel: (issue, name) =>
      guarded(async () => {
        try {
          await write('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', {
            ...path, issue_number: issue, name,
          })
        } catch (e) {
          // A missing issue or repository is also a 404, under another message.
          if (!(refused(e, 404) && problem(e).message === 'Label does not exist')) throw e
        }
      }),

    closeIssue: (issue, reason) =>
      guarded(async () => {
        await write('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
          ...path, issue_number: issue, state: 'closed',
          state_reason: reason === 'completed' ? 'completed' : 'not_planned',
        })
      }),

    createPullRequest: ({ title, body, head, base, draft }) =>
      guarded(async () => {
        const { data } = await create('POST /repos/{owner}/{repo}/pulls', {
          ...path, title, body, head, base, draft,
        })
        return openedPullRequest(data)
      }),

    updatePullRequestBody: (n, body) =>
      guarded(async () => {
        await write('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { ...path, pull_number: n, body })
      }),
  }
}

/** `GITHUB_TOKEN`, else what `gh` is logged in with. */
export async function githubToken(run: Runner, env: Record<string, string | undefined>): Promise<string> {
  const set = env.GITHUB_TOKEN?.trim()
  if (set) return set
  const res = await run('gh', ['auth', 'token', '--hostname', 'github.com'])
  const token = res.code === 0 ? res.stdout.trim() : ''
  if (!token) throw new HostError('auth', 'No GitHub token: set GITHUB_TOKEN or run `gh auth login`.')
  return token
}

/** A YAML string that stays one whatever it holds. */
const quoted = (s: string) => `'${s.replaceAll("'", "''")}'`

/**
 * The workflow that runs `reconcile` and `check`. Both jobs check out the default branch, never the pull
 * request's code, and nothing written by others enters a `run` line.
 */
function workflow({ defaultBranch, version }: { defaultBranch: string; version: string }): { path: string; text: string } {
  // GitHub would evaluate it, however the YAML quotes it.
  if (defaultBranch.includes('${{')) {
    throw new HostError('other', `The default branch ${defaultBranch} cannot be written in a workflow. Run ranni init --no-workflow.`)
  }
  // The push filter is a pattern.
  const pattern = defaultBranch.replace(/[\\*?+[\]!]/g, '\\$&')
  const steps = (command: string, env: string[] = []) => [
    '    steps:',
    '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4',
    '        with:',
    `          ref: ${quoted(`refs/heads/${defaultBranch}`)}`,
    '          persist-credentials: false',
    '      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0',
    `      - run: ${quoted(`bunx ranni-cli@${version} ${command}`)}`,
    '        env:',
    '          GITHUB_TOKEN: ${{ github.token }}',
    ...env,
  ]
  const text = [
    '# Written by `ranni init`, which keeps your changes to it.',
    'name: Ranni',
    '',
    'on:',
    '  push:',
    `    branches: [${quoted(pattern)}]`,
    '  schedule:',
    "    - cron: '17 6 * * *'",
    '  workflow_dispatch:',
    '  issue_comment:',
    '    types: [created]',
    '  pull_request:',
    '    types: [opened, edited, reopened, synchronize, labeled, unlabeled]',
    '',
    'permissions: {}',
    '',
    'jobs:',
    '  reconcile:',
    "    if: github.event_name != 'pull_request' && (github.event_name != 'issue_comment' || (!github.event.issue.pull_request && contains(github.event.issue.labels.*.name, 'waiting')))",
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    concurrency: ranni-reconcile',
    '    permissions:',
    '      contents: read',
    '      issues: write',
    '      pull-requests: read',
    '      checks: read',
    '      statuses: read',
    ...steps('reconcile'),
    '',
    '  check:',
    "    if: github.event_name == 'pull_request'",
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    permissions:',
    '      contents: read',
    '      issues: read',
    '      pull-requests: read',
    ...steps('check --pr "$PR"', ['          PR: ${{ github.event.pull_request.number }}']),
    '',
  ].join('\n')
  return { path: '.github/workflows/ranni.yml', text }
}

export const github: HostProvider = {
  id: 'github',
  matches: host => host === 'github.com',
  aliases: { 'ssh.github.com': 'github.com' },
  connect: async (repo, { run, env }) => createGitHub(repo, await githubToken(run, env)),
  workflow,
}
