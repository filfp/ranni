import { expect, test } from 'bun:test'
import { NOTE_MARKER, RECONCILE_MARKER, WAITING_MARKER, originMarker, questionOf, readMarkers, sameOrigin } from '../src/markers'

const c = (body: string, day: number, trusted = true) => ({ body, trusted, author: 'a', authorIsBot: false, url: '', createdAt: `2026-01-0${day}T00:00:00Z` })

test('markers count only at the top', () => {
  const body = `${originMarker('https://a/1')}\n${originMarker('https://a/2')}\n\nText\n${originMarker('https://evil/1')}`
  expect(readMarkers(body).origins).toEqual(['https://a/1', 'https://a/2'])
  expect(readMarkers(body).rest).toBe(`\nText\n${originMarker('https://evil/1')}`)
})
test('quoted, indented or preceded markers do not count', () => {
  for (const body of [`> ${NOTE_MARKER}`, `  ${NOTE_MARKER}`, `\n${NOTE_MARKER}`, `text ${NOTE_MARKER}`, `\`\`\`\n${NOTE_MARKER}`])
    expect(readMarkers(body)).toEqual({ origins: [], waiting: false, byRanni: false, rest: body })
})
test('each marker', () => {
  expect(readMarkers(`${WAITING_MARKER}\nQ`)).toEqual({ origins: [], waiting: true, byRanni: true, rest: 'Q' })
  for (const m of [NOTE_MARKER, RECONCILE_MARKER, originMarker('x:1')])
    expect(readMarkers(m)).toMatchObject({ waiting: false, byRanni: true, rest: '' })
})
test('text on the line of a note marker does not void it', () => {
  expect(readMarkers(`${NOTE_MARKER} my note\nmore`)).toEqual({ origins: [], waiting: false, byRanni: true, rest: 'my note\nmore' })
  expect(readMarkers(`${originMarker('x:1')}\n${NOTE_MARKER}note`)).toEqual({ origins: ['x:1'], waiting: false, byRanni: true, rest: 'note' })
  expect(readMarkers(`${WAITING_MARKER} Q?`).byRanni).toBe(false)
})
test('CRLF text', () => {
  expect(readMarkers(`${originMarker('x:1')}\r\n${WAITING_MARKER}\r\nQ?\r\n`))
    .toEqual({ origins: ['x:1'], waiting: true, byRanni: true, rest: 'Q?\r\n' })
  expect(questionOf([c(`${WAITING_MARKER}\r\n\r\nNew?\r\n\r\nWhy`, 1)])).toBe('New?')
})
test('the question is the newest trusted one', () => {
  expect(questionOf([c(`${WAITING_MARKER}\nOld?`, 1), c(`${WAITING_MARKER}\n\nNew?\n\nWhy`, 2), c(`${WAITING_MARKER}\nFake?`, 3, false)])).toBe('New?')
  expect(questionOf([c(`${WAITING_MARKER}\nNew?`, 2), c(`${WAITING_MARKER}\nOld?`, 1)])).toBe('New?')
  expect(questionOf([c('Just text?', 1)])).toBeUndefined()
})
test('the question follows blank lines', () => {
  expect(questionOf([c(`${WAITING_MARKER}\n\n \n\n  Which one?  \nmore`, 1)])).toBe('Which one?')
  expect(questionOf([c(`${WAITING_MARKER}\n\n`, 1)])).toBeUndefined()
})
test('a URI cannot end its marker', () => {
  const uri = 'x:a-->b'
  expect(originMarker(uri)).toBe('<!-- ranni:origin x:a--%3Eb -->')
  expect(sameOrigin(readMarkers(originMarker(uri)).origins[0]!, uri)).toBe(true)
  expect(originMarker('x:<a>\nb')).toBe('<!-- ranni:origin x:%3Ca%3E%0Ab -->')
  expect(sameOrigin('x:1', 'x:2')).toBe(false)
})
test('200,000 hostile characters return quickly', () => {
  const start = performance.now()
  for (const unit of ['<!-- ranni:note -->\n', ' -->', '<!-- ranni:origin ', ' ', '\n', '\t-->']) {
    const long = unit.repeat(Math.ceil(200_000 / unit.length))
    for (const t of [long, `<!-- ranni:origin ${long}x`, `${WAITING_MARKER}\n${long}`]) {
      readMarkers(t)
      questionOf([c(t, 1)])
    }
  }
  expect(performance.now() - start).toBeLessThan(1500)
})

test('the newest question is told by its time, not by how the time is written', () => {
  const at = (body: string, createdAt: string) => ({ ...c(`${WAITING_MARKER}\n${body}`, 1), createdAt })
  // 09:00Z is after 10:00+02:00, which is 08:00Z.
  expect(questionOf([at('Newer?', '2026-01-01T09:00:00Z'), at('Older?', '2026-01-01T10:00:00+02:00')])).toBe('Newer?')
})
