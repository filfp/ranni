import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { declaresRecordKind, recordKindRoot } from '../src/project'

const dirs: string[] = []
afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))
const withYaml = (yaml: string) => {
  const d = mkdtempSync(join(tmpdir(), 'ranni-project-'))
  dirs.push(d)
  writeFileSync(join(d, 'relic.yaml'), yaml)
  return d
}

describe('record kinds under records or journal', () => {
  test('a kind under journal is declared and its root comes from journal', () => {
    const d = withYaml('topology:\n  specs: s\n  shared: sh\n  records:\n    adr: docs/adr\n  journal:\n    ticket: ./.relic/journal/ticket/\n')
    expect(declaresRecordKind(d, 'ticket')).toBe(true)
    expect(recordKindRoot(d, 'ticket')).toBe('.relic/journal/ticket')
    expect(declaresRecordKind(d, 'adr')).toBe(true)
    expect(recordKindRoot(d, 'adr')).toBe('docs/adr')
    expect(declaresRecordKind(d, 'nope')).toBe(false)
    expect(recordKindRoot(d, 'nope')).toBeUndefined()
  })
  test('a relic.yaml with only journal works', () => {
    const d = withYaml('topology:\n  specs: s\n  shared: sh\n  journal:\n    ticket: j/ticket\n')
    expect(declaresRecordKind(d, 'ticket')).toBe(true)
    expect(recordKindRoot(d, 'ticket')).toBe('j/ticket')
  })
  test('neither map, or null maps, declares nothing without failing', () => {
    for (const y of ['topology:\n  specs: s\n  shared: sh\n', 'topology:\n  specs: s\n  records:\n  journal:\n']) {
      const d = withYaml(y)
      expect(declaresRecordKind(d, 'ticket')).toBe(false)
      expect(recordKindRoot(d, 'ticket')).toBeUndefined()
    }
  })
  test('a journal root that leaves the project is refused', () => {
    const d = withYaml('topology:\n  journal:\n    ticket: ../out\n')
    expect(() => recordKindRoot(d, 'ticket')).toThrow(/outside the project/)
  })
})
