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
  if (pr.labels.some(l => l.toLowerCase() === NO_ISSUE_LABEL.name)) return 'It has the label no-issue.'
  return undefined
}

const isWaiting = (i: HostIssue | undefined) => i?.state === 'open' && waitingLabel(i) !== undefined

export const NO_ISSUE_LABEL = { name: 'no-issue', color: 'cccccc', description: 'A pull request that needs no issue (Ranni)' }

/** The author of a pull request chooses how many issues it names, and each costs reads. */
const MAX_NAMED = 50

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
  if (named.length > MAX_NAMED) {
    return { ok: false, reason: `This pull request names ${named.length} issues; the limit is ${MAX_NAMED}.` }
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
  const named = exemption(pr) ? [] : tiedIssues(pr, host.repo, ctx).map(t => t.number)
  const read = named.length <= MAX_NAMED ? named.filter(n => n <= MAX_NUMBER) : []
  const issues = read.length ? await host.getIssues(read) : new Map<number, HostIssue>()
  const questions = new Map<number, string>()
  // The one the reason names.
  const waiting = read.find(n => isWaiting(issues.get(n)))
  if (waiting !== undefined) questions.set(waiting, questionOf(await host.listComments(waiting)) ?? '')
  return checkPullRequest(pr, issues, ctx, questions)
}
