import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { main } from '../src/cli'
import { HostError } from '../src/host/types'
import { INPUT_WAIT_MS, readInput } from '../src/input'
import { NOTE_MARKER, questionOf, WAITING_MARKER } from '../src/markers'
import { waitItem, WAITING_LABEL } from '../src/item'
import { fakeHost } from './fake-host'
import { fakeRunner } from './fakes'

type Host = ReturnType<typeof fakeHost>

async function ranni(host: Host, args: string[], stdin?: string) {
  let out = ''
  let err = ''
  const io = { out: (t: string) => (out += t), err: (t: string) => (err += t), input: async () => stdin }
  const code = await main(args, '/proj', io, { run: fakeRunner({}), connect: async () => host })
  return { code, out, err }
}

const open = (extra: object = {}) => fakeHost({ issues: [{ number: 12, ...extra }], pullRequests: [{ number: 13 }] })
const shut = () => open({ state: 'closed' })
const methods = (host: Host) => host.writes.map(w => w.method)
const comments = async (host: Host) => (await host.listComments(12)).map(c => c.body)
const failing = (method: string) => ({ failOn: (m: string) => (m === method ? new HostError('network', 'No network.') : undefined) })

describe('wait', () => {
  test('a failure after the question keeps its kind', async () => {
    const host = fakeHost({ issues: [{ number: 12 }], failOn: m => (m === 'addLabel' ? new HostError('rate-limit', 'Slow down.') : undefined) })
    await expect(waitItem(host, 12, 'Q?', 'D')).rejects.toMatchObject({ kind: 'rate-limit' })
  })

  test('posts marker, question and details, then adds the label', async () => {
    const host = open()
    const r = await ranni(host, ['wait', '#12', 'Question?'], 'Details\n\n')
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(r.out).toContain('#12')
    expect(host.writes).toEqual([
      { method: 'ensureLabel', args: [WAITING_LABEL] },
      { method: 'addComment', args: [12, `${WAITING_MARKER}\nQuestion?\n\nDetails`] },
      { method: 'addLabel', args: [12, 'waiting'] },
    ])
    expect(WAITING_LABEL).toEqual({ name: 'waiting', color: 'd93f0b', description: 'Waiting on a decision (Ranni)' })
  })

  test('keeps the leading text of the details', async () => {
    const host = open()
    await ranni(host, ['wait', '12', 'Which?'], '  - a\n  - b  \n')
    expect(await comments(host)).toEqual([`${WAITING_MARKER}\nWhich?\n\n  - a\n  - b`])
  })

  test('needs details', async () => {
    for (const stdin of [undefined, '', ' \n\t\n']) {
      const host = open()
      expect(await ranni(host, ['wait', '12', 'Question?'], stdin)).toEqual({
        code: 1, out: '', err: 'ranni: ranni wait needs the context of the question on standard input.\n',
      })
      expect(host.writes).toEqual([])
    }
  })

  test('makes the question one line, and refuses an empty one', async () => {
    const host = open()
    await ranni(host, ['wait', '12', '  Which one,\r\n\nthis or that?\n'], 'Details')
    expect(await comments(host)).toEqual([`${WAITING_MARKER}\nWhich one, this or that?\n\nDetails`])
    const other = open()
    expect((await ranni(other, ['wait', '12', ' \n '], 'Details')).code).toBe(1)
    expect(other.writes).toEqual([])
  })

  test('on an issue that already waits, the newest question is the one shown', async () => {
    const host = open()
    await ranni(host, ['wait', '12', 'First?'], 'Details')
    await ranni(host, ['wait', '12', 'Second?'], 'Details')
    expect(questionOf(await host.listComments(12))).toBe('Second?')
  })

  test('says the question was posted when the label fails', async () => {
    const host = fakeHost({ issues: [{ number: 12 }], ...failing('addLabel') })
    const r = await ranni(host, ['wait', '12', 'Question?'], 'Details')
    expect(r.code).toBe(1)
    expect(r.err).toContain('The question was posted on #12')
    expect(r.err).toContain('label waiting is missing')
    expect(r.err).toContain('No network.')
    expect(await comments(host)).toHaveLength(1)
  })

  test('posts nothing when the label cannot be made', async () => {
    const host = fakeHost({ issues: [{ number: 12 }], ...failing('ensureLabel') })
    expect((await ranni(host, ['wait', '12', 'Question?'], 'Details')).err).toBe('ranni: No network.\n')
    expect(methods(host)).toEqual(['ensureLabel'])
  })
})

