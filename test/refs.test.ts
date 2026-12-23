import { describe, expect, test } from 'bun:test'
import { branchIssue, declaredRefs, mentionedRefs, type RefContext } from '../src/refs'

const ctx: RefContext = {
  repo: { host: 'github.com', owner: 'o', name: 'r' },
  issueUrl: /https:\/\/github\.com\/(?<owner>[\w./-]+)\/(?<name>[\w.-]+)\/issues\/(?<number>\d+)/,
}
const nums = (t: string) => declaredRefs(t, ctx).map(r => [r.number, r.closes])

test('closing keywords', () => {
  expect(nums('Closes #12')).toEqual([[12, true]])
  expect(nums('fixed: #12')).toEqual([[12, true]])
  expect(nums('This resolves other/repo#7.')).toEqual([[7, true]])
  expect(nums('Closes https://github.com/o/r/issues/3')).toEqual([[3, true]])
  expect(nums('Closes #1, #2')).toEqual([[1, true]])
  expect(nums('Closes #1, closes #2')).toEqual([[1, true], [2, true]])
})
test('Refs lines tie without closing', () => expect(nums('Refs: #1, #2')).toEqual([[1, false], [2, false]]))
test('plain mentions, code and glued words declare nothing', () => {
  expect(nums('depends on #4')).toEqual([])
  expect(nums('```\nCloses #4\n```')).toEqual([])
  expect(nums('`Closes #4`')).toEqual([])
  expect(nums('discloses #4')).toEqual([])
})
test('one entry per issue and closes wins', () => {
  expect(nums('Refs: #1\n\nCloses #1')).toEqual([[1, true]])
  expect(nums('Closes #1\nRefs: #1')).toEqual([[1, true]])
})
test('owner and name compare without case', () => {
  expect(declaredRefs('Closes O/R#3, closes #3, fixes https://github.com/O/r/issues/3', ctx))
    .toEqual([{ owner: 'o', name: 'r', number: 3, closes: true }])
  expect(declaredRefs('Closes Other/Repo#3\nRefs: other/repo#3', ctx))
    .toEqual([{ owner: 'Other', name: 'Repo', number: 3, closes: true }])
})
test.each(['Closes #0', 'Closes #12abc', 'Closes abc#12', 'Closes ##12', 'Closes &#12;',
  'Closes https://github.com/o/r/issues/0', 'Closes https://github.com/o/r/issues/12abc'])('no reference in %s', t => {
  expect(nums(t)).toEqual([])
  expect(mentionedRefs(t, ctx)).toEqual([])
})
test('CRLF text', () => {
  expect(nums('Intro\r\n\r\nCloses #2\r\nRefs: #3\r\n')).toEqual([[2, true], [3, false]])
  expect(nums('```\r\nCloses #4\r\n```\r\nCloses #5')).toEqual([[5, true]])
})
test.each([
  '```\nCloses #4',
  '~~~~\n~~~\nCloses #4\n~~~~',
  '````\n```\nCloses #4\n````',
  '``` js\n``` not a closer\nCloses #4\n```',
  '> ```\n> Closes #4\n> ```',
  '- ```\n  Closes #4\n  ```',
  '`` a ` Closes #4 ``',
  'a `multi\nCloses #4\nline` span',
  '<!-- Closes #4 -->',
  '<!--\nCloses #4\n-->',
  '<!-- unclosed\nCloses #4',
  'Closes `x` #4',
])('hidden: %j', t => expect(nums(t)).toEqual([]))
test.each([
  '```\ncode\n```\nCloses #4',
  '> ```\n> code\n\nCloses #4',
  '- ```\n  code\nCloses #4',
  '<!--\n```\n-->\nCloses #4',
  'a ` stray\n\nCloses #4 and ` another',
  'inline ```x``` then Closes #4',
])('visible after code: %j', t => expect(nums(t)).toEqual([[4, true]]))
test.each([
  ['- Refs: #4', false],
  ['- Refs #4', false],
  ['* Refs #5', false, 5],
  ['**Refs:** #4', false],
  ['- **Refs**: #4', false],
  ['- [ ] Refs #4', false],
  ['_Refs #4_', false],
  ['**Closes:** #4', true],
  ['**Closes** #4', true],
  ['__Closes__ #4', true],
  ['Closes **#4**', true],
  ['Closes: **#4**', true],
  ['_Closes #4_', true],
  ['__Closes #4__', true],
  ['- Changes\n\n    - Closes #4', true],
  ['- Changes\n\n\t- Closes #4', true],
  ['1. Done\n\n    Refs: #4', false],
  ['1. a\n\n    Closes #4', true],
  ['Closes [#4](https://github.com/o/r/issues/4)', true],
  ['Closes <https://github.com/o/r/issues/4>', true],
  ['**Closes** [**#4**](https://github.com/o/r/issues/4).', true],
] as [string, boolean, number?][])('hand-written form %j', (text, closes, number = 4) => {
  expect(nums(text)).toEqual([[number, closes]])
})
test('underscores inside a name stay', () => {
  expect(declaredRefs('Closes o/__init__#3, closes my_org/a_b#4', ctx).map(r => `${r.owner}/${r.name}`))
    .toEqual(['o/__init__', 'my_org/a_b'])
  expect(nums('Closes #12_abc')).toEqual([])
})
test('a Markdown link is judged by its target', () => {
  const line = '* bug fix, closes [#123](https://github.com/other/lib/issues/123)'
  const other = [{ owner: 'other', name: 'lib', number: 123, closes: true }]
  expect(declaredRefs(line, ctx)).toEqual(other)
  expect(mentionedRefs(line, ctx)).toEqual(other)
  expect(nums('Closes [#4](https://github.com/o/r/issues/5)')).toEqual([[5, true]])
  expect(nums('Closes [the [old] bug](<https://github.com/o/r/issues/5> "#4")')).toEqual([[5, true]])
})
test.each([
  '- Fixed [#9](https://github.com/other/lib/pull/9)',
  'Closes [#4](https://jira.example/4)',
  'Closes [#4](https://en.example/a_(b) "t")',
  'Refs: [#4](../4)',
  '[closes #4](https://github.com/o/r/pull/4)',
])('a link elsewhere gives nothing: %s', t => {
  expect(nums(t)).toEqual([])
  expect(mentionedRefs(t, ctx)).toEqual([])
})
test.each(['fix * #4', 'the fix _ #4', 'fix ** #4', '- Refs to #4 are broken', '- refs/heads/main breaks #4', 'Refs see #4'])(
  'declares nothing: %s', t => expect(nums(t)).toEqual([]))
