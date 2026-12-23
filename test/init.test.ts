import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { NO_ISSUE_LABEL } from '../src/check'
import { main } from '../src/cli'
import { github } from '../src/host/github'
import { RanniError } from '../src/errors'
import { HostError, type HostProvider, type HostService } from '../src/host/types'
import { runInit, templateDir } from '../src/init'
import { WAITING_LABEL } from '../src/item'
import { fakeHost } from './fake-host'
import { gitRunner, initRepo, tempDir } from './repo'

const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const WORKFLOW = '.github/workflows/ranni.yml'

type Fake = ReturnType<typeof fakeHost>

const githubHost = (seed: Parameters<typeof fakeHost>[0] = {}) =>
  fakeHost({ repo: { host: 'github.com', owner: 'o', name: 'r' }, ...seed })

async function setup(host: Fake = githubHost()) {
  const run = gitRunner()
  const dir = await initRepo(run)
  const init = async (o: { workflow?: boolean; cwd?: string; providers?: HostProvider[]; connect?: () => Promise<HostService> } = {}) => {
    const out = { out: '', err: '' }
    let code = 1
    try {
      code = await runInit(
        { run, connect: o.connect ?? (async () => host), now: new Date(), cwd: o.cwd ?? dir },
        { out: s => void (out.out += s), err: s => void (out.err += s) },
        { workflow: o.workflow ?? true },
        undefined,
        o.providers,
      )
    } catch (e) {
      if (!(e instanceof RanniError)) throw e
      out.err += `ranni: ${e.message}\n`
    }
    return { code, ...out }
  }
  return { run, dir, host, init }
}

const put = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), text)
}
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8')

