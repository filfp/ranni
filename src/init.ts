/**
 * `ranni init`: the labels, the host's workflow, the skill and the commit hook. Running it again writes
 * nothing that is already there.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NO_ISSUE_LABEL } from './check'
import { RanniError } from './errors'
import { repoToplevel } from './git'
import { installHook } from './hook'
import { providerFor } from './host/resolve'
import type { HostProvider } from './host/types'
import { WAITING_LABEL } from './item'
import { readIssueRepository, slug, type Deps } from './status'

export interface SkillChange {
  dir: string
  action: 'installed' | 'updated' | 'unchanged'
  detail: string[]
}

export const ownVersion = (): string => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

export function templateDir(): string {
  return fileURLToPath(new URL('../templates/ranni', import.meta.url))
}

const isDirectory = (path: string) => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Every `<dot-dir>` at the top level that has a `skills` folder; `.claude` when none does. */
function skillEngines(top: string): string[] {
  const found = readdirSync(top)
    .sort()
    .filter(name => name.startsWith('.') && name !== '.git' && isDirectory(join(top, name, 'skills')))
  return (found.length ? found : ['.claude']).map(name => join(top, name))
}

function readTree(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else out.set(relative(dir, p).split('\\').join('/'), readFileSync(p, 'utf8'))
    }
  }
  if (existsSync(dir)) walk(dir)
  return out
}

/** Copies the template over `<engine>/skills/ranni`, which is Ranni's: what the template no longer has goes. */
export function syncSkill(engineDir: string, template: string): SkillChange {
  const dest = join(engineDir, 'skills', 'ranni')
  const next = readTree(template)
  const prev = readTree(dest)
  const detail: string[] = []
  for (const [f, c] of next) {
    if (!prev.has(f)) detail.push(`+ ${f}`)
    else if (prev.get(f) !== c) detail.push(`~ ${f}`)
  }
  for (const f of prev.keys()) if (!next.has(f)) detail.push(`- ${f}`)
  const dir = join(basename(engineDir), 'skills', 'ranni')
  if (!existsSync(dest)) {
    cpSync(template, dest, { recursive: true })
    return { dir, action: 'installed', detail: [`${next.size} files`] }
  }
  if (detail.length === 0) return { dir, action: 'unchanged', detail }
  rmSync(dest, { recursive: true, force: true })
  cpSync(template, dest, { recursive: true })
  return { dir, action: 'updated', detail }
}

/**
 * Where `path` really lands: the real path of its nearest existing ancestor, plus the parts
 * that do not exist yet. Symbolic links on the way are followed, so a linked `.claude` or a
 * `..` resolves to wherever it points.
 */
export function realTarget(path: string): string {
  let existing = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(realpathSync(existing), ...rest)
    } catch {
      const up = dirname(existing)
      if (up === existing) return join(existing, ...rest)
      rest.unshift(basename(existing))
      existing = up
    }
  }
}