test('a Refs line starts with a reference', () => {
  expect(nums('Refs:#1, other/repo#2')).toEqual([[1, false], [2, false]])
  expect(nums('Refs https://github.com/o/r/issues/3, #4')).toEqual([[3, false], [4, false]])
})
test('mentions', () => {
  expect(mentionedRefs('see #4, (o/x#5) and https://github.com/o/r/issues/6#issuecomment-1 `#7` https://a.io/p#8', ctx))
    .toEqual([
      { owner: 'o', name: 'r', number: 4, closes: false },
      { owner: 'o', name: 'x', number: 5, closes: false },
      { owner: 'o', name: 'r', number: 6, closes: false },
    ])
})
test('branches', () => {
  expect(branchIssue('issue/123-push')).toBe(123)
  expect(branchIssue('me/issue/123')).toBe(123)
  expect(branchIssue('issue/123abc')).toBeUndefined()
  expect(branchIssue('2026-12-22-notes')).toBeUndefined()
  expect(branchIssue('issue/0-x')).toBeUndefined()
  expect(branchIssue('tissue/1')).toBeUndefined()
})
describe('hostile input', () => {
  const units = ['a', 'a/', '#1', 'close ', 'close:', '`', '` ', '<!--', '<pre>', '\\', '> ', '\n', '```\n', ' ', 'https://github.com/a/', '*', '_', '**a', 'a_', '- ', '- [ ] ', '[#1](', '[#1](()', '[a](x "', '[[', '[a [b] ', 'refs ', '[a', '<http://', '``a']
  test.each(units)('200,000 characters of %j return quickly', unit => {
    const long = unit.repeat(Math.ceil(200_000 / unit.length))
    const start = performance.now()
    for (const t of [long, `close${long}x`, `a${long}a`, `[a](${long}`, `[${long}`, `Refs ${long}`, `${'`'.repeat(100_000)}${long}\u2028\``, `${long}\n\`\`\``]) {
      declaredRefs(t, ctx)
      mentionedRefs(t, ctx)
      branchIssue(t)
    }
    expect(performance.now() - start).toBeLessThan(1500)
  })
})
