import { describe, expect, test } from 'bun:test'
import { countFailingChecks, deriveLabel, mentions, newest, type LabelEvidence } from '../src/derive'

const ev = (o: Partial<LabelEvidence> = {}): LabelEvidence => ({ waiting: false, pullRequests: [], branches: 0, commits: 0, ...o })
const open = { state: 'OPEN', landing: 'unmerged' } as const
const closed = { state: 'CLOSED', landing: 'unmerged' } as const
const landed = { state: 'MERGED', landing: 'landed' } as const
const merged = { state: 'MERGED', landing: 'merged' } as const
const doubt = { state: 'MERGED', landing: 'doubt' } as const

describe('deriveLabel', () => {
  test('not started without traces, closed pull requests included', () => {
    expect(deriveLabel(ev())).toBe('not-started')
    expect(deriveLabel(ev({ pullRequests: [closed] }))).toBe('not-started')
  })
  test('in flight with a branch or a commit', () => {
    expect(deriveLabel(ev({ branches: 1 }))).toBe('in-flight')
    expect(deriveLabel(ev({ commits: 1 }))).toBe('in-flight')
  })
  test('landing while merged work is not on the default branch, or in doubt', () => {
    expect(deriveLabel(ev({ pullRequests: [merged], branches: 1 }))).toBe('landing')
    expect(deriveLabel(ev({ pullRequests: [doubt] }))).toBe('landing')
  })
  test('ready to close needs a landed pull request and none still on the way', () => {
    expect(deriveLabel(ev({ pullRequests: [landed, closed] }))).toBe('ready-to-close')
    expect(deriveLabel(ev({ pullRequests: [landed, merged] }))).toBe('landing')
    expect(deriveLabel(ev({ pullRequests: [landed, doubt] }))).toBe('landing')
  })
  test('an open pull request outranks a landed one', () => {
    expect(deriveLabel(ev({ pullRequests: [landed, open] }))).toBe('in-review')
  })
  test('waiting beats everything', () => {
    expect(deriveLabel(ev({ waiting: true, pullRequests: [open, landed] }))).toBe('waiting')
  })
})

describe('newest', () => {
  test('takes the latest date and skips what is not one', () => {
    expect(newest(['2026-01-01T00:00:00Z', undefined, 'x', '2026-03-01T00:00:00+00:00', '2026-02-01T00:00:00Z'])).toBe('2026-03-01T00:00:00+00:00')
    expect(newest([])).toBeUndefined()
  })
})

// Task 10 removes `mentions` with src/worktree.ts, its last user.
describe('mentions', () => {
  test('is case-insensitive and bounded', () => {
    expect(mentions('work/work-042-push', 'WORK-042')).toBe(true)
    expect(mentions('WORK-0421', 'WORK-042')).toBe(false)
    expect(mentions('xWORK-042', 'WORK-042')).toBe(false)
    expect(mentions('', 'WORK-042')).toBe(false)
  })
})

describe('countFailingChecks', () => {
  test('counts failing check runs and status contexts', () => {
    expect(
      countFailingChecks([
        { conclusion: 'SUCCESS' },
        { conclusion: 'FAILURE' },
        { state: 'ERROR' },
        { conclusion: 'TIMED_OUT' },
        { status: 'IN_PROGRESS', conclusion: '' },
      ]),
    ).toBe(3)
    expect(countFailingChecks(undefined)).toBe(0)
  })
})
