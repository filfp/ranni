import type { RepoRef } from './host/types'

export interface IssueRef { owner: string; name: string; number: number; closes: boolean }
export interface RefContext { repo: RepoRef; issueUrl: RegExp }

// Bodies come from strangers: every pattern here must stay linear on long input.
const FENCE = /^([ \t]*(?:>[ \t]*)*)((?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})([^\n]*)$/
const CLOSING = /(?<![\w-])(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?:[ \t]*:[ \t]*|[ \t]+)/gi
const SHORT_REF = /(?<![\w./#&-])([\w./-]*)#(\d+)(?!\w)/g
const REFS_LINE = /^(?:[ \t]*(?:[-+*]|\d{1,9}[.)]|\[[ xX]\]))*[ \t]*refs(?:[ \t]*:[ \t]*|[ \t]+)/i
const SHORT_REF_START = /^[\w./-]*#\d+(?!\w)/
// Label with one level of brackets, target with one level of parentheses, optional title.
const LINK = /\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(((?:[^()\s]|\([^()\s]*\))*)(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\)/g
const BRACKETED_URL = /<(https?:\/\/[^<>\s]*)>/g
/** Stands where code or a comment was, so the text around it does not join into a reference. */
const HIDDEN = ' \0 '

/** The offset after the fence that opens with `open`, starting at the line after it. */
function afterFence(text: string, start: number, open: RegExpExecArray): number {
  const [, prefix = '', list = '', fence = ''] = open
  const depth = prefix.split('>').length - 1
  const indent = prefix.length - prefix.lastIndexOf('>') - 1 + list.length
  const quote = /[ \t]*> ?/y
  for (let at = start; at < text.length; ) {
    const newline = text.indexOf('\n', at)
    const end = newline < 0 ? text.length : newline
    let line = text.slice(at, end)
    for (let level = 0; level < depth; level++) {
      quote.lastIndex = 0
      if (!quote.test(line)) return at
      line = line.slice(quote.lastIndex)
    }
    const body = line.trimStart()
    const spaces = line.length - body.length
    if (list && body && spaces < indent) return at
    const close = body.trimEnd()
    if (spaces <= indent + 3 && close.length >= fence.length && close === fence[0]!.repeat(close.length)) return end + 1
    at = end + 1
  }
  return text.length
}

/** For each backtick run, where the next run of its length in the same paragraph starts. */
function spanCloses(text: string): Map<number, number> {
  const closes = new Map<number, number>()
  const open = new Map<number, number>()
  let at = 0
  for (const line of text.split('\n')) {
    if (!line.trim() || FENCE.test(line)) open.clear()
    for (const run of line.matchAll(/`+/g)) {
      const opener = open.get(run[0].length)
      if (opener !== undefined) closes.set(opener, at + run.index)
      open.set(run[0].length, at + run.index)
    }
    at += line.length + 1
  }
  return closes
}

/** The offset where text resumes: `start`, or past the fenced blocks that open there. */
function skipFences(text: string, start: number): number {
  let at = start
  while (at < text.length) {
    const newline = text.indexOf('\n', at)
    const end = newline < 0 ? text.length : newline
    const open = FENCE.exec(text.slice(at, end))
    if (!open || (open[3]![0] === '`' && open[4]!.includes('`'))) break
    at = afterFence(text, end + 1, open)
  }
  return at
}

/** The text without fenced blocks, code spans and HTML comments. An unclosed fence or comment hides the rest. */
function visibleText(source: string): string {
  const text = source.replace(/\r\n?/g, '\n')
  const closes = spanCloses(text)
  const special = /\n|`+|<!--/g
  let out = ''
  let from = 0
  const hide = (start: number, end: number) => {
    out += text.slice(from, start) + HIDDEN
    from = special.lastIndex = end
  }
  const fences = (at: number) => {
    const end = skipFences(text, at)
    if (end > at) {
      hide(at, end)
      out += '\n'
    }
  }

  fences(0)
  for (let match; (match = special.exec(text)); ) {
    const [token] = match
    if (token === '\n') fences(special.lastIndex)
    else if (token === '<!--') {
      const end = text.indexOf('-->', match.index + 2)
      hide(match.index, end < 0 ? text.length : end + 3)
    } else {
      const close = closes.get(match.index)
      if (close !== undefined) hide(match.index, close + token.length)
    }
  }
  return out + text.slice(from)
}

/** A line without the emphasis and link syntax that hand-written references are wrapped in. */
function unwrap(line: string, ctx: RefContext): string {
  const issue = new RegExp(`^(?:${ctx.issueUrl.source})(?:[#?]\\S*)?$`, 'i')
  return line
    // A link says what its target says: the label of one that leads elsewhere is not read.
    .replace(LINK, (_, target: string) => {
      const url = target.replace(/^<|>$/g, '')
      return issue.test(url) ? url : HIDDEN
    })
    // A run inside a word or a name (`a_b`, `__init__#3`), or standing alone, stays.
    .replace(/[*_]+/g, (run: string, at: number, text: string) => {
      const before = text.charAt(at - 1)
      const after = text.charAt(at + run.length)
      if (/\s/.test(before) && /\s/.test(after)) return run
      return /^[\s([:]?$/.test(before) || /^[\s)\]:,.;!?]?$/.test(after) ? '' : run
    })
    .replace(BRACKETED_URL, '$1')
}

/** The references on one line of visible text, in order. */
function lineRefs(line: string, ctx: RefContext): IssueRef[] {
  const closing = new Set<number>()
  for (const keyword of line.matchAll(CLOSING)) closing.add(keyword.index + keyword[0].length)

  const found: (IssueRef & { at: number })[] = []
  const add = (at: number, owner: string, name: string, digits: string) => {
    const number = Number(digits)
    if (!Number.isSafeInteger(number) || number < 1) return
    const here = `${owner}/${name}`.toLowerCase() === `${ctx.repo.owner}/${ctx.repo.name}`.toLowerCase()
    found.push({ at, owner: here ? ctx.repo.owner : owner, name: here ? ctx.repo.name : name, number, closes: closing.has(at) })
  }
  for (const match of line.matchAll(SHORT_REF)) {
    const [, path = '', digits = ''] = match
    if (!path) add(match.index, ctx.repo.owner, ctx.repo.name, digits)
    else {
      const parts = path.split('/')
      const name = parts.pop()!
      if (parts.length && name && parts.every(Boolean)) add(match.index, parts.join('/'), name, digits)
    }
  }
  for (const match of line.matchAll(new RegExp(ctx.issueUrl.source, 'gi'))) {
    const { owner, name, number } = match.groups!
    if (/^\w/.test(line.slice(match.index + match[0].length, match.index + match[0].length + 1))) continue
    add(match.index, owner!, name!, number!)
  }
  return found.sort((a, b) => a.at - b.at).map(({ at, ...ref }) => ref)
}

/** One entry per issue, in order of first appearance; closes wins. */
function unique(refs: IssueRef[]): IssueRef[] {
  const byIssue = new Map<string, IssueRef>()
  for (const ref of refs) {
    const key = `${ref.owner}/${ref.name}#${ref.number}`.toLowerCase()
    const seen = byIssue.get(key)
    if (seen) seen.closes ||= ref.closes
    else byIssue.set(key, ref)
  }
  return [...byIssue.values()]
}

function lines(text: string, ctx: RefContext): string[] {
  // Every reference has a `#` or is a URL, so other lines are not worth reading.
  return visibleText(text).split('\n')
    .filter(line => line.includes('#') || line.includes('://'))
    .map(line => unwrap(line, ctx))
}

/** A `Refs` line has a reference right after the word. */
function isRefsLine(line: string, ctx: RefContext): boolean {
  const word = REFS_LINE.exec(line)
  if (!word) return false
  const rest = line.slice(word[0].length)
  const url = new RegExp(ctx.issueUrl.source, 'iy')
  return SHORT_REF_START.test(rest) || url.test(rest)
}

/** Closing keywords anywhere outside code, and every issue on a `Refs` line. One entry per issue; closes wins. */
export function declaredRefs(text: string, ctx: RefContext): IssueRef[] {
  return unique(lines(text, ctx).flatMap(line => {
    const refs = lineRefs(line, ctx)
    return isRefsLine(line, ctx) ? refs : refs.filter(ref => ref.closes)
  }))
}

/** Every issue mentioned outside code. */
export function mentionedRefs(text: string, ctx: RefContext): IssueRef[] {
  return unique(lines(text, ctx).flatMap(line => lineRefs(line, ctx)))
}

/** The issue number of an `issue/123-slug` branch, with or without a prefix folder. */
export function branchIssue(branch: string): number | undefined {
  const number = Number(/(?:^|\/)issue\/(\d+)(?:-[^/]*)?$/.exec(branch)?.[1])
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}

/** What may be a web address. It stops where Markdown's own syntax may take over. */
const WEB_ADDRESS = /(?:https?:\/\/|www\.)[^\s<>()[\]`'"]+/gi
/** The start of a real one: a host name of at least two labels, then its port, path, query or fragment. */
const REAL_ADDRESS = /^(?:https?:\/\/|(?=www\.))[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?=$|[/?#])/i
/** What a host or Ranni reads as a reference or a mention, up to where a space breaks it. */
const REFERENCE = /#(?=\d)|@(?=\w)|\bGH-(?=\d)/gi
const TRAILING = '.,;:!?*_~'

const unseen = (text: string, pattern: RegExp) => text.replace(pattern, '$&\u200b')

/**
 * Where an address of an issue or pull request of the host is broken, wherever it stands: owner, repository
 * and kind, or a longer path with `-` before the kind, then the number. No `:` in a path keeps this linear.
 */
function hostAddresses(ctx: RefContext): RegExp {
  const host = ctx.repo.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const part = '[^/?#:\\s<>()\\[\\]`\'"]+/'
  const path = `(?::\\d+)?/(?:(?:${part}){3}|(?:${part}){2,}-/${part})\\d+(?![a-z0-9-])`
  return new RegExp(`(?<=https?):(?=//(?:www\\.)?${host}${path})|(?<=www)(?=\\.${host}${path})`, 'gi')
}

/** An address as it is, unless it holds a reference Ranni would read. */
const inertAddress = (address: string, ctx: RefContext) =>
  mentionedRefs(address, ctx).length ? unseen(address, REFERENCE) : address

/**
 * Text by others, for a place a host reads: references, mentions and addresses of the host's issues and pull
 * requests are broken with an invisible space, and other web addresses stay whole. What only looks like an
 * address is plain text. `markup` rewrites what is not an address. Pure.
 */
export function unlinked(text: string, ctx: RefContext, markup: (plain: string) => string = plain => plain): string {
  const plain = (part: string) => unseen(markup(part), REFERENCE)
  let out = ''
  let from = 0
  for (const match of text.matchAll(WEB_ADDRESS)) {
    let end = match[0].length
    // Punctuation that ends a sentence or emphasis is not part of the address.
    while (end > 0 && TRAILING.includes(match[0][end - 1]!)) end--
    const address = match[0].slice(0, end)
    // Glued to a word, `@` or `#`, it is part of that and no address.
    if (/[\w@#]/.test(text.charAt(match.index - 1)) || !REAL_ADDRESS.test(address)) continue
    out += plain(text.slice(from, match.index)) + inertAddress(address, ctx)
    from = match.index + end
  }
  return unseen(out + plain(text.slice(from)), hostAddresses(ctx))
}
