import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { RanniError } from './errors'
import { LEGACY_KIND, idPrefix, validateKind } from './kind'
import { findProjectRoot, recordKindRoot } from './project'
import { findRanniKind, originList, searchWork } from './relic'
import type { Runner } from './runner'
import type { WorkItem } from './types'
import { listWorktrees, overlayWorktrees, readWorktrees } from './worktree'

/** Fields of one input line (002-import, "The contract"). */
export interface ImportItem {
  origin: string
  title: string
  body?: string
  waiting?: string
  /** The identity of a current work item to add this line to (003-import-into). */
  into?: string
}

const KNOWN = new Set(['origin', 'title', 'body', 'waiting', 'into'])

/** An absolute URI with no whitespace: a scheme, a colon and at least one more character. */
const URI = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/

/** Control characters and Unicode line and paragraph separators. */
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g

export const oneLine = (s: string) => s.replace(BREAKS, ' ').replace(/\s+/g, ' ').trim()

export type ParsedLine =
  | { line: number; item: ImportItem; ignored: string[] }
  | { line: number; error: string }

/** Parses JSON Lines into items or per-line errors. Blank lines are skipped. Pure. */
export function parseLines(input: string): ParsedLine[] {
  const out: ParsedLine[] = []
  input.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1
    if (!raw.trim()) return
    let v: unknown
    try {
      v = JSON.parse(raw)
    } catch {
      return out.push({ line, error: 'not valid JSON' })
    }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return out.push({ line, error: 'not a JSON object' })
    const o = v as Record<string, unknown>
    if (typeof o.origin !== 'string' || !URI.test(o.origin)) {
      return out.push({ line, error: 'origin must be an absolute URI with no whitespace' })
    }
    if (typeof o.title !== 'string' || !oneLine(o.title)) return out.push({ line, error: 'title must be non-empty text' })
    if (o.body !== undefined && typeof o.body !== 'string') return out.push({ line, error: 'body must be text' })
    if (o.waiting !== undefined && (typeof o.waiting !== 'string' || !oneLine(o.waiting))) {
      return out.push({ line, error: 'waiting must be a non-empty question' })
    }
    if (o.into !== undefined && (typeof o.into !== 'string' || !/^\S+$/.test(o.into.trim()))) {
      return out.push({ line, error: 'into must be a work item identity' })
    }
    const into = typeof o.into === 'string' ? o.into.trim() : undefined
    const ignored = Object.keys(o).filter(k => !KNOWN.has(k))
    // The existing item's waiting belongs to its developer and agent; an added line never sets it.
    if (into && o.waiting !== undefined) ignored.push('waiting')
    out.push({
      line,
      item: {
        origin: o.origin,
        title: oneLine(o.title),
        ...(o.body !== undefined ? { body: o.body as string } : {}),
        ...(o.waiting !== undefined && !into ? { waiting: oneLine(o.waiting as string) } : {}),
        ...(into ? { into } : {}),
      },
      ignored,
    })
  })
  return out
}

/** Crockford's base32 alphabet, lowercase: no i, l, o or u. */
export const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'
const SUFFIX = 5

/** A random identity suffix (001, "Identities and creation time"). */
export function drawSuffix(random: () => number = Math.random): string {
  let s = ''
  for (let i = 0; i < SUFFIX; i++) s += ALPHABET[Math.floor(random() * ALPHABET.length) % ALPHABET.length]
  return s
}

const cryptoRandom = () => {
  const b = new Uint32Array(1)
  crypto.getRandomValues(b)
  return b[0]! / 2 ** 32
}

/** ISO 8601 in UTC, to the second. */
export const isoSecond = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z')

/** A file-name slug of the title; empty when nothing readable is left. */
export function slugOf(title: string): string {
  const s = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (s.length <= 50) return s
  const cut = s.slice(0, 50)
  const at = cut.lastIndexOf('-')
  return (at > 20 ? cut.slice(0, at) : cut).replace(/-+$/, '')
}

/**
 * Backslash-escapes only what Markdown would read as structure inside a heading: emphasis, code, links,
 * HTML, strikethrough, and a `#` that would open or close the heading. Hyphens, parentheses and the like
 * stay as written, so the title Relic reports reads as the source wrote it.
 */
