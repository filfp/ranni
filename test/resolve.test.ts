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

test.each([
  'git@github.com-work:o/r.git',
  'ssh://git@github.com-work/o/r.git',
])('ssh is asked about every SSH remote, dotted or not: %s', async url => {
  const run = fakeRunner({ ...origin(url), 'ssh -G github.com-work': ok('hostname github.com\n') })
  expect((await resolveRepo(run, '/x')).host).toBe('github.com')
})

test.each([
  ['fails', { 'ssh -G': fail('bad config', 255) }],
  ['is missing', {}],
])('the SSH host is used as written when ssh %s', async (_, ssh) => {
  const run = fakeRunner({ ...origin('git@github.com-work:o/r.git'), ...ssh })
  expect((await resolveRepo(run, '/x')).host).toBe('github.com-work')
})

test.each(['https://intranet/o/r.git', 'https://github.com/o/r.git'])('ssh is not asked about %s', async url => {
  const run = fakeRunner(origin(url))
  await resolveRepo(run, '/x')
  expect(run.calls.map(c => c.cmd)).toEqual(['git'])
})

test('SSH host names are lowercased, and ssh is asked about the name as written', async () => {
  const direct = fakeRunner(origin('git@GitHub.com:o/r.git'))
  expect((await resolveRepo(direct, '/x')).host).toBe('github.com')
  expect(direct.calls[1]).toEqual({ cmd: 'ssh', args: ['-G', 'GitHub.com'] })
  const alias = fakeRunner({ ...origin('git@Work:o/r'), 'ssh -G Work': ok('hostname SSH.GitHub.com\n') })
  expect((await resolveRepo(alias, '/x')).host).toBe('github.com')
})

const credentialRemotes = ['tok123:x-oauth-basic@github.com/o/r', 'user:tok123@github.com/o/r.git']

test.each(credentialRemotes)('a credential URL without a scheme is not a remote: %s', async url => {
  expect(parseRemote(url)).toBeUndefined()
  const e = (await resolveRepo(fakeRunner(origin(url)), '/x').catch((e: unknown) => e)) as HostError
  expect(e).toBeInstanceOf(HostError)
  expect(e.message).not.toContain('tok123')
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

test.each([
  ['git is not installed.', {}],
  [
    'This folder is not in a Git repository.',
    { 'git remote get-url origin': fail('fatal: not a git repository (or any of the parent directories): .git', 128) },
  ],
])('no-remote: %s', async (message, replies) => {
  const e = await resolveRepo(fakeRunner(replies), '/x').catch((e: unknown) => e)
  expect(e).toMatchObject({ kind: 'no-remote', message })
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

test("a provider's alias is read as the host it stands for, with no other name built in", async () => {
  const provider: HostProvider = {
    id: 'fake', matches: host => host === 'example.test', aliases: { 'ssh.example.test': 'example.test' },
    connect: async () => ({}) as HostService,
  }
  const run = fakeRunner(origin('ssh://git@ssh.example.test/o/r.git'))
  expect((await resolveRepo(run, '/x', [provider])).host).toBe('example.test')
  expect((await resolveRepo(fakeRunner(origin('ssh://git@ssh.github.com/o/r')), '/x', [provider])).host).toBe('ssh.github.com')
  expect((await resolveRepo(fakeRunner(origin('https://constructor/o/r')), '/x')).host).toBe('constructor')
  expect((await connector(run, {}, [provider])('/x'))).toEqual({} as HostService)
})
