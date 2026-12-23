import type { HostComment } from './host/types'
import { INVISIBLE } from './refs'

export const WAITING_MARKER = '<!-- ranni:waiting -->'
export const NOTE_MARKER = '<!-- ranni:note -->'
export const RECONCILE_MARKER = '<!-- ranni:reconcile -->'

// A value holds no `<` or `>`, which keeps the match linear and a marker unable to end early.
const MARKER = /^<!-- ranni:([a-z]+)(?: ([^<>]*))? -->$/

/** The form a URI is written and compared in. */
function encodeUri(uri: string): string {
  return uri.replace(/[<>\r\n]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
}

export function originMarker(uri: string): string {
  return `<!-- ranni:origin ${encodeUri(uri)} -->`
}

export function sameOrigin(a: string, b: string): boolean {
  return encodeUri(a) === encodeUri(b)
}

/** Reads the unbroken run of markers that opens the text; `rest` is what follows it. */
export function readMarkers(text: string): { origins: string[]; waiting: boolean; byRanni: boolean; rest: string } {
  const origins: string[] = []
  let waiting = false
  let byRanni = false
  let at = 0
  while (at < text.length) {
    const newline = text.indexOf('\n', at)
    const end = newline < 0 ? text.length : newline
    const marker = MARKER.exec(text.slice(at, end).trimEnd())
    if (!marker) {
      // A note may carry its text on the marker's own line.
      if (text.startsWith(NOTE_MARKER, at)) {
        byRanni = true
        at += NOTE_MARKER.length
        if (text[at] === ' ') at++
      }
      break
    }
    const [, kind, value] = marker
    byRanni = true
    if (kind === 'waiting') waiting = true
    if (kind === 'origin' && value) origins.push(value)
    at = end + 1
  }
  return { origins, waiting, byRanni, rest: text.slice(at) }
}

/**
 * The question: first text line of the newest trusted comment opening with the waiting marker, without the
 * invisible spaces import puts in it.
 */
export function questionOf(comments: HostComment[]): string | undefined {
  let newest: { createdAt: string; rest: string } | undefined
  for (const { body, trusted, createdAt } of comments) {
    if (!trusted) continue
    const { waiting, rest } = readMarkers(body)
    if (waiting && (!newest || Date.parse(createdAt) >= Date.parse(newest.createdAt))) newest = { createdAt, rest }
  }
  return newest?.rest.replaceAll(INVISIBLE, '').split('\n').find(line => line.trim())?.trim()
}
