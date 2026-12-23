import { RanniError } from './errors'
import { HostError, type HostComment, type HostIssue, type HostService } from './host/types'
import { NOTE_MARKER, WAITING_MARKER } from './markers'
import { MAX_NUMBER, readIssueRepository, slug, waitingLabel } from './status'

export const WAITING_LABEL = { name: 'waiting', color: 'd93f0b', description: 'Waiting on a decision (Ranni)' }

export type Item = HostIssue & { comments: HostComment[] }

/** Text given by the caller, without trailing white space; undefined when there is none. */
export function given(text: string | undefined): string | undefined {
  const trimmed = text?.trimEnd()
  if (!trimmed) return undefined
  // Ranni would later read such a marker as its own.
  if (trimmed.trimStart().startsWith('<!-- ranni:')) {
    throw new RanniError('The text opens with a Ranni marker (<!-- ranni:), which only Ranni writes. Nothing was written.')
  }
  return trimmed
}

/** The text itself, when the host takes it whole: the caller's words are never cut. */
function fitting(host: HostService, field: 'title' | 'body', text: string, name: string = field): string {
  const limit = host.limits[field]
  if (text.length > limit) throw new RanniError(`The ${name} is ${text.length} characters long, over the limit of ${limit}.`)
  return text
}

/** The comment that carries the caller's note, when there is one. */
function noteComment(host: HostService, text: string | undefined): string | undefined {
  const note = given(text)
  return note === undefined ? undefined : fitting(host, 'body', `${NOTE_MARKER}\n${note}`, 'comment')
}

async function findIssue(host: HostService, number: number): Promise<HostIssue> {
  await readIssueRepository(host)
  const issue = number <= MAX_NUMBER ? (await host.getIssues([number])).get(number) : undefined
  if (!issue) throw new RanniError(`#${number} is not an issue of ${slug(host.repo)}.`)
  return issue
}

export async function findOpenIssue(host: HostService, number: number): Promise<HostIssue> {
  const issue = await findIssue(host, number)
  if (issue.state === 'closed') throw new RanniError(`#${number} is closed.`)
  return issue
}

/** A write that follows another: its failure says what is already done, and what to do next. */
export async function afterWrite(done: string, write: Promise<unknown>, next = ''): Promise<void> {
  try {
    await write
  } catch (e) {
    if (!(e instanceof RanniError)) throw e
    const message = [done, e.message, next].filter(Boolean).join(' ')
    // The kind says whether a later write can do better.
    throw e instanceof HostError ? new HostError(e.kind, message) : new RanniError(message)
  }
}

const again = (command: string) => `Run ${command} again without the text, so the note is not posted twice.`

export async function showItem(host: HostService, number: number): Promise<Item> {
  const issue = await findIssue(host, number)
  return { ...issue, comments: await host.listComments(number) }
}

export async function createItem(host: HostService, title: string, body?: string): Promise<HostIssue> {
  const line = title.replace(/[\r\n]+/g, ' ').trim()
  if (!line) throw new RanniError('ranni new needs a title.')
  const input = { title: fitting(host, 'title', line), body: fitting(host, 'body', given(body) ?? '') }
  await readIssueRepository(host)
  return host.createIssue(input)
}

export async function noteItem(host: HostService, number: number, text?: string): Promise<HostComment> {
  const comment = noteComment(host, text)
  if (comment === undefined) throw new RanniError('ranni note needs text on standard input.')
  await findIssue(host, number)
  return host.addComment(number, comment)
}

export async function waitItem(host: HostService, number: number, question: string, details?: string): Promise<HostComment> {
  const line = given(question.replace(/\s*[\r\n]\s*/g, ' ').trim())
  if (!line) throw new RanniError('ranni wait needs a question.')
  const context = given(details)
  if (context === undefined) throw new RanniError('ranni wait needs the context of the question on standard input.')
  const body = fitting(host, 'body', `${WAITING_MARKER}\n${line}\n\n${context}`, 'comment')
  await findOpenIssue(host, number)
  // The label is made to exist first, so that a failure here posts nothing.
  await host.ensureLabel(WAITING_LABEL)
  const comment = await host.addComment(number, body)
  await afterWrite(
    `The question was posted on #${number}, but the label ${WAITING_LABEL.name} is missing: add the label, do not post the question again.`,
    host.addLabel(number, WAITING_LABEL.name),
  )
  return comment
}

export async function resumeItem(host: HostService, number: number, text?: string): Promise<{ comment?: HostComment }> {
  const body = noteComment(host, text)
  const label = waitingLabel(await findOpenIssue(host, number)) ?? WAITING_LABEL.name
  const comment = body === undefined ? undefined : await host.addComment(number, body)
  const removal = host.removeLabel(number, label)
  if (!comment) await removal
  else {
    await afterWrite(`The comment was posted on #${number}, but the label ${label} was not removed.`, removal, again(`ranni resume ${number}`))
  }
  return { comment }
}

export async function closeItem(
  host: HostService, number: number, reason: 'completed' | 'not-planned', text?: string,
): Promise<{ alreadyClosed: boolean; textDropped?: boolean }> {
  const body = noteComment(host, text)
  if ((await findIssue(host, number)).state === 'closed') return { alreadyClosed: true, textDropped: body !== undefined }
  if (body !== undefined) await host.addComment(number, body)
  const closing = host.closeIssue(number, reason)
  if (body === undefined) await closing
  else {
    const flag = reason === 'not-planned' ? ' --not-planned' : ''
    await afterWrite(`The comment was posted on #${number}, but the issue was not closed.`, closing, again(`ranni close ${number}${flag}`))
  }
  return { alreadyClosed: false }
}
