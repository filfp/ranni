import { Octokit } from '@octokit/core'
import { paginateGraphQL } from '@octokit/plugin-paginate-graphql'
import type { Runner } from '../runner'
import {
  COMMENTS_QUERY,
  compareQuery,
  DONE_PULL_REQUESTS_QUERY,
  ISSUES_QUERY,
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
import { HostError, type HostIssue, type HostProvider, type HostService, type RepoRef } from './types'

const Client = Octokit.plugin(paginateGraphQL)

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
  response?: { headers?: Record<string, unknown> }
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
    other: `GitHub failed: ${detail(message)}`,
  }
  return new HostError(kind, text[kind])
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
  if (status === 401) return hostError('auth')
  const secondary = /secondary rate limit/i.test(failure.message ?? '')
  if (status === 429 || (status === 403 && (limited || secondary))) return hostError('rate-limit')
  if (status === 403) return hostError('forbidden')
  return hostError(status === 404 ? 'not-found' : 'other', failure.message)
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

const notYet = async (): Promise<never> => {
  throw new HostError('other', 'not written yet')
}

export function createGitHub(repo: RepoRef, token: string, fetch?: typeof globalThis.fetch): HostService {
  const silent = () => {}
  const log = { debug: silent, info: silent, warn: silent, error: silent }
  const octokit = new Client({ auth: token, log, request: { fetch, log } })
  const at = { owner: repo.owner, name: repo.name }

  /** Every failure leaves as a `HostError` that cannot hold the token. */
  const read = async <T>(body: () => Promise<T>): Promise<T> => {
    try {
      return await body()
    } catch (e) {
      const error = toHostError(e)
      if (!error.message.includes(token)) throw error
      throw new HostError(error.kind, error.message.replaceAll(token, '[redacted]'))
    }
  }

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
      read(async () => {
        const data = await octokit.graphql<{ repository: { defaultBranchRef: { name: string } | null; hasIssuesEnabled: boolean } }>(
          REPOSITORY_QUERY, at,
        )
        // An empty repository has no default branch.
        return { defaultBranch: data.repository.defaultBranchRef?.name ?? '', issuesEnabled: data.repository.hasIssuesEnabled }
      }),

    listOpenIssues: () =>
      read(async () => {
        const data = await octokit.graphql.paginate<{ repository: { issues: { nodes: IssueNode[] } } }>(ISSUES_QUERY, at)
        return data.repository.issues.nodes.map(toIssue)
      }),

    getIssues: numbers =>
      read(async () => {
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
      read(async () => {
        const data = await octokit.graphql.paginate<{ repository: { issue: { comments: { nodes: CommentNode[] } } } }>(
          COMMENTS_QUERY, { ...at, number: issue },
        )
        return data.repository.issue.comments.nodes.map(toComment)
      }),

    listPullRequests: ({ limit, since }) =>
      read(async () => {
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
      read(async () => {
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
      read(async () => {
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

    createIssue: notYet,
    updateBody: notYet,
    addComment: notYet,
    ensureLabel: notYet,
    addLabel: notYet,
    removeLabel: notYet,
    closeIssue: notYet,
    createPullRequest: notYet,
    updatePullRequestBody: notYet,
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

export const github: HostProvider = {
  id: 'github',
  matches: host => host === 'github.com',
  connect: async (repo, { run, env }) => createGitHub(repo, await githubToken(run, env)),
}