/** The first link on the way from `root` to `path` that leads nowhere. */
function brokenLink(root: string, path: string): string | undefined {
  let at = root
  for (const part of relative(root, path).split(sep)) {
    at = join(at, part)
    try {
      if (lstatSync(at).isSymbolicLink() && !existsSync(at)) return at
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Why `path` is not a safe place for `ranni init` to write inside `root`, or undefined. */
export function escapeReason(root: string, path: string): string | undefined {
  const broken = brokenLink(root, path)
  if (broken) return `${relative(root, broken)} is a broken symbolic link`
  const realRoot = realpathSync(root)
  const target = realTarget(path)
  const rel = relative(realRoot, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return `${relative(root, path) || '.'} resolves to ${target}, outside the repository ${realRoot}`
  }
  try {
    if (lstatSync(path).isSymbolicLink()) return `${relative(root, path)} is a symbolic link`
  } catch {
    // does not exist yet
  }
  return undefined
}

/** The links under `dir`, or `dir` itself, that lead nowhere: reading the installed skill would fail on them. */
function brokenLinksIn(dir: string, seen = new Set<string>()): string[] {
  if (!isDirectory(dir) || seen.has(realpathSync(dir))) return []
  seen.add(realpathSync(dir))
  return readdirSync(dir).sort().flatMap(name => {
    const path = join(dir, name)
    return lstatSync(path).isSymbolicLink() && !existsSync(path) ? [path] : brokenLinksIn(path, seen)
  })
}

/** Why what is at `path`, or on the way to it, is not of the kind `ranni init` needs there, or undefined. */
function shapeReason(root: string, path: string, kind: 'folder' | 'file'): string | undefined {
  const parts = relative(root, path).split(sep)
  let at = root
  for (const [i, part] of parts.entries()) {
    at = join(at, part)
    if (!existsSync(at)) return undefined
    const wanted = i < parts.length - 1 ? 'folder' : kind
    if (isDirectory(at) !== (wanted === 'folder')) {
      return `${relative(root, at)} is ${wanted === 'folder' ? 'not a folder' : 'a folder'}`
    }
  }
  return undefined
}

export interface Io {
  out: (s: string) => void
  err: (s: string) => void
  /** Standard input as text; undefined when it is a terminal. See `readInput` for `firstByteMs`. */
  input?: (firstByteMs?: number) => Promise<string | undefined>
}

export async function runInit(
  deps: Deps, io: Io, o: { workflow: boolean }, template = templateDir(),
  // Tests pass their own.
  providers?: HostProvider[],
): Promise<number> {
  // Everything that can refuse comes before the first write.
  const top = await repoToplevel(deps.run, deps.cwd)
  if (!top) {
    io.err('ranni: this folder is not in a Git repository.\n')
    return 1
  }
  const host = await deps.connect(deps.cwd)
  const { defaultBranch } = await readIssueRepository(host)
  const provider = o.workflow ? providerFor(host.repo.host, providers) : undefined
  // With no commits there is no branch to run on, and a workflow once written is kept.
  if (provider?.workflow && !defaultBranch) {
    throw new RanniError(`${slug(host.repo)} has no default branch yet. Push a first commit, or run \`ranni init --no-workflow\`.`)
  }
  const workflow = provider?.workflow?.({ defaultBranch, version: ownVersion() })

  const engines = skillEngines(top)
  const targets = [
    ...engines.map(e => ({ path: join(e, 'skills', 'ranni'), kind: 'folder' as const })),
    ...(workflow ? [{ path: join(top, workflow.path), kind: 'file' as const }] : []),
  ]
  const refusals = targets.flatMap(({ path, kind }) => {
    const reason = escapeReason(top, path) ?? shapeReason(top, path, kind)
    if (reason) return [reason]
    return kind === 'folder' ? brokenLinksIn(path).map(link => `${relative(top, link)} is a broken symbolic link`) : []
  })
  if (refusals.length > 0) {
    throw new RanniError(`refusing to write through these paths; nothing was changed:${refusals.map(r => `\n  ${r}`).join('')}`)
  }

  for (const label of [WAITING_LABEL, NO_ISSUE_LABEL]) await host.ensureLabel(label)
  const lines = [`labels: ${WAITING_LABEL.name} and ${NO_ISSUE_LABEL.name} are on the host`]
  let changed = false

  try {
    for (const engine of engines) {
      const ch = syncSkill(engine, template)
      changed ||= ch.action !== 'unchanged'
      lines.push(`${ch.dir}: ${ch.action}${ch.detail.length ? ` (${ch.detail.join(', ')})` : ''}`)
    }

    if (workflow) {
      const file = join(top, workflow.path)
      if (!existsSync(file)) {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, workflow.text)
        changed = true
        lines.push(`${workflow.path}: created`)
      } else if (readFileSync(file, 'utf8') === workflow.text) {
        lines.push(`${workflow.path}: unchanged`)
      } else {
        lines.push(`${workflow.path}: kept, it differs from what this version writes. To replace it, delete it and run ranni init again.`)
      }
    } else if (o.workflow) {
      lines.push(`Ranni has no workflow for ${host.repo.host}; run \`ranni reconcile\` and \`ranni check\` from your own.`)
    }
  } catch (e) {
    // Only what the file system refused, which carries a code.
    if (!(e instanceof Error && 'code' in e)) throw e
    throw new RanniError(`${e.message}\nAlready done: ${lines.join('; ')}. The rest was not.`)
  }

  const hook = await installHook(deps.run, top)
  changed ||= hook === 'installed'
  lines.push(
    typeof hook === 'string'
      ? `commit-msg hook: ${hook === 'installed' ? 'installed' : 'unchanged'}`
      : `commit-msg hook: not installed. Add this line to it by hand:\n  ${hook.manual}`,
  )
  if (!changed) lines.push('Nothing in this repository changed.')
  io.out(lines.join('\n') + '\n')
  return 0
}
