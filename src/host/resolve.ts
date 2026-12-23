import type { Runner } from '../runner'
import { github } from './github'
import { HostError, type HostProvider, type HostService, type RepoRef } from './types'

/** The hosts Ranni supports. */
const PROVIDERS: HostProvider[] = [github]

const URL_SCHEMES = ['http:', 'https:', 'ssh:', 'git:']
/** `[user@]host:path`, the SSH form without a scheme. Two characters at least, so a drive letter is not a host. */
const SCP = /^(?:[^@/]+@)?([^@/:]{2,}):(.+)$/

/** The repository a remote URL names, with the host as written; undefined for anything else, such as a local path. */
export function parseRemote(url: string): RepoRef | undefined {
  let host: string | undefined
  let path: string | undefined
  if (url.includes('://')) {
    try {
      const u = new URL(url)
      if (!URL_SCHEMES.includes(u.protocol)) return undefined
      host = u.hostname
      path = u.pathname
    } catch {
      return undefined
    }
  } else {
    const m = SCP.exec(url)
    host = m?.[1]
    path = m?.[2]
    // `user:token@host/path` without a scheme: its credential would pass for the host or the owner.
    if (path?.split('/')[0]?.includes('@')) return undefined
  }
  if (!host || !path) return undefined
  const parts = path.replace(/\/+$/, '').replace(/\.git$/, '').split('/').filter(Boolean)
  const name = parts.pop()
  if (!name || parts.length === 0) return undefined
  return { host, owner: parts.join('/'), name }
}

/** The real host behind a name from the SSH configuration; the name itself when `ssh` cannot tell. */
async function sshHostname(run: Runner, alias: string): Promise<string> {
  const res = await run('ssh', ['-G', alias])
  return (res.code === 0 && /^hostname (.+)$/m.exec(res.stdout)?.[1]?.trim()) || alias
}

/** The repository of the `origin` remote. */
export async function resolveRepo(run: Runner, cwd: string, providers: HostProvider[] = PROVIDERS): Promise<RepoRef> {
  const res = await run('git', ['remote', 'get-url', 'origin'], { cwd })
  if (res.code !== 0) {
    const reason = res.missing
      ? 'git is not installed.'
      : /not a git repository/i.test(res.stderr)
        ? 'This folder is not in a Git repository.'
        : 'This repository has no origin remote.'
    throw new HostError('no-remote', reason)
  }
  const url = res.stdout.trim()
  const repo = parseRemote(url)
  // The URL is not repeated: it may hold a credential.
  if (!repo) throw new HostError('unsupported', 'The origin remote is not a repository on a Git host.')
  let { host } = repo
  const overSsh = url.startsWith('ssh://') || !url.includes('://')
  if (overSsh) {
    // ssh would read such a name as an option.
    if (host.startsWith('-')) throw new HostError('unsupported', `Ranni refuses the SSH host ${host}: it starts with "-".`)
    // Any name can be an alias, a dotted one too, and aliases are case-sensitive.
    host = (await sshHostname(run, host)).toLowerCase()
  }
  const aliased = providers.find(p => p.aliases && Object.hasOwn(p.aliases, host))
  return { ...repo, host: aliased ? aliased.aliases![host]! : host }
}

export type Connect = (cwd: string) => Promise<HostService>

export function connector(run: Runner, env: Record<string, string | undefined>, providers: HostProvider[] = PROVIDERS): Connect {
  return async cwd => {
    const repo = await resolveRepo(run, cwd, providers)
    return providerFor(repo.host, providers).connect(repo, { run, env })
  }
}

export function providerFor(host: string, providers: HostProvider[] = PROVIDERS): HostProvider {
  const provider = providers.find(p => p.matches(host))
  if (!provider) throw new HostError('unsupported', `Ranni does not support ${host} yet.`)
  return provider
}