/** Every file of the working tree and the hook, with its text. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (at: string) => {
    for (const name of readdirSync(join(dir, at))) {
      if (name === '.git') continue
      const path = at ? `${at}/${name}` : name
      const stat = lstatSync(join(dir, path))
      if (stat.isDirectory()) walk(path)
      else files[path] = stat.isSymbolicLink() ? 'link' : read(dir, path)
    }
  }
  walk('')
  if (existsSync(join(dir, '.git/hooks/commit-msg'))) files.hook = read(dir, '.git/hooks/commit-msg')
  return files
}

const template = () => ({
  skill: readFileSync(join(templateDir(), 'SKILL.md'), 'utf8'),
  questions: readFileSync(join(templateDir(), 'references/questions.md'), 'utf8'),
})

describe('runInit', () => {
  test('creates the labels, the workflow, the skill and the hook, from a subfolder too', async () => {
    const { dir, host, init } = await setup()
    mkdirSync(join(dir, 'src/deep'), { recursive: true })
    const r = await init({ cwd: join(dir, 'src/deep') })
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(host.writes).toEqual([
      { method: 'ensureLabel', args: [WAITING_LABEL] },
      { method: 'ensureLabel', args: [NO_ISSUE_LABEL] },
    ])
    expect(read(dir, '.claude/skills/ranni/SKILL.md')).toBe(template().skill)
    expect(read(dir, '.claude/skills/ranni/references/questions.md')).toBe(template().questions)
    expect(read(dir, WORKFLOW)).toBe(github.workflow!({ defaultBranch: 'main', version: VERSION }).text)
    expect(statSync(join(dir, '.git/hooks/commit-msg')).mode & 0o111).not.toBe(0)
    expect(r.out).toContain('labels: waiting and no-issue')
    expect(r.out).toContain('.claude/skills/ranni: installed')
    expect(r.out).toContain(`${WORKFLOW}: created`)
    expect(r.out).toContain('commit-msg hook: installed')
    expect(r.out).not.toContain('Nothing in this repository changed.')
  })

  test('running again changes nothing and says so', async () => {
    const { dir, init } = await setup()
    await init()
    const before = snapshot(dir)
    const r = await init()
    expect(r.code).toBe(0)
    expect(r.out).toContain('.claude/skills/ranni: unchanged')
    expect(r.out).toContain(`${WORKFLOW}: unchanged`)
    expect(r.out).toContain('commit-msg hook: unchanged')
    expect(r.out).toContain('Nothing in this repository changed.')
    expect(snapshot(dir)).toEqual(before)
  })

  test('installs the skill in every <dot-dir>/skills and only there', async () => {
    const { dir, init } = await setup()
    mkdirSync(join(dir, '.codex/skills'), { recursive: true })
    mkdirSync(join(dir, '.agents/skills'), { recursive: true })
    put(dir, '.cursor/rules.md', 'no skills here')
    put(dir, 'skills/mine.md', 'not a dot folder')
    const r = await init()
    expect(r.code).toBe(0)
    for (const d of ['.codex', '.agents']) expect(read(dir, `${d}/skills/ranni/SKILL.md`)).toBe(template().skill)
    for (const d of ['.claude', '.cursor', '.']) expect(existsSync(join(dir, d, 'skills/ranni'))).toBe(false)
  })

  test('takes a linked skills folder that stays inside the repository', async () => {
    const { dir, init } = await setup()
    mkdirSync(join(dir, '.claude/skills'), { recursive: true })
    mkdirSync(join(dir, '.agents'))
    symlinkSync('../.claude/skills', join(dir, '.agents/skills'))
    const r = await init()
    expect(r.code).toBe(0)
    expect(read(dir, '.claude/skills/ranni/SKILL.md')).toBe(template().skill)
  })

  test('replaces an older installed skill: changed files are written over, gone ones removed', async () => {
    const { dir, init } = await setup()
    put(dir, '.claude/skills/ranni/SKILL.md', 'old')
    put(dir, '.claude/skills/ranni/references/closing.md', 'old')
    put(dir, '.claude/skills/ranni/references/work-items.md', 'old')
    const r = await init()
    expect(r.code).toBe(0)
    expect(r.out).toContain('.claude/skills/ranni: updated (~ SKILL.md, + references/questions.md, - references/closing.md, - references/work-items.md)')
    expect(readdirSync(join(dir, '.claude/skills/ranni/references'))).toEqual(['questions.md'])
  })

  test('keeps an edited workflow and reports it', async () => {
    const { dir, init } = await setup()
    put(dir, WORKFLOW, 'name: mine\n')
    const r = await init()
    expect(r.code).toBe(0)
    expect(read(dir, WORKFLOW)).toBe('name: mine\n')
    expect(r.out).toContain(`${WORKFLOW}: kept`)
    expect(r.out).not.toContain(`${WORKFLOW}: unchanged`)
  })

  test('--no-workflow writes none', async () => {
    const { dir, init } = await setup()
    const r = await init({ workflow: false })
    expect(r.code).toBe(0)
    expect(existsSync(join(dir, '.github'))).toBe(false)
    expect(r.out).not.toContain('workflow')
  })

  test('says so on a host with no workflow, and still succeeds', async () => {
    const { dir, init } = await setup(fakeHost())
    const provider: HostProvider = { id: 'fake', matches: h => h === 'example.test', connect: github.connect }
    const r = await init({ providers: [provider] })
    expect(r.code).toBe(0)
    expect(r.out).toContain('Ranni has no workflow for example.test; run `ranni reconcile` and `ranni check` from your own.\n')
    expect(existsSync(join(dir, '.github'))).toBe(false)
    expect(existsSync(join(dir, '.claude/skills/ranni'))).toBe(true)
  })

  test('leaves a hook that exists and prints the line to add', async () => {
    const { dir, init } = await setup()
    put(dir, '.git/hooks/commit-msg', '#!/bin/sh\nexit 0\n')
    const r = await init()
    expect(r.code).toBe(0)
    expect(read(dir, '.git/hooks/commit-msg')).toBe('#!/bin/sh\nexit 0\n')
    expect(r.out).toContain('ranni hook commit-msg "$1"')
    expect(r.out).toContain('by hand')
  })
})

describe('runInit changes nothing when something is wrong', () => {
  const failures: [string, Parameters<typeof fakeHost>[0]][] = [
    ['the repository cannot be read', { failOn: m => (m === 'readRepository' ? new HostError('network', 'No network.') : undefined) }],
    ['a label is refused', { failOn: m => (m === 'ensureLabel' ? new HostError('forbidden', 'Not allowed.') : undefined) }],
  ]
  for (const [name, seed] of failures) {
    test(name, async () => {
      const { run, dir, host } = await setup(githubHost(seed))
      const before = snapshot(dir)
      let err = ''
      const code = await main(['init'], dir, { out: () => {}, err: s => void (err += s) }, { run, connect: async () => host })
      expect(code).toBe(1)
      expect(err).toStartWith('ranni: ')
      expect(snapshot(dir)).toEqual(before)
    })
  }

  test('there is no host', async () => {
    const { run, dir } = await setup()
    const before = snapshot(dir)
    const connect = async () => {
      throw new HostError('auth', 'No token.')
    }
    let err = ''
    const code = await main(['init'], dir, { out: () => {}, err: s => void (err += s) }, { run, connect })
    expect(code).toBe(1)
    expect(err).toContain('No token.')
    expect(snapshot(dir)).toEqual(before)
  })

  test('the folder is not in a Git repository', async () => {
    const { host, init } = await setup()
    const cwd = tempDir()
    const r = await init({ cwd })
    expect(r.code).toBe(1)
    expect(r.err).toContain('not in a Git repository')
    expect(readdirSync(cwd)).toEqual([])
    expect(host.writes).toEqual([])
  })

  /** A refusal leaves the repository, the labels and the folder outside as they were. */
  const refused = async (arrange: (dir: string, outside: string) => void, reason: RegExp) => {
    const { dir, host, init } = await setup()
    const outside = tempDir()
    put(outside, 'skills/ranni/keep.txt', 'not yours')
    arrange(dir, outside)
    const before = snapshot(dir)
    const r = await init()
    expect(r.code).toBe(1)
    expect(r.err).toContain('refusing to write through these paths; nothing was changed')
    expect(r.err).toMatch(reason)
    expect(snapshot(dir)).toEqual(before)
    expect(snapshot(outside)).toEqual({ 'skills/ranni/keep.txt': 'not yours' })
    expect(host.writes).toEqual([])
  }

  test('a dot folder is a link out of the repository', () =>
    refused((dir, outside) => symlinkSync(outside, join(dir, '.claude')), /\.claude\/skills\/ranni resolves to/))

  test('a skill folder is itself a link', () =>
    refused((dir, outside) => {
      mkdirSync(join(dir, '.claude/skills'), { recursive: true })
      symlinkSync(join(outside, 'skills/ranni'), join(dir, '.claude/skills/ranni'))
    }, /outside the repository|is a symbolic link/))

  test('the .github folder is a link out of the repository', () =>
    refused((dir, outside) => symlinkSync(outside, join(dir, '.github')), /ranni\.yml resolves to/))

  test('the workflow file is a link', () =>
    refused((dir, outside) => {
      mkdirSync(join(dir, '.github/workflows'), { recursive: true })
      put(dir, 'ci.yml', 'name: ci\n')
      symlinkSync('../../ci.yml', join(dir, WORKFLOW))
    }, /ranni\.yml is a symbolic link/))

  test('a folder on the way is a link to nowhere', () =>
    refused((dir, outside) => symlinkSync(join(outside, 'gone'), join(dir, '.claude')), /\.claude is a broken symbolic link/))

  test('.github is a file', () => refused(dir => put(dir, '.github', 'x'), /\n  \.github is not a folder/))

  test('the workflow path is a folder', () =>
    refused(dir => put(dir, `${WORKFLOW}/keep`, 'x'), /\.github\/workflows\/ranni\.yml is a folder/))

  test('.claude is a file', () => refused(dir => put(dir, '.claude', 'x'), /\n  \.claude is not a folder/))

  test('a link to nowhere inside the installed skill', () =>
    refused(dir => {
      mkdirSync(join(dir, '.claude/skills/ranni/references'), { recursive: true })
      symlinkSync('gone', join(dir, '.claude/skills/ranni/references/old.md'))
    }, /\.claude\/skills\/ranni\/references\/old\.md is a broken symbolic link/))

  // Root writes into a read-only folder all the same.
  test.skipIf(process.getuid?.() === 0)('a file error during the writes says what was already done', async () => {
    const { dir, init } = await setup()
    mkdirSync(join(dir, '.github/workflows'), { recursive: true })
    chmodSync(join(dir, '.github/workflows'), 0o555)
    const r = await init()
    chmodSync(join(dir, '.github/workflows'), 0o755)
    expect(r.code).toBe(1)
    expect(r.err).toContain('ranni.yml')
    expect(r.err).toContain('Already done: labels: waiting and no-issue are on the host; .claude/skills/ranni: installed')
    expect(existsSync(join(dir, '.git/hooks/commit-msg'))).toBe(false)
  })
})

