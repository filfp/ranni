import { RanniError } from './errors'
import { HostError, type HostIssue, type HostService, type RepoRef } from './host/types'
import { afterWrite, WAITING_LABEL } from './item'
import { NOTE_MARKER, originMarker, readMarkers, sameOrigin, WAITING_MARKER } from './markers'
import { unlinked } from './refs'
import { printable } from './render'
import { MAX_NUMBER, parseId, readIssueRepository, slug, type Deps } from './status'

/** Fields of one input line (002-import, "The contract"). */
export interface ImportItem {
  origin: string
  title: string
  body?: string
  waiting?: string
  /** An open issue to add this line to instead of creating one, such as `#123`. */
  into?: string
}

const KNOWN = new Set(['origin', 'title', 'body', 'waiting', 'into'])

/** An absolute URI with no whitespace: a scheme, a colon and at least one more character. */
const URI = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/

/** Control characters and Unicode line and paragraph separators. */
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g

/** What no address holds: control characters and halves of a surrogate pair. */
const UNFIT = /[\p{Cc}\p{Cs}]/u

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
    if (UNFIT.test(o.origin)) return out.push({ line, error: 'origin must hold no control character and no lone surrogate' })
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

/** Line breaks as `\n`, and none at the end. */
function normalized(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n')
  // By index: a pattern anchored at the end is quadratic on a long run of line breaks before other text.
  let end = lines.length
  while (end > 0 && lines[end - 1] === '\n') end--
  return lines.slice(0, end)
}

/** A fence longer than any backtick run in the text, so the text cannot close it. */
export function fenced(text: string): string {
  const body = normalized(text)
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map(m => m[0].length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${body}\n${fence}`
}

const CUT_NOTICE = "Cut at the host's size limit. The full text is at the origin."

/** The first `length` units of the text, without half of a surrogate pair at the end. */
function prefix(text: string, length: number): string {
  const cut = text.slice(0, length)
  return cut.length < text.length && /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut
}

/** `head` and the rendered text; when that is over the limit, as much of the text as fits, then the notice. */
function within(head: string, text: string, limit: number, render: (text: string) => string): string {
  // A text as long as the limit cannot fit, and is not worth rendering whole.
  if (text.length < limit) {
    const whole = head + render(text)
    if (whole.length <= limit) return whole
  }
  // Measured on the finished result: a fence grows with the backtick runs it holds.
  const cut = (length: number) => `${head}${render(prefix(text, length))}\n\n${CUT_NOTICE}`
  let low = 0
  let high = Math.min(text.length, limit)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (cut(middle).length <= limit) low = middle
    else high = middle - 1
  }
  return cut(low)
}

const withSource = (head: string, body: string | undefined, limit: number) =>
  // Measured as it is written, so that a text which fits is never cut.
  body?.trim() ? within(head, normalized(body), limit, fenced) : `${head}The source gave no text.`

/** The body of a new issue (002-import, "The issue it writes"). Pure. */
export function issueBody(item: ImportItem, limit: number): string {
  return withSource(`${originMarker(item.origin)}\n\n## Intent\n\n## Origin\n\n`, item.body, limit)
}

export const cutTitle = (title: string, limit: number) => (title.length <= limit ? title : `${prefix(title, limit - 1)}…`)

/** An `&` that opens an entity, which could spell a mention or a reference. */
const ENTITY = /&(?=#?[A-Za-z0-9]+;)/g

/**
 * In a title outside a fence, Markdown is to read none of it as structure. A `_` between letters or digits, and
 * a `&` that opens no entity, are none, and stay as they are.
 */
const escaped = (text: string) =>
  text.replace(/[\\`*[\]~>]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\$&').replace(ENTITY, '\\&').replace(/</g, '&lt;')

/** In a question, no HTML, so no marker either, and no image. */
const untagged = (text: string) =>
  text.replace(ENTITY, '\\&').replace(/<(?=[A-Za-z/!?])/g, '&lt;').replace(/!(?=\[)/g, '!\u200b')

/** The comment an `into` line adds (002-import, "Into an existing issue"). */
function intoComment(item: ImportItem, repo: RepoRef, limits: HostService['limits']): string {
  const title = unlinked(cutTitle(item.title, limits.title), repo, escaped)
  return withSource(`${NOTE_MARKER}\n${originMarker(item.origin)}\n\nAlso from: ${title}\n\n`, item.body, limits.body)
}

/** The comment that asks a line's question, as `ranni wait` writes it, with the stranger's text made inert. */
function questionComment(question: string, repo: RepoRef, limit: number): string {
  // No fence, which would hide the notice of a cut.
  const inert = (text: string) => unlinked(text.replace(/^(?=```|~~~)/, '\\'), repo, untagged)
  // Cut first and made inert after, so that a cut splits nothing added here; the finished comment is measured.
  return within(`${WAITING_MARKER}\n`, question, limit, inert)
}

