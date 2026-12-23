import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sameRepository } from './evidence'
import { resolveRepo } from './host/resolve'
import { branchIssue, declaredRefs } from './refs'
import type { Runner } from './runner'

/** 'installed' now, 'present' already, or the line to add by hand. */
export type HookState = 'installed' | 'present' | { manual: string }

const HOOK_LINE = 'command -v ranni >/dev/null 2>&1 && ranni hook commit-msg "$1" || true'
const SCRIPT = `#!/bin/sh\n${HOOK_LINE}\n`

/** Writes the `commit-msg` hook where there is none. A hook or a hooks manager that exists is left as it is. */
export async function installHook(run: Runner, cwd: string): Promise<HookState> {
  const manual = { manual: HOOK_LINE }
  // Relative to `cwd`, and the shared folder from a linked worktree.
  const folder = await run('git', ['rev-parse', '--git-path', 'hooks'], { cwd })
  if (folder.code !== 0) return manual
  const dir = resolve(cwd, folder.stdout.replace(/\r?\n$/, ''))
  const file = join(dir, 'commit-msg')
  try {
    if (existsSync(file)) {
      const found = readFileSync(file, 'utf8')
      // Our own file, which may have lost its mode.
      if (found === SCRIPT) chmodSync(file, 0o755)
      const runs = found.split('\n').some(line => line.trim() === HOOK_LINE) && (statSync(file).mode & 0o111) !== 0
      return runs ? 'present' : manual
    }
    // 1 is unset. Set, the folder belongs to whoever set it.
    if ((await run('git', ['config', '--get', 'core.hooksPath'], { cwd })).code !== 1) return manual
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, SCRIPT, { flag: 'wx' })
    chmodSync(file, 0o755)
    return 'installed'
  } catch {
    return manual
  }
}

/** A setting of Git's; undefined when it is unset. */
async function setting(run: Runner, cwd: string, ...args: string[]): Promise<string | undefined> {
  const res = await run('git', ['config', ...args], { cwd })
  return res.code === 0 ? res.stdout.replace(/\r?\n$/, '') || undefined : undefined
}

/** The text someone wrote: no comments, nothing below the scissors line, no sign-off. */
function written(message: string, comment: string): string {
  const lines = message.split(/\r?\n/)
  const scissors = lines.indexOf(`${comment} ------------------------ >8 ------------------------`)
  return (scissors < 0 ? lines : lines.slice(0, scissors))
    .filter(line => !line.startsWith(comment) && !line.startsWith('Signed-off-by:'))
    .join('\n')
    .trim()
}

/**
 * Adds `Refs: #12` to the commit message in `file` on a branch of issue 12, unless it already refers to it.
 * It reads no host and never fails: a commit must not depend on Ranni.
 */
export async function runCommitMsg(run: Runner, cwd: string, file: string): Promise<void> {
  try {
    const head = await run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd })
    const number = head.code === 0 ? branchIssue(head.stdout.trim()) : undefined
    if (!number) return

    const path = resolve(cwd, file)
    const set = (await setting(run, cwd, '--get', 'core.commentString')) ?? (await setting(run, cwd, '--get', 'core.commentChar'))
    const comment = !set || set === 'auto' ? '#' : set
    const text = written(readFileSync(path, 'utf8'), comment)
    // Git aborts an empty message and an untouched template, and a trailer would defeat both.
    const template = await setting(run, cwd, '--type=path', '--get', 'commit.template')
    if (!text || (template && text === written(readFileSync(resolve(cwd, template), 'utf8'), comment))) return

    // Without a repository to read, only a plain #12 counts.
    const repo = await resolveRepo(run, cwd).catch(() => ({ host: '', owner: '', name: '' }))
    // No issue URL is read: that shape is the host's, and one more trailer does no harm.
    const refers = declaredRefs(text, { repo, issueUrl: /(?!)/ })
      .some(r => r.number === number && sameRepository({ host: repo.host, owner: r.owner, name: r.name }, repo))
    if (refers) return

    // --no-divider: a `---` line in a message does not end it.
    await run('git', ['interpret-trailers', '--in-place', '--no-divider', '--if-exists', 'addIfDifferent', '--trailer', `Refs: #${number}`, path], { cwd })
  } catch {
    // Nothing to report: the commit goes on as it is.
  }
}
