import { RanniError } from './errors'
import { sameRepository } from './evidence'
import { installHook, type HookState } from './hook'
import type { HostIssue, HostPullRequest, HostService } from './host/types'
import { cutTitle, slugOf } from './import'
import { findOpenIssue, given } from './item'
import { questionOf } from './markers'
import { branchIssue, declaredRefs, mentionedRefs, unlinked } from './refs'
import { readIssueRepository, waitingLabel, type Deps } from './status'

export function branchFor(issue: { number: number; title: string }): string {
  const slug = slugOf(issue.title)
  return slug ? `issue/${issue.number}-${slug}` : `issue/${issue.number}`
}

const titleLine = (title: string) => title.replace(/[\r\n]+/g, ' ').trim()

/** The pull request's title from the issue's, which may be a stranger's: it must tie no other issue. Pure. */
export function defaultTitle(issue: { number: number; title: string }, host: Pick<HostService, 'repo' | 'issueUrl' | 'limits'>): string {
  const title = titleLine(cutTitle(unlinked(issue.title, host.repo), host.limits.title))
  // Judged by the parser that ties, so no spelling has to be foreseen here.
  return mentionedRefs(title, { repo: host.repo, issueUrl: host.issueUrl }).length ? `Work on #${issue.number}` : title
}

/** The issue, when work on it may go on: it is open and asks no question. */
async function findWorkable(host: HostService, number: number): Promise<HostIssue> {
  const issue = await findOpenIssue(host, number)
  if (waitingLabel(issue) === undefined) return issue
  const question = questionOf(await host.listComments(number))
  throw new RanniError(`#${number} is waiting for an answer${question ? `: ${question}` : '.'}`)
}

/** Runs Git; a failure is `failed` followed by what Git said. */
async function git(deps: Deps, args: string[], failed: string): Promise<string> {
  const res = await deps.run('git', args, { cwd: deps.cwd })
  if (res.code !== 0) throw new RanniError(`${failed}\n${res.stderr.trim()}`)
  return res.stdout
}

/** Switches to the issue's branch, the one here or the one on origin as last fetched, and else creates it. */
async function switchToBranch(
  deps: Deps, host: HostService, issue: HostIssue, from?: string,
): Promise<{ branch: string; created: boolean; from?: string }> {
  const refs = await git(
    deps,
    ['for-each-ref', '--sort=-committerdate', '--format=%(HEAD)%09%(refname)%09%(symref)', 'refs/heads', 'refs/remotes/origin'],
    'The branches could not be read.',
  )
  const local: { name: string; current: boolean }[] = []
  const remote: string[] = []
  const locals = new Set<string>()
  for (const line of refs.split('\n')) {
    const [head, ref = '', symref] = line.split('\t')
    if (symref) continue
    const name = ref.replace(/^refs\/(heads|remotes\/origin)\//, '')
    if (ref.startsWith('refs/heads/')) locals.add(name)
    if (branchIssue(name) !== issue.number) continue
    if (ref.startsWith('refs/heads/')) local.push({ name, current: head === '*' })
    else remote.push(name)
  }
  const to = async (branch: string, args: string[], created: boolean) => {
    await git(deps, ['switch', ...args], `Git did not switch to ${branch}.`)
    return { branch, created }
  }
  const here = local.find(b => b.current) ?? local[0]
  if (here) return here.current ? { branch: here.name, created: false } : to(here.name, [here.name], false)
  const theirs = remote[0]
  if (theirs) return to(theirs, ['-c', theirs, '--track', `origin/${theirs}`], false)
  const branch = branchFor(issue)
  const start = from ?? (await startingPoint(deps, host, issue.number, locals))
  // --no-track: the new branch is not to pull from the one it starts at.
  return { ...(await to(branch, ['-c', branch, ...(from ? ['--no-track', from] : [])], true)), from: start }
}

/**
 * Where a new branch starts without `--from`: the current branch, else the commit checked out. On another
 * issue's branch it refuses, so that nobody builds on that issue's work without saying so.
 */
async function startingPoint(deps: Deps, host: HostService, number: number, locals: Set<string>): Promise<string> {
  const head = await deps.run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: deps.cwd })
  if (head.code !== 0) return (await git(deps, ['rev-parse', '--short', 'HEAD'], 'The current commit could not be read.')).trim()
  const current = head.stdout.trim()
  const other = branchIssue(current)
  if (!other || other === number) return current
  const { defaultBranch } = await readIssueRepository(host)
  // A clone may have the default branch on origin only.
  const clean = locals.has(defaultBranch) ? defaultBranch : `origin/${defaultBranch}`
  throw new RanniError(
    `You are on ${current}, the branch of #${other}. Run it with --from ${clean} to start clean, or --from ${current} to build on it.`,
  )
}

