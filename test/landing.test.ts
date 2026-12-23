import { describe, expect, test } from 'bun:test'
import type { HostPullRequest } from '../src/host/types'
import { carriedBy, landingOf, readLandings } from '../src/landing'
import { fakeHost } from './fake-host'

const d = (day: number) => new Date(Date.UTC(2026, 0, 1 + day)).toISOString()
const pr = (o: Partial<HostPullRequest> & { number: number }): HostPullRequest => ({
  title: '', body: '', url: '', state: o.mergedAt ? 'MERGED' : 'OPEN', head: `b${o.number}`, base: 'main', sameRepo: true,
  author: 'dev', authorIsBot: false, updatedAt: d(0), isDraft: false, reviewDecision: '', failingChecks: 0, ...o,
})

const small = pr({ number: 1, base: 'dev', mergedAt: d(1), mergeCommit: 'a' })
const up = (o: Partial<HostPullRequest> = {}) => pr({ number: 9, head: 'dev', base: 'main', mergedAt: d(3), ...o })
const numbers = (path: HostPullRequest[] | undefined) => path?.map(p => p.number)

describe('landingOf', () => {
  test.each(['OPEN', 'CLOSED'] as const)('%s is unmerged, whatever its commits say', state =>
    expect(landingOf(pr({ number: 1, state }), [], 'main', true)).toEqual({ state: 'unmerged' }))
  test('merged into the default branch', () =>
    expect(landingOf(pr({ number: 1, base: 'main', mergedAt: d(1) }), [], 'main', undefined)).toEqual({ state: 'landed', at: d(1), via: [1] }))
  test('carried by a merge', () =>
    expect(landingOf(small, [small, up()], 'main', true)).toEqual({ state: 'landed', at: d(3), via: [1, 9] }))
  test('carried by a squash', () =>
    expect(landingOf(small, [small, up({ rewritten: true })], 'main', false)).toEqual({ state: 'landed', at: d(3), via: [1, 9] }))
  test('one squashed carrier of several is enough', () => {
    const mid = pr({ number: 5, head: 'dev', base: 'staging', mergedAt: d(2), rewritten: true })
    const last = up({ head: 'staging' })
    expect(landingOf(small, [small, mid, last], 'main', false)).toEqual({ state: 'landed', at: d(3), via: [1, 5, 9] })
  })
  test('a merge that should contain it but does not is a doubt', () =>
    expect(landingOf(small, [small, up()], 'main', false)).toEqual({ state: 'doubt', via: [1, 9] }))
  test('how the work itself was merged proves nothing about its carriers', () => {
    const squashed = pr({ number: 1, base: 'dev', mergedAt: d(1), mergeCommit: 'a', rewritten: true })
    expect(landingOf(squashed, [squashed, up()], 'main', false).state).toBe('doubt')
  })
  test('an unanswered reachability check with no squash is a doubt', () =>
    expect(landingOf(small, [small, up()], 'main', undefined).state).toBe('doubt'))
  test('reached the branch with no PR', () =>
    expect(landingOf(small, [small], 'main', true)).toEqual({ state: 'landed', via: [1] }))
  test('no path and not reachable', () =>
    expect(landingOf(small, [small], 'main', false)).toEqual({ state: 'merged' }))
  test('the carrier merged before it', () =>
    expect(landingOf(small, [small, up({ mergedAt: d(0) })], 'main', false).state).toBe('merged'))
})

describe('a carrier that may have merged before the work', () => {
  const doubt = { state: 'doubt' as const, via: [1, 9] }
  const unreadable = 'soon'

  test.each([
    ['merged in the same second', small, up({ mergedAt: d(1), rewritten: true })],
    ['merged at an unreadable time', small, up({ mergedAt: unreadable, rewritten: true })],
    ['of work merged at an unreadable time', { ...small, mergedAt: unreadable }, up({ rewritten: true })],
  ])('%s is a doubt, never landed', (_, work, carrier) => {
    expect(landingOf(work, [work, carrier], 'main', false)).toEqual(doubt)
    expect(landingOf(work, [work, carrier], 'main', undefined)).toEqual(doubt)
    expect(landingOf(work, [work, carrier], 'main', true)).toMatchObject({ state: 'landed' })
  })

  test('any carrier of the path counts', () => {
    const mid = pr({ number: 5, head: 'dev', base: 'staging', mergedAt: d(1) })
    const last = up({ head: 'staging', rewritten: true })
    expect(landingOf(small, [small, mid, last], 'main', false)).toEqual({ state: 'doubt', via: [1, 5, 9] })
  })

  test('a later path is followed instead', () => {
    const same = up({ number: 8, mergedAt: d(1), rewritten: true })
    expect(landingOf(small, [small, same, up({ rewritten: true })], 'main', false)).toEqual({ state: 'landed', at: d(3), via: [1, 9] })
  })
})