describe('note', () => {
  test('adds a comment opened by the note marker', async () => {
    const host = open()
    expect((await ranni(host, ['note', '12'], 'Stopped here.\n')).code).toBe(0)
    expect(await comments(host)).toEqual([`${NOTE_MARKER}\nStopped here.`])
  })

  test('needs text', async () => {
    for (const stdin of [undefined, '  \n']) {
      const host = open()
      expect(await ranni(host, ['note', '12'], stdin)).toEqual({ code: 1, out: '', err: 'ranni: ranni note needs text on standard input.\n' })
      expect(host.writes).toEqual([])
    }
  })

  test('works on a closed issue', async () => {
    const host = shut()
    expect((await ranni(host, ['note', '12'], 'Later.')).code).toBe(0)
    expect(methods(host)).toEqual(['addComment'])
  })
})

describe('resume', () => {
  test('comments when given text, then removes the label', async () => {
    const host = open({ labels: ['waiting'] })
    expect((await ranni(host, ['resume', '#12'], 'Answered in chat.')).code).toBe(0)
    expect(methods(host)).toEqual(['addComment', 'removeLabel'])
    expect(await comments(host)).toEqual([`${NOTE_MARKER}\nAnswered in chat.`])
    expect((await host.getIssues([12])).get(12)!.labels).toEqual([])
  })

  test('succeeds on an issue without the label, with no text', async () => {
    const host = open()
    expect((await ranni(host, ['resume', '12'])).code).toBe(0)
    expect(methods(host)).toEqual(['removeLabel'])
  })

  test('says the comment was posted when the label stays', async () => {
    const host = fakeHost({ issues: [{ number: 12 }], ...failing('removeLabel') })
    const r = await ranni(host, ['resume', '12'], 'Text')
    expect(r.code).toBe(1)
    expect(r.err).toContain('The comment was posted on #12')
    expect(r.err).toContain('label waiting was not removed')
    expect(r.err).toContain('No network.')
    expect(r.err).toContain('Run ranni resume 12 again without the text, so the note is not posted twice.')
  })

  test('removes the label under the name the issue carries', async () => {
    const host = open({ labels: ['bug', 'Waiting'] })
    expect((await ranni(host, ['resume', '12'])).code).toBe(0)
    expect(host.writes).toEqual([{ method: 'removeLabel', args: [12, 'Waiting'] }])
    expect((await host.getIssues([12])).get(12)!.labels).toEqual(['bug'])
  })
})

