import { deriveLabel, newest } from './derive'
import { RanniError } from './errors'
import { MAX_LOOKED_UP, MAX_NAMED, tiedIssues, withinLookups } from './evidence'
import { issueEvidence, readRepoGit, readSubmodules, repoToplevel } from './git'
import type { Connect } from './host/resolve'
import type { HostIssue, HostPullRequest, HostService, RepoRef } from './host/types'
import { readLandings, type Landing } from './landing'
import { questionOf, readMarkers } from './markers'
import { mentionedRefs, type RefContext } from './refs'
import type { Runner } from './runner'
import { LABEL_ORDER, type GitEvidence, type Label, type PullRequestEvidence } from './types'

export interface Deps {
  run: Runner
  connect: Connect
  now: Date
  cwd: string
}

/** Set for a pull request read in a submodule: its path, and its own default branch. */
export interface SubmoduleOrigin {
  repo?: string
  defaultBranch?: string
}

export interface ItemStatus {
  id: string
  number: number
  title: string
  url: string
  label: Label
  author: string
  trusted: boolean
  /** Present when waiting; empty when no trusted comment holds the question. */
  waiting?: string
  /** URIs of the items in other systems this issue came from or was published to; present when it carries any. */
  origins?: string[]
  created: string
  createdAgeSeconds: number
  lastActivity: string
  ageSeconds: number
  branches: { name: string; remote: boolean; date: string }[]
  trailerCommits: number
  pullRequests: (PullRequestEvidence & SubmoduleOrigin & { closes: boolean; landing: Landing['state'] })[]
  links: { id: string; title: string; label: Label }[]
}

/**
 * An open pull request tied to no issue (bots and apps left out). It is evidence that work
 * exists outside the frontier, for the reader to adopt into an issue or ignore.
 */
export interface UntrackedPullRequest extends PullRequestEvidence, SubmoduleOrigin {
  head: string
  /** Author login; empty when the host reports none. */
  author: string
  /** ISO date of the host's last update. */
  updatedAt: string
  ageSeconds: number
}

export interface StatusModel {
  formatVersion: 2
  generatedAt: string
  root: string
  repo: RepoRef
  defaultBranch: string
  /** Limitations the reader should know about, in plain language. */
  notes: string[]
  items: ItemStatus[]
  /** Open pull requests tied to no issue, newest update first. Empty when ids narrow the read. */
  untracked: UntrackedPullRequest[]
}

const PR_LIMIT = 200
/** How many issues have their comments read at once. */
const COMMENT_READS = 5
/** Hosts number issues in 32 bits; a larger `#N` in a stranger's text would fail the whole lookup. */
export const MAX_NUMBER = 2 ** 31 - 1

