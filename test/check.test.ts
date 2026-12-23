import { describe, expect, test } from 'bun:test'
import { main } from '../src/cli'
import { checkPullRequest } from '../src/check'
import { HostError, type HostIssue, type HostPullRequest } from '../src/host/types'
import { WAITING_MARKER } from '../src/markers'
import { fakeHost } from './fake-host'
import { fakeRunner } from './fakes'

type Pr = Partial<HostPullRequest & { labels: string[] }>
const host = (pr: Pr, extra: object = {}) =>
  fakeHost({
    issues: [{ number: 12 }, { number: 3, state: 'closed' }, { number: 4, labels: ['waiting'] }],
    comments: { 4: [{ body: `${WAITING_MARKER}\nWhich \x1b[2Jprovider?\n\nContext` }] },
    pullRequests: [{ number: 20, head: 'work', ...pr }],
    ...extra,
  })

async function pure(pr: Pr) {
  const h = host(pr)
  const issues: Map<number, HostIssue> = await h.getIssues([3, 4, 12])
  return checkPullRequest((await h.getPullRequest(20))!, issues, { repo: h.repo, issueUrl: h.issueUrl })
}

async function ranni(h: ReturnType<typeof fakeHost>, args: string[]) {
  let out = ''
  let err = ''
  const io = { out: (t: string) => (out += t), err: (t: string) => (err += t) }
  const code = await main(args, '/proj', io, { run: fakeRunner({}), connect: async () => h })
  return { code, out, err }
}

describe('checkPullRequest', () => {
  test('passes when an open issue is named by body, branch or title', async () => {
    for (const pr of [{ body: 'Closes #12' }, { body: 'Refs #12' }, { head: 'issue/12-x' }, { title: 'Push (#12)' }, { body: 'Closes #3\nRefs #12' }]) {
      expect(await pure(pr)).toEqual({ ok: true, why: 'It names #12.' })
    }
  })

  test('fails with no issue', async () => {
    expect(await pure({ body: 'See `#12`.' })).toEqual({
      ok: false, reason: 'It names no issue. Add `Closes #<id>` or `Refs #<id>` to its description, or the label no-issue.',
    })
  })

  test('fails when the issues named are closed or unknown', async () => {
    expect(await pure({ body: 'Closes #3\nRefs #99' })).toEqual({
      ok: false, reason: 'It names only issues that are closed or do not exist: #3, #99.',
    })
  })

  test('fails when one is waiting, even beside an open one', async () => {
    expect(await pure({ body: 'Refs #12 #4' })).toEqual({ ok: false, reason: '#4 is waiting for an answer.' })
  })

  test('passes a bot, and the label no-issue', async () => {
    expect(await pure({ authorIsBot: true })).toEqual({ ok: true, why: 'A bot opened it.' })
    expect(await pure({ labels: ['No-Issue'] })).toEqual({ ok: true, why: 'It has the label no-issue.' })
  })
})

describe('check', () => {
  test('prints why and exits 0', async () => {
    expect(await ranni(host({ body: 'Closes #12' }), ['check', '--pr', '20'])).toEqual({ code: 0, out: 'It names #12.\n', err: '' })
  })

  test('prints the reason with the question and exits 1', async () => {
    const h = host({ head: 'issue/4-x' })
    expect(await ranni(h, ['check', '--pr=20'])).toEqual({ code: 1, out: '#4 is waiting for an answer: Which [2Jprovider?\n', err: '' })
    expect(h.writes).toEqual([])
  })

  const failOnCall = (method: string, nth: number) => (m: string, n: number) =>
    m === method && n === nth ? new HostError('other', `Read ${method} ${nth} times.`) : undefined
  const refs = (count: number) => `Refs ${Array.from({ length: count }, (_, i) => `#${100 + i}`).join(' ')}`

  test('reads no issue of a pull request that names more than 50', async () => {
    const h = host({ body: refs(51) }, { failOn: failOnCall('getIssues', 1) })
    expect(await ranni(h, ['check', '--pr', '20'])).toEqual({ code: 1, out: 'This pull request names 51 issues; the limit is 50.\n', err: '' })
    expect((await ranni(host({ body: refs(50) }), ['check', '--pr', '20'])).out).toContain('closed or do not exist')
  })

  test('reads the question of the first waiting issue only', async () => {
    const h = host({ body: 'Refs #4 #5' }, {
      issues: [{ number: 4, labels: ['waiting'] }, { number: 5, labels: ['waiting'] }],
      failOn: failOnCall('listComments', 2),
    })
    expect((await ranni(h, ['check', '--pr', '20'])).out).toBe('#4 is waiting for an answer: Which [2Jprovider?\n')
  })

  test('refuses an unknown pull request, and a missing number', async () => {
    expect(await ranni(host({}), ['check', '--pr', '99'])).toEqual({ code: 1, out: '', err: 'ranni: #99 is not a pull request of o/r.\n' })
    expect((await ranni(host({}), ['check'])).err).toContain('Usage: ranni check --pr <n>')
  })
})
