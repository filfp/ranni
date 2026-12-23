import { readFileSync } from 'node:fs'
import { runCheck } from './check'
import { RanniError } from './errors'
import { runStart, runSubmit } from './flow'
import { runCommitMsg } from './hook'
import { connector, type Connect } from './host/resolve'
import { runInit } from './init'
import type { Io } from './init'
import { renderImport, runImport } from './import'
import { INPUT_WAIT_MS } from './input'
import { closeItem, createItem, noteItem, resumeItem, showItem, waitItem } from './item'
import { reconcileFailed, renderReconcile, runReconcile } from './reconcile'
import { printable, renderHuman, renderItem, renderJson } from './render'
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
  ranni start <id> [--from <branch>]      Create or switch to the issue's branch and install the commit hook
  ranni submit [--part] [--base <branch>] [--title <title>] [--draft]
                                          Push the branch and open its pull request, with 'Closes #id'
                                          ('Refs #id' with --part); its body from standard input
  ranni check --pr <n>                    Fail a pull request that names no open issue, or a waiting one
  ranni reconcile [--dry-run] [--json]    Stop waiting where a question was answered, and close the
                                          issues whose work landed
  ranni hook commit-msg <file>            Run by the commit hook: add 'Refs: #id' from the branch name
  adapter | ranni import [--dry-run] [--json]
                                          Create issues from JSON Lines on standard input (origin,
                                          title, body, waiting, into); skip origins already there
  ranni --help | --version

Put -- before text that starts with a dash. A title that does is written --title=<title>.
`

/** Splits a command's arguments into its `count` words, the flags it takes and the values of its `options`. */
function parseArgs(args: string[], usage: string, count: number, flags: string[] = [], options: string[] = []) {
  const words: string[] = []
  const given = new Set<string>()
  const values: Record<string, string | undefined> = {}
  let reading = true
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const equals = a.indexOf('=')
    const name = equals < 0 ? a : a.slice(0, equals)
    if (reading && a === '--') reading = false
    else if (reading && options.includes(name)) {
      // A value that starts with a dash is taken only when written --name=value.
      const value = equals < 0 ? args[++i] : a.slice(equals + 1)
      if (!value || (equals < 0 && value.startsWith('-'))) throw new RanniError(`${name} needs a value.`)
      values[name] = value
    } else if (reading && flags.includes(a)) given.add(a)
    else if (reading && a.startsWith('-')) throw new RanniError(`Unknown option ${a}. Put -- before text that starts with a dash.`)
    else words.push(a)
  }
  if (words.length !== count) throw new RanniError(`Usage: ranni ${usage}`)
  return { words, given, values }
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
      case 'start': {
        const { words, values } = parseArgs(rest, 'start <id> [--from <branch>]', 1, [], ['--from'])
        const id = parseId(words[0]!)
        const { branch, created, hook } = await runStart({ ...deps, now: new Date(), cwd }, { id, from: values['--from'] })
        io.out(`${created ? 'Created' : 'Switched to'} branch ${printable(branch)}.\n`)
        if (!created && values['--from'] !== undefined) io.out('--from was not used: the branch already exists.\n')
        if (hook === 'installed') io.out('Installed the commit-msg hook.\n')
        else if (hook !== 'present') io.out(`The commit-msg hook was not installed. Add this line to it by hand:\n  ${hook.manual}\n`)
        return 0
      }
      case 'submit': {
        const usage = 'submit [--part] [--base <branch>] [--title <title>] [--draft]'
        const { given, values } = parseArgs(rest, usage, 0, ['--part', '--draft'], ['--base', '--title'])
        const options = { part: given.has('--part'), draft: given.has('--draft'), base: values['--base'], title: values['--title'] }
        const body = await text()
        const pr = await runSubmit({ ...deps, now: new Date(), cwd }, options, body ?? '')
        io.out(`${pr.created ? 'Opened' : 'Already open:'} #${pr.number}  ${printable(pr.url)}\n`)
        if (pr.added) io.out(`Added "${pr.added}" to its description.\n`)
        if (pr.stillCloses !== undefined) io.out(`Its description still closes #${pr.stillCloses}, although --part was given.\n`)
        if (pr.textDropped) io.out('The text was not added: the pull request already exists.\n')
        const unused = ['--base', '--title', '--draft'].filter(name => given.has(name) || values[name] !== undefined)
        if (!pr.created && unused.length) io.out(`Not used, as the pull request was already open: ${unused.join(', ')}.\n`)
        return 0
      }
      case 'check': {
        const usage = 'check --pr <n>'
        const id = parseArgs(rest, usage, 0, [], ['--pr']).values['--pr']
        if (id === undefined) throw new RanniError(`Usage: ranni ${usage}`)
        const result = await runCheck(await deps.connect(cwd), parseId(id))
        io.out(`${printable(result.ok ? result.why : result.reason)}\n`)
        return result.ok ? 0 : 1
      }
      case 'reconcile': {
        const { given } = parseArgs(rest, 'reconcile [--dry-run] [--json]', 0, ['--dry-run', '--json'])
        const model = await runReconcile({ ...deps, now: new Date(), cwd }, { dryRun: given.has('--dry-run') })
        io.out(given.has('--json') ? renderJson(model) : renderReconcile(model))
        return reconcileFailed(model) ? 1 : 0
      }
      case 'hook': {
        const [name, file] = parseArgs(rest, 'hook commit-msg <file>', 2).words
        if (name !== 'commit-msg') throw new RanniError(`Unknown hook "${name}".`)
        await runCommitMsg(deps.run, cwd, file!)
        return 0
      }
      case 'import': {
        const { given } = parseArgs(rest, 'import [--dry-run] [--json]', 0, ['--dry-run', '--json'])
        // An adapter may take long to print, so there is no time limit here.
        const input = await io.input?.()
        if (input === undefined) throw new RanniError('ranni import reads JSON Lines from standard input; pipe an adapter into it.')
        const model = await runImport({ ...deps, now: new Date(), cwd }, { dryRun: given.has('--dry-run') }, input)
        io.out(given.has('--json') ? renderJson(model) : renderImport(model))
        return model.results.some(r => r.outcome === 'invalid' || r.outcome === 'failed') ? 1 : 0
      }
      default:
        throw new RanniError(`Unknown command "${cmd}". Try ranni --help.`)
    }
  } catch (e) {
    if (e instanceof RanniError) {
      io.err(`ranni: ${e.message.split('\n').map(printable).join('\n')}\n`)
      return 1
    }
    throw e
  }
}
