export type Label = 'waiting' | 'ready-to-close' | 'in-review' | 'in-flight' | 'not-started'

export const LABEL_ORDER: Label[] = ['waiting', 'ready-to-close', 'in-review', 'in-flight', 'not-started']

export const LABEL_TEXT: Record<Label, string> = {
  waiting: 'Waiting on you',
  'ready-to-close': 'Ready to close',
  'in-review': 'In review',
  'in-flight': 'In flight',
  'not-started': 'Not started',
}

/** A work item as Relic's search read model describes it. */
export interface WorkItem {
  id: string
  /** Path relative to the owning Relic project. */
  path: string
  title: string
  /** Project address in a federated view, root first. Undefined without federation. */
  project?: string[]
  /** Set when the waiting key is present; empty string when it carries no question. */
  waiting?: string
  /** When the item was written, ISO 8601, from the `created` key; undefined when absent or not a date. */
  created?: string
  /** URIs of the items in other systems this work item came from or was published to. */
  origins: string[]
  /** Outgoing links as resolved by Relic. */
  links: LinkRef[]
  /** Set when the item was read from another worktree, whose branch names it. */
  source?: ItemSource
}

/** Where a work item was read when it came from another worktree than the one status runs in. */
export interface ItemSource {
  /** Absolute folder of the project (the one holding relic.yaml) inside that worktree. */
  root: string
  branch: string
}

export interface LinkRef {
  href: string
  text: string
  targetPath?: string
}

export interface BranchEvidence {
  /** Short name, for example work/WORK-042-push or origin/work/WORK-042-push. */
  name: string
  remote: boolean
  tip: string
  /** ISO date of the tip commit. */
  date: string
  /** Fully merged into the default branch. Only computed in Git-only mode. */
  merged?: boolean
}

export interface CommitEvidence {
  sha: string
  date: string
  /** On the default branch. Only computed in Git-only mode. */
  merged?: boolean
}

export interface GitEvidence {
  branches: BranchEvidence[]
  /** Commits carrying a Work: trailer for the identity. */
  commits: CommitEvidence[]
}

export type ReviewDecision = 'CHANGES_REQUESTED' | 'APPROVED' | 'REVIEW_REQUIRED' | ''

export interface PullRequestEvidence {
  number: number
  title: string
  url: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  baseRef: string
  reviewDecision: ReviewDecision
  failingChecks: number
  /** Undefined when threads were not fetched or the fetch failed. */
  unresolvedThreads?: number
  /**
   * The GitHub stack this open pull request belongs to, when the host reports one: the pull
   * requests at lower positions land before it. Evidence only; Ranni computes no blocking.
   */
  stack?: PullRequestStack
}

export interface PullRequestStack {
  /** The stack's number in its repository. */
  number: number
  /** 1 is closest to the stack's base branch. */
  position: number
  size: number
  /** The branch the stack targets. */
  base: string
}

export interface Evidence {
  git: GitEvidence
  pullRequests: PullRequestEvidence[]
  /**
   * Merged without the item's own Git host saying so: a branch or trailer commit on the default branch when the
   * host is unavailable, or a pull request merged into the default branch of another repository status read.
   */
  mergedByGit: boolean
}

export interface Derived {
  label: Label
  /** Newest commit or branch tip tied to the identity, ISO. */
  lastActivity?: string
}