export function parseId(s: string): number {
  const n = Number(/^#?(\d+)$/.exec(s)?.[1])
  if (!Number.isSafeInteger(n) || n < 1) throw new RanniError(`"${s}" is not an issue id. Write 123 or '#123'.`)
  return n
}

export const slug = (r: RepoRef) => `${r.owner}/${r.name}`

/** What Ranni reads of the repository before it works with its issues. */
export async function readIssueRepository(host: HostService): Promise<{ defaultBranch: string }> {
  const { defaultBranch, issuesEnabled } = await host.readRepository()
  if (!issuesEnabled) throw new RanniError(`Issues are turned off in ${slug(host.repo)}.`)
  return { defaultBranch }
}

/** What one repository, the root or a submodule, says about the root's open issues. */
interface Source {
  /** The host repository, in the form two reads of the same one share. */
  repository: string
  git: Map<number, GitEvidence>
  /** Tied pull requests by issue, each with the host's date of its last update. */
  ties: Map<number, { evidence: ItemStatus['pullRequests'][number]; updatedAt: string }[]>
  /** Open pull requests by people, with every issue of the root each one names. */
  candidates: ({ pr: HostPullRequest; numbers: number[] } & SubmoduleOrigin)[]
  notes: string[]
}

function evidenceOf(p: HostPullRequest): PullRequestEvidence {
  return {
    number: p.number,
    title: p.title,
    url: p.url,
    state: p.state,
    isDraft: p.isDraft,
    baseRef: p.base,
    reviewDecision: p.reviewDecision,
    failingChecks: p.failingChecks,
    ...(p.unresolvedThreads !== undefined ? { unresolvedThreads: p.unresolvedThreads } : {}),
    ...(p.stack ? { stack: p.stack } : {}),
  }
}

async function readSource(
  run: Runner, host: HostService, defaultBranch: string, dir: string,
  home: RepoRef, open: Set<number>, path?: string,
): Promise<Source> {
  const [listing, git] = await Promise.all([host.listPullRequests({ limit: PR_LIMIT }), readRepoGit(run, dir)])
  const source: RefContext = { repo: host.repo, issueUrl: host.issueUrl }
  const tied = listing.pullRequests.map(pr => ({ pr, ties: tiedIssues(pr, home, source).filter(t => t.number <= MAX_NUMBER) }))

  // Each repository judges landing against its own default branch.
  const merged = tied.filter(t => t.pr.state === 'MERGED' && t.ties.some(x => open.has(x.number))).map(t => t.pr)
  const landings = await readLandings(host, merged, listing.pullRequests, defaultBranch)

  const ties: Source['ties'] = new Map()
  for (const { pr, ties: found } of tied) {
    for (const { number, closes } of found) {
      if (!open.has(number)) continue
      const evidence = { ...evidenceOf(pr), closes, landing: landings.get(pr.number)?.state ?? 'unmerged', ...(path ? { repo: path, defaultBranch } : {}) }
      ties.set(number, [...(ties.get(number) ?? []), { evidence, updatedAt: pr.updatedAt }])
    }
  }
  const where = path ? `Submodule ${path}: ` : ''
  return {
    repository: [host.repo.host, host.repo.owner, host.repo.name].join('/').toLowerCase(),
    git: issueEvidence(git, home, source),
    ties,
    candidates: tied
      .filter(t => t.pr.state === 'OPEN' && !t.pr.authorIsBot)
      .map(t => ({ pr: t.pr, numbers: t.ties.map(x => x.number), ...(path ? { repo: path, defaultBranch } : {}) })),
    notes: [
      ...(git.reason ? [`${where}Git evidence unavailable: ${git.reason}.`] : []),
      ...(listing.truncated
        ? [`The pull request listing of ${slug(host.repo)} stopped at ${PR_LIMIT}, so older ones are missing and landed work may look unlanded.`]
        : []),
    ],
  }
}

/** The root repository's submodules: work on an issue often lands in one. One that cannot be read is a note. */
async function readSubmoduleSources(deps: Deps, top: string, home: RepoRef, open: Set<number>): Promise<{ sources: Source[]; notes: string[] }> {
  const { present, missing, reason } = await readSubmodules(deps.run, top)
  const notes = [
    ...(reason ? [`Submodules could not be listed, so their evidence is missing: ${reason}.`] : []),
    ...missing.map(p => `Submodule ${p} is not checked out, so its branches, commits and pull requests are missing.`),
  ]
  const reads = await Promise.all(
    present.map(async ({ path, dir }) => {
      try {
        const host = await deps.connect(dir)
        const { defaultBranch } = await host.readRepository()
        return await readSource(deps.run, host, defaultBranch, dir, home, open, path)
      } catch (e) {
        if (!(e instanceof RanniError)) throw e
        return `Submodule ${path}: its branches, commits and pull requests are missing. ${e.message}`
      }
    }),
  )
  const sources: Source[] = []
  for (const read of reads) {
    if (typeof read === 'string') notes.push(read)
    else sources.push(read)
  }
  return { sources, notes }
}

/** A repository read twice keeps its pull requests in the first read only. Git evidence stays: checkouts differ. */
function oncePerRepository(sources: Source[]): Source[] {
  const seen = new Set<string>()
  return sources.map(source => {
    if (!seen.has(source.repository)) {
      seen.add(source.repository)
      return source
    }
    return { ...source, ties: new Map(), candidates: [] }
  })
}

/** The question of each issue, a few reads at a time. A failed read fails the whole call. */
async function readQuestions(host: HostService, issues: HostIssue[]): Promise<Map<number, string>> {
  const questions = new Map<number, string>()
  const queue = [...issues]
  const worker = async () => {
    for (let issue; (issue = queue.shift()); ) {
      questions.set(issue.number, questionOf(await host.listComments(issue.number)) ?? '')
    }
  }
  await Promise.all(Array.from({ length: COMMENT_READS }, worker))
  return questions
}

/** The waiting label under the name the issue carries it; undefined when it does not wait. */
export const waitingLabel = (i: HostIssue) => i.labels.find(l => l.toLowerCase() === 'waiting')
const isWaiting = (i: HostIssue) => waitingLabel(i) !== undefined

/** The open issues an issue's body mentions. */
function mentioned(issue: HostIssue, ctx: RefContext, open: Map<number, HostIssue>): HostIssue[] {
  const numbers = new Set(
    mentionedRefs(issue.body, ctx)
      // A reference to this repository carries its owner and name as `ctx` writes them.
      .filter(r => r.owner === ctx.repo.owner && r.name === ctx.repo.name && r.number !== issue.number)
      .map(r => r.number),
  )
  return [...numbers].flatMap(n => open.get(n) ?? [])
}

const byDate = (date: string) => Date.parse(date) || 0

export async function buildStatus(deps: Deps, ids: number[]): Promise<StatusModel> {
  const { run, cwd, now } = deps
  const age = (date: string) => Math.max(0, Math.round((now.getTime() - byDate(date)) / 1000))

  const host = await deps.connect(cwd)
  const home = host.repo
  const { defaultBranch } = await readIssueRepository(host)

  const open = new Map((await host.listOpenIssues()).map(i => [i.number, i]))
  for (const n of ids) {
    if (!open.has(n)) throw new RanniError(`#${n} is not an open issue of ${slug(home)}.`)
  }
  const openNumbers = new Set(open.keys())
  const top = (await repoToplevel(run, cwd)) ?? cwd
  const [root, submodules] = await Promise.all([
    readSource(run, host, defaultBranch, top, home, openNumbers),
    readSubmoduleSources(deps, top, home, openNumbers),
  ])
  // The root goes first, so it wins over a submodule of the same repository.
  const sources = oncePerRepository([root, ...submodules.sources])
  const notes = [...new Set([...sources.flatMap(s => s.notes), ...submodules.notes])]

  // Every open issue is derived, shown or not, because a shown one may link to it.
  const derived = new Map(
    [...open.values()].map(issue => {
      const git = sources.map(s => s.git.get(issue.number))
      const branches = git.flatMap(g => g?.branches ?? [])
      const commits = [...new Map(git.flatMap(g => g?.commits ?? []).map(c => [c.sha, c])).values()]
      const tied = sources.flatMap(s => s.ties.get(issue.number) ?? [])
      const pullRequests = tied.map(t => t.evidence)
      const label = deriveLabel({ waiting: isWaiting(issue), pullRequests, branches: branches.length, commits: commits.length })
      const lastActivity = newest([issue.updatedAt, ...branches.map(b => b.date), ...commits.map(c => c.date), ...tied.map(t => t.updatedAt)]) ?? issue.createdAt
      return [issue.number, { issue, label, branches, commits, pullRequests, lastActivity }] as const
    }),
  )

  const shown = [...derived.values()].filter(d => ids.length === 0 || ids.includes(d.issue.number))
  const questions = await readQuestions(host, shown.map(d => d.issue).filter(isWaiting))
  const ctx: RefContext = { repo: home, issueUrl: host.issueUrl }

  const items = shown.map(({ issue, label, branches, commits, pullRequests, lastActivity }): ItemStatus => {
    const origins = issue.trusted ? readMarkers(issue.body).origins : []
    const waiting = questions.get(issue.number)
    return {
      id: `#${issue.number}`,
      number: issue.number,
      title: issue.title,
      url: issue.url,
      label,
      author: issue.author,
      trusted: issue.trusted,
      ...(waiting !== undefined ? { waiting } : {}),
      ...(origins.length ? { origins } : {}),
      created: issue.createdAt,
      createdAgeSeconds: age(issue.createdAt),
      lastActivity,
      ageSeconds: age(lastActivity),
      branches: branches.map(({ name, remote, date }) => ({ name, remote, date })),
      trailerCommits: commits.length,
      pullRequests,
      links: mentioned(issue, ctx, open).map(i => ({ id: `#${i.number}`, title: i.title, label: derived.get(i.number)!.label })),
    }
  })
  items.sort(
    (a, b) =>
      LABEL_ORDER.indexOf(a.label) - LABEL_ORDER.indexOf(b.label) || byDate(b.lastActivity) - byDate(a.lastActivity) || a.number - b.number,
  )

  const outside = ids.length ? { untracked: [], notes: [] } : await untracked(host, sources, openNumbers, age)

  return {
    formatVersion: 2,
    generatedAt: now.toISOString(),
    root: top,
    repo: home,
    defaultBranch,
    notes: [...notes, ...outside.notes],
    items,
    untracked: outside.untracked,
  }
}

async function untracked(
  host: HostService, sources: Source[], open: Set<number>, age: (date: string) => number,
): Promise<{ untracked: UntrackedPullRequest[]; notes: string[] }> {
  const candidates = sources.flatMap(s => s.candidates).filter(c => !c.numbers.some(n => open.has(n)))
  // A number that is no issue ties to nothing; a closed issue still does.
  // One that names too many, or comes past the run's limit, is listed without asking about its numbers.
  const { numbers, left } = withinLookups(candidates.filter(c => c.numbers.length <= MAX_NAMED), c => c.numbers)
  const closed = numbers.length ? await host.getIssues(numbers) : new Map<number, HostIssue>()
  const asked = new Set(candidates.filter(c => c.numbers.length <= MAX_NAMED && !left.includes(c)))
  const found = candidates
    .filter(c => !asked.has(c) || !c.numbers.some(n => closed.has(n)))
    .map(({ pr, numbers: _, ...origin }) => ({
      ...evidenceOf(pr),
      head: pr.head,
      author: pr.author,
      updatedAt: pr.updatedAt,
      ageSeconds: age(pr.updatedAt),
      ...origin,
    }))
    .sort((a, b) => byDate(b.updatedAt) - byDate(a.updatedAt) || a.number - b.number)
  const names = left.map(c => `${c.repo ?? ''}#${c.pr.number}`)
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('')
  return {
    untracked: found,
    notes: left.length
      ? [`One run looks up at most ${MAX_LOOKED_UP} issue numbers from pull requests, so those of ${list} were not looked up. They are listed with no issue.`]
      : [],
  }
}
