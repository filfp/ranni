import type { Landing } from './landing'
import type { Label, PullRequestEvidence } from './types'

export interface LabelEvidence {
  waiting: boolean
  /** Tied pull requests. */
  pullRequests: { state: PullRequestEvidence['state']; landing: Landing['state'] }[]
  branches: number
  commits: number
}

/** The first label that applies. */
export function deriveLabel(e: LabelEvidence): Label {
  if (e.waiting) return 'waiting'
  if (e.pullRequests.some(p => p.state === 'OPEN')) return 'in-review'
  const onTheWay = e.pullRequests.some(p => p.landing === 'merged' || p.landing === 'doubt')
  if (!onTheWay && e.pullRequests.some(p => p.landing === 'landed')) return 'ready-to-close'
  if (onTheWay) return 'landing'
  if (e.branches > 0 || e.commits > 0) return 'in-flight'
  return 'not-started'
}

export function newest(dates: (string | undefined)[]): string | undefined {
  let best: string | undefined
  let bestT = -Infinity
  for (const d of dates) {
    if (!d) continue
    const t = Date.parse(d)
    if (Number.isNaN(t)) continue
    if (t > bestT) {
      bestT = t
      best = d
    }
  }
  return best
}

/** Failing check conclusions as hosts report them for check runs and status contexts. */
const FAILING = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ERROR'])

export function countFailingChecks(rollup: unknown): number {
  if (!Array.isArray(rollup)) return 0
  let n = 0
  for (const c of rollup as Record<string, unknown>[]) {
    const v = String(c.conclusion ?? c.state ?? '').toUpperCase()
    if (FAILING.has(v)) n++
  }
  return n
}
