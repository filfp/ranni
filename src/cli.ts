import { readFileSync } from 'node:fs'
import { RanniError } from './errors'
import { runInit } from './init'
import type { Io } from './init'
import { renderImport, runImport } from './import'
import { renderHuman } from './render'
import { run } from './runner'
import { buildStatus } from './status'

const HELP = `ranni: the work frontier agents leave behind

Usage:
  ranni init [--kind <kind>]              Declare the work kind in relic.yaml, name it in the shared
                                          ranni.md, and install the Ranni skill (default kind: ticket)
  ranni status [id...] [--json] [--kind <kind>]
                                          Board derived from Relic, Git and the Git host
                                          (default kind: the one ranni.md names, else work)
  adapter | ranni import [--dry-run] [--json] [--kind <kind>]
                                          Create work items from JSON Lines on standard input
                                          (origin, title, body, waiting); skip origins already present
  ranni --help | --version
`


export async function main(argv: string[], cwd: string, io: Io): Promise<number> {
  const [cmd, ...rest] = argv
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
        let kind: string | undefined
        const ids: string[] = []
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]
          if (a === '--json') json = true
          else if (a === '--kind') {
            const v = rest[++i]
            if (!v || v.startsWith('-')) throw new RanniError('--kind needs a value.')
            kind = v
          } else if (a.startsWith('--kind=')) kind = a.slice('--kind='.length)
          else if (a.startsWith('-')) throw new RanniError(`Unknown option ${a}.`)
          else ids.push(a)
        }
        const model = await buildStatus(
          { run, now: new Date(), cwd },
          { kind, ids },
        )
        io.out(json ? JSON.stringify(model, null, 2) + '\n' : renderHuman(model))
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
