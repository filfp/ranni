import { readFileSync } from 'node:fs'
import { RanniError } from './errors'
import { connector, type Connect } from './host/resolve'
import { runInit } from './init'
import type { Io } from './init'
import { renderImport, runImport } from './import'
import { INPUT_WAIT_MS } from './input'
import { closeItem, createItem, noteItem, resumeItem, showItem, waitItem } from './item'
import { renderHuman, renderItem, renderJson } from './render'
import { run, type Runner } from './runner'
import { buildStatus, parseId } from './status'

const HELP = `ranni: the work frontier agents leave behind

Usage:
  ranni init [--kind <kind>]              Declare the work kind in relic.yaml, name it in the shared
                                          ranni.md, and install the Ranni skill (default kind: ticket)
  ranni status [id...] [--json]           Board derived from the Git host's issues, Git and pull
                                          requests (an id is 123 or '#123')
  ranni show <id> [--json]                An issue and its comments
  ranni new <title> [--json]              Create an issue; its body from standard input
  ranni note <id>                         Comment a note from standard input
  ranni wait <id> <question>              Ask a question; its context from standard input
  ranni resume <id>                       Stop waiting; comment standard input when given
  ranni close <id> [--not-planned]        Close an issue; comment standard input when given
  adapter | ranni import [--dry-run] [--json] [--kind <kind>]
                                          Create work items from JSON Lines on standard input
                                          (origin, title, body, waiting); skip origins already present
  ranni --help | --version
`

/** Splits a command's arguments into its `count` words and the flags it takes. */
function parseArgs(args: string[], usage: string, count: number, flags: string[] = []) {
  const words: string[] = []
  const given = new Set<string>()
  let options = true
  for (const a of args) {
    if (options && a === '--') options = false
    else if (options && flags.includes(a)) given.add(a)
    else if (options && a.startsWith('-')) throw new RanniError(`Unknown option ${a}. Put -- before text that starts with a dash.`)
    else words.push(a)
  }
  if (words.length !== count) throw new RanniError(`Usage: ranni ${usage}`)
  return { words, given }
}

export async function main(
  argv: string[],
  cwd: string,
  io: Io,
  // Tests pass their own.
  deps: { run: Runner; connect: Connect; inputWaitMs?: number } = { run, connect: connector(run, process.env) },
): Promise<number> {
  const [cmd, ...rest] = argv
  // Read before the host is called, so that a command that gets no input has done nothing.
  const text = async () => io.input?.(deps.inputWaitMs ?? INPUT_WAIT_MS)
  try {
    switch (cmd) {
      case undefined:
      case '-h':
      case '--help':
      case 'help':
        io.out(HELP)
        return cmd === undefined ? 1 : 0
      case '-V':
      case '--version': {
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
        io.out(`${pkg.version}\n`)
        return 0
      }
      case 'init': {
        let kind: string | undefined
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]
          if (a === '--kind') {
            const v = rest[++i]
            if (!v || v.startsWith('-')) throw new RanniError('--kind needs a value.')
            kind = v
          } else if (a.startsWith('--kind=')) kind = a.slice('--kind='.length)
          else throw new RanniError(`ranni init takes only --kind (got "${a}").`)
        }
        return runInit(cwd, io, undefined, kind)
      }
      case 'status': {
        let json = false
        const ids: number[] = []
        for (const a of rest) {
          if (a === '--json') json = true
          else if (a.startsWith('-')) throw new RanniError(`Unknown option ${a}.`)
          else ids.push(parseId(a))
        }
        const model = await buildStatus({ ...deps, now: new Date(), cwd }, ids)
        io.out(json ? renderJson(model) : renderHuman(model))
        return 0
      }
      case 'show': {
        const { words, given } = parseArgs(rest, 'show <id> [--json]', 1, ['--json'])
        const number = parseId(words[0]!)
        const item = await showItem(await deps.connect(cwd), number)
        io.out(given.has('--json') ? renderJson(item) : renderItem(item))
        return 0
      }
      case 'new': {
        const { words, given } = parseArgs(rest, 'new <title> [--json]', 1, ['--json'])
        const body = await text()
        const issue = await createItem(await deps.connect(cwd), words[0]!, body)
        io.out(given.has('--json') ? renderJson(issue) : `#${issue.number}  ${issue.url}\n`)
        return 0
      }
      case 'note': {
        const number = parseId(parseArgs(rest, 'note <id>', 1).words[0]!)
        const note = await text()
        const { url } = await noteItem(await deps.connect(cwd), number, note)
        io.out(`Noted on #${number}: ${url}\n`)
        return 0
      }
      case 'wait': {
        const [id, question] = parseArgs(rest, 'wait <id> <question>', 2).words
        const number = parseId(id!)
        const details = await text()
        const { url } = await waitItem(await deps.connect(cwd), number, question!, details)
        io.out(`#${number} is waiting: ${url}\n`)
        return 0
      }
      case 'resume': {
        const number = parseId(parseArgs(rest, 'resume <id>', 1).words[0]!)
        const note = await text()
        await resumeItem(await deps.connect(cwd), number, note)
        io.out(`#${number} is not waiting.\n`)
        return 0
      }
      case 'close': {
        const { words, given } = parseArgs(rest, 'close <id> [--not-planned]', 1, ['--not-planned'])
        const number = parseId(words[0]!)
        const reason = given.has('--not-planned') ? 'not-planned' : 'completed'
        const note = await text()
        const { alreadyClosed, textDropped } = await closeItem(await deps.connect(cwd), number, reason, note)
        const dropped = textDropped ? ' The text was not posted; ranni note works on a closed issue.' : ''
        io.out(alreadyClosed ? `#${number} is already closed.${dropped}\n` : `Closed #${number}.\n`)
        return 0
      }
      case 'import': {
        let json = false
        let dryRun = false
        let kind: string | undefined
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]
          if (a === '--json') json = true
          else if (a === '--dry-run') dryRun = true
          else if (a === '--kind') {
            const v = rest[++i]
            if (!v || v.startsWith('-')) throw new RanniError('--kind needs a value.')
            kind = v
          } else if (a.startsWith('--kind=')) kind = a.slice('--kind='.length)
          else throw new RanniError(`ranni import takes only --dry-run, --json and --kind (got "${a}").`)
        }
        const input = await io.input?.()
        if (input === undefined) throw new RanniError('ranni import reads JSON Lines from standard input; pipe an adapter into it.')
        const model = await runImport({ run, now: new Date(), cwd }, { kind, dryRun }, input)
        io.out(json ? JSON.stringify(model, null, 2) + '\n' : renderImport(model))
        return model.results.some(r => r.outcome === 'invalid') ? 1 : 0
      }
      default:
        throw new RanniError(`Unknown command "${cmd}". Try ranni --help.`)
    }
  } catch (e) {
    if (e instanceof RanniError) {
      io.err(`ranni: ${e.message}\n`)
      return 1
    }
    throw e
  }
}
