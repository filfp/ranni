import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { installHook, runCommitMsg } from '../src/hook'
import { commit, git, gitRunner, initRepo, stubRanni, SYSTEM_PATH, tempDir } from './repo'

const bin = stubRanni()
const LINE = 'command -v ranni >/dev/null 2>&1 && ranni hook commit-msg "$1" || true'

async function hooked(branch = 'issue/12-x', path = `${bin}:${SYSTEM_PATH}`, env: Record<string, string> = {}) {
  const run = gitRunner(path, env)
  const dir = await initRepo(run)
  if (branch !== 'main') await git(run, dir, 'switch', '-c', branch)
  expect(await installHook(run, dir)).toBe('installed')
  return { run, dir }
}
type Repo = Awaited<ReturnType<typeof hooked>>

const message = (r: Repo) => git(r.run, r.dir, 'log', '-1', '--format=%B')
const trailers = (r: Repo) => git(r.run, r.dir, 'log', '-1', '--format=%(trailers:key=Refs)')
/** Commits with an editor that runs `script` on the message file, `$1`. */
async function editing(r: Repo, script: string, ...args: string[]) {
  const editor = join(r.dir, '.git', 'editor')
  writeFileSync(editor, `#!/bin/sh\n${script}\n`)
  chmodSync(editor, 0o755)
  return r.run('/usr/bin/env', [`GIT_EDITOR=${editor}`, 'git', 'commit', '--allow-empty', ...args], { cwd: r.dir })
}
/** Commits with an editor that writes `text` above what Git put in the file. */
async function typed(r: Repo, text: string, ...args: string[]) {
  const source = join(r.dir, '.git', 'typed')
  writeFileSync(source, text)
  return editing(r, `cat '${source}' "$1" > "$1.new" && mv "$1.new" "$1"`, ...args)
}
/** Deletes everything but the comment lines, which start with `comment`. */
const cleared = (r: Repo, comment: string, ...args: string[]) =>
  editing(r, `sed -n '/^${comment}/p' "$1" > "$1.new" && mv "$1.new" "$1"`, ...args)
const head = (r: Repo) => git(r.run, r.dir, 'rev-parse', 'HEAD')

describe('commit-msg hook', () => {
  test('adds the trailer on an issue branch, once', async () => {
    const r = await hooked()
    await commit(r.run, r.dir, 'work')
    expect(await message(r)).toBe('work\n\nRefs: #12')
    await git(r.run, r.dir, 'commit', '--amend', '--allow-empty', '--no-edit')
    expect(await message(r)).toBe('work\n\nRefs: #12')
  })

  test('leaves a message that already refers to the issue', async () => {
    const r = await hooked()
    for (const text of ['work\n\nCloses #12', 'work\n\nRefs: #12']) {
      await commit(r.run, r.dir, text)
      expect(await message(r)).toBe(text)
    }
    await commit(r.run, r.dir, 'work\n\nCloses #7')
    expect(await trailers(r)).toBe('Refs: #12')
  })

  test('keeps the trailer at the end of a body with a divider line', async () => {
    const r = await hooked()
    await commit(r.run, r.dir, 'work\n\nabove\n---\nbelow')
    expect(await message(r)).toBe('work\n\nabove\n---\nbelow\n\nRefs: #12')
  })

  test('does nothing on a branch without an issue, or detached', async () => {
    const r = await hooked('main')
    await commit(r.run, r.dir, 'work')
    expect(await message(r)).toBe('work')
    await git(r.run, r.dir, 'switch', '--detach')
    await commit(r.run, r.dir, 'more')
    expect(await message(r)).toBe('more')
  })

  test('the commit succeeds without ranni on PATH', async () => {
    const r = await hooked('issue/12-x', SYSTEM_PATH)
    await commit(r.run, r.dir, 'work')
    expect(await message(r)).toBe('work')
  })

  test('an aborted commit stays aborted', async () => {
    const r = await hooked()
    for (const [text, ...args] of [[''], ['', '-v'], ['', '-s'], ['\n# Closes #12\n']] as const) {
      expect((await typed(r, text!, ...args)).code).not.toBe(0)
    }
    writeFileSync(join(r.dir, '.git', 'template'), 'Why:\n')
    await git(r.run, r.dir, 'config', 'commit.template', '.git/template')
    expect((await typed(r, '')).code).not.toBe(0)
    expect(await message(r)).toBe('first')
  })

  test('does not read the comments or the diff of commit -v as a reference', async () => {
    const r = await hooked()
    writeFileSync(join(r.dir, 'notes'), 'Closes #12\n')
    await git(r.run, r.dir, 'add', 'notes')
    expect((await typed(r, 'work\n# Closes #12\n', '-v')).code).toBe(0)
    expect(await message(r)).toBe('work\n\nRefs: #12')
  })

  test('respects core.commentChar', async () => {
    const r = await hooked()
    await git(r.run, r.dir, 'config', 'core.commentChar', ';')
    expect((await typed(r, '; Closes #12\n')).code).not.toBe(0)
    expect((await typed(r, 'work\n; Closes #12\n')).code).toBe(0)
    expect(await message(r)).toBe('work\n\nRefs: #12')
  })

  describe('with core.commentChar=auto', () => {
    async function auto() {
      const r = await hooked()
      await git(r.run, r.dir, 'config', 'core.commentChar', 'auto')
      return r
    }

    test('an emptied amend of a message that starts with # aborts and keeps the commit', async () => {
      const r = await auto()
      await commit(r.run, r.dir, '#5 thing')
      const before = await head(r)
      expect((await cleared(r, ';', '--amend')).code).not.toBe(0)
      expect((await editing(r, `sed '/^#5 thing$/d' "$1" > "$1.new" && mv "$1.new" "$1"`, '--amend', '-v')).code).not.toBe(0)
      expect(await head(r)).toBe(before)
      expect(await message(r)).toBe('#5 thing')
    })

    test('finds the character in the comment block, and above the scissors of commit -v', async () => {
      const r = await auto()
      writeFileSync(join(r.dir, 'notes'), '# Closes #12\n')
      await git(r.run, r.dir, 'add', 'notes')
      for (const args of [[], ['-v']]) {
        expect((await typed(r, '', ...args)).code).not.toBe(0)
        expect((await typed(r, 'work\n', ...args)).code).toBe(0)
        expect(await message(r)).toBe('work\n\nRefs: #12')
      }
    })

    test('adds nothing when the character cannot be told', async () => {
      const r = await auto()
      for (const text of ['work', '#5 thing']) {
        await commit(r.run, r.dir, text)
        expect(await message(r)).toBe(text)
      }
    })
  })

  test('takes the comment setting set last, under either name', async () => {
    const global = join(tempDir(), 'config')
    writeFileSync(global, '[core]\n\tcommentString = //\n')
    const r = await hooked('issue/12-x', `${bin}:${SYSTEM_PATH}`, { GIT_CONFIG_GLOBAL: global })
    await git(r.run, r.dir, 'config', 'core.commentChar', ';')
    expect((await typed(r, '')).code).not.toBe(0)
    expect(await message(r)).toBe('first')
  })

  test('keeps the line as it is under other trailer settings', async () => {
    const r = await hooked()
    await git(r.run, r.dir, 'config', 'trailer.separators', '=')
    await git(r.run, r.dir, 'config', 'trailer.refs.key', 'References')
    await commit(r.run, r.dir, 'work')
    expect(await message(r)).toBe('work\n\nRefs: #12')
  })

  test.each([
    [':#', 'Closes #7'],
    [':#', 'Refs #7'],
    [':=', 'Bug=12'],
  ])("keeps the user's lines as typed under the separators %s: %s", async (separators, line) => {
    const r = await hooked('issue/1-x')
    await git(r.run, r.dir, 'config', 'trailer.separators', separators)
    await commit(r.run, r.dir, `work\n\n${line}`)
    // Ours starts a block of its own, which is an accepted limit.
    expect(await message(r)).toBe(`work\n\n${line}\n\nRefs: #1`)
  })

  test('runs no ssh for an SSH origin, and still knows the repository', async () => {
    const tools = tempDir()
    const used = join(tools, 'used')
    writeFileSync(join(tools, 'ssh'), `#!/bin/sh\ntouch '${used}'\n`, { mode: 0o755 })
    const r = await hooked('issue/12-x', `${tools}:${bin}:${SYSTEM_PATH}`)
    await git(r.run, r.dir, 'remote', 'add', 'origin', 'git@work:Owner/repo.git')
    await commit(r.run, r.dir, 'work\n\nCloses owner/repo#12')
    expect(await message(r)).toBe('work\n\nCloses owner/repo#12')
    await commit(r.run, r.dir, 'work\n\nCloses other/repo#12')
    expect(await trailers(r)).toBe('Refs: #12')
    expect(existsSync(used)).toBe(false)
    r.run.calls.length = 0
    writeFileSync(join(r.dir, '.git', 'msg'), 'work\n')
    await runCommitMsg(r.run, r.dir, '.git/msg')
    expect(r.run.calls.filter(c => c[0] === 'ssh')).toEqual([])
  })
})

