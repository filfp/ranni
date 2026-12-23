/**
 * `ranni reconcile`: clears answered questions and closes the issues whose work landed. It is the only command
 * that closes issues by itself, so when anything is uncertain it warns or does nothing.
 */
import { RanniError } from './errors'
import { MAX_LOOKED_UP, MAX_NAMED, sameRepository, tiedIssues, withinLookups, type Tie } from './evidence'
import { readSubmodules, repoToplevel } from './git'
import { HostError, STOPPING_KINDS, type HostComment, type HostIssue, type HostPullRequest, type RepoRef } from './host/types'
import { afterWrite } from './item'
import { readLandings, type Landing } from './landing'
import { readMarkers, RECONCILE_MARKER } from './markers'
import type { RefContext } from './refs'
import { printable } from './render'
import { MAX_NUMBER, readIssueRepository, slug, waitingLabel, type Deps } from './status'

const PR_LIMIT = 2000

export type WarningCode = 'reopened' | 'open-pr' | 'partial' | 'no-keyword' | 'edited-after-merge' | 'doubt'
  | 'waiting' | 'closed-unmerged' | 'closed-with-open-pr'

/** A completing pull request, and the ones that carried it to the default branch. */
export interface Proof { pr: number; via: number[] }

export type Verdict =
  | { action: 'close'; provedBy: Proof[] }
  | { action: 'warn'; code: WarningCode; prs: number[]; elsewhere: string[] }
  | { action: 'none' }

export interface ReconcileModel {
  formatVersion: 1
  dryRun: boolean
  /** Waiting issues a trusted person answered: the label was removed. */
  answered: { id: string; by: string }[]
  /** `commented` is false when the issue was closed and the comment saying why failed. */
  closed: { id: string; provedBy: Proof[]; commented?: false }[]
  warnings: { id: string; code: WarningCode; prs: number[]; text: string }[]
  failed: { id: string; reason: string }[]
  notes: string[]
}

/** The first trusted, unmarked comment by a person after the newest question. Pure. */
export function answerTo(comments: HostComment[]): HostComment | undefined {
  const at = (c: HostComment) => Date.parse(c.createdAt)
  const ordered = [...comments].sort((a, b) => at(a) - at(b))
  const questions = ordered.filter(c => readMarkers(c.body).waiting)
  const question = questions.findLast(c => c.trusted)
  // A newer question by someone untrusted leaves no answer either: that can only delay, never clear wrongly.
  if (!question || questions.some(c => at(c) > at(question))) return undefined
  // A bot's comment is a notice, also when it is the current user's: a workflow's token makes it that.
  return ordered.find(
    c => c.trusted && !c.authorIsBot && at(c) > at(question) && c.body.trim() !== '' && !readMarkers(c.body).byRanni,
  )
}

const ascending = (numbers: number[]) => numbers.sort((a, b) => a - b)

/** Pure. */
export function judge(
  issue: HostIssue,
  ties: Tie[],
  landings: Map<number, Landing>,
  openElsewhere: string[], // submodules' open tied PRs, as 'owner/repo#4'
): Verdict {
  const warn = (code: WarningCode, prs: HostPullRequest[], elsewhere: string[] = []): Verdict =>
    ({ action: 'warn', code, prs: ascending(prs.map(p => p.number)), elsewhere })
  const inState = (state: HostPullRequest['state']) => ties.filter(t => t.pr.state === state)
  const landed = (p: HostPullRequest) => landings.get(p.number)?.state === 'landed'

  // A question or an open pull request always stops a close. Until completing work landed, either is the
  // normal state of work, which status shows.
  const delivered = inState('MERGED').some(t => t.closes && landed(t.pr))
  if (waitingLabel(issue) !== undefined) return delivered ? warn('waiting', []) : { action: 'none' }
  const open = inState('OPEN').map(t => t.pr)
  if (open.length || openElsewhere.length) return delivered ? warn('open-pr', open, openElsewhere) : { action: 'none' }
  if (ties.length && inState('CLOSED').length === ties.length) return warn('closed-unmerged', ties.map(t => t.pr))

  const merged = inState('MERGED')
  const completing = merged.filter(t => t.closes).map(t => t.pr)
  if (!completing.length) {
    const done = merged.map(t => t.pr).filter(landed)
    return done.length ? warn('no-keyword', done) : { action: 'none' }
  }
  // An edit at the merge time, or at a time that cannot be compared, counts.
  const edited = completing.filter(p => p.bodyEditedAt !== undefined && !(Date.parse(p.bodyEditedAt) < Date.parse(p.mergedAt ?? '')))
  if (edited.length) return warn('edited-after-merge', edited)
  const doubtful = completing.filter(p => landings.get(p.number)?.state === 'doubt')
  if (doubtful.length) return warn('doubt', doubtful)
  const unlanded = completing.filter(p => !landed(p))
  if (unlanded.length === completing.length) return { action: 'none' }
  if (unlanded.length) return warn('partial', unlanded)

  const landing = completing.map(p => landings.get(p.number) as Extract<Landing, { state: 'landed' }>)
  if (issue.reopenedAt) {
    // An unknown time reads as NaN, which is not before anything.
    const last = Math.max(...landing.map(l => Date.parse(l.at ?? '')))
    if (!(Date.parse(issue.reopenedAt) < last)) return warn('reopened', completing)
  }
  const provedBy = completing.map((p, i) => ({ pr: p.number, via: landing[i]!.via.slice(1) }))
  return { action: 'close', provedBy: provedBy.sort((a, b) => a.pr - b.pr) }
}

