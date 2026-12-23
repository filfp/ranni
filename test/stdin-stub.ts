/**
 * `ranni` as a real process reading a real standard input, with an in-memory host. The first argument is the
 * wait for the first byte, in milliseconds. It prints the writes, and ends only when nothing holds it open.
 */
import { main } from '../src/cli'
import { readInput } from '../src/input'
import { fakeHost } from './fake-host'
import { fakeRunner } from './fakes'

const [wait, ...args] = process.argv.slice(2)
const host = fakeHost({ issues: [{ number: 12 }] })
process.exitCode = await main(
  args,
  process.cwd(),
  { out: s => process.stdout.write(s), err: s => process.stderr.write(s), input: ms => readInput(process.stdin, ms) },
  {
    run: fakeRunner({}),
    inputWaitMs: Number(wait),
    connect: async () => {
      process.stdout.write('connected\n')
      return host
    },
  },
)
if (host.writes.length) process.stdout.write(JSON.stringify(host.writes))