describe('installHook', () => {
  const hook = (dir: string) => join(dir, '.git', 'hooks', 'commit-msg')

  test('installs an executable script, and then finds it', async () => {
    const run = gitRunner()
    const dir = await initRepo(run)
    mkdirSync(join(dir, 'sub'))
    expect(await installHook(run, join(dir, 'sub'))).toBe('installed')
    expect(readFileSync(hook(dir), 'utf8')).toBe(`#!/bin/sh\n${LINE}\n`)
    expect(statSync(hook(dir)).mode & 0o111).toBe(0o111)
    expect(await installHook(run, dir)).toBe('present')
  })

  test('never changes a hook that exists', async () => {
    const run = gitRunner()
    const dir = await initRepo(run)
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
    writeFileSync(hook(dir), '#!/bin/sh\nexit 0\n')
    expect(await installHook(run, dir)).toEqual({ manual: LINE })
    expect(readFileSync(hook(dir), 'utf8')).toBe('#!/bin/sh\nexit 0\n')
  })

  test('finds the line added by hand', async () => {
    const run = gitRunner()
    const dir = await initRepo(run)
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
    writeFileSync(hook(dir), `#!/bin/sh\necho mine\n${LINE}\n`, { mode: 0o755 })
    expect(await installHook(run, dir)).toBe('present')
  })

  test('writes nothing under core.hooksPath', async () => {
    const run = gitRunner()
    const dir = await initRepo(run)
    await git(run, dir, 'config', 'core.hooksPath', 'hooks')
    expect(await installHook(run, dir)).toEqual({ manual: LINE })
    expect(existsSync(join(dir, 'hooks'))).toBe(false)
    expect(existsSync(hook(dir))).toBe(false)
  })

  test('installs in the shared folder from a linked worktree', async () => {
    const run = gitRunner(`${bin}:${SYSTEM_PATH}`)
    const dir = await initRepo(run)
    const tree = join(dir, '..', 'tree')
    await git(run, dir, 'worktree', 'add', '-b', 'issue/12-x', tree)
    expect(await installHook(run, tree)).toBe('installed')
    expect(existsSync(hook(dir))).toBe(true)
    await commit(run, tree, 'work')
    expect(await git(run, tree, 'log', '-1', '--format=%B')).toBe('work\n\nRefs: #12')
  })
})
