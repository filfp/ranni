import { main } from './cli'
import { readInput } from './input'

const code = await main(process.argv.slice(2), process.cwd(), {
  out: s => process.stdout.write(s),
  err: s => process.stderr.write(s),
  input: async firstByteMs => (process.stdin.isTTY ? undefined : await readInput(process.stdin, firstByteMs)),
})
process.exit(code)
