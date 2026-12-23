import type { RepoRef } from './host/types'

export interface IssueRef { owner: string; name: string; number: number; closes: boolean }
export interface RefContext { repo: RepoRef; issueUrl: RegExp }

// Bodies come from strangers: every pattern here must stay linear on long input.
const FENCE = /^([ \t]*(?:>[ \t]*)*)((?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})([^\n]*)$/
const CLOSING = /(?<![\w-])(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?:[ \t]*:[ \t]*|[ \t]+)/gi
const SHORT_REF = /(?<![\w./#&-])([\w./-]*)#(\d+)(?!\w)/g
const REFS_LINE = /^[ \t]*refs(?![\w-])/i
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

/** Where each inline code span may close: the backtick runs by length, each with its paragraph. */
function backtickRuns(text: string) {
  const runs = new Map<number, { at: number; paragraph: number }[]>()
  const paragraphs: number[] = []
  let paragraph = 0
  let at = 0
  for (const line of text.split('\n')) {
    if (!line.trim() || FENCE.test(line)) paragraph++
    paragraphs.push(paragraph)
    for (const run of line.matchAll(/`+/g)) {
      const list = runs.get(run[0].length) ?? []
      list.push({ at: at + run.index, paragraph })
      runs.set(run[0].length, list)
    }
    at += line.length + 1
  }
  return { runs, paragraphs }
}

/** The text without code blocks, code spans and HTML comments. An unclosed block hides the rest. */
function visibleText(source: string): string {
  const text = source.replace(/\r\n?/g, '\n')
  const { runs, paragraphs } = backtickRuns(text)
  const used = new Map<number, number>()
  const plain = /[^`<\\\n]+/y
  const tag = /<(pre|code)(?=[\s>])/iy
  let out = ''
  let i = 0
  let line = 0
  let counted = 0
  let lineStart = true
  let mayIndent = true
  const paragraphAt = (offset: number) => {
    for (; counted < offset; counted++) if (text[counted] === '\n') line++
    return paragraphs[line]
  }

  while (i < text.length) {
    if (lineStart) {
      lineStart = false
      const newline = text.indexOf('\n', i)
      const end = newline < 0 ? text.length : newline
      const current = text.slice(i, end)
      const fence = FENCE.exec(current)
      if (fence && !(fence[3]![0] === '`' && fence[4]!.includes('`'))) {
        i = afterFence(text, end + 1, fence)
        out += `${HIDDEN}\n`
        lineStart = true
        mayIndent = true
        continue
      }
      const blank = !current.trim()
      if (mayIndent && !blank && /^(?: {4}| {0,3}\t)/.test(current)) {
        i = end + 1
        out += `${HIDDEN}\n`
        lineStart = true
        continue
      }
      mayIndent = blank
    }

    plain.lastIndex = i
    const chunk = plain.exec(text)
    if (chunk) {
      out += chunk[0]
      i = plain.lastIndex
      continue
    }
    const char = text[i]!
    if (char === '\n') {
      out += char
      i++
      lineStart = true
    } else if (char === '\\') {
      const escapes = /[!-/:-@[-`{-~]/.test(text[i + 1] ?? '')
      out += escapes ? HIDDEN : char
      i += escapes ? 2 : 1
    } else if (char === '`') {
      let length = 1
      while (text[i + length] === '`') length++
      const list = runs.get(length) ?? []
      let next = used.get(length) ?? 0
      while (next < list.length && list[next]!.at <= i) next++
      used.set(length, next)
      const close = list[next]
      if (close && close.paragraph === paragraphAt(i)) {
        out += HIDDEN
        i = close.at + length
      } else {
        out += text.slice(i, i + length)
        i += length
      }
    } else if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 2)
      out += HIDDEN
      i = end < 0 ? text.length : end + 3
    } else {
      tag.lastIndex = i
      const open = tag.exec(text)
      if (open) {
        const close = new RegExp(`</${open[1]}\\s*>`, 'gi')
        close.lastIndex = i
        out += HIDDEN
        i = close.test(text) ? close.lastIndex : text.length
      } else {
        out += char
        i++
      }
    }
  }
  return out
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

/** Closing keywords anywhere outside code, and every issue on a `Refs` line. One entry per issue; closes wins. */
export function declaredRefs(text: string, ctx: RefContext): IssueRef[] {
  return unique(visibleText(text).split('\n').flatMap(line => {
    const refs = lineRefs(line, ctx)
    return REFS_LINE.test(line) ? refs : refs.filter(ref => ref.closes)
  }))
}

/** Every issue mentioned outside code. */
export function mentionedRefs(text: string, ctx: RefContext): IssueRef[] {
  return unique(visibleText(text).split('\n').flatMap(line => lineRefs(line, ctx)))
}

/** The issue number of an `issue/123-slug` branch, with or without a prefix folder. */
export function branchIssue(branch: string): number | undefined {
  const number = Number(/(?:^|\/)issue\/(\d+)(?:-[^/]*)?$/.exec(branch)?.[1])
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}
