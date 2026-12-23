import type { HostPullRequest, RepoRef } from './host/types'
import { branchIssue, declaredRefs, mentionedRefs, type IssueRef, type RefContext } from './refs'

export interface Tie { pr: HostPullRequest; closes: boolean }

export const sameRepository = (a: RepoRef, b: RepoRef) =>
  [a.host, a.owner, a.name].join('/').toLowerCase() === [b.host, b.owner, b.name].join('/').toLowerCase()

/** The author of a pull request chooses how many issues it names, and each costs a read. */
export const MAX_NAMED = 50
/** How many such numbers one run of `status` or `reconcile` looks up, over all pull requests. */
export const MAX_LOOKED_UP = 500

/** The numbers to look up for `items`, in order, and the items whose numbers no longer fit in the run. Pure. */
export function withinLookups<T>(items: T[], numbersOf: (item: T) => number[]): { numbers: number[]; left: T[] } {
  const numbers = new Set<number>()
  const left: T[] = []
  for (const item of items) {
    const added = new Set(numbersOf(item).filter(n => !numbers.has(n)))
    if (numbers.size + added.size > MAX_LOOKED_UP) left.push(item)
    else added.forEach(n => numbers.add(n))
  }
  return { numbers: [...numbers], left }
}

/** The issues of `home` that a pull request of `source` is tied to: branch, title, `Refs` line, closing keyword. Pure. */
export function tiedIssues(pr: HostPullRequest, home: RepoRef, source: RefContext): { number: number; closes: boolean }[] {
  const ties = new Map<number, boolean>()
  const tie = (number: number, closes: boolean) => ties.set(number, closes || ties.get(number) === true)
  // A reference is always on the host of the repository it was written in.
  const isHome = (ref: IssueRef) => sameRepository({ host: source.repo.host, owner: ref.owner, name: ref.name }, home)

  // A branch cannot name a repository, so its number is one of `source`.
  const branch = sameRepository(source.repo, home) ? branchIssue(pr.head) : undefined
  if (branch) tie(branch, false)
  // Only the body completes an issue: a title ties, whatever words it uses.
  for (const ref of mentionedRefs(pr.title, source)) if (isHome(ref)) tie(ref.number, false)
  for (const ref of declaredRefs(pr.body, source)) if (isHome(ref)) tie(ref.number, ref.closes)

  return [...ties].map(([number, closes]) => ({ number, closes }))
}

/** Pull requests of `source` tied to an issue of `home`. Built on `tiedIssues`. */
export function tiesTo(issue: number, home: RepoRef, prs: HostPullRequest[], source: RefContext): Tie[] {
  return prs.flatMap(pr =>
    tiedIssues(pr, home, source).filter(t => t.number === issue).map(({ closes }) => ({ pr, closes })))
}