describe('close', () => {
  test('comments with the note marker, then closes as completed', async () => {
    const host = open()
    expect((await ranni(host, ['close', '12'], 'Done by hand.')).code).toBe(0)
    expect(host.writes).toEqual([
      { method: 'addComment', args: [12, `${NOTE_MARKER}\nDone by hand.`] },
      { method: 'closeIssue', args: [12, 'completed'] },
    ])
  })

  test('closes as not planned, with no comment', async () => {
    const host = open()
    expect((await ranni(host, ['close', '12', '--not-planned'])).code).toBe(0)
    expect(host.writes).toEqual([{ method: 'closeIssue', args: [12, 'not-planned'] }])
  })

  test('on a closed issue says so and writes nothing', async () => {
    for (const stdin of [undefined, ' \n']) {
      const host = shut()
      expect(await ranni(host, ['close', '12'], stdin)).toEqual({ code: 0, out: '#12 is already closed.\n', err: '' })
      expect(host.writes).toEqual([])
    }
  })

  test('on a closed issue says the text was not posted', async () => {
    const host = shut()
    expect(await ranni(host, ['close', '12'], 'Text')).toEqual({
      code: 0, out: '#12 is already closed. The text was not posted; ranni note works on a closed issue.\n', err: '',
    })
    expect(host.writes).toEqual([])
  })

  test('says the comment was posted when closing fails', async () => {
    const host = fakeHost({ issues: [{ number: 12 }], ...failing('closeIssue') })
    const r = await ranni(host, ['close', '12'], 'Text')
    expect(r.code).toBe(1)
    expect(r.err).toContain('The comment was posted on #12')
    expect(r.err).toContain('the issue was not closed')
    expect(r.err).toContain('Run ranni close 12 again without the text, so the note is not posted twice.')
    const skipped = fakeHost({ issues: [{ number: 12 }], ...failing('closeIssue') })
    expect((await ranni(skipped, ['close', '12', '--not-planned'], 'Text')).err).toContain('Run ranni close 12 --not-planned again without the text')
    const bare = fakeHost({ issues: [{ number: 12 }], ...failing('closeIssue') })
    expect((await ranni(bare, ['close', '12'])).err).toBe('ranni: No network.\n')
  })
})

describe('new', () => {
  test('creates an issue with its body from standard input', async () => {
    const host = fakeHost()
    const r = await ranni(host, ['new', 'A\ntitle'], 'Body\n\n')
    expect(r).toEqual({ code: 0, out: '#1  https://example.test/o/r/issues/1\n', err: '' })
    expect(host.writes).toEqual([{ method: 'createIssue', args: [{ title: 'A title', body: 'Body' }] }])
  })

  test('accepts no body, and --json prints the issue', async () => {
    const r = await ranni(fakeHost(), ['new', 'T', '--json'])
    expect(JSON.parse(r.out)).toMatchObject({ number: 1, title: 'T', body: '', state: 'open', trusted: true })
  })

  test('refuses an empty title or one over the limit', async () => {
    for (const [title, message] of [[' \n ', 'needs a title'], ['x'.repeat(257), 'title is 257 characters long, over the limit of 256']] as const) {
      const host = fakeHost()
      expect((await ranni(host, ['new', title], 'Body')).err).toContain(message)
      expect(host.writes).toEqual([])
    }
  })
})

describe('text over the limit', () => {
  const long = 'x'.repeat(65536)
  const marked = long.length + NOTE_MARKER.length + 1
  test.each([
    [['new', 'T'], long + 'x', 65537],
    [['note', '12'], long, marked],
    [['resume', '12'], long, marked],
    [['close', '12'], long, marked],
    [['wait', '12', 'Q?'], long, long.length + WAITING_MARKER.length + 5],
  ])('%j fails with the limit and the length, before any write', async (args, stdin, length) => {
    const host = open()
    const r = await ranni(host, args, stdin)
    expect(r.code).toBe(1)
    expect(r.err).toContain(`${length} characters long, over the limit of 65536`)
    expect(host.writes).toEqual([])
  })
})

describe('text that opens with a Ranni marker', () => {
  test.each([
    [['new', 'T'], '<!-- ranni:origin x:1 -->'],
    [['note', '12'], '\n  <!-- ranni:waiting -->'],
    [['wait', '12', 'Q?'], `${NOTE_MARKER}\nmore`],
    [['wait', '12', '<!-- ranni:note --> Q?'], 'Details'],
    [['resume', '12'], NOTE_MARKER],
    [['close', '12'], '<!-- ranni:reconcile -->'],
  ])('%j is refused before any write', async (args, stdin) => {
    const host = open()
    const r = await ranni(host, args, stdin)
    expect(r.code).toBe(1)
    expect(r.err).toContain('<!-- ranni:')
    expect(host.writes).toEqual([])
  })
})

