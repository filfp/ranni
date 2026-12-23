import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sameRepository } from './evidence'
import type { RepoRef } from './host/types'
import { branchIssue, mentionedRefs, type RefContext } from './refs'
import type { Runner } from './runner'
import type { BranchEvidence, GitEvidence } from './types'

export interface RefInfo extends BranchEvidence {
  /** Short name without the remote prefix, used for matching. */
  bare: string
}

export interface RepoGit {
  available: boolean
  reason?: string
  refs: RefInfo[]
  /** Commits that carry at least one trailer naming work. */
  trailers: { sha: string; date: string; value: string }[]
}

/**
 * The top level of the repository containing `cwd` (a folder without its own repository
 * resolves to the one above it), or undefined when `cwd` is in no repository.
 */
export async function repoToplevel(run: Runner, cwd: string): Promise<string | undefined> {
  const res = await run('git', ['rev-parse', '--show-toplevel'], { cwd })
  const top = res.code === 0 ? res.stdout.trim().split('\n')[0] : ''
  return top || undefined
}

const realpathOr = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/**
 * The submodules the repository at `top` declares in its `.gitmodules`, split by whether each folder is its own
 * checkout. In one that was never checked out, Git would answer for the repository above it.
 */
export async function readSubmodules(run: Runner, top: string): Promise<{ present: { path: string; dir: string }[]; missing: string[] }> {
  const present: { path: string; dir: string }[] = []
  const missing: string[] = []
  // Most repositories have no submodules, and cost no Git call.
  if (!existsSync(join(top, '.gitmodules'))) return { present, missing }
  const res = await run('git', ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], { cwd: top })
  if (res.code !== 0) return { present, missing }
  const paths = res.stdout
    .split('\n')
    .map(l => l.trim().split(/\s+/).slice(1).join(' '))
    .filter(p => !!p && !p.startsWith('/') && !p.split('/').includes('..'))
  for (const path of paths) {
    const dir = resolve(top, path)
    const own = await repoToplevel(run, dir)
    if (own && realpathOr(own) === realpathOr(dir)) present.push({ path, dir })
    else missing.push(path)
  }
  return { present, missing }
}

const TRAILER_KEYS = ['Refs', 'Closes', 'Fixes', 'Resolves']

/** One for-each-ref read and one log read. Both are bounded by the repository's own size. */
export async function readRepoGit(run: Runner, cwd: string): Promise<RepoGit> {
  const none = { available: false, refs: [], trailers: [] }
  const refsRes = await run(
    'git',
    [
      'for-each-ref',
      '--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)%09%(symref)',
      'refs/heads',
      'refs/remotes',
    ],
    { cwd },
  )
  if (refsRes.missing) return { ...none, reason: 'git is not installed' }
  if (refsRes.code !== 0) {
    return { ...none, reason: `not a Git repository (${refsRes.stderr.trim().split('\n')[0] ?? ''})` }
  }
  const keys = TRAILER_KEYS.map(k => `key=${k}`).join(',')
  const logRes = await run(
    'git',
    ['log', '--all', '--no-color', `--format=%H%x1f%cI%x1f%(trailers:${keys},valueonly,unfold,separator=%x1d)%x1e`],
    { cwd },
  )
  // A repository without commits has no log; that is evidence of nothing, not a failure.
  return { available: true, refs: parseRefs(refsRes.stdout), trailers: logRes.code === 0 ? parseLog(logRes.stdout) : [] }
}

export function parseRefs(out: string): RefInfo[] {
  const refs: RefInfo[] = []
  for (const line of out.split('\n')) {
    const [full, tip, date, symref] = line.split('\t')
    if (!full || symref) continue
    if (full.startsWith('refs/remotes/')) {
      const name = full.slice('refs/remotes/'.length)
      const bare = name.slice(name.indexOf('/') + 1)
      if (bare !== 'HEAD') refs.push({ name, bare, remote: true, tip: tip!, date: date! })
    } else if (full.startsWith('refs/heads/')) {
      const name = full.slice('refs/heads/'.length)
      refs.push({ name, bare: name, remote: false, tip: tip!, date: date! })
    }
  }
  return refs
}

export function parseLog(out: string): RepoGit['trailers'] {
  const res: RepoGit['trailers'] = []
  for (const rec of out.split('\x1e')) {
    const [sha, date, value] = rec.replace(/^\n+/, '').split('\x1f')
    if (!sha || !value || !value.trim()) continue
    res.push({ sha, date: date!, value: value.replace(/\x1d/g, '\n') })
  }
  return res
}

/** The branches and commits of the repository `source`, by the issue of `home` they name. */
export function issueEvidence(repo: RepoGit, home: RepoRef, source: RefContext): Map<number, GitEvidence> {
  const byIssue = new Map<number, GitEvidence>()
  const of = (n: number) => {
    let e = byIssue.get(n)
    if (!e) byIssue.set(n, (e = { branches: [], commits: [] }))
    return e
  }
  // A branch cannot name a repository, so its number is one of `source`.
  if (sameRepository(source.repo, home)) {
    for (const { bare, name, remote, tip, date } of repo.refs) {
      const n = branchIssue(bare)
      if (n) of(n).branches.push({ name, remote, tip, date })
    }
  }
  for (const { sha, date, value } of repo.trailers) {
    for (const ref of mentionedRefs(value, source)) {
      if (sameRepository({ host: source.repo.host, owner: ref.owner, name: ref.name }, home)) of(ref.number).commits.push({ sha, date })
    }
  }
  return byIssue
}
