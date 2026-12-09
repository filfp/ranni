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

/**
 * Whether relic.yaml at the root declares the record kind. Undefined when the file cannot
 * be read or parsed: the caller then says nothing rather than guess.
 */
export function declaresRecordKind(root: string, kind: string): boolean | undefined {
  try {
    const doc = parse(readFileSync(join(root, 'relic.yaml'), 'utf8')) as { topology?: { records?: unknown } } | null
    const records = doc?.topology?.records
    return !!records && typeof records === 'object' && Object.hasOwn(records, kind)
  } catch {
    return undefined
  }
}

/**
 * The folder relic.yaml declares for a record kind, relative to the project root, or undefined
 * when it declares none. Throws on a path that would leave the project.
 */
export function recordKindRoot(root: string, kind: string): string | undefined {
  let doc: { topology?: { records?: Record<string, unknown> } } | null
  try {
    doc = parse(readFileSync(join(root, 'relic.yaml'), 'utf8'))
  } catch {
    return undefined
  }
  const v = doc?.topology?.records?.[kind]
  if (typeof v !== 'string' || !v.trim()) return undefined
  const rel = v.trim().replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new RanniError(`relic.yaml declares "${kind}" at "${v}", outside the project.`)
  }
  return rel
}
