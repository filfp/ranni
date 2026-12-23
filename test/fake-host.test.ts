import { describe, expect, test } from 'bun:test'
import { HostError } from '../src/host/types'
import { fakeHost } from './fake-host'
import { hostContract } from './host-contract'

hostContract('fakeHost', async () => fakeHost())

const pr = { title: 'T', body: 'B', head: 'issue/1-x', base: 'main', draft: false }

describe('fakeHost', () => {
  test('a seeded issue is open and from a trusted author unless it says otherwise', async () => {
    const host = fakeHost({ issues: [{ number: 4 }, { trusted: false, state: 'closed' }] })
    expect(await host.listOpenIssues()).toMatchObject([{ number: 4, state: 'open', trusted: true, labels: [] }])
    expect((await host.getIssues([5])).get(5)).toMatchObject({ trusted: false, state: 'closed' })
  })

  test('issueUrl matches the URL of its issues', async () => {
    const host = fakeHost({ repo: { host: 'github.com', owner: 'o', name: 'r' } })
    const issue = await host.createIssue({ title: 't', body: '' })
    expect(host.issueUrl.exec(issue.url)?.groups).toEqual({ owner: 'o', name: 'r', number: String(issue.number) })
  })

  test('issues and pull requests share the numbering', async () => {
    const host = fakeHost({ issues: [{ number: 3 }], pullRequests: [{ number: 7 }] })
    expect((await host.createIssue({ title: 't', body: '' })).number).toBe(8)
    expect((await host.createPullRequest(pr)).number).toBe(9)
  })

  test('what it returns or is given is a copy', async () => {
    const seed = { number: 1, labels: ['a'] }
    const host = fakeHost({ issues: [seed] })
    seed.labels.push('seed')
    ;(await host.listOpenIssues())[0]!.labels.push('list')
    await host.ensureLabel({ name: 'b', color: 'ededed', description: '' })
    const labels = ['b']
    const made = await host.createIssue({ title: 't', body: '', labels })
    labels.push('input')
    made.labels.push('result')
    expect((await host.listOpenIssues()).map(i => i.labels)).toEqual([['a'], ['b']])
    expect(host.writes[1]!.args).toEqual([{ title: 't', body: '', labels: ['b'] }])
  })

  test('comments are oldest first, and a new one is newer than the seeded ones', async () => {
    const host = fakeHost({
      issues: [{ number: 1 }],
      comments: { 1: [{ body: 'later', createdAt: '2030-01-02T00:00:00Z' }, { body: 'earlier', createdAt: '2030-01-01T00:00:00Z' }] },
    })
    const added = await host.addComment(1, 'new')
    expect(added).toMatchObject({ trusted: true })
    expect((await host.listComments(1)).map(c => c.body)).toEqual(['earlier', 'later', 'new'])
  })

  test('lists every open pull request, then the others newest first, back to since and at most limit', async () => {
    const at = (d: number) => `2026-02-0${d}T00:00:00.000Z`
    const host = fakeHost({
      pullRequests: [
        { number: 1, state: 'OPEN', updatedAt: at(1) },
        { number: 2, state: 'MERGED', updatedAt: at(2) },
        { number: 3, state: 'CLOSED', updatedAt: at(4) },
        { number: 4, state: 'MERGED', updatedAt: at(3) },
      ],
    })
    const list = async (o: { limit: number; since?: string }) => {
      const r = await host.listPullRequests(o)
      return [r.pullRequests.map(p => p.number), r.truncated]
    }
    expect(await list({ limit: 10 })).toEqual([[1, 3, 4, 2], false])
    expect(await list({ limit: 10, since: at(3) })).toEqual([[1, 3, 4], false])
    expect(await list({ limit: 1 })).toEqual([[1, 3], true])
  })

  test('a pull request carries its labels only from getPullRequest', async () => {
    const host = fakeHost({ pullRequests: [{ number: 2, labels: ['no-issue'] }] })
    await host.ensureLabel({ name: 'other', color: 'ededed', description: '' })
    await host.addLabel(2, 'other')
    expect((await host.getPullRequest(2))?.labels).toEqual(['no-issue', 'other'])
    expect((await host.listPullRequests({ limit: 5 })).pullRequests[0]).not.toHaveProperty('labels')
    expect(await host.getPullRequest(99)).toBeUndefined()
  })

  test('updating a pull request body records when', async () => {
    const host = fakeHost()
    const { number } = await host.createPullRequest(pr)
    await host.updatePullRequestBody(number, 'new')
    const after = await host.getPullRequest(number)
    expect(after).toMatchObject({ body: 'new', state: 'OPEN' })
    expect(after?.bodyEditedAt).toBeDefined()
  })

  test('onBranch leaves unknown commits out', async () => {
    const host = fakeHost({ onBranch: { a: true, b: false } })
    expect([...(await host.onBranch(['a', 'b', 'c'], 'main'))]).toEqual([['a', true], ['b', false]])
  })

  test('writing to an unknown issue is not found', async () => {
    await expect(fakeHost().addComment(9, 'x')).rejects.toMatchObject({ kind: 'not-found' })
  })

  test('records writes and not reads', async () => {
    const host = fakeHost({ issues: [{ number: 1 }] })
    await host.listOpenIssues()
    await host.updateBody(1, 'x')
    await host.closeIssue(1, 'not-planned')
    expect(host.writes).toEqual([
      { method: 'updateBody', args: [1, 'x'] },
      { method: 'closeIssue', args: [1, 'not-planned'] },
    ])
  })

  test('failOn fails the nth call of a method, counted from 1; a failed write changes nothing', async () => {
    const limit = new HostError('rate-limit', 'slow down')
    const host = fakeHost({
      failOn: (method, nth) => ((method === 'createIssue' && nth === 2) || (method === 'listOpenIssues' && nth === 1) ? limit : undefined),
    })
    await expect(host.listOpenIssues()).rejects.toBe(limit)
    await host.createIssue({ title: 'one', body: '' })
    await expect(host.createIssue({ title: 'two', body: '' })).rejects.toBe(limit)
    await host.createIssue({ title: 'three', body: '' })
    expect((await host.listOpenIssues()).map(i => i.title)).toEqual(['one', 'three'])
    expect(host.writes).toHaveLength(3)
  })

  test('refuses a title or body over its limits', async () => {
    const host = fakeHost({ issues: [{ number: 1 }] })
    const title = 'x'.repeat(host.limits.title + 1)
    const body = 'x'.repeat(host.limits.body + 1)
    const made = await host.createPullRequest(pr)
    const refused = [
      () => host.createIssue({ title, body: '' }),
      () => host.createIssue({ title: 't', body }),
      () => host.updateBody(1, body),
      () => host.addComment(1, body),
      () => host.createPullRequest({ ...pr, head: 'h2', title }),
      () => host.createPullRequest({ ...pr, head: 'h3', body }),
      () => host.updatePullRequestBody(made.number, body),
    ]
    for (const write of refused) await expect(write()).rejects.toMatchObject({ kind: 'other' })
    expect(await host.listOpenIssues()).toMatchObject([{ number: 1, body: '' }])
    expect(await host.listComments(1)).toEqual([])
    expect((await host.listPullRequests({ limit: 5 })).pullRequests).toMatchObject([{ body: 'B' }])
    await host.createIssue({ title: 'x'.repeat(host.limits.title), body: 'x'.repeat(host.limits.body) })
  })

  test('onBranch answers only about the default branch', async () => {
    const host = fakeHost({ defaultBranch: 'trunk', onBranch: { a: true } })
    expect([...(await host.onBranch(['a'], 'trunk'))]).toEqual([['a', true]])
    await expect(host.onBranch(['a'], 'main')).rejects.toMatchObject({ kind: 'other' })
  })

  test('a label must be seeded on an issue or ensured', async () => {
    const host = fakeHost({ issues: [{ number: 1, labels: ['seeded'] }, { number: 2 }] })
    await expect(host.addLabel(2, 'unknown')).rejects.toMatchObject({ kind: 'not-found' })
    await expect(host.createIssue({ title: 't', body: '', labels: ['unknown'] })).rejects.toMatchObject({ kind: 'not-found' })
    expect((await host.listOpenIssues()).map(i => i.labels)).toEqual([['seeded'], []])
    await host.addLabel(2, 'seeded')
    await host.ensureLabel({ name: 'new', color: 'ededed', description: '' })
    expect((await host.createIssue({ title: 't', body: '', labels: ['new'] })).number).toBe(3)
  })

  test('refuses a second open pull request with the same head and base', async () => {
    const host = fakeHost({ pullRequests: [{ number: 1, state: 'MERGED', head: pr.head, base: pr.base }] })
    await host.createPullRequest(pr)
    await expect(host.createPullRequest(pr)).rejects.toMatchObject({ kind: 'other' })
    await host.createPullRequest({ ...pr, base: 'development' })
  })
})

test("a fork's open pull request does not count as a duplicate", async () => {
  const host = fakeHost({ pullRequests: [{ number: 1, head: 'h', base: 'main', sameRepo: false }] })
  await host.createPullRequest({ title: 't', body: '', head: 'h', base: 'main', draft: false })
})