export async function runStart(
  deps: Deps, o: { id: number; from?: string },
): Promise<{ branch: string; created: boolean; from?: string; hook: HookState }> {
  // Git would read it as an option.
  if (o.from?.startsWith('-')) throw new RanniError('--from takes a branch, which cannot start with "-".')
  const host = await deps.connect(deps.cwd)
  const issue = await findWorkable(host, o.id)
  const result = await switchToBranch(deps, host, issue, o.from)
  return { ...result, hook: await installHook(deps.run, deps.cwd) }
}

export interface Submitted {
  number: number
  url: string
  created: boolean
  /** The line added to a pull request that was already open. */
  added?: string
  /** The issue the description still closes although `part` was asked. */
  stillCloses?: number
  /** A pull request was already open, so the caller's text went nowhere. */
  textDropped?: boolean
}

export async function runSubmit(
  deps: Deps, o: { part: boolean; base?: string; title?: string; draft: boolean }, body: string,
): Promise<Submitted> {
  const text = given(body) ?? ''
  const head = await deps.run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: deps.cwd })
  const branch = head.code === 0 ? head.stdout.trim() : ''
  const number = branchIssue(branch)
  if (!number) throw new RanniError('This branch names no issue. Run `ranni start <id>`.')

  const host = await deps.connect(deps.cwd)
  const issue = await findWorkable(host, number)
  const base = o.base ?? (await readIssueRepository(host)).defaultBranch
  const { pullRequests } = await host.listPullRequests({ limit: 1 })
  // A fork's branch of the same name is someone else's work.
  const mine = pullRequests.filter(p => p.state === 'OPEN' && p.sameRepo && p.head === branch)
  const existing: HostPullRequest | undefined = mine.find(p => p.base === base) ?? mine[0]

  const line = `${o.part ? 'Refs' : 'Closes'} #${number}`
  const refTo = (description: string) =>
    declaredRefs(description, { repo: host.repo, issueUrl: host.issueUrl })
      .find(r => r.number === number && sameRepository({ host: host.repo.host, owner: r.owner, name: r.name }, host.repo))
  const declares = (description: string) => {
    const ref = refTo(description)
    return ref !== undefined && (o.part || ref.closes)
  }
  const withLine = (description: string) => {
    const kept = description.trimEnd()
    const appended = kept ? `${kept}\n\n${line}` : line
    // An unclosed code fence or comment would hide a line after it.
    const next = declares(appended) ? appended : `${line}\n\n${description}`
    if (next.length > host.limits.body) {
      throw new RanniError(`The description would be ${next.length} characters long, over the limit of ${host.limits.body}.`)
    }
    return next
  }

  // Everything is made to fit before the push.
  const description = existing
    ? declares(existing.body) ? undefined : withLine(existing.body)
    : text.split('\n').at(-1) === line && declares(text) ? text : withLine(text)
  const title = o.title === undefined ? defaultTitle(issue, host) : titleLine(o.title)
  if (!existing && (!title || title.length > host.limits.title)) {
    throw new RanniError(`The title must have between 1 and ${host.limits.title} characters.`)
  }

  await git(deps, ['push', '-u', 'origin', branch], `The branch ${branch} was not pushed.`)

  const afterPush = async <T>(what: string, write: Promise<T>): Promise<T> => {
    try {
      return await write
    } catch (e) {
      if (!(e instanceof RanniError)) throw e
      throw new RanniError(`The branch ${branch} was pushed, but ${what}. ${e.message}`)
    }
  }
  if (!existing) {
    const made = await afterPush(
      'the pull request was not opened',
      host.createPullRequest({ title, body: description!, head: branch, base, draft: o.draft }),
    )
    return { number: made.number, url: made.url, created: true, ...(o.part && refTo(description!)?.closes ? { stillCloses: number } : {}) }
  }
  if (description !== undefined) {
    await afterPush(`"${line}" was not added to #${existing.number}`, host.updatePullRequestBody(existing.number, description))
  }
  return {
    number: existing.number,
    url: existing.url,
    created: false,
    ...(description !== undefined ? { added: line } : {}),
    ...(o.part && refTo(description ?? existing.body)?.closes ? { stillCloses: number } : {}),
    ...(text ? { textDropped: true } : {}),
  }
}
