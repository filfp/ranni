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
]

/** What no text of a stranger may leave behind: a mention, a reference or the host's name. */
export const LIVE = [/@[\p{L}\p{N}]/u, /#\d/, /GH-\d/i, /github\.com/i]

/** The in-memory host under GitHub's name, reading issue addresses as the GitHub provider does. */
export function githubFake(seed: Parameters<typeof fakeHost>[0] = {}): ReturnType<typeof fakeHost> {
  const repo = { host: 'github.com', owner: 'o', name: 'r' }
  return { ...fakeHost({ ...seed, repo }), issueUrl: createGitHub(repo, 'made-up-token-0000').issueUrl }
}
