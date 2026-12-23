import { describe, expect, test } from 'bun:test'
import { tiedIssues, tiesTo } from '../src/evidence'
import type { HostPullRequest, RepoRef } from '../src/host/types'
import type { RefContext } from '../src/refs'

const pr = (o: Partial<HostPullRequest> & { number: number }): HostPullRequest => ({
  title: '', body: '', url: '', state: 'OPEN', head: `b${o.number}`, base: 'main', sameRepo: true,
  author: 'dev', authorIsBot: false, updatedAt: '2026-01-01T00:00:00Z', isDraft: false, reviewDecision: '',
  failingChecks: 0, ...o,
})
const issueUrl = /https:\/\/example\.test\/(?<owner>[\w./-]+)\/(?<name>[\w.-]+)\/issues\/(?<number>\d+)/
const root: RepoRef = { host: 'example.test', owner: 'o', name: 'root' }
const rootCtx: RefContext = { repo: root, issueUrl }
const submoduleCtx: RefContext = { repo: { ...root, name: 'sub' }, issueUrl }
const tied = (o: Partial<HostPullRequest>, source = rootCtx) =>
  tiedIssues(pr({ number: 4, ...o }), root, source).sort((a, b) => a.number - b.number)

describe('tiedIssues', () => {
  test('every way to tie, one entry per issue', () =>
    expect(tied({ head: 'issue/1-x', title: 'Fix #2', body: 'Refs: #3\nCloses #1\ndepends on #9' }))
      .toEqual([{ number: 1, closes: true }, { number: 2, closes: false }, { number: 3, closes: false }]))
  test('closes wins over the other ways', () =>
    expect(tied({ head: 'issue/1-x', title: '#1', body: 'Refs: #1\nCloses #1' })).toEqual([{ number: 1, closes: true }]))
  test('references to other repositories are left out', () =>
    expect(tied({ title: 'o/other#2', body: 'Closes o/other#3\nRefs: else/root#4' })).toEqual([]))
  test('owner and name of home compare without case', () =>
    expect(tied({ title: 'O/ROOT#2', body: 'Closes O/Root#3' }, { repo: { ...root, owner: 'O' }, issueUrl }))
      .toEqual([{ number: 2, closes: false }, { number: 3, closes: true }]))
  test('the host name compares without case', () =>
    expect(tied({ head: 'issue/1-x' }, { repo: { ...root, host: 'Example.Test' }, issueUrl }))
      .toEqual([{ number: 1, closes: false }]))
  test('the same owner and name on another host is not home', () =>
    expect(tied({ head: 'issue/1-x', body: 'Closes #2' }, { repo: { ...root, host: 'other.test' }, issueUrl })).toEqual([]))
  test('in a submodule, a branch and bare numbers belong to the submodule', () =>
    expect(tied({ head: 'issue/12-x', title: 'Fix #12', body: 'Refs: #12\nCloses #12' }, submoduleCtx)).toEqual([]))
  test('in a submodule, home is named in full', () =>
    expect(tied({ title: 'o/root#2', body: 'Refs: https://example.test/o/root/issues/3' }, submoduleCtx))
      .toEqual([{ number: 2, closes: false }, { number: 3, closes: false }]))
})

describe('tiesTo', () => {
  test('only the pull requests tied to the issue, saying whether each closes it', () => {
    const closing = pr({ number: 4, body: 'Closes #12' })
    const part = pr({ number: 5, head: 'issue/12-x' })
    expect(tiesTo(12, root, [closing, pr({ number: 6, body: 'Closes #13' }), part], rootCtx))
      .toEqual([{ pr: closing, closes: true }, { pr: part, closes: false }])
  })
  test('ties across repositories', () => {
    const p = pr({ number: 4, body: 'Closes o/root#12' })
    expect(tiesTo(12, root, [p], submoduleCtx)).toEqual([{ pr: p, closes: true }])
    expect(tiesTo(12, root, [pr({ number: 5, body: 'Closes #12' })], submoduleCtx)).toEqual([])
  })
})
