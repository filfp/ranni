import type { HostPullRequest, HostService } from './host/types'

export type Landing =
  | { state: 'landed'; at?: string; via: number[] }  // via: the PR itself, then the ones that carried it
  | { state: 'doubt'; via: number[] }
  | { state: 'merged' }                              // not on the default branch yet
  | { state: 'unmerged' }

/** The merged pull requests that took the work of `pr` from its base to `target`, in order. */
export function carriedBy(pr: HostPullRequest, all: HostPullRequest[], target: string): HostPullRequest[] | undefined {
  if (!pr.mergedAt) return undefined
  const since = Date.parse(pr.mergedAt)
  const later = all
    .filter(p => p.number !== pr.number && p.sameRepo && p.state === 'MERGED' && Date.parse(p.mergedAt ?? '') >= since)
    .sort((a, b) => Date.parse(a.mergedAt!) - Date.parse(b.mergedAt!) || a.number - b.number)
  // One pass in time order: a branch keeps the first path that reached it, so cycles end.
  const paths = new Map<string, HostPullRequest[]>([[pr.base, []]])
  for (const p of later) {
    const path = paths.get(p.head)
    if (path && !paths.has(p.base)) paths.set(p.base, [...path, p])
  }
  return paths.get(target)
}

/** `reachable`: whether the merge commit of `pr` is on `target`; undefined when the host could not say. */
export function landingOf(pr: HostPullRequest, all: HostPullRequest[], target: string, reachable: boolean | undefined): Landing {
  if (pr.state !== 'MERGED') return { state: 'unmerged' }
  if (pr.base === target) return { state: 'landed', at: pr.mergedAt, via: [pr.number] }
  const path = carriedBy(pr, all, target)
  if (!path) return reachable ? { state: 'landed', via: [pr.number] } : { state: 'merged' }
  const via = [pr.number, ...path.map(p => p.number)]
  // A squash or rebase on the way rewrote the commits, so their absence from `target` says nothing.
  if (reachable || path.some(p => p.rewritten)) return { state: 'landed', at: path.at(-1)!.mergedAt, via }
  return { state: 'doubt', via }
}

/** The landing of each of `prs`, by number, asking the host at most once which merge commits are on `target`. */
export async function readLandings(
  host: HostService, prs: HostPullRequest[], all: HostPullRequest[], target: string,
): Promise<Map<number, Landing>> {
  const shas = prs.flatMap(p => (p.state === 'MERGED' && p.base !== target && p.mergeCommit ? [p.mergeCommit] : []))
  const onTarget = shas.length ? await host.onBranch([...new Set(shas)], target) : new Map<string, boolean>()
  return new Map(prs.map(p => [p.number, landingOf(p, all, target, p.mergeCommit ? onTarget.get(p.mergeCommit) : undefined)]))
}
