import { lstatSync, readFileSync } from 'node:fs'
import { RanniError } from './errors'
import { dirname, join } from 'node:path'
import { parse } from 'yaml'

/** Nearest ancestor (or self) directory holding a regular, non-symlinked relic.yaml. */
export function findProjectRoot(from: string): string | undefined {
  let dir = from
  for (;;) {
    try {
      if (lstatSync(join(dir, 'relic.yaml')).isFile()) return dir
    } catch {
      // not here, keep walking
    }
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
}

type Topology = { records?: unknown; journal?: unknown }

const asMap = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

/**
 * The folder entry for a record kind, from `topology.records` or `topology.journal`, whichever
 * declares it (a kind is in one or the other). Either map may be missing or null.
 */
export function declaredKindEntry(topology: Topology | null | undefined, kind: string): { declared: boolean; value: unknown } {
  for (const zone of [topology?.records, topology?.journal]) {
    const map = asMap(zone)
    if (map && Object.hasOwn(map, kind)) return { declared: true, value: map[kind] }
  }
  return { declared: false, value: undefined }
}

/**
 * Whether relic.yaml at the root declares the record kind under `topology.records` or
 * `topology.journal`. Undefined when the file cannot be read or parsed: the caller then says
 * nothing rather than guess.
 */
export function declaresRecordKind(root: string, kind: string): boolean | undefined {
  try {
    const doc = parse(readFileSync(join(root, 'relic.yaml'), 'utf8')) as { topology?: Topology } | null
    return declaredKindEntry(doc?.topology, kind).declared
  } catch {
    return undefined
  }
}

/**
 * The folder relic.yaml declares for a record kind (in `topology.records` or `topology.journal`),
 * relative to the project root, or undefined when it declares none. Throws on a path that would
 * leave the project.
 */
export function recordKindRoot(root: string, kind: string): string | undefined {
  let doc: { topology?: Topology } | null
  try {
    doc = parse(readFileSync(join(root, 'relic.yaml'), 'utf8'))
  } catch {
    return undefined
  }
  const v = declaredKindEntry(doc?.topology, kind).value
  if (typeof v !== 'string' || !v.trim()) return undefined
  const rel = v.trim().replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new RanniError(`relic.yaml declares "${kind}" at "${v}", outside the project.`)
  }
  return rel
}
