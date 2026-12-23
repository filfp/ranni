import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issueEvidence, parseLog, parseRefs, readRepoGit, readSubmodules } from '../src/git'
import { run } from '../src/runner'

const dirs: string[] = []
afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const IDENTITY = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false']
const git = (cwd: string, ...args: string[]) => execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8' })
function commit(cwd: string, msg: string, date: string) {
  writeFileSync(join(cwd, 'f.txt'), msg + Math.random())
  git(cwd, 'add', '.')
  execFileSync('git', [...IDENTITY, 'commit', '-q', '-m', msg], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  })
}

const home = { host: 'example.test', owner: 'o', name: 'r' }
const issueUrl = /https:\/\/example\.test\/(?<owner>[\w.-]+)\/(?<name>[\w.-]+)\/issues\/(?<number>\d+)/

describe('parsers', () => {
  test('parseRefs skips symbolic refs and strips the remote from the matched name', () => {
    const refs = parseRefs(
      'refs/heads/main\ta\t2026-01-01T00:00:00+00:00\t\nrefs/remotes/origin/HEAD\ta\t2026-01-01T00:00:00+00:00\trefs/remotes/origin/main\nrefs/remotes/origin/issue/1\tb\t2026-01-02T00:00:00+00:00\t\n',
    )
    expect(refs.map(r => [r.name, r.bare, r.remote])).toEqual([
      ['main', 'main', false],
      ['origin/issue/1', 'issue/1', true],
    ])
  })
  test('parseLog keeps only commits with trailers', () => {
    const t = parseLog('a\x1f2026-01-01\x1f#1\x1d#2\x1e\nb\x1f2026-01-02\x1f\x1e')
    expect(t).toEqual([{ sha: 'a', date: '2026-01-01', value: '#1\n#2' }])
  })
})

describe('real git repository', () => {
  const repo = temp('ranni-git-')
  git(repo, 'init', '-q', '-b', 'main')
  commit(repo, 'base', '2026-01-01T00:00:00Z')
  git(repo, 'checkout', '-q', '-b', 'issue/42-push')
  commit(repo, 'feat: push\n\nRefs: #42', '2026-02-01T00:00:00Z')
  commit(repo, 'fix: more\n\ncloses: #43, o/r#44', '2026-02-05T00:00:00Z')
  commit(repo, 'fix: again\n\nFixes: https://example.test/o/r/issues/45\nResolves: other/repo#46', '2026-02-06T00:00:00Z')
  commit(repo, 'chore: not a trailer we read\n\nSee: #47', '2026-02-07T00:00:00Z')
  git(repo, 'checkout', '-q', 'main')
  git(repo, 'branch', 'feature/issue/421')

  test('reads branches and the four trailers in two git reads, per issue', async () => {
    const calls: string[][] = []
    const spy: typeof run = (c, a, o) => (calls.push(a), run(c, a, o))
    const rg = await readRepoGit(spy, repo)
    expect(calls).toHaveLength(2)
    expect(rg.reason).toBeUndefined()

    const by = issueEvidence(rg, home, { repo: home, issueUrl })
    expect([...by.keys()].sort((a, b) => a - b)).toEqual([42, 43, 44, 45, 421])
    expect(by.get(42)!.branches.map(b => b.name)).toEqual(['issue/42-push'])
    expect(by.get(42)!.commits.map(c => Date.parse(c.date))).toEqual([Date.parse('2026-02-01T00:00:00Z')])
    expect(by.get(421)!.branches.map(b => b.name)).toEqual(['feature/issue/421'])
  })

  test('in another repository only a full reference to home counts', async () => {
    const rg = await readRepoGit(run, repo)
    const by = issueEvidence(rg, home, { repo: { ...home, name: 'sub' }, issueUrl })
    expect([...by.keys()].sort()).toEqual([44, 45])
    expect(by.get(44)!.branches).toEqual([])
  })

  test('a directory that is not a repository is reported, not thrown', async () => {
    const rg = await readRepoGit(run, temp('ranni-plain-'))
    expect(rg.reason).toContain('not a Git repository')
    expect(rg.refs).toEqual([])
  })

  test('a failed log keeps the branches and says why commits are missing', async () => {
    const spy: typeof run = async (c, a, o) =>
      a[0] === 'log' ? { code: 128, stdout: '', stderr: 'fatal: bad object HEAD\nmore', missing: false } : run(c, a, o)
    const rg = await readRepoGit(spy, repo)
    expect(rg.reason).toBe('git log failed, so commits are missing (fatal: bad object HEAD)')
    expect(rg.refs.length).toBeGreaterThan(0)
    expect(rg.trailers).toEqual([])
  })

  test('a repository with no commits has nothing to report', async () => {
    const empty = temp('ranni-empty-')
    git(empty, 'init', '-q')
    expect(await readRepoGit(run, empty)).toEqual({ refs: [], trailers: [] })
  })

  test('reads a submodule whose name has a space', async () => {
    const top = temp('ranni-spaced-')
    git(top, 'init', '-q')
    writeFileSync(join(top, '.gitmodules'), '[submodule "the api"]\n\tpath = apps/the api\n')
    expect(await readSubmodules(run, top)).toEqual({ present: [], missing: ['apps/the api'] })
  })

  test('a .gitmodules that declares nothing is no submodule; an unreadable one is a reason', async () => {
    const top = temp('ranni-broken-')
    git(top, 'init', '-q')
    writeFileSync(join(top, '.gitmodules'), '')
    expect(await readSubmodules(run, top)).toEqual({ present: [], missing: [] })
    writeFileSync(join(top, '.gitmodules'), '<<<<<<< ours\n[submodule "a"]\n')
    const broken = await readSubmodules(run, top)
    expect(broken).toMatchObject({ present: [], missing: [] })
    expect(broken.reason).toStartWith('git could not read .gitmodules (')
  })

  test('exit 1 means no submodule only when Git says nothing', async () => {
    const top = temp('ranni-quiet-')
    writeFileSync(join(top, '.gitmodules'), '')
    const answering = (stderr: string) => async () => ({ code: 1, stdout: '', stderr, missing: false })
    expect(await readSubmodules(answering(''), top)).toEqual({ present: [], missing: [] })
    expect(await readSubmodules(answering('fatal: unable to read config file\nmore\n'), top)).toEqual({
      present: [], missing: [], reason: 'git could not read .gitmodules (fatal: unable to read config file)',
    })
  })

  test('splits declared submodules by whether each folder is its own checkout', async () => {
    const top = temp('ranni-subs-')
    git(top, 'init', '-q')
    writeFileSync(join(top, '.gitmodules'), '[submodule "a"]\n\tpath = apps/a\n[submodule "b"]\n\tpath = apps/b\n[submodule "c"]\n\tpath = apps/gone\n')
    mkdirSync(join(top, 'apps/a'), { recursive: true })
    mkdirSync(join(top, 'apps/b'), { recursive: true })
    git(join(top, 'apps/a'), 'init', '-q')
    expect(await readSubmodules(run, top)).toEqual({ present: [{ path: 'apps/a', dir: join(top, 'apps/a') }], missing: ['apps/b', 'apps/gone'] })
    expect(await readSubmodules(run, temp('ranni-nosubs-'))).toEqual({ present: [], missing: [] })
  })
})
