import { describe, expect, test } from 'bun:test'
import { RanniError } from '../src/errors'
import { parseRanniKind, parseSearch, searchWork } from '../src/relic'
import { fail, fakeRunner, ok, searchJson, withProjects } from './fakes'

describe('parseSearch', () => {
  test('reads items, titles and outgoing links', () => {
    const { items, federated } = parseSearch(
      searchJson([{ id: 'WORK-001', path: 'a.md', label: 'A', links: ['b.md'] }, { id: 'WORK-002', path: 'b.md' }]),
    )
    expect(federated).toBe(false)
    expect(items.map(i => i.id)).toEqual(['WORK-001', 'WORK-002'])
    expect(items[0].title).toBe('A')
    expect(items[0].links[0].targetPath).toBe('b.md')
  })
  test('requires formatVersion 1', () => {
    expect(() => parseSearch('{"results":[]}')).toThrow(RanniError)
    expect(() => parseSearch('{"formatVersion":2,"results":[]}')).toThrow(/formatVersion 2/)
    expect(() => parseSearch('not json')).toThrow(/structured search/)
  })
  test('flags federated results', () => {
    const { federated } = parseSearch(searchJson([{ id: 'W-1', path: 'a.md', project: ['root', 'api'] }]))
    expect(federated).toBe(true)
  })
  test('uses metadata when the search result carries it', () => {
    const { items } = parseSearch(searchJson([{ id: 'W-1', path: 'a.md', metadata: { waiting: 'Which?' } }]))
    expect(items[0].waiting).toBe('Which?')
  })
  test('reads created only when it holds a date', () => {
    const { items } = parseSearch(
      searchJson([
        { id: 'W-1', path: 'a.md', metadata: { created: '2026-12-08T14:32:05Z' } },
        { id: 'W-2', path: 'b.md', metadata: { created: 'yesterday' } },
        { id: 'W-3', path: 'c.md', metadata: { created: 42 } },
        { id: 'W-4', path: 'd.md' },
      ]),
    )
    expect(items.map(i => i.created)).toEqual(['2026-12-08T14:32:05Z', undefined, undefined, undefined])
  })
})

describe('projects', () => {
  test('reads the project roots of a federated search', () => {
    const projects = [{ address: ['root'], root: '.' }, { address: ['root', 'api'], root: 'packages/api' }]
    expect(parseSearch(withProjects(searchJson([]), projects)).projects).toEqual(projects)
  })
  test('is undefined when the field is absent (Relic before 2.4.0)', () => {
    expect(parseSearch(searchJson([])).projects).toBeUndefined()
  })
  test('rejects absolute and escaping roots', () => {
    for (const root of ['/etc', '../x', 'a/../b']) {
      expect(() => parseSearch(withProjects(searchJson([]), [{ address: ['r'], root }]))).toThrow(/unsafe project root/)
    }
  })
})

describe('searchWork', () => {
  test('asks relic for the kind as JSON', async () => {
    const run = fakeRunner({ 'relic search': ok(searchJson([])) })
    await searchWork(run, '/p', 'work')
    expect(run.calls[0].args).toEqual(['search', '--kind', 'work', '--json'])
  })
  test('missing relic gives a clear error', async () => {
    await expect(searchWork(fakeRunner({}), '/p', 'work')).rejects.toThrow(/relic was not found.*structured search/)
  })
  test('older relic without --kind names the minimum', async () => {
    const run = fakeRunner({ 'relic search': fail("error: unknown option '--kind'", 1) })
    await expect(searchWork(run, '/p', 'work')).rejects.toThrow(/no structured search/)
  })
  test('output without formatVersion is rejected', async () => {
    const run = fakeRunner({ 'relic search': ok('{"query":"","results":[]}') })
    await expect(searchWork(run, '/p', 'work')).rejects.toThrow(/formatVersion/)
  })
})

describe('waiting from search metadata', () => {
  test('a bare key still escalates', () => {
    const { items } = parseSearch(searchJson([{ id: 'W-1', path: 'a.md', metadata: { id: 'W-1', waiting: null } }]))
    expect(items[0].waiting).toBe('')
  })
  test('results without metadata need a newer relic', () => {
    const json = JSON.stringify({ formatVersion: 1, results: [{ type: 'document', id: 'W-1', path: 'a.md' }] })
    expect(() => parseSearch(json)).toThrow(/no metadata/)
  })
})

// Moved from the status tests: import and init still read the kind ranni.md names.
describe('parseRanniKind', () => {
  const shared = (docs: { path: string; kind?: string; project?: string[] }[]) =>
    JSON.stringify({
      formatVersion: 1,
      results: docs.map(d => ({ type: 'document', path: d.path, id: 'SHARED-ranni', memberships: ['shared'], ...(d.project ? { project: d.project } : {}), metadata: d.kind ? { 'ranni-kind': d.kind } : {} })),
    })

  test('parses it, ignores federation members, and refuses two different kinds', () => {
    expect(parseRanniKind(shared([]))).toBeUndefined()
    expect(parseRanniKind(shared([{ path: '.relic/shared/ranni.md', kind: 'ticket' }]))).toBe('ticket')
    expect(parseRanniKind(shared([{ path: 'a', kind: 'ticket' }, { path: 'b', kind: 'task', project: ['root', 'api'] }]))).toBe('ticket')
    expect(() => parseRanniKind(shared([{ path: 'a', kind: 'ticket' }, { path: 'b', kind: 'task' }]))).toThrow(/different work kinds/)
  })
})
