import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { installHook } from '../src/hook'
import { commit, git, gitRunner, initRepo, stubRanni, SYSTEM_PATH } from './repo'

const bin = stubRanni()
const LINE = 'command -v ranni >/dev/null 2>&1 && ranni hook commit-msg "$1" || true'

async function hooked(branch = 'issue/12-x', path = `${bin}:${SYSTEM_PATH}`) {
  const run = gitRunner(path)
  const dir = await initRepo(run)
  if (branch !== 'main') await git(run, dir, 'switch', '-c', branch)
  expect(await installHook(run, dir)).toBe('installed')
  return { run, dir }
}
type Repo = Awaited<ReturnType<typeof hooked>>

const message = (r: Repo) => git(r.run, r.dir, 'log', '-1', '--format=%B')
const trailers = (r: Repo) => git(r.run, r.dir, 'log', '-1', '--format=%(trailers:key=Refs)')
/** Commits with an editor that writes `text` above what Git put in the file. */
async function typed(r: Repo, text: string, ...args: string[]) {
  const source = join(r.dir, '.git', 'typed')
  writeFileSync(source, text)
  const editor = join(r.dir, '.git', 'editor')
  writeFileSync(editor, `#!/bin/sh\ncat '${source}' "$1" > "$1.new" && mv "$1.new" "$1"\n`)
  chmodSync(editor, 0o755)
  return r.run('/usr/bin/env', [`GIT_EDITOR=${editor}`, 'git', 'commit', '--allow-empty', ...args], { cwd: r.dir })
}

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
