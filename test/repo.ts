/** Temporary Git repositories that read no configuration of this machine. */
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'bun:test'
import type { Runner, RunResult } from '../src/runner'

const made: string[] = []
afterAll(() => made.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ranni-')))
  made.push(dir)
  return dir
}

/** A folder holding a `ranni` that runs this checkout's CLI. */
export function stubRanni(): string {
  const bin = tempDir()
  const cli = join(import.meta.dir, '..', 'src', 'index.ts')
  writeFileSync(join(bin, 'ranni'), `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`)
  chmodSync(join(bin, 'ranni'), 0o755)
  return bin
}

/** The system's own tools only, so that an installed `ranni` is not found. */
export const SYSTEM_PATH = '/usr/bin:/bin'

/** A real runner with its own environment, which records what it ran. */
export function gitRunner(path = SYSTEM_PATH, extra: Record<string, string> = {}): Runner & { calls: string[][] } {
  const calls: string[][] = []
  const env = { PATH: path, HOME: tempDir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true', ...extra }
  const runner = ((cmd, args, opts) => {
    calls.push([cmd, ...args])
    return new Promise<RunResult>(resolve => {
      execFile(cmd, args, { cwd: opts?.cwd, env, encoding: 'utf8' }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ code, stdout, stderr, missing: false })
      })
    })
  }) as Runner & { calls: string[][] }
  runner.calls = calls
  return runner
}

/** Runs Git and fails the test when it fails; its trimmed output. */
export async function git(run: Runner, cwd: string, ...args: string[]): Promise<string> {
  const res = await run('git', args, { cwd })
  if (res.code !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`)
  return res.stdout.trim()
}

export async function commit(run: Runner, cwd: string, message: string): Promise<void> {
  await git(run, cwd, 'commit', '--allow-empty', '-m', message)
}

/** A repository on `main` with one commit. */
export async function initRepo(run: Runner): Promise<string> {
  const dir = join(tempDir(), 'work')
  mkdirSync(dir)
  await git(run, dir, 'init', '-b', 'main')
  await git(run, dir, 'config', 'user.name', 'Dev')
  await git(run, dir, 'config', 'user.email', 'dev@example.test')
  await git(run, dir, 'config', 'commit.gpgsign', 'false')
  await commit(run, dir, 'first')
  return dir
}

/** `initRepo` with a bare repository on disk as `origin`. */
export async function cloneRepo(run: Runner): Promise<{ dir: string; origin: string }> {
  const dir = await initRepo(run)
  const origin = tempDir()
  await git(run, origin, 'init', '--bare', '-b', 'main')
  await git(run, dir, 'remote', 'add', 'origin', origin)
  await git(run, dir, 'push', '-u', 'origin', 'main')
  return { dir, origin }
}
