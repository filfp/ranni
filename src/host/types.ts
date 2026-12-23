import { RanniError } from '../errors'
import type { Runner } from '../runner'
import type { PullRequestStack, ReviewDecision } from '../types'

export interface RepoRef { host: string; owner: string; name: string }

export interface HostIssue {
  number: number; title: string; body: string; url: string
  state: 'open' | 'closed'
  labels: string[]
  author: string; trusted: boolean
  createdAt: string; updatedAt: string
  reopenedAt?: string
}
export interface HostComment { body: string; author: string; authorIsBot: boolean; trusted: boolean; createdAt: string; url: string }

export interface HostPullRequest {
  number: number; title: string; body: string; url: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  head: string; base: string
  /** False when the head branch lives in a fork. */
  sameRepo: boolean
  author: string; authorIsBot: boolean; updatedAt: string
  bodyEditedAt?: string
  mergedAt?: string; mergeCommit?: string
  /** The merge squashed or rebased, so the original commits are not on the base branch. */
  rewritten?: boolean
  // Open pull requests only:
  isDraft: boolean; reviewDecision: ReviewDecision; failingChecks: number
  unresolvedThreads?: number; stack?: PullRequestStack
}

export interface HostService {
  readonly repo: RepoRef
  readonly limits: { title: number; body: number }
  /** Matches an issue URL; named groups `owner`, `name`, `number`. */
  readonly issueUrl: RegExp
  readRepository(): Promise<{ defaultBranch: string; issuesEnabled: boolean }>
  listOpenIssues(): Promise<HostIssue[]>
  getIssues(numbers: number[]): Promise<Map<number, HostIssue>>
  listComments(issue: number): Promise<HostComment[]>
  /** All open ones, plus merged and closed ones, newest update first, back to `since` and at most `limit`. */
  listPullRequests(o: { limit: number; since?: string }): Promise<{ pullRequests: HostPullRequest[]; truncated: boolean }>
  /** Whether each commit is reachable from the branch. A commit the host does not know is left out. */
  onBranch(shas: string[], branch: string): Promise<Map<string, boolean>>
  createIssue(i: { title: string; body: string; labels?: string[] }): Promise<HostIssue>
  updateBody(issue: number, body: string): Promise<void>
  addComment(issue: number, body: string): Promise<HostComment>
  ensureLabel(l: { name: string; color: string; description: string }): Promise<void>
  addLabel(issue: number, name: string): Promise<void>
  removeLabel(issue: number, name: string): Promise<void>
  closeIssue(issue: number, reason: 'completed' | 'not-planned'): Promise<void>
  /** One pull request, without checks, threads or stack: `failingChecks` is 0, `unresolvedThreads` and `stack` are unset. */
  getPullRequest(n: number): Promise<(HostPullRequest & { labels: string[] }) | undefined>
  createPullRequest(p: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<HostPullRequest>
  updatePullRequestBody(n: number, body: string): Promise<void>
}

export interface HostProvider {
  id: string
  matches(host: string): boolean
  /** Other names a remote may give one of this provider's hosts, and the host each stands for. */
  aliases?: Readonly<Record<string, string>>
  connect(repo: RepoRef, deps: { run: Runner; env: Record<string, string | undefined> }): Promise<HostService>
  /** The file that runs reconcile and check on this host, when it has one. */
  workflow?(o: { defaultBranch: string; version: string }): { path: string; text: string }
}

export type HostErrorKind = 'no-remote' | 'unsupported' | 'auth' | 'forbidden' | 'not-found' | 'rate-limit' | 'network' | 'moved' | 'other'

/** The kinds after which the next call would fail too, so a run stops. */
export const STOPPING_KINDS: ReadonlySet<HostErrorKind> = new Set(['rate-limit', 'auth', 'network', 'moved'])
export class HostError extends RanniError {
  constructor(readonly kind: HostErrorKind, message: string) {
    super(message)
  }
}
