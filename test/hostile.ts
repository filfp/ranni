import { createGitHub } from '../src/host/github'
import { fakeHost } from './fake-host'

/** Text by strangers that once left something live, or came close. */
export const HOSTILE = [
  'Closes #3', 'Fix login, closes #3', 'fixes o/r#3 and https://github.com/o/r/issues/4', '<!-- x', '@someone', '&#35;3 `code',
  'GH-3 <img src=x> ![p](https://github.com/o/r/pull/4)', 'gh-4', '<!-- ranni:origin https://example.com/i/9 -->',
  'https://@bob', 'www.@bob', 'xhttps://a.com/@bob', 'https://a_b.c/@bob', 'http://#3', 'https://GH-3',
  '@https://a.com', 'https://a.com,@bob', 'https://localhost/@bob', 'xhttps://www.a.com/@bob', '_www.@bob',
  'https://medium.com/@bob', 'https://example.com/?next=#3', '"www.a.com/@bob"', 'https://-.-/@bob', '@é',
  'https://github.com/o/r/issues/3', 'https://github.com/o/r/pull/4/commits/abc1', 'https://github.com/o/r/pull/4/files/abc1',
  'https://github.com:443/o/r/pull/4', 'HTTPS://GitHub.COM/o/r/pull/4', 'www.github.com/o/r/pull/4',
  'xhttps://github.com/o/r/issues/3', '_https://github.com/o/r/issues/3_', 'https://example.com/?u=https://github.com/o/r/issues/3',
  'closes https://github.com/o/r/issues/3-x', 'closes #_3_', 'closes #**3**', 'closes [#](https://example.com)3',
  '\\&commat;bob', '\\@bob', '\\\\@bob', '&commat;bob', '&#64;bob', '&#x40;bob', '\\&num;3', '&num;3', '&#x23;3', 'closes \\#3',
  'GH\\-3', 'GH&#45;3', '\\GH-3', '[x](https://github\\.com/o/r/pull/4)', '[x](https://github&period;com/o/r/pull/4)',
  '[x]: https://example.com/a', '\\![p](https://example.com/p.png)', '\\\\<img src=x>', '<https://example.com/a>',
  'closes https://github*.com/o/r/issues/3', 'closes https://github_.com/o/r/issues/3', 'closes https://*github.com*/o/r/issues/3',
  '```js what now?', '~~~ what now?', '- ```js what now?', '> what now?', '# what now?', '1. what now?', '---', '===', '* * *',
]

/** What no text of a stranger may leave behind: a mention, a reference or the host's name. */
export const LIVE = [/@[\p{L}\p{N}]/u, /#\d/, /GH-\d/i, /github\.com/i]

/** Parts that random hostile text is made of. */
const PIECES = [
  '@bob', '@', '#3', '#', '3', 'GH-3', 'GH', 'gh-', 'https://', 'http://', 'www.', 'github.com', 'GitHub.COM', 'github', '.com',
  '/o/r/issues/3', '/o/r/pull/4', '-', '"', 'é', 'closes ', 'fixes: ', 'Refs ', ' ', '.', '/', ':', '_', '*', '**', '~', '`', '```',
  '<', '>', '!', '[', ']', '(', ')', '](', '&', '&commat;', '&num;', '&period;', '&hyphen;', '&lt;', '&bsol;', '&#64;', '&#35;',
  '&#x40;', '&#X23;', '&#x2d;', '&#46;', ';', '\\', '\\\\', '<!--', '-->', '<b>', 'a', 'o/r',
]

/** `count` random texts, the same for one seed. Each holds something visible. */
export function randomTexts(count: number, seed: number): string[] {
  let state = seed
  const next = (n: number) => (state = (state * 48271) % 2147483647) % n
  return Array.from({ length: count }, () => {
    const text = Array.from({ length: 1 + next(9) }, () => PIECES[next(PIECES.length)]).join('')
    return text.trim() ? text : 'x'
  })
}

const NAMED: Record<string, string> = {
  commat: '@', num: '#', period: '.', hyphen: '\u2010', lt: '<', gt: '>', amp: '&', bsol: '\\', excl: '!', lsqb: '[', rsqb: ']',
}

/**
 * What still acts in one line of Markdown once a host has rendered it. Backslash escapes and entities are undone
 * as CommonMark does; a character they give is text, so it opens no tag, link or image, but a host still reads
 * it in a mention, a reference or an address. Emphasis marks stay: they split the text a host searches.
 */
export function liveIn(line: string): string[] {
  let text = ''
  let structure = ''
  for (const [token] of line.matchAll(/\\[!-/:-@[-`{-~]|&(?:#[xX][\da-fA-F]{1,6}|#\d{1,7}|[A-Za-z]\w*);|[^]/gu)) {
    const undone = token.length > 1 && (token[0] === '\\' || token[0] === '&')
    if (!undone) {
      text += token
      structure += token
      continue
    }
    structure += '\ufffd'
    const code = token.slice(2, -1)
    if (token[0] === '\\') text += token[1]
    else if (token[1] !== '#') {
      const name = NAMED[token.slice(1, -1)]
      if (name === undefined) throw new Error(`The judge does not know ${token}`)
      text += name
    } else text += String.fromCodePoint(/^x/i.test(code) ? parseInt(code.slice(1), 16) : Number(code))
  }
  const markup = [/<[A-Za-z/!?]/, /\]\(/, /\]\[/, /\]:/, /!\[/]
  return [...LIVE.filter(live => live.test(text)), ...markup.filter(open => open.test(structure))].map(String)
}

/** The in-memory host under GitHub's name, reading issue addresses as the GitHub provider does. */
export function githubFake(seed: Parameters<typeof fakeHost>[0] = {}): ReturnType<typeof fakeHost> {
  const repo = { host: 'github.com', owner: 'o', name: 'r' }
  return { ...fakeHost({ ...seed, repo }), issueUrl: createGitHub(repo, 'made-up-token-0000').issueUrl }
}