const and = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items.join(''))

/** What is wrong, and what a person should do about it. */
function warningText(code: WarningCode, number: number, prs: number[], elsewhere: string[], target: string): string {
  const names = [...prs.map(n => `#${n}`), ...elsewhere]
  const list = and(names)
  const many = names.length > 1
  const is = many ? 'are' : 'is'
  const was = many ? 'were' : 'was'
  const has = many ? 'have' : 'has'
  switch (code) {
    case 'waiting':
      return 'It still asks a question nobody answered. Answer it in a comment on the issue.'
    case 'open-pr':
      return `${list} ${is} still open for it. Merge or close ${many ? 'them' : 'it'}, or take the reference to this issue out of ${many ? 'them' : 'it'}.`
    case 'closed-unmerged':
      return `${list} ${was} closed without merging. Start the work again, or close the issue as not planned (ranni close ${number} --not-planned).`
    case 'no-keyword':
      return `${list} reached ${target}, but no pull request says it completes this issue. If the work is done, close the issue (ranni close ${number}).`
    case 'edited-after-merge':
      return `The description of ${list} was edited after the merge, so it proves nothing. Check that the work is complete, then close the issue yourself (ranni close ${number}).`
    case 'doubt':
      return `It cannot be told whether the work of ${list} reached ${target}: the history may have been changed by hand. Check ${target}, and close the issue yourself if the work is there.`
    case 'partial':
      return `Only part of its work reached ${target}: ${list} ${has} not. Bring the rest to ${target}, or close the issue yourself if it is not needed.`
    case 'reopened':
      return `It was reopened after ${list} reached ${target}, or it cannot be told which came first. Check what is missing, and close the issue yourself when it is done.`
    case 'closed-with-open-pr':
      return `The issue is closed, but ${list} ${is} still open and ${many ? 'say they complete' : 'says it completes'} it. Merge or close ${many ? 'them' : 'it'}, or reopen the issue.`
  }
}