describe('carriedBy', () => {
  test('two intermediate branches', () => {
    const mid = pr({ number: 5, head: 'dev', base: 'staging', mergedAt: d(2) })
    const last = pr({ number: 9, head: 'staging', base: 'main', mergedAt: d(3) })
    expect(numbers(carriedBy(small, [last, mid, small], 'main'))).toEqual([5, 9])
  })
  test('a fork branch with the same name carries nothing', () =>
    expect(carriedBy(small, [small, up({ sameRepo: false })], 'main')).toBeUndefined())
  test('an unmerged pull request carries nothing', () =>
    expect(carriedBy(small, [small, up({ state: 'CLOSED' })], 'main')).toBeUndefined())
  test('branches that merge into each other end', () => {
    const forth = pr({ number: 5, head: 'dev', base: 'staging', mergedAt: d(2) })
    const back = pr({ number: 6, head: 'staging', base: 'dev', mergedAt: d(3) })
    const again = pr({ number: 7, head: 'dev', base: 'staging', mergedAt: d(4) })
    expect(carriedBy(small, [small, forth, back, again], 'main')).toBeUndefined()
    const out = pr({ number: 8, head: 'staging', base: 'main', mergedAt: d(5) })
    expect(numbers(carriedBy(small, [small, forth, back, again, out], 'main'))).toEqual([5, 8])
  })
  test('pull requests merged at the same instant are followed in number order', () => {
    const first = pr({ number: 5, head: 'dev', base: 'staging', mergedAt: d(1) })
    const second = pr({ number: 6, head: 'staging', base: 'main', mergedAt: d(1) })
    expect(numbers(carriedBy(small, [second, first, small], 'main'))).toEqual([5, 6])
  })
  test('of two carriers merged at the same instant, the lower number is the path', () =>
    expect(numbers(carriedBy(small, [up(), up({ number: 8 }), small], 'main'))).toEqual([8]))
})

describe('readLandings', () => {
  const spied = (onBranch: Record<string, boolean>) => {
    const host = fakeHost({ onBranch })
    const calls: [string[], string][] = []
    const ask = host.onBranch
    host.onBranch = (shas, branch) => {
      calls.push([shas, branch])
      return ask(shas, branch)
    }
    return { host, calls }
  }

  test('asks once, about the merge commits of pull requests merged elsewhere', async () => {
    const { host, calls } = spied({ a: true, b: false })
    const other = pr({ number: 2, base: 'dev', mergedAt: d(1), mergeCommit: 'b' })
    const direct = pr({ number: 3, mergedAt: d(1), mergeCommit: 'c' })
    const open = pr({ number: 4, base: 'dev', mergeCommit: 'e' })
    const prs = [small, other, direct, open]
    const landings = await readLandings(host, prs, [...prs, up()], 'main')
    expect(calls).toEqual([[['a', 'b'], 'main']])
    expect([...landings]).toEqual([
      [1, { state: 'landed', at: d(3), via: [1, 9] }],
      [2, { state: 'doubt', via: [2, 9] }],
      [3, { state: 'landed', at: d(1), via: [3] }],
      [4, { state: 'unmerged' }],
    ])
  })
  test('a commit the host leaves out is unknown, not unreachable', async () => {
    const { host } = spied({})
    expect((await readLandings(host, [small], [small, up()], 'main')).get(1)?.state).toBe('doubt')
    expect((await readLandings(host, [small], [small], 'main')).get(1)?.state).toBe('merged')
  })
  test('no call when there is nothing to ask', async () => {
    const { host, calls } = spied({})
    const direct = pr({ number: 3, mergedAt: d(1), mergeCommit: 'c' })
    const bare = pr({ number: 4, base: 'dev', mergedAt: d(1) })
    await readLandings(host, [direct, bare, pr({ number: 5, base: 'dev' })], [], 'main')
    expect(calls).toEqual([])
  })
  test('a host error is not caught', async () => {
    const error = new Error('boom')
    const host = fakeHost({ failOn: () => error as never })
    await expect(readLandings(host, [small], [small], 'main')).rejects.toBe(error)
  })
})
