import { describe, expect, test } from 'bun:test'
import type { HostService } from '../src/host/types'

/** What every `HostService` does. `make` gives a host the test may write to. */
export function hostContract(name: string, make: () => Promise<HostService>): void {
  describe(`host contract: ${name}`, () => {
    const create = (host: HostService) => host.createIssue({ title: 'An issue', body: 'Its body' })
    const get = async (host: HostService, n: number) => (await host.getIssues([n])).get(n)
    const openNumbers = async (host: HostService) => (await host.listOpenIssues()).map(i => i.number)

    test('a created issue is listed as open', async () => {
      const host = await make()
      const issue = await create(host)
      expect(issue).toMatchObject({ title: 'An issue', body: 'Its body', state: 'open' })
      expect(await openNumbers(host)).toContain(issue.number)
    })

    test('a closed issue is not listed, and getIssues returns it as closed', async () => {
      const host = await make()
      const { number } = await create(host)
      await host.closeIssue(number, 'completed')
      expect(await openNumbers(host)).not.toContain(number)
      expect((await get(host, number))?.state).toBe('closed')
    })

    test('adding a label twice leaves one', async () => {
      const host = await make()
      const { number } = await create(host)
      await host.ensureLabel({ name: 'waiting', color: 'ededed', description: 'A question' })
      await host.addLabel(number, 'waiting')
      await host.addLabel(number, 'waiting')
      expect((await get(host, number))?.labels).toEqual(['waiting'])
    })

    test('removing an absent label succeeds', async () => {
      const host = await make()
      const { number } = await create(host)
      await host.ensureLabel({ name: 'waiting', color: 'ededed', description: 'A question' })
      await host.removeLabel(number, 'waiting')
      expect((await get(host, number))?.labels).toEqual([])
    })

    test('removing a label the repository never had succeeds', async () => {
      const host = await make()
      const { number } = await create(host)
      await expect(host.removeLabel(number, 'never-made')).resolves.toBeUndefined()
    })

    test('ensureLabel twice succeeds', async () => {
      const host = await make()
      const label = { name: 'waiting', color: 'ededed', description: 'A question' }
      await host.ensureLabel(label)
      await expect(host.ensureLabel(label)).resolves.toBeUndefined()
    })

    test('comments come back oldest first', async () => {
      const host = await make()
      const { number } = await create(host)
      await host.addComment(number, 'first')
      await host.addComment(number, 'second')
      const comments = await host.listComments(number)
      expect(comments.map(c => c.body)).toEqual(['first', 'second'])
      // The current user is a person.
      expect(comments.map(c => c.authorIsBot)).toEqual([false, false])
    })

    test('updateBody changes only the body', async () => {
      const host = await make()
      await host.ensureLabel({ name: 'waiting', color: 'ededed', description: 'A question' })
      const { number } = await host.createIssue({ title: 'An issue', body: 'Old', labels: ['waiting'] })
      const before = (await get(host, number))!
      await host.updateBody(number, 'New')
      const after = (await get(host, number))!
      expect(after).toEqual({ ...before, body: 'New', updatedAt: after.updatedAt })
    })

    test('getIssues leaves unknown numbers out', async () => {
      const host = await make()
      const { number } = await create(host)
      expect([...(await host.getIssues([number, number + 100_000])).keys()]).toEqual([number])
    })
  })
}