export const escapeHeading = (s: string) =>
  s
    .replace(/[\\`*_[\]<>~]/g, c => `\\${c}`)
    .replace(/^#/, '\\#')
    .replace(/(\s)(#+)$/, (_, sp: string, run: string) => sp + run.replace(/#/g, '\\#'))

/** A fence longer than any backtick run in the text, so the text cannot close it. */
export function fenced(text: string): string {
  const body = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map(m => m[0].length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${body}\n${fence}`
}

const sourceText = (item: ImportItem) => (item.body !== undefined && item.body.trim() ? fenced(item.body) : 'The source gave no text.')

/**
 * An existing work item's text with one more source added (003-import-into, "What it writes"): the origin
 * joins the frontmatter's list, and a section is appended after the last byte. Nothing else changes.
 * Throws when the frontmatter does not parse. Pure.
 */
export function attachText(text: string, created: string, item: ImportItem): string {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  if (!m) throw new RanniError('it has no frontmatter')
  let front: unknown
  try {
    front = parse(m[1]!)
  } catch {
    throw new RanniError('its frontmatter does not parse')
  }
  if (front === null || typeof front !== 'object' || Array.isArray(front)) throw new RanniError('its frontmatter is not a mapping')
  const meta = front as Record<string, unknown>
  meta.origin = [...originList(meta.origin), item.origin]
  const rest = text.slice(m[0].length)
  const gap = rest.endsWith('\n\n') ? '' : rest.endsWith('\n') ? '\n' : '\n\n'
  return `---
${stringify(meta, { lineWidth: 0 })}---
${rest}${gap}## Also from: ${escapeHeading(item.title)}

Added ${created}.

${sourceText(item)}
`
}

/** The text of a new work item (002-import, "The work item it writes"). Pure. */
export function workItemText(id: string, created: string, item: ImportItem): string {
  const front: Record<string, string> = { id, created, origin: item.origin }
  if (item.waiting) front.waiting = item.waiting
  const origin = sourceText(item)
  return `---
${stringify(front, { lineWidth: 0 })}---

# ${escapeHeading(item.title)}

## Intent

## Origin

${origin}

## Current frontier

Not started.
`
}

export interface ImportDeps {
  run: Runner
  now: Date
  cwd: string
  /** Defaults to crypto's random source. Tests may set it. */
  random?: () => number
  /** Defaults to the nearest relic.yaml ancestor of cwd. Tests may set it. */
  projectRoot?: string
}

export interface ImportOptions {
  kind?: string
  dryRun: boolean
}

export type ImportResult =
  | { line: number; outcome: 'created'; id: string; path: string; origin: string }
  | { line: number; outcome: 'skipped'; id: string; origin: string }
  | { line: number; outcome: 'attached'; id: string; path: string; origin: string }
  | { line: number; outcome: 'invalid'; reason: string }

export interface ImportModel {
  formatVersion: 1
  kind: string
  dryRun: boolean
  results: ImportResult[]
  /** Input fields the contract does not name, each listed once. */
  ignoredFields: string[]
  /** Identities carried by more than one current work item of the same project. */
  duplicateIds: string[]
  notes: string[]
}

const MAX_DRAWS = 100

export async function runImport(deps: ImportDeps, options: ImportOptions, input: string): Promise<ImportModel> {
  const { run, cwd } = deps
  const root = deps.projectRoot ?? findProjectRoot(cwd)
  if (!root) throw new RanniError('No relic.yaml found above this directory. Run `relic init`, then `ranni init`.')
  const kind = validateKind(options.kind ?? (await findRanniKind(run, root)) ?? LEGACY_KIND)
  const dir = recordKindRoot(root, kind)
  if (!dir) {
    throw new RanniError(`relic.yaml declares no "${kind}" record kind. Run \`ranni init [--kind <kind>]\` first.`)
  }

  const notes: string[] = []
  const [{ items: checkout }, wtReads] = await Promise.all([
    searchWork(run, root, kind),
    listWorktrees(run, root).then(w => readWorktrees(run, root, kind, w, notes)),
  ])
  const current = overlayWorktrees(checkout, wtReads, notes)

  const byOrigin = new Map<string, string>()
  for (const it of current) for (const o of it.origins) if (!byOrigin.has(o)) byOrigin.set(o, it.id)
  const taken = new Set(current.map(it => it.id.toUpperCase()))

  const random = deps.random ?? cryptoRandom
  const created = isoSecond(deps.now)
  const prefix = idPrefix(kind)
  const results: ImportResult[] = []
  const ignored = new Set<string>()

  for (const p of parseLines(input)) {
    if ('error' in p) {
      results.push({ line: p.line, outcome: 'invalid', reason: p.error })
      continue
    }
    p.ignored.forEach(f => ignored.add(f))
    const { item } = p
    const existing = byOrigin.get(item.origin)
    if (existing) {
      results.push({ line: p.line, outcome: 'skipped', id: existing, origin: item.origin })
      continue
    }
    if (item.into) {
      const target = current.find(it => it.id.toUpperCase() === item.into!.toUpperCase())
      if (!target) {
        results.push({ line: p.line, outcome: 'invalid', reason: `into: no current work item ${item.into}` })
        continue
      }
      if (target.source) {
        results.push({ line: p.line, outcome: 'invalid', reason: `into: ${target.id} is read from the worktree of ${target.source.branch}; import there` })
        continue
      }
      // A federated member's path is relative to that member: import from its own folder.
      if (target.project && target.project.length > 1) {
        results.push({ line: p.line, outcome: 'invalid', reason: `into: ${target.id} belongs to ${target.project.join('/')}; import from that project's folder` })
        continue
      }
      const file = join(root, target.path)
      let next: string
      try {
        next = attachText(readFileSync(file, 'utf8'), created, item)
      } catch (e) {
        results.push({ line: p.line, outcome: 'invalid', reason: `into: ${target.id} was not changed: ${e instanceof Error ? e.message : String(e)}` })
        continue
      }
      if (!options.dryRun) {
        const tmp = `${file}.ranni-${process.pid}.tmp`
        writeFileSync(tmp, next)
        renameSync(tmp, file)
      }
      byOrigin.set(item.origin, target.id)
      results.push({ line: p.line, outcome: 'attached', id: target.id, path: target.path, origin: item.origin })
      continue
    }

    let id = ''
    for (let i = 0; i < MAX_DRAWS && !id; i++) {
      const c = `${prefix}-${drawSuffix(random)}`
      if (!taken.has(c.toUpperCase())) id = c
    }
    if (!id) throw new RanniError(`Could not draw a free identity after ${MAX_DRAWS} tries.`)
    taken.add(id.toUpperCase())
    byOrigin.set(item.origin, id)

    const slug = slugOf(item.title)
    const path = `${dir}/${slug ? `${id}-${slug}` : id}.md`
    if (!options.dryRun) {
      mkdirSync(join(root, dir), { recursive: true })
      // 'wx' never overwrites: an existing file is a collision the draw missed, not ours to replace.
      try {
        writeFileSync(join(root, path), workItemText(id, created, item), { flag: 'wx' })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new RanniError(`${path} already exists; nothing was overwritten. Run import again.`)
        throw e
      }
    }
    results.push({ line: p.line, outcome: 'created', id, path, origin: item.origin })
  }

  return {
    formatVersion: 1,
    kind,
    dryRun: options.dryRun,
    results,
    ignoredFields: [...ignored].sort(),
    duplicateIds: duplicateIds(current),
    notes,
  }
}

/** Identities carried by more than one current work item of the same project. Pure. */
export function duplicateIds(items: WorkItem[]): string[] {
  const seen = new Map<string, number>()
  for (const it of items) {
    const k = [...(it.project ?? []), it.id.toUpperCase()].join('/')
    seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  return [...seen].filter(([, n]) => n > 1).map(([k]) => k).sort()
}

/** The human report. */
export function renderImport(m: ImportModel): string {
  const lines: string[] = []
  const verb = m.dryRun ? 'would create' : 'created'
  for (const r of m.results) {
    if (r.outcome === 'created') lines.push(`${verb}  ${r.id}  ${r.path}`)
    else if (r.outcome === 'skipped') lines.push(`skipped  ${r.origin}  already ${r.id}`)
    else if (r.outcome === 'attached') lines.push(`${m.dryRun ? 'would attach' : 'attached'}  ${r.origin}  to ${r.id}`)
    else lines.push(`invalid  line ${r.line}: ${r.reason}`)
  }
  const count = (o: ImportResult['outcome']) => m.results.filter(r => r.outcome === o).length
  lines.push(
    `${count('created')} ${m.dryRun ? 'to create' : 'created'}, ${count('attached') ? `${count('attached')} ${m.dryRun ? 'to attach' : 'attached'}, ` : ''}${count('skipped')} skipped, ${count('invalid')} invalid.`,
  )
  if (m.ignoredFields.length) lines.push(`Ignored fields the contract does not name: ${m.ignoredFields.join(', ')}.`)
  if (m.duplicateIds.length) lines.push(`Identities on more than one work item: ${m.duplicateIds.join(', ')}.`)
  for (const n of m.notes) lines.push(n)
  return lines.join('\n') + '\n'
}
