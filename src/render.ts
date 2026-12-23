import type { Item } from './item'
import type { ItemStatus, StatusModel, UntrackedPullRequest } from './status'
import { LABEL_ORDER, LABEL_TEXT } from './types'

export function formatAge(seconds: number): string {
  const m = Math.floor(seconds / 60)
  if (m < 1) return 'now'
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 14) return `${d}d`
  const w = Math.floor(d / 7)
  if (d < 90) return `${w}w`
  const mo = Math.floor(d / 30)
  if (d < 365) return `${mo}mo`
  return `${Math.floor(d / 365)}y`
}

const plural = (n: number, w: string, many = `${w}s`) => `${n} ${n === 1 ? w : many}`

/** Control characters past C0, the invisible space, and the characters that reorder text. */
const UNSAFE = '\\x7f-\\x9f\\u061c\\u200b\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069'
const DROPPED = new RegExp(`[\\x00-\\x1f${UNSAFE}]`, 'g')
const ESCAPED = new RegExp(`[${UNSAFE}]`, 'g')

/**
 * The model as JSON. `JSON.stringify` escapes C0 only; the rest is escaped here, which leaves the parsed data
 * as it was.
 */
export function renderJson(model: object): string {
  const text = JSON.stringify(model, null, 2).replace(ESCAPED, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return `${text}\n`
}

/**
 * Titles, names and questions are written by others and reach the terminal. Line breaks and tabs become a
 * space; other control characters, the invisible space, and the characters that reorder text are dropped.
 */
export const printable = (line: string) => line.replace(/[\t\r\n]+/g, ' ').replace(DROPPED, '')
const printed = (lines: string[]) => lines.map(printable).join('\n') + '\n'

const prName = (p: ItemStatus['pullRequests'][number]) => `PR ${p.repo ?? ''}#${p.number}`

/** Stack, review decision, threads and checks of an open pull request. */
function reviewState(p: UntrackedPullRequest | ItemStatus['pullRequests'][number], rootDefault: string): string {
  const bits: string[] = []
  if (p.stack) {
    const onto = p.stack.base && p.stack.base !== (p.defaultBranch ?? rootDefault) ? ` onto ${p.stack.base}` : ''
    bits.push(`stack #${p.stack.number} ${p.stack.position} of ${p.stack.size}${onto}`)
  }
  if (p.reviewDecision === 'CHANGES_REQUESTED') bits.push('changes requested')
  else if (p.reviewDecision === 'APPROVED') bits.push('approved')
  if (p.unresolvedThreads) bits.push(plural(p.unresolvedThreads, 'unresolved thread'))
  if (p.failingChecks) bits.push(plural(p.failingChecks, 'failing check'))
  return bits.join(' · ')
}

/** Evidence lines shown under an item, depending on its label. Pure. */
function detailLines(it: ItemStatus, defaultBranch: string): string[] {
  const lines: string[] = []
  if (it.label === 'waiting') lines.push(`? ${it.waiting || '(no question written)'}`)
  if (it.label === 'in-review' || it.label === 'waiting') {
    for (const p of it.pullRequests.filter(p => p.state === 'OPEN')) {
      lines.push([prName(p), p.isDraft ? '(draft)' : '', reviewState(p, defaultBranch)].filter(Boolean).join(' '))
    }
  }
  for (const p of it.pullRequests) {
    if (p.landing === 'doubt') lines.push(`${prName(p)} via ${p.baseRef} · check by hand`)
    else if (it.label === 'landing' && p.landing === 'merged') lines.push(`${prName(p)} via ${p.baseRef}`)
    else if (it.label === 'ready-to-close' && p.landing === 'landed') {
      lines.push(`${prName(p)} merged${p.closes ? '' : ', does not say it completes this'}`)
    }
  }
  if (it.label === 'in-flight') {
    const parts: string[] = []
    if (it.branches.length) parts.push(plural(it.branches.length, 'branch', 'branches'))
    if (it.trailerCommits) parts.push(plural(it.trailerCommits, 'trailer commit'))
    lines.push(parts.join(' · '))
  }
  for (const l of it.links) lines.push(`→ ${l.id} ${LABEL_TEXT[l.label].toLowerCase()}`)
  return lines
}

/** Open pull requests tied to no issue, shown after the board. Pure. */
function untrackedLines(prs: UntrackedPullRequest[], defaultBranch: string): string[] {
  if (prs.length === 0) return []
  const out = ['', `Pull requests with no issue (${prs.length})`]
  const numW = Math.max(...prs.map(p => String(p.number).length)) + 1
  for (const p of prs) {
    const who = p.author ? `  ·  @${p.author}` : ''
    const where = p.repo ? `  ·  ${p.repo}` : ''
    out.push(`  ${`#${p.number}`.padEnd(numW)}  ${p.title}${who}  ·  ${formatAge(p.ageSeconds)}${where}`)
    const state = [p.isDraft ? '(draft)' : '', reviewState(p, defaultBranch)].filter(Boolean).join(' ')
    const detail = [p.head, state].filter(Boolean).join('  ·  ')
    if (detail) out.push(`  ${' '.repeat(numW)}  ${detail}`)
  }
  return out
}

export function renderHuman(m: StatusModel): string {
  const out = [`${m.repo.owner}/${m.repo.name} · ${plural(m.items.length, 'item')} · default branch ${m.defaultBranch}`]
  for (const note of m.notes) out.push(`! ${note}`)
  if (m.items.length === 0) out.push('', 'No open issues.')
  const idW = Math.max(0, ...m.items.map(i => i.id.length))
  for (const label of LABEL_ORDER) {
    const group = m.items.filter(i => i.label === label)
    if (group.length === 0) continue
    out.push('', `${LABEL_TEXT[label]} (${group.length})`)
    for (const it of group) {
      const outside = it.trusted ? '' : '  ·  from outside'
      out.push(`  ${it.id.padEnd(idW)}  ${it.title}  ·  ${formatAge(it.ageSeconds)}  ·  created ${formatAge(it.createdAgeSeconds)}${outside}`)
      for (const l of detailLines(it, m.defaultBranch)) out.push(`  ${' '.repeat(idW)}  ${l}`)
    }
  }
  out.push(...untrackedLines(m.untracked, m.defaultBranch))
  return printed(out)
}

/**
 * One issue with its comments. Their text is indented under the line naming its author, so it cannot pass
 * for another author's.
 */
export function renderItem(item: Item): string {
  const by = (x: { author: string; trusted: boolean }) => `@${x.author}${x.trusted ? '' : ' (from outside)'}`
  const block = (text: string) => (text ? ['', ...text.split(/\r\n|\r|\n/).map(line => `    ${line}`)] : [])
  const labels = item.labels.length ? ` · labels: ${item.labels.join(', ')}` : ''
  return printed([
    `#${item.number}  ${item.title}`,
    `${item.state} · ${by(item)} · ${item.url}${labels}`,
    ...block(item.body),
    ...item.comments.flatMap(c => ['', `${by(c)} · ${c.createdAt}`, ...block(c.body)]),
  ])
}