describe('a repository with no commits', () => {
  const empty = () => setup(githubHost({ defaultBranch: '' }))

  test('gets no workflow that could never run: init refuses before any write', async () => {
    const { dir, host, init } = await empty()
    const before = snapshot(dir)
    const r = await init()
    expect(r.code).toBe(1)
    expect(r.err).toBe('ranni: o/r has no default branch yet. Push a first commit, or run `ranni init --no-workflow`.\n')
    expect(snapshot(dir)).toEqual(before)
    expect(host.writes).toEqual([])
  })

  test('is set up with --no-workflow', async () => {
    const { dir, host, init } = await empty()
    const r = await init({ workflow: false })
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(host.writes).toHaveLength(2)
    expect(existsSync(join(dir, '.claude/skills/ranni/SKILL.md'))).toBe(true)
    expect(existsSync(join(dir, '.github'))).toBe(false)
  })
})

describe('the GitHub workflow', () => {
  const of = (defaultBranch = 'main', version = VERSION) => github.workflow!({ defaultBranch, version })
  const text = of().text

  /** The lines of one block, from `head` to the next line indented no deeper. */
  const block = (source: string, head: string) => {
    const lines = source.split('\n')
    const at = lines.indexOf(head)
    expect(at).toBeGreaterThanOrEqual(0)
    const depth = head.length - head.trimStart().length
    const end = lines.findIndex((l, i) => i > at && l.trim() !== '' && l.length - l.trimStart().length <= depth)
    return lines.slice(at + 1, end < 0 ? undefined : end).filter(l => l.trim() !== '').map(l => l.trim())
  }

  test('lives at .github/workflows/ranni.yml and grants nothing at the top', () => {
    expect(of().path).toBe(WORKFLOW)
    expect(text).toContain('\npermissions: {}\n')
    expect(text.match(/permissions:/g)).toHaveLength(3)
  })

  test('gives each job exactly its permissions', () => {
    const reconcile = block(text, '  reconcile:').join('\n')
    const check = block(text, '  check:').join('\n')
    expect(reconcile).toContain('permissions:\ncontents: read\nissues: write\npull-requests: read\nchecks: read\nstatuses: read\n')
    expect(check).toContain('permissions:\ncontents: read\nissues: read\npull-requests: read\n')
    expect(block(text, '    permissions:')).toHaveLength(5)
    expect(check).not.toContain('write')
  })

  test('runs on the stated events', () => {
    expect(block(text, '  push:')).toEqual(["branches: ['main']"])
    expect(block(text, '  schedule:')).toEqual(["- cron: '17 6 * * *'"])
    expect(text).toContain('\n  workflow_dispatch:\n')
    expect(block(text, '  issue_comment:')).toEqual(['types: [created]'])
    expect(block(text, '  pull_request:')).toEqual(['types: [opened, edited, reopened, synchronize, labeled, unlabeled]'])
    expect(text).not.toContain('pull_request_target')
  })

  test('reconciles on a comment only for an issue that waits, and checks only pull requests', () => {
    expect(block(text, '  reconcile:')).toContain(
      "if: github.event_name != 'pull_request' && (github.event_name != 'issue_comment' || (!github.event.issue.pull_request && contains(github.event.issue.labels.*.name, 'waiting')))",
    )
    expect(block(text, '  check:')).toContain("if: github.event_name == 'pull_request'")
    expect(block(text, '  reconcile:')).toContain('concurrency: ranni-reconcile')
  })

  test('checks out the default branch, keeps no credential and stops after 10 minutes', () => {
    for (const job of ['  reconcile:', '  check:']) {
      const lines = block(text, job)
      expect(lines).toContain("ref: 'refs/heads/main'")
      expect(lines).toContain('persist-credentials: false')
      expect(lines).toContain('timeout-minutes: 10')
      expect(lines).toContain('GITHUB_TOKEN: ${{ github.token }}')
    }
  })

  test('pins every action to a full commit SHA', () => {
    const uses = text.split('\n').filter(l => /^\s*(- )?uses:/.test(l))
    expect(uses).toHaveLength(4)
    for (const line of uses) expect(line).toMatch(/uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/)
    expect(text).toContain('actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4')
    expect(text).toContain('oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0')
  })

  test('runs this version, and puts no event text in a run line', () => {
    const runs = text.split('\n').map(l => l.trim().replace(/^- /, '')).filter(l => l.startsWith('run:'))
    expect(runs).toEqual([
      `run: 'bunx ranni-cli@${VERSION} reconcile'`,
      `run: 'bunx ranni-cli@${VERSION} check --pr "$PR"'`,
    ])
    // Each is one line, so these are all of the shell there is.
    expect(text).not.toMatch(/run: [|>]/)
    expect(block(text, '  check:')).toContain('PR: ${{ github.event.pull_request.number }}')
  })

  test('quotes a branch name with odd characters, and filters for it alone', () => {
    const odd = of("!a'b+c(d)#{e}: f\\g").text
    // The filter is a pattern, so what it would read as one is escaped.
    expect(block(odd, '  push:')).toEqual([`branches: ['\\!a''b\\+c(d)#{e}: f\\\\g']`])
    expect(block(odd, '  check:')).toContain("ref: 'refs/heads/!a''b+c(d)#{e}: f\\g'")
  })

  test('refuses a branch name that GitHub would read as an expression', () => {
    expect(() => of('a${{github.token}}')).toThrow(/--no-workflow/)
  })

  test('quotes the version', () => {
    expect(of('main', "1.0.0'x").text).toContain("run: 'bunx ranni-cli@1.0.0''x reconcile'")
  })
})

describe('the skill', () => {
  test('is short, has only the questions reference, and names every command', () => {
    const { skill, questions } = template()
    expect(skill.trimEnd().split('\n').length).toBeLessThanOrEqual(60)
    expect(readdirSync(join(templateDir(), 'references'))).toEqual(['questions.md'])
    for (const c of ['status', 'show', 'new', 'note', 'wait', 'resume', 'close', 'start', 'submit', 'check', 'reconcile', 'import', 'init']) {
      expect(skill).toContain(`ranni ${c}`)
    }
    expect(questions.match(/^\d\. \*\*/gm)).toHaveLength(9)
  })
})

describe('ranni init', () => {
  test('takes --no-workflow and nothing else', async () => {
    const { run, dir, host } = await setup()
    let out = ''
    let err = ''
    const cli = (...args: string[]) =>
      main(args, dir, { out: s => void (out += s), err: s => void (err += s) }, { run, connect: async () => host })
    expect(await cli('init', '--kind', 'task')).toBe(1)
    expect(err).toContain('Unknown option --kind')
    expect(await cli('init', '--no-workflow')).toBe(0)
    expect(existsSync(join(dir, '.github'))).toBe(false)
    expect(out).toContain('.claude/skills/ranni: installed')
  })
})
