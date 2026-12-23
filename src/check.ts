import { RanniError } from './errors'
import { tiedIssues } from './evidence'
import type { HostIssue, HostPullRequest, HostService } from './host/types'
import { questionOf } from './markers'
import type { RefContext } from './refs'
import { MAX_NUMBER, readIssueRepository, slug, waitingLabel } from './status'

export type CheckResult = { ok: true; why: string } | { ok: false; reason: string }

type PullRequest = HostPullRequest & { labels: string[] }

/** Why a pull request needs no issue, when it needs none. */
function exemption(pr: PullRequest): string | undefined {
  if (pr.authorIsBot) return 'A bot opened it.'
  if (pr.labels.some(l => l.toLowerCase() === 'no-issue')) return 'It has the label no-issue.'
  return undefined
}

const isWaiting = (i: HostIssue | undefined) => i?.state === 'open' && waitingLabel(i) !== undefined

const list = (numbers: number[]) => numbers.map(n => `#${n}`).join(', ')

/** Pure. `questions` holds what the waiting issues ask. */
export function checkPullRequest(
  pr: PullRequest, issues: Map<number, HostIssue>, ctx: RefContext, questions: Map<number, string> = new Map(),
): CheckResult {
  const exempt = exemption(pr)
  if (exempt) return { ok: true, why: exempt }
  const named = tiedIssues(pr, ctx.repo, ctx).map(t => t.number)
  if (!named.length) {
    return { ok: false, reason: 'It names no issue. Add `Closes #<id>` or `Refs #<id>` to its description, or the label no-issue.' }
  }
  const waiting = named.find(n => isWaiting(issues.get(n)))
  if (waiting !== undefined) {
    const question = questions.get(waiting)
    return { ok: false, reason: `#${waiting} is waiting for an answer${question ? `: ${question}` : '.'}` }
  }
  const open = named.filter(n => issues.get(n)?.state === 'open')
  if (!open.length) return { ok: false, reason: `It names only issues that are closed or do not exist: ${list(named)}.` }
  return { ok: true, why: `It names ${list(open)}.` }
}

/** `checkPullRequest` on what the host says of pull request `number`. */
export async function runCheck(host: HostService, number: number): Promise<CheckResult> {
  await readIssueRepository(host)
  const pr = number <= MAX_NUMBER ? await host.getPullRequest(number) : undefined
  if (!pr) throw new RanniError(`#${number} is not a pull request of ${slug(host.repo)}.`)
  const ctx: RefContext = { repo: host.repo, issueUrl: host.issueUrl }
  const named = exemption(pr) ? [] : tiedIssues(pr, host.repo, ctx).map(t => t.number).filter(n => n <= MAX_NUMBER)
  const issues = named.length ? await host.getIssues(named) : new Map<number, HostIssue>()
  const questions = new Map<number, string>()
  for (const issue of issues.values()) {
    if (isWaiting(issue)) questions.set(issue.number, questionOf(await host.listComments(issue.number)) ?? '')
  }
  return checkPullRequest(pr, issues, ctx, questions)
}
