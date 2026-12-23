import { describe, expect, test } from 'bun:test'
import { connector, parseRemote, providerFor, resolveRepo } from '../src/host/resolve'
import { HostError, type HostProvider, type HostService, type RepoRef } from '../src/host/types'
import { fail, fakeRunner, ok } from './fakes'

test.each([
  ['https://github.com/o/r.git', { host: 'github.com', owner: 'o', name: 'r' }],
  ['https://user@github.com/o/r', { host: 'github.com', owner: 'o', name: 'r' }],
  ['git@github.com:o/r.git', { host: 'github.com', owner: 'o', name: 'r' }],
  ['ssh://git@ssh.github.com:443/o/r.git', { host: 'ssh.github.com', owner: 'o', name: 'r' }],
  ['git@gitlab.com:group/sub/r.git', { host: 'gitlab.com', owner: 'group/sub', name: 'r' }],
])('parseRemote %s', (url, want) => expect(parseRemote(url)).toEqual(want))

test('a local path is not a host remote', () => expect(parseRemote('/srv/r.git')).toBeUndefined())

test.each(['../r', 'file:///srv/o/r.git', 'C:\\repos\\o\\r', 'https://github.com/only', ''])(
  'parseRemote rejects %p',
  url => expect(parseRemote(url)).toBeUndefined(),
)

const origin = (url: string) => ({ 'git remote get-url origin': ok(`${url}\n`) })

test('an SSH alias resolves to its real host', async () => {
  const run = fakeRunner({ 'git remote get-url origin': ok('git@work:o/r.git\n'), 'ssh -G work': ok('user git\nhostname github.com\n') })
  expect((await resolveRepo(run, '/x')).host).toBe('github.com')
})

test('ssh.github.com is github.com, also behind an alias', async () => {
  const direct = fakeRunner(origin('ssh://git@ssh.github.com:443/o/r.git'))
  expect((await resolveRepo(direct, '/x')).host).toBe('github.com')
  const alias = fakeRunner({ ...origin('git@work:o/r'), 'ssh -G work': ok('hostname ssh.github.com\n') })
  expect((await resolveRepo(alias, '/x')).host).toBe('github.com')
})

test.each(['git@github.com:o/r.git', 'https://intranet/o/r.git'])('ssh is not asked about %s', async url => {
  const run = fakeRunner(origin(url))
  await resolveRepo(run, '/x')
  expect(run.calls.map(c => c.cmd)).toEqual(['git'])
})

test('a host starting with a dash never reaches ssh', async () => {
  const run = fakeRunner(origin('ssh://-oProxyCommand=x/o/r'))
  await expect(resolveRepo(run, '/x')).rejects.toThrow('starts with "-"')
  expect(run.calls.map(c => c.cmd)).toEqual(['git'])
})

test('no origin remote', async () => {
  const run = fakeRunner({ 'git remote get-url origin': fail("error: No such remote 'origin'", 2) })
  const e = await resolveRepo(run, '/x').catch((e: unknown) => e)
  expect(e).toBeInstanceOf(HostError)
  expect(e).toMatchObject({ kind: 'no-remote', message: 'This repository has no origin remote.' })
})

test('an unreadable remote is unsupported, and its URL is not repeated', async () => {
  const run = fakeRunner(origin('https://user:secret@example.org/only'))
  const e = (await resolveRepo(run, '/x').catch((e: unknown) => e)) as HostError
  expect(e.kind).toBe('unsupported')
  expect(e.message).not.toContain('secret')
})

test('an unsupported host is named', () =>
  expect(() => providerFor('example.org', [])).toThrow('Ranni does not support example.org yet'))

describe('connector', () => {
  test('connects the matching provider with the repository and its dependencies', async () => {
    const service = {} as HostService
    const seen: { repo: RepoRef; env: Record<string, string | undefined> }[] = []
    const provider: HostProvider = {
      id: 'fake',
      matches: host => host === 'example.test',
      connect: async (repo, deps) => {
        seen.push({ repo, env: deps.env })
        return service
      },
    }
    const connect = connector(fakeRunner(origin('https://example.test/o/r.git')), { A: '1' }, [provider])
    expect(await connect('/x')).toBe(service)
    expect(seen).toEqual([{ repo: { host: 'example.test', owner: 'o', name: 'r' }, env: { A: '1' } }])
  })
})