describe('which issue', () => {
  const commands: string[][] = [['show'], ['note'], ['wait', 'Q?'], ['resume'], ['close']]
  test.each(commands)('%s refuses an unknown id and a pull request number', async (cmd, ...more) => {
    for (const id of ['99', '#13', '99999999999']) {
      const host = open()
      const r = await ranni(host, [cmd!, id, ...more], 'Text')
      expect(r).toEqual({ code: 1, out: '', err: `ranni: #${id.replace('#', '')} is not an issue of o/r.\n` })
      expect(host.writes).toEqual([])
    }
  })

  test.each([[['wait', '12', 'Q?']], [['resume', '12']]])('%j refuses a closed issue', async args => {
    const host = shut()
    expect(await ranni(host, args, 'Text')).toEqual({ code: 1, out: '', err: 'ranni: #12 is closed.\n' })
    expect(host.writes).toEqual([])
  })

  test('says when issues are turned off', async () => {
    for (const args of [['new', 'T'], ['note', '12']]) {
      const host = open()
      host.readRepository = async () => ({ defaultBranch: 'main', issuesEnabled: false })
      expect((await ranni(host, args, 'Text')).err).toBe('ranni: Issues are turned off in o/r.\n')
      expect(host.writes).toEqual([])
    }
  })
})

describe('show', () => {
  const host = () =>
    fakeHost({
      issues: [{ number: 12, title: 'A \x1b[31mtitle', trusted: false, author: 'stranger', body: 'one\r\n@dev · forged\x1b', state: 'closed' }],
      comments: { 12: [{ body: 'mine' }, { body: 'theirs\rhidden', author: 'other', trusted: false }] },
    })

  test('marks authors, puts (from outside) beside untrusted text and strips control characters', async () => {
    const { code, out } = await ranni(host(), ['show', '#12'])
    expect(code).toBe(0)
    const lines = out.split('\n')
    expect(lines[0]).toBe('#12  A [31mtitle')
    expect(lines[1]).toBe('closed · @stranger (from outside) · https://example.test/o/r/issues/12')
    expect(lines).toContain('    @dev · forged')
    expect(lines.find(l => l.startsWith('@dev'))).not.toContain('outside')
    expect(lines.find(l => l.startsWith('@other'))).toStartWith('@other (from outside) · ')
    expect(lines).toContain('    theirs')
    expect(lines).toContain('    hidden')
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f]/)
  })

  test('--json gives the issue and its comments, escaped', async () => {
    const h = fakeHost({ issues: [{ number: 12, body: 'a\u202e' }], comments: { 12: [{ body: 'c', trusted: false }] } })
    const { out } = await ranni(h, ['show', '12', '--json'])
    expect(out).toContain('a\\u202e')
    expect(JSON.parse(out)).toMatchObject({ number: 12, body: 'a\u202e', trusted: true, comments: [{ body: 'c', author: 'dev', trusted: false }] })
  })
})