/** How each proving pull request got to the default branch. */
const proof = (provedBy: Proof[], target: string) =>
  provedBy
    .map(({ pr, via }) => (via.length ? `#${pr} reached \`${target}\` through ${and(via.map(n => `#${n}`))}` : `#${pr} is on \`${target}\``))
    .join('; ')

/** The open pull requests of the submodules that are tied to an issue of the root. One that cannot be read is a note. */
async function readOpenElsewhere(deps: Deps, home: RepoRef): Promise<{ open: Map<number, string[]>; notes: string[] }> {
  const top = (await repoToplevel(deps.run, deps.cwd)) ?? deps.cwd
  const { present, missing, reason } = await readSubmodules(deps.run, top)
  const gaps = missing.map(path => ({ path, note: `Submodule ${path} is not checked out, so its open pull requests are missing.` }))
  const found = await Promise.all(
    present.map(async ({ path, dir }) => {
      try {
        const host = await deps.connect(dir)
        if (sameRepository(host.repo, home)) return []
        // Only the open ones are wanted, so nothing merged or closed before now.
        const { pullRequests } = await host.listPullRequests({ limit: PR_LIMIT, since: deps.now.toISOString() })
        const source: RefContext = { repo: host.repo, issueUrl: host.issueUrl }
        return pullRequests
          .filter(p => p.state === 'OPEN')
          .flatMap(p => tiedIssues(p, home, source).map(t => ({ number: t.number, name: `${slug(host.repo)}#${p.number}` })))
      } catch (e) {
        if (!(e instanceof RanniError)) throw e
        gaps.push({ path, note: `Submodule ${path}: its open pull requests could not be read. ${e.message}` })
        return []
      }
    }),
  )
  const open = new Map<number, string[]>()
  for (const { number, name } of found.flat()) {
    const names = open.get(number) ?? []
    if (!names.includes(name)) open.set(number, [...names, name])
  }
  // In path order, whatever answered first.
  const notes = [
    ...(reason ? [`Submodules could not be listed, so their open pull requests are missing: ${reason}.`] : []),
    ...gaps.sort((a, b) => (a.path < b.path ? -1 : 1)).map(g => g.note),
  ]
  return { open, notes }
}

const id = (number: number) => `#${number}`

export async function runReconcile(deps: Deps, o: { dryRun: boolean }): Promise<ReconcileModel> {
  const host = await deps.connect(deps.cwd)
  const home = host.repo
  const { defaultBranch } = await readIssueRepository(host)
  const issues = (await host.listOpenIssues()).sort((a, b) => a.number - b.number)
  const open = new Set(issues.map(i => i.number))
  // No work for an open issue is older than the oldest one. With none open, only open pull requests matter.
  const since = issues.map(i => i.createdAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? deps.now.toISOString()
  const [listing, elsewhere] = await Promise.all([
    host.listPullRequests({ limit: PR_LIMIT, since }),
    readOpenElsewhere(deps, home),
  ])

  const model: ReconcileModel = {
    formatVersion: 1, dryRun: o.dryRun, answered: [], closed: [], warnings: [], failed: [], notes: [...elsewhere.notes],
  }
  // Every open pull request is listed whatever the limit, so none that should stop a close is missing.
  if (listing.truncated) {
    model.notes.push(`The pull request listing of ${slug(home)} stopped at ${PR_LIMIT}, so older merged ones are missing and some work may look unlanded.`)
  }
  const warn = (number: number, code: WarningCode, prs: number[], others: string[] = []) =>
    model.warnings.push({ id: id(number), code, prs, text: warningText(code, number, prs, others, defaultBranch) })

  const ctx: RefContext = { repo: home, issueUrl: host.issueUrl }
  const ties = new Map<number, Tie[]>()
  /** The open pull requests that complete numbers which are no open issue. */
  const naming: { pr: number; numbers: number[] }[] = []
  for (const pr of listing.pullRequests) {
    const tied = tiedIssues(pr, home, ctx).filter(t => t.number <= MAX_NUMBER)
    for (const { number, closes } of tied) {
      if (open.has(number)) ties.set(number, [...(ties.get(number) ?? []), { pr, closes }])
    }
    if (pr.state !== 'OPEN') continue
    const others = tied.filter(t => t.closes && !open.has(t.number))
    if (others.length > MAX_NAMED) {
      model.notes.push(`#${pr.number} completes ${others.length} issues that are not open, over the limit of ${MAX_NAMED}, so they were not checked.`)
      continue
    }
    if (others.length) naming.push({ pr: pr.number, numbers: others.map(t => t.number) })
  }
  const { numbers: lookups, left } = withinLookups(naming, p => p.numbers)
  if (left.length) {
    model.notes.push(
      `One run looks up at most ${MAX_LOOKED_UP} issue numbers from pull requests, so those of ${and(left.map(p => `#${p.pr}`))} were not looked up. Closed issues they complete were not checked.`,
    )
  }

  const merged = new Set([...ties.values()].flat().map(t => t.pr).filter(p => p.state === 'MERGED'))
  const landings = await readLandings(host, [...merged], listing.pullRequests, defaultBranch)

  let stopped: string | undefined
  /** Makes one host call about one thing; says why when it fails, and after a failure that stops the run. */
  const attempt = async <T>(call: () => Promise<T>): Promise<{ value: T; failure?: undefined } | { failure: string }> => {
    if (stopped !== undefined) return { failure: `Not tried: the run stopped. ${stopped}` }
    try {
      return { value: await call() }
    } catch (e) {
      if (!(e instanceof RanniError)) throw e
      if (e instanceof HostError && STOPPING_KINDS.has(e.kind)) stopped = e.message
      return { failure: e.message }
    }
  }
  const fail = (number: number, reason: string) => model.failed.push({ id: id(number), reason })

  const answers = new Map<number, HostComment>()
  const unread = new Set<number>()
  for (const issue of issues) {
    if (waitingLabel(issue) === undefined) continue
    const comments = await attempt(() => host.listComments(issue.number))
    if (comments.failure !== undefined) {
      fail(issue.number, comments.failure)
      unread.add(issue.number)
      continue
    }
    const answer = answerTo(comments.value)
    if (answer) answers.set(issue.number, answer)
  }
  if (lookups.length) {
    const named = await attempt(() => host.getIssues(lookups))
    if (named.failure !== undefined) {
      model.notes.push(`Closed issues named by open pull requests were not checked. ${named.failure}`)
    } else {
      for (const number of lookups) {
        if (named.value.get(number)?.state !== 'closed') continue
        warn(number, 'closed-with-open-pr', ascending(naming.filter(p => p.numbers.includes(number)).map(p => p.pr)))
      }
    }
  }

  // Before each write the issue is read again, so that what a person did during the run is not overwritten. A
  // pull request opened since the listing is not seen: listing them all again before each close costs too much.
  const readAgain = async (number: number) => (await host.getIssues([number])).get(number)
  const gone = (number: number) =>
    model.notes.push(`${id(number)} was closed or removed during the run, so it was left as it is.`)
  const judged = (issue: HostIssue) => {
    const verdict = judge(issue, ties.get(issue.number) ?? [], landings, elsewhere.open.get(issue.number) ?? [])
    if (verdict.action === 'warn') warn(issue.number, verdict.code, verdict.prs, verdict.elsewhere)
    return verdict
  }
  const unwaiting = (issue: HostIssue, label: string) => ({ ...issue, labels: issue.labels.filter(l => l !== label) })

  for (const listed of issues) {
    const { number } = listed
    if (unread.has(number)) continue
    let issue = listed
    const answer = answers.get(number)
    if (answer && o.dryRun) {
      model.answered.push({ id: id(number), by: answer.author })
      issue = unwaiting(listed, waitingLabel(listed)!)
    } else if (answer) {
      const before = await attempt(async () => {
        const issue = await readAgain(number)
        if (issue?.state !== 'open') return undefined
        const label = waitingLabel(issue)
        return { label, answer: label === undefined ? undefined : answerTo(await host.listComments(number)) }
      })
      if (before.failure !== undefined) {
        fail(number, before.failure)
        continue
      }
      if (!before.value) {
        gone(number)
        continue
      }
      const { label, answer: still } = before.value
      // Without a label and an answer now, it is left as it is and judged as it was listed: waiting.
      if (label !== undefined && still) {
        const removal = await attempt(() => afterWrite(`The label ${label} was not removed.`, host.removeLabel(number, label)))
        if (removal.failure !== undefined) {
          fail(number, removal.failure)
          continue
        }
        model.answered.push({ id: id(number), by: still.author })
        // It waits no more only when the host shows the label gone.
        const after = await attempt(() => readAgain(number))
        if (after.failure !== undefined) {
          fail(number, after.failure)
          continue
        }
        if (after.value?.state !== 'open') {
          gone(number)
          continue
        }
        issue = after.value
      }
    }

    let verdict = judged(issue)
    if (verdict.action === 'close' && !o.dryRun) {
      const fresh = await attempt(() => readAgain(number))
      if (fresh.failure !== undefined) {
        fail(number, fresh.failure)
        continue
      }
      if (fresh.value?.state !== 'open') {
        gone(number)
        continue
      }
      verdict = judged(fresh.value)
    }
    if (verdict.action !== 'close') continue
    const closed: ReconcileModel['closed'][number] = { id: id(number), provedBy: verdict.provedBy }
    if (o.dryRun) {
      model.closed.push(closed)
      continue
    }
    // Closed first, so that a failure cannot repeat the comment on every run.
    const closing = await attempt(() => host.closeIssue(number, 'completed'))
    if (closing.failure !== undefined) {
      fail(number, closing.failure)
      continue
    }
    model.closed.push(closed)
    const comment = `${RECONCILE_MARKER}\nClosed by \`ranni reconcile\`: ${proof(verdict.provedBy, defaultBranch)}.`
    const commenting = await attempt(() => host.addComment(number, comment))
    if (commenting.failure !== undefined) {
      closed.commented = false
      model.notes.push(`${closed.id} was closed, but the comment saying why was not posted. ${commenting.failure}`)
    }
  }
  model.warnings.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
  return model
}

/** Whether some write failed. */
export const reconcileFailed = (m: ReconcileModel) => m.failed.length > 0 || m.closed.some(c => c.commented === false)

export function renderReconcile(m: ReconcileModel): string {
  const landed = (provedBy: Proof[]) =>
    provedBy.map(({ pr, via }) => (via.length ? `#${pr} (carried by ${and(via.map(n => `#${n}`))})` : `#${pr}`))
  const label = m.dryRun ? 'the label waiting would be removed' : 'the label waiting was removed'
  const lines = [
    ...m.answered.map(a => ({ id: a.id, text: `Answered by @${a.by}: ${label}.` })),
    ...m.closed.map(c => ({ id: c.id, text: `${m.dryRun ? 'Would close' : 'Closed'}: the work landed in ${and(landed(c.provedBy))}.` })),
    ...m.warnings,
    ...m.failed.map(f => ({ id: f.id, text: `Failed: ${f.reason}` })),
  ].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
  return [
    ...m.notes.map(n => `! ${n}`),
    ...lines.map(l => `${l.id}  ${l.text}`),
    ...(lines.length ? [] : ['Nothing to close, and nothing needs attention.']),
    ...(m.dryRun ? ['Dry run: nothing was written.'] : []),
  ].map(printable).join('\n') + '\n'
}