export interface ImportOptions {
  dryRun: boolean
}

/** An issue as a result names it. */
interface Named {
  id: string
  url: string
}

/** `id` and `url` are absent only on a dry run, for an issue it would create. */
export type ImportResult = { line: number } & (
  | ({ outcome: 'created' | 'attached' | 'skipped'; origin: string } & Partial<Named>)
  | { outcome: 'invalid'; reason: string }
  | { outcome: 'failed'; origin: string; reason: string }
)

export interface ImportModel {
  formatVersion: 2
  dryRun: boolean
  results: ImportResult[]
  /** Input fields the contract does not name, each listed once. */
  ignoredFields: string[]
}

/** Errors after which no later line can do better. */
const STOPS = new Set<HostError['kind']>(['rate-limit', 'auth', 'network'])

/** A line that breaks the contract. After a write it is reported as `failed`, like any other error. */
class Invalid extends RanniError {}

const named = (issue: HostIssue): Named => ({ id: `#${issue.number}`, url: issue.url })

function checkLength(host: HostService, ...texts: string[]): void {
  // Text is cut to fit, so only an origin can still be too long.
  if (texts.some(t => t.length > host.limits.body)) throw new Invalid('origin is too long for the host')
}

/** What the lines of one run share. */
interface Run {
  host: HostService
  dryRun: boolean
  /** The bodies a dry run would have written. */
  planned: Map<number, string>
  /** Makes the waiting label, once. */
  ensureWaiting: () => Promise<void>
}

/** Creates the line's issue; undefined on a dry run. */
async function create({ host, dryRun, ensureWaiting }: Run, item: ImportItem): Promise<Named | undefined> {
  const body = issueBody(item, host.limits.body)
  const question = item.waiting === undefined ? undefined : questionComment(item.waiting, host.repo, host.limits.body)
  checkLength(host, body)
  if (dryRun) return undefined
  // The issue arrives already labelled, so that it never looks ready to work on.
  if (question !== undefined) await ensureWaiting()
  const issue = await host.createIssue({
    title: cutTitle(item.title, host.limits.title),
    body,
    ...(question !== undefined ? { labels: [WAITING_LABEL.name] } : {}),
  })
  if (question !== undefined) {
    await afterWrite(`#${issue.number} was created and is waiting, but its question was not posted.`, host.addComment(issue.number, question))
  }
  return named(issue)
}

async function findTarget(host: HostService, into: string): Promise<HostIssue> {
  let number: number
  try {
    number = parseId(into)
  } catch (e) {
    throw new Invalid(`into: ${(e as RanniError).message}`)
  }
  // Read now, not from the list of the start: an earlier line or a person may have changed the body.
  const issue = number <= MAX_NUMBER ? (await host.getIssues([number])).get(number) : undefined
  if (!issue) throw new Invalid(`into: #${number} is not an issue of ${slug(host.repo)}`)
  if (issue.state === 'closed') throw new Invalid(`into: #${number} is closed`)
  if (!issue.trusted) throw new Invalid(`into: #${number} was opened from outside; import the line as its own item`)
  return issue
}

/** The body with the marker on top; `current` itself when it already counts. */
function withMarker(host: HostService, number: number, current: string, origin: string): string {
  if (readMarkers(current).origins.some(o => sameOrigin(o, origin))) return current
  const marker = originMarker(origin)
  const body = current ? `${marker}\n${current}` : marker
  if (body.length > host.limits.body) throw new Invalid(`into: #${number} has no room for another origin`)
  return body
}

/** Read and written in one go: the body may have changed since the checks, and an edit is not to be lost. */
async function addMarker(host: HostService, number: number, origin: string): Promise<void> {
  const issue = await findTarget(host, String(number))
  const body = withMarker(host, number, issue.body, origin)
  if (body !== issue.body) await host.updateBody(number, body)
}

/** Adds the line to the issue it names. */
async function attach({ host, dryRun, planned }: Run, item: ImportItem): Promise<Named> {
  // Everything is checked before the first write.
  const issue = await findTarget(host, item.into!)
  const { number } = issue
  const body = withMarker(host, number, planned.get(number) ?? issue.body, item.origin)
  const comment = intoComment(item, host.repo, host.limits)
  checkLength(host, comment)
  // A trusted comment opening with this origin is from a run that stopped before the body got its marker.
  const added = (await host.listComments(number)).some(
    c => c.trusted && readMarkers(c.body).origins.some(origin => sameOrigin(origin, item.origin)),
  )
  if (dryRun) planned.set(number, body)
  else if (added) await addMarker(host, number, item.origin)
  else {
    await host.addComment(number, comment)
    await afterWrite(`The comment was added to #${number}, but its origin was not added to the body.`, addMarker(host, number, item.origin))
  }
  return named(issue)
}

