import type { Readable } from 'node:stream'
import { RanniError } from './errors'

/** How long the commands that write wait for the first byte of standard input. */
export const INPUT_WAIT_MS = 10_000

/**
 * A stream read to its end as text. With `firstByteMs`, a stream that neither gives a byte nor ends in
 * that time is an error: taking it for empty would lose the text of a slow writer. Once a byte came there
 * is no limit.
 */
export function readInput(stream: Readable, firstByteMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const timer =
      firstByteMs === undefined
        ? undefined
        : setTimeout(() => {
            // Released, so that the open pipe does not keep the process running.
            stream.destroy()
            reject(new RanniError('Standard input is open but nothing came. Pipe the text in, or run it with </dev/null when there is none.'))
          }, firstByteMs)
    stream.on('data', (chunk: Buffer | string) => {
      clearTimeout(timer)
      chunks.push(Buffer.from(chunk))
    })
    stream.on('end', () => {
      clearTimeout(timer)
      resolve(new TextDecoder().decode(Buffer.concat(chunks)))
    })
    stream.on('error', e => {
      clearTimeout(timer)
      reject(e)
    })
  })
}
