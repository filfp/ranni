/** In the order the board prints them. */
export type Label = 'waiting' | 'ready-to-close' | 'in-review' | 'landing' | 'in-flight' | 'not-started'

export const LABEL_ORDER: Label[] = ['waiting', 'ready-to-close', 'in-review', 'landing', 'in-flight', 'not-started']

export const LABEL_TEXT: Record<Label, string> = {
  waiting: 'Waiting on you',
  'ready-to-close': 'Ready to close',
  'in-review': 'In review',
  landing: 'Landing',
  'in-flight': 'In flight',
  'not-started': 'Not started',
}

export interface BranchEvidence {
  /** Short name, for example work/WORK-042-push or origin/work/WORK-042-push. */
  name: string
  remote: boolean
  tip: string
  /** ISO date of the tip commit. */
  date: string
}

export interface CommitEvidence {
  sha: string
  date: string
}

export interface GitEvidence {
  branches: BranchEvidence[]
  /** Commits whose trailers name the issue. */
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