/** What a line of this run or an open issue already did with an origin. */
type Claim = { issue?: Named } | { failedLine: number }

export async function runImport(deps: Deps, options: ImportOptions, input: string): Promise<ImportModel> {
  const lines = parseLines(input)
  const host = await deps.connect(deps.cwd)
  await readIssueRepository(host)

  // Keyed by the marker, the form origins are compared in. The oldest issue wins.
  const claims = new Map<string, Claim>()
  for (const issue of (await host.listOpenIssues()).sort((a, b) => a.number - b.number)) {
    if (!issue.trusted) continue
    for (const origin of readMarkers(issue.body).origins) {
      const key = originMarker(origin)
      if (!claims.has(key)) claims.set(key, { issue: named(issue) })
    }
  }

  const results: ImportResult[] = []
  const ignored = new Set<string>()
  let labelled = false
  const run: Run = {
    host,
    dryRun: options.dryRun,
    planned: new Map(),
    ensureWaiting: async () => {
      if (!labelled) await host.ensureLabel(WAITING_LABEL)
      labelled = true
    },
  }
  let stoppedAt: number | undefined

  for (const parsed of lines) {
    const { line } = parsed
    if ('error' in parsed) {
      results.push({ line, outcome: 'invalid', reason: parsed.error })
      continue
    }
    parsed.ignored.forEach(f => ignored.add(f))
    const { item } = parsed
    const { origin } = item
    const failed = (reason: string) => results.push({ line, outcome: 'failed', origin, reason })
    if (stoppedAt !== undefined) {
      failed(`not tried: the run stopped at line ${stoppedAt}`)
      continue
    }
    const key = originMarker(origin)
    const claim = claims.get(key)
    if (claim) {
      if ('failedLine' in claim) failed(`not tried: line ${claim.failedLine}, with the same origin, failed`)
      else results.push({ line, outcome: 'skipped', ...claim.issue, origin })
      continue
    }
    try {
      const issue = item.into ? await attach(run, item) : await create(run, item)
      claims.set(key, { issue })
      results.push({ line, outcome: item.into ? 'attached' : 'created', ...issue, origin })
    } catch (e) {
      if (e instanceof Invalid) results.push({ line, outcome: 'invalid', reason: e.message })
      else if (e instanceof RanniError) {
        claims.set(key, { failedLine: line })
        failed(e.message)
        if (e instanceof HostError && STOPS.has(e.kind)) stoppedAt = line
      } else throw e
    }
  }

  return { formatVersion: 2, dryRun: options.dryRun, results, ignoredFields: [...ignored].sort() }
}

/** The human report. Origins and field names are written by others. */
export function renderImport(m: ImportModel): string {
  const lines = m.results.map(r => {
    if (r.outcome === 'invalid') return `invalid  line ${r.line}: ${r.reason}`
    if (r.outcome === 'failed') return `failed  line ${r.line}  ${r.origin}: ${r.reason}`
    if (r.outcome === 'skipped') return `skipped  ${r.origin}  ${r.id ? `already ${r.id}` : 'same origin as an earlier line'}`
    if (r.outcome === 'attached') return `${m.dryRun ? 'would attach' : 'attached'}  ${r.origin}  to ${r.id}`
    return m.dryRun ? `would create  ${r.origin}` : `created  ${r.id}  ${r.url}  ${r.origin}`
  })
  const count = (o: ImportResult['outcome']) => m.results.filter(r => r.outcome === o).length
  const counts = [
    `${count('created')} ${m.dryRun ? 'to create' : 'created'}`,
    ...(count('attached') ? [`${count('attached')} ${m.dryRun ? 'to attach' : 'attached'}`] : []),
    `${count('skipped')} skipped`,
    `${count('invalid')} invalid`,
    ...(count('failed') ? [`${count('failed')} failed`] : []),
  ]
  lines.push(`${counts.join(', ')}.`)
  if (m.ignoredFields.length) lines.push(`Ignored fields the contract does not name: ${m.ignoredFields.join(', ')}.`)
  if (m.dryRun) lines.push('Dry run: nothing was written.')
  return lines.map(printable).join('\n') + '\n'
}
