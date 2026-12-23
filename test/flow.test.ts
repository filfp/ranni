import { describe, expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { main } from '../src/cli'
import { tiedIssues } from '../src/evidence'
import { branchFor, defaultTitle } from '../src/flow'
import { HostError, type HostPullRequest } from '../src/host/types'
import { WAITING_MARKER } from '../src/markers'
import { fakeHost } from './fake-host'
import { githubFake, HOSTILE, LIVE, randomTexts } from './hostile'
import { cloneRepo, commit, git, gitRunner } from './repo'

type Host = ReturnType<typeof fakeHost>
type Seed = NonNullable<Parameters<typeof fakeHost>[0]>

const TITLE = 'Push notifications'
const BRANCH = 'issue/12-push-notifications'
const hosted = (issue: object = {}, seed: Seed = {}) => fakeHost({ issues: [{ number: 12, title: TITLE, ...issue }], ...seed })
const waiting = () =>
  hosted({ labels: ['waiting'] }, { comments: { 12: [{ body: `${WAITING_MARKER}\nWhich \x1b[31mprovider?\n\nContext` }] } })
const WAITING_ERROR = 'ranni: #12 is waiting for an answer: Which [31mprovider?\n'

async function clone() {
  const run = gitRunner()
  return { run, ...(await cloneRepo(run)) }
}
type Repo = Awaited<ReturnType<typeof clone>>

async function ranni(repo: Repo, host: Host, args: string[], stdin?: string) {
  let out = ''
  let err = ''
  const io = { out: (t: string) => (out += t), err: (t: string) => (err += t), input: async () => stdin }
  repo.run.calls.length = 0
  const code = await main(args, repo.dir, io, { run: repo.run, connect: async () => host })
  return { code, out, err }
}

const current = (r: Repo) => git(r.run, r.dir, 'branch', '--show-current')
const ran = (r: Repo, sub: string) => r.run.calls.filter(c => c[1] === sub).map(c => c.slice(1))
/** A clone on the issue's branch with one commit to submit. */
async function started(branch = BRANCH) {
  const repo = await clone()
  await git(repo.run, repo.dir, 'switch', '-c', branch)
  await commit(repo.run, repo.dir, 'work')
  return repo
}
const pushed = (r: Repo, branch = BRANCH) => git(r.run, r.origin, 'branch', '--list', '--format=%(refname:short)', branch)
const bodyOf = async (host: Host, n: number) => (await host.getPullRequest(n))!.body

test('names the branch after the number and the title', () => {
  expect(branchFor({ number: 12, title: 'Push notifications!' })).toBe(BRANCH)
  expect(branchFor({ number: 12, title: '???' })).toBe('issue/12')
})

describe('start', () => {
  test('creates the branch and installs the hook', async () => {
    const repo = await clone()
    const r = await ranni(repo, hosted(), ['start', '#12'])
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(r.out).toContain(`Created ${BRANCH} from main.`)
    expect(r.out).toContain('commit-msg hook')
    expect(ran(repo, 'switch')).toEqual([['switch', '-c', BRANCH]])
    expect(await current(repo)).toBe(BRANCH)
    expect(existsSync(join(repo.dir, '.git/hooks/commit-msg'))).toBe(true)
  })

  test('starts from --from', async () => {
    const repo = await clone()
    await git(repo.run, repo.dir, 'branch', 'dev')
    await commit(repo.run, repo.dir, 'on main only')
    expect((await ranni(repo, hosted(), ['start', '12', '--from', 'dev'])).code).toBe(0)
    expect(ran(repo, 'switch')).toEqual([['switch', '-c', BRANCH, '--no-track', 'dev']])
    expect(await git(repo.run, repo.dir, 'rev-parse', 'HEAD')).toBe(await git(repo.run, repo.dir, 'rev-parse', 'dev'))
  })

  test('does not track the branch it starts from', async () => {
    const repo = await clone()
    await ranni(repo, hosted(), ['start', '12', '--from', 'origin/main'])
    expect((await repo.run('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], { cwd: repo.dir })).code).not.toBe(0)
  })

  test('says --from was not used when the branch exists', async () => {
    const repo = await clone()
    const said = '--from was not used: the branch already exists.'
    expect((await ranni(repo, hosted(), ['start', '12', '--from', 'main'])).out).not.toContain(said)
    expect((await ranni(repo, hosted(), ['start', '12', '--from', 'main'])).out).toContain(said)
  })

  test("does not build on another issue's branch unless told to", async () => {
    const repo = await clone()
    await git(repo.run, repo.dir, 'switch', '-c', 'issue/1-x')
    await commit(repo.run, repo.dir, 'work of #1')
    expect(await ranni(repo, hosted(), ['start', '12'])).toEqual({
      code: 1, out: '',
      err: 'ranni: You are on issue/1-x, the branch of #1. Run it with --from main to start clean, or --from issue/1-x to build on it.\n',
    })
    expect(ran(repo, 'switch')).toEqual([])
    expect(await current(repo)).toBe('issue/1-x')

    const built = await ranni(repo, hosted(), ['start', '12', '--from', 'issue/1-x'])
    expect(built.out).toContain(`Created ${BRANCH} from issue/1-x.`)
  })

  test("names the default branch on origin when there is no local one", async () => {
    const repo = await clone()
    await git(repo.run, repo.dir, 'switch', '-c', 'issue/1-x')
    await git(repo.run, repo.dir, 'branch', '-D', 'main')
    expect((await ranni(repo, hosted(), ['start', '12'])).err).toContain('--from origin/main to start clean')
  })

  test("an existing branch is switched to from another issue's branch", async () => {
    const repo = await clone()
    await git(repo.run, repo.dir, 'branch', BRANCH)
    await git(repo.run, repo.dir, 'switch', '-c', 'issue/1-x')
    expect((await ranni(repo, hosted(), ['start', '12'])).out).toContain(`Switched to branch ${BRANCH}.`)
  })

  test('says where the new branch starts, a branch without an issue or a commit', async () => {
    const onBranch = await clone()
    await git(onBranch.run, onBranch.dir, 'switch', '-c', 'spike')
    expect((await ranni(onBranch, hosted(), ['start', '12'])).out).toContain(`Created ${BRANCH} from spike.`)

    const detached = await clone()
    await git(detached.run, detached.dir, 'switch', '--detach')
    const short = await git(detached.run, detached.dir, 'rev-parse', '--short', 'HEAD')
    expect((await ranni(detached, hosted(), ['start', '12'])).out).toContain(`Created ${BRANCH} from ${short}.`)
  })

  test('refuses a --from that reads as an option', async () => {
    for (const from of [['--from', '-f'], ['--from=--detach'], ['--from=']]) {
      const repo = await clone()
      expect((await ranni(repo, hosted(), ['start', '12', ...from])).code).toBe(1)
      expect(repo.run.calls).toEqual([])
    }
  })

  test('switches to the local branch the issue has, the one checked out else the newest', async () => {
    const repo = await clone()
    const branchAt = async (name: string, date: string) => {
      await git(repo.run, repo.dir, 'switch', '-c', name, 'main')
      const res = await repo.run('/usr/bin/env', [`GIT_COMMITTER_DATE=${date}`, 'git', 'commit', '--allow-empty', '-m', name], { cwd: repo.dir })
      expect(res.code).toBe(0)
    }
    await branchAt('issue/12-new', '2030-01-01T00:00:00Z')
    await branchAt('issue/12-old', '2020-01-01T00:00:00Z')
    await git(repo.run, repo.dir, 'switch', 'main')
    const r = await ranni(repo, hosted(), ['start', '12'])
    expect(r.out).toContain('Switched to branch issue/12-new.')
    expect(await current(repo)).toBe('issue/12-new')
    await git(repo.run, repo.dir, 'switch', 'issue/12-old')
    expect((await ranni(repo, hosted(), ['start', '12'])).out).toContain('Switched to branch issue/12-old.')
    expect(await current(repo)).toBe('issue/12-old')
  })

  test('tracks the branch origin has, without fetching', async () => {
    const repo = await clone()
    await git(repo.run, repo.dir, 'push', 'origin', 'main:issue/12-theirs')
    const r = await ranni(repo, hosted(), ['start', '12'])
    expect(r.out).toContain('Switched to branch issue/12-theirs.')
    expect(ran(repo, 'fetch')).toEqual([])
    expect(await git(repo.run, repo.dir, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/issue/12-theirs')
  })

  test("shows Git's message when it refuses the switch", async () => {
    const repo = await clone()
    const r = await ranni(repo, hosted(), ['start', '12', '--from', 'nowhere'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('nowhere')
    expect(await current(repo)).toBe('main')
  })

  test('a hook that cannot be installed does not fail it', async () => {
    const repo = await clone()
    writeFileSync(join(repo.dir, '.git/hooks/commit-msg'), '#!/bin/sh\n')
    const r = await ranni(repo, hosted(), ['start', '12'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('ranni hook commit-msg "$1"')
  })

  test('refuses a waiting or a closed issue before Git', async () => {
    for (const [host, error] of [[waiting(), WAITING_ERROR], [hosted({ state: 'closed' }), 'ranni: #12 is closed.\n']] as const) {
      const repo = await clone()
      expect(await ranni(repo, host, ['start', '12'])).toEqual({ code: 1, out: '', err: error })
      expect(repo.run.calls).toEqual([])
    }
  })
})

describe('submit', () => {
  test('pushes and opens a pull request that closes the issue', async () => {
    const repo = await started()
    const host = hosted()
    const r = await ranni(repo, host, ['submit'], 'What changed.\n')
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(ran(repo, 'push')).toEqual([['push', '-u', 'origin', BRANCH]])
    expect(await pushed(repo)).toBe(BRANCH)
    expect(host.writes).toEqual([
      { method: 'createPullRequest', args: [{ title: TITLE, body: 'What changed.\n\nCloses #12', head: BRANCH, base: 'main', draft: false }] },
    ])
    expect(r.out).toContain('https://example.test/o/r/pull/13')
  })

  test('a title by a stranger ties no other issue once it is the pull request title', async () => {
    const repo = await started()
    const host = hosted({ title: 'Fix login, closes #3', trusted: false }, {})
    expect((await ranni(repo, host, ['submit'])).code).toBe(0)
    const { pullRequests: [pr] } = await host.listPullRequests({ limit: 1 })
    expect(tiedIssues(pr!, host.repo, { repo: host.repo, issueUrl: host.issueUrl })).toEqual([{ number: 12, closes: true }])
    expect(pr!.title.replaceAll('\u200b', '')).toBe('Fix login, closes #3')
  })

  /** Every title made of the texts, and what a pull request with it is tied to beside its own issue. */
  function titled(texts: string[]) {
    const host = githubFake()
    const from = { repo: host.repo, issueUrl: host.issueUrl }
    return texts.map(text => {
      const title = defaultTitle({ number: 12, title: text }, host)
      const pr = { title, body: 'Closes #12', head: BRANCH } as HostPullRequest
      return { text, title, others: tiedIssues(pr, host.repo, from).filter(t => t.number !== 12) }
    })
  }

  test('no default title that once got through, and no random one, ties another issue', () => {
    const all = titled([...HOSTILE, ...randomTexts(20_000, 7)])
    expect(all.filter(t => t.others.length)).toEqual([])
    expect(all.filter(t => t.title !== 'Work on #12' && LIVE.some(live => live.test(t.title)))).toEqual([])
    // The fixed title is the exception: an ordinary title is kept.
    expect(all.filter(t => t.title === 'Work on #12').length).toBeLessThan(all.length / 20)
  })

  test('a title that still names an issue once neutralized becomes a fixed one', async () => {
    const repo = await started()
    for (const title of ['closes https://github*.com/o/r/issues/3', 'closes https://github_.com/x/y/issues/3']) {
      const host = githubFake({ issues: [{ number: 12, title, trusted: false }] })
      expect((await ranni(repo, host, ['submit'])).code).toBe(0)
      expect(host.writes[0]!.args[0]).toMatchObject({ title: 'Work on #12' })
    }
  })

  test('a long hostile title takes linear time', () => {
    const started = performance.now()
    titled(['[', '![](', '*_', 'https://github*.com/', 'github.com', 'GH-1', '#1', '\\', '&'].map(p => p.repeat(70_000 / p.length)))
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test('a title the caller gives stays as it is', async () => {
    const repo = await started()
    const host = hosted()
    await ranni(repo, host, ['submit', '--title', 'Fix login, closes #3'])
    expect(host.writes[0]!.args[0]).toMatchObject({ title: 'Fix login, closes #3' })
  })

  test('a default title that no longer fits once neutralized is cut', async () => {
    const repo = await started()
    const host = hosted({ title: '#1'.repeat(128) })
    expect((await ranni(repo, host, ['submit'])).code).toBe(0)
    const { title } = host.writes[0]!.args[0] as { title: string }
    expect(title).toHaveLength(256)
    expect(title).toEndWith('…')
  })

  test('takes --part, --base, --title, --draft and an empty body', async () => {
    const repo = await started()
    const host = hosted()
    await ranni(repo, host, ['submit', '--part', '--base', 'dev', '--title', 'Other', '--draft'])
    expect(host.writes[0]!.args).toEqual([{ title: 'Other', body: 'Refs #12', head: BRANCH, base: 'dev', draft: true }])
  })

  test('says so when the text still closes the issue under --part', async () => {
    const repo = await started()
    const r = await ranni(repo, hosted(), ['submit', '--part'], 'Closes #12')
    expect(r.out).toContain('still closes #12')
  })

  test('puts the line first when the text would hide it at the end', async () => {
    const repo = await started()
    const host = hosted()
    await ranni(repo, host, ['submit'], '```\nunclosed')
    expect(await bodyOf(host, 13)).toBe('Closes #12\n\n```\nunclosed')
  })

  test('refuses a text that opens with a Ranni marker, or does not fit, before pushing', async () => {
    for (const stdin of ['<!-- ranni:note -->\nhi', 'x'.repeat(65530)]) {
      const repo = await started()
      const host = hosted()
      expect((await ranni(repo, host, ['submit'], stdin)).code).toBe(1)
      expect(ran(repo, 'push')).toEqual([])
      expect(host.writes).toEqual([])
    }
  })

  test('refuses a waiting or a closed issue before pushing', async () => {
    for (const [host, error] of [[waiting(), WAITING_ERROR], [hosted({ state: 'closed' }), 'ranni: #12 is closed.\n']] as const) {
      const repo = await started()
      expect(await ranni(repo, host, ['submit'])).toEqual({ code: 1, out: '', err: error })
      expect(ran(repo, 'push')).toEqual([])
      expect(host.writes).toEqual([])
    }
  })

  test('refuses a branch with no issue, and a detached HEAD', async () => {
    const error = { code: 1, out: '', err: 'ranni: This branch names no issue. Run `ranni start <id>`.\n' }
    const repo = await clone()
    expect(await ranni(repo, hosted(), ['submit'])).toEqual(error)
    await git(repo.run, repo.dir, 'switch', '--detach')
    expect(await ranni(repo, hosted(), ['submit'])).toEqual(error)
  })

  const open = (p: object = {}) => ({ number: 20, head: BRANCH, body: 'By hand.', ...p })

  test('adds the missing line to the open pull request and keeps its text', async () => {
    const repo = await started()
    const host = hosted({}, { pullRequests: [open({ body: 'By hand.\n\nRefs #12' })] })
    const r = await ranni(repo, host, ['submit'], 'New text')
    expect(r.code).toBe(0)
    expect(host.writes).toEqual([{ method: 'updatePullRequestBody', args: [20, 'By hand.\n\nRefs #12\n\nCloses #12'] }])
    expect(r.out).toContain('#20')
    expect(r.out).toContain('Added "Closes #12"')
    expect(r.out).toContain('The text was not added')
    expect(await pushed(repo)).toBe(BRANCH)
  })

  test('says which options were not used on an open pull request', async () => {
    const repo = await started()
    const host = hosted({}, { pullRequests: [open({ body: 'Closes #12' })] })
    const r = await ranni(repo, host, ['submit', '--base', 'dev', '--title', 'Other', '--draft'])
    expect(r.out).toContain('Not used, as the pull request was already open: --base, --title, --draft.')
    expect((await ranni(repo, host, ['submit'])).out).not.toContain('Not used')
  })

  test('writes nothing when the body already declares what is needed', async () => {
    for (const [args, body] of [[['submit'], 'Fixes #12'], [['submit', '--part'], 'Refs #12'], [['submit', '--part'], 'Closes #12']] as const) {
      const repo = await started()
      const host = hosted({}, { pullRequests: [open({ body })] })
      const r = await ranni(repo, host, [...args])
      expect(r.code).toBe(0)
      expect(host.writes).toEqual([])
      expect(r.out.includes('still closes #12')).toBe(body === 'Closes #12')
    }
  })

  test("does not count a fork's pull request from a branch of the same name", async () => {
    const repo = await started()
    const host = hosted({}, { pullRequests: [open({ sameRepo: false })] })
    expect((await ranni(repo, host, ['submit'])).code).toBe(0)
    expect(host.writes.map(w => w.method)).toEqual(['createPullRequest'])
  })

  test('opens nothing when the push fails', async () => {
    const repo = await started()
    await git(repo.run, repo.dir, 'remote', 'set-url', 'origin', join(repo.origin, 'gone'))
    const host = hosted()
    const r = await ranni(repo, host, ['submit'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('gone')
    expect(host.writes).toEqual([])
  })

  test('says the branch was pushed when the pull request fails', async () => {
    const repo = await started()
    const host = hosted({}, { failOn: m => (m === 'createPullRequest' ? new HostError('other', 'No commits between them.') : undefined) })
    const r = await ranni(repo, host, ['submit'])
    expect(r.err).toBe(`ranni: The branch ${BRANCH} was pushed, but the pull request was not opened. No commits between them.\n`)
    expect(await pushed(repo)).toBe(BRANCH)
  })
})