describe('arguments', () => {
  test.each([
    [['show', '12', '--nope'], 'Unknown option --nope.'],
    [['note', '12', '--json'], 'Unknown option --json.'],
    [['close', '12', '--force'], 'Unknown option --force.'],
    [['show'], 'Usage: ranni show <id> [--json]'],
    [['new', 'two', 'words'], 'Usage: ranni new <title> [--json]'],
    [['wait', '12'], 'Usage: ranni wait <id> <question>'],
    [['note', 'abc'], '"abc" is not an issue id.'],
  ])('%j fails', async (args, message) => {
    const host = open()
    const r = await ranni(host, args, 'Text')
    expect(r.code).toBe(1)
    expect(r.err).toContain(message)
    expect(host.writes).toEqual([])
  })

  test('an unknown option says how to pass text that starts with a dash', async () => {
    expect((await ranni(open(), ['new', '-v is broken'])).err).toBe(
      'ranni: Unknown option -v is broken. Put -- before text that starts with a dash.\n',
    )
  })

  test('-- ends the options', async () => {
    const host = open()
    expect((await ranni(host, ['new', '--json', '--', '--json is broken'])).code).toBe(0)
    expect((await ranni(host, ['wait', '12', '--', '-1 or 0?'], 'Details')).code).toBe(0)
    expect(host.writes[0]!.args).toEqual([{ title: '--json is broken', body: '' }])
    expect(await comments(host)).toEqual([`${WAITING_MARKER}\n-1 or 0?\n\nDetails`])
  })

  test('the help names the commands', async () => {
    const { out } = await ranni(fakeHost(), ['--help'])
    for (const name of ['show <id>', 'new <title>', 'note <id>', 'wait <id> <question>', 'resume <id>', 'close <id> [--not-planned]']) {
      expect(out).toContain(`ranni ${name}`)
    }
  })
})

const SILENT = 'Standard input is open but nothing came. Pipe the text in, or run it with </dev/null when there is none.'

describe('standard input', () => {
  test('fails when nothing comes, and releases the stream', async () => {
    const stream = new PassThrough()
    await expect(readInput(stream, 20)).rejects.toThrow(SILENT)
    expect(stream.destroyed).toBe(true)
  })

  test('has no limit once a byte arrived', async () => {
    const stream = new PassThrough()
    const read = readInput(stream, 20)
    const bytes = Buffer.from('é!')
    stream.write(bytes.subarray(0, 1))
    await Bun.sleep(60)
    stream.end(bytes.subarray(1))
    expect(await read).toBe('é!')
  })

  test('that ends with nothing is empty, and one with no limit waits', async () => {
    const empty = new PassThrough()
    const read = readInput(empty, 1000)
    empty.end()
    expect(await read).toBe('')
    const slow = new PassThrough()
    const patient = readInput(slow)
    await Bun.sleep(30)
    slow.end('late')
    expect(await patient).toBe('late')
  })

  test.each([
    [['new', 'T'], 10_000],
    [['note', '12'], 10_000],
    [['wait', '12', 'Q?'], 10_000],
    [['resume', '12'], 10_000],
    [['close', '12'], 10_000],
    [['import'], undefined],
  ])('%j waits %p ms for the first byte, before the host is called', async (args, wait) => {
    const waits: unknown[] = []
    let connected = false
    const io = {
      out: () => {}, err: () => {},
      input: async (ms?: number) => {
        waits.push(ms)
        expect(connected).toBe(false)
        return undefined
      },
    }
    await main(args, '/proj', io, { run: fakeRunner({}), connect: async () => ((connected = true), open()) })
    expect(waits).toEqual([wait])
    expect(INPUT_WAIT_MS).toBe(10_000)
  })

  const spawn = (args: string[], waitMs: number) =>
    Bun.spawn([process.execPath, join(import.meta.dir, 'stdin-stub.ts'), String(waitMs), ...args], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    })

  test('a process with an open, silent pipe fails and ends, without calling the host', async () => {
    const p = spawn(['note', '12'], 100)
    expect(await p.exited).toBe(1)
    expect(await new Response(p.stderr).text()).toBe(`ranni: ${SILENT}\n`)
    expect(await new Response(p.stdout).text()).toBe('')
    p.stdin.end()
  })

  test('a process reads a slow writer to the end', async () => {
    const p = spawn(['note', '12'], 2000)
    p.stdin.write('first ')
    p.stdin.flush()
    await Bun.sleep(2300)
    p.stdin.write('second')
    p.stdin.end()
    expect(await p.exited).toBe(0)
    expect(await new Response(p.stdout).text()).toContain(JSON.stringify(`${NOTE_MARKER}\nfirst second`))
  }, 10_000)
})
