import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sameRepository } from './evidence'
import { parseRemote } from './host/resolve'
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

/** The characters Git chooses from with `auto`. */
const AUTO_CHARS = '#;@!$%^&|:'
const AUTO_SCISSORS = /^([#;@!$%^&|:]) -{24} >8 -{24}$/

/**
 * What starts a comment line in `message`; undefined when it cannot be told.
 *
 * `core.commentChar` and `core.commentString` are one setting under two names, so the last one set wins. With
 * `auto`, Git picks a character and writes its own comments with it: above the scissors line, or at the end.
 */
async function commentPrefix(run: Runner, cwd: string, message: string): Promise<string | undefined> {
  // -z: each record is the key, a line break and the value.
  const res = await run('git', ['config', '-z', '--get-regexp', '^core\\.comment(char|string)$'], { cwd })
  // 1 is unset.
  if (res.code !== 0) return res.code === 1 ? '#' : undefined
  const last = res.stdout.split('\0').filter(Boolean).at(-1) ?? ''
  const value = last.slice(last.indexOf('\n') + 1)
  if (value !== 'auto') return value || undefined

  const lines = message.trimEnd().split(/\r?\n/)
  const scissors = lines.map(line => AUTO_SCISSORS.exec(line)?.[1]).find(Boolean)
  if (scissors) return scissors
  const found = lines.at(-1)?.charAt(0) ?? ''
  if (!found || !AUTO_CHARS.includes(found)) return undefined
  // Git's block is several lines, each the character alone or followed by a space or a tab.
  const start = lines.findLastIndex(line => !(line === found || line.startsWith(`${found} `) || line.startsWith(`${found}\t`)))
  return lines.length - start > 2 ? found : undefined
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
    const message = readFileSync(path, 'utf8')
    // In any doubt the message stays as it is: a wrong guess turns an aborted commit into a real one.
    const comment = await commentPrefix(run, cwd, message)
    if (!comment) return
    const text = written(message, comment)
    // Git aborts an empty message and an untouched template, and a trailer would defeat both. Only the
    // template of `commit.template` can be seen: one given with `commit -t` is not told to the hook, so
    // there the trailer makes an unedited template a commit.
    const template = await run('git', ['config', '--type=path', '--get', 'commit.template'], { cwd })
    const templateFile = template.code === 0 ? template.stdout.replace(/\r?\n$/, '') : ''
    if (!text || (templateFile && text === written(readFileSync(resolve(cwd, templateFile), 'utf8'), comment))) return

    // The SSH host alias is left unresolved, which would run ssh: owner and name are enough to compare.
    // Without a repository to read, only a plain #12 counts.
    const origin = await run('git', ['remote', 'get-url', 'origin'], { cwd })
    const named = origin.code === 0 ? parseRemote(origin.stdout.trim()) : undefined
    const repo = { host: '', owner: named?.owner ?? '', name: named?.name ?? '' }
    // No issue URL is read: that shape is the host's, and one more trailer does no harm.
    const refers = declaredRefs(text, { repo, issueUrl: /(?!)/ })
      .some(r => r.number === number && sameRepository({ host: '', owner: r.owner, name: r.name }, repo))
    if (refers) return

    // The settings keep our line as `Refs: #12`. The user's own configured trailers are theirs, and are
    // added as they asked. So are their separators, after ours, which is the one written: without them their
    // trailers would not be read as such, and ours would start a block of its own.
    const separators = await run('git', ['config', '--get', 'trailer.separators'], { cwd })
    const theirs = separators.code === 0 ? separators.stdout.replace(/\r?\n$/, '').replaceAll(':', '') : ''
    // --no-divider: a `---` line in a message does not end it.
    await run('git', [
      '-c', `trailer.separators=:${theirs}`, '-c', 'trailer.refs.key=Refs',
      'interpret-trailers', '--in-place', '--no-divider', '--if-exists', 'addIfDifferent', '--trailer', `Refs: #${number}`, path,
    ], { cwd })
  } catch {
    // Nothing to report: the commit goes on as it is.
  }
}
