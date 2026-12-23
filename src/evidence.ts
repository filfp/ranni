import type { HostPullRequest, RepoRef } from './host/types'
import { branchIssue, declaredRefs, mentionedRefs, type IssueRef, type RefContext } from './refs'

export interface Tie { pr: HostPullRequest; closes: boolean }

export const sameRepository = (a: RepoRef, b: RepoRef) =>
  [a.host, a.owner, a.name].join('/').toLowerCase() === [b.host, b.owner, b.name].join('/').toLowerCase()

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
