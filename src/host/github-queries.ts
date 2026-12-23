import { countFailingChecks } from '../derive'
import type { ReviewDecision } from '../types'
import type { HostComment, HostIssue, HostPullRequest } from './types'

// Values travel as GraphQL variables; only aliases and variable names are built as text.

const REPOSITORY = 'repository(owner: $owner, name: $name)'
const AUTHOR = 'author { __typename login }'
const TRUST = `${AUTHOR} authorAssociation viewerDidAuthor`
const PAGE = 'pageInfo { hasNextPage endCursor }'

export const REPOSITORY_QUERY = `query Repository($owner: String!, $name: String!) {
  ${REPOSITORY} { defaultBranchRef { name } hasIssuesEnabled }
}`

const ISSUE_FIELDS = `number title body url state createdAt updatedAt ${TRUST}
  labels(first: 100) { nodes { name } }
  timelineItems(last: 1, itemTypes: [REOPENED_EVENT]) { nodes { ... on ReopenedEvent { createdAt } } }`

export const ISSUES_QUERY = `query Issues($owner: String!, $name: String!, $cursor: String) {
  ${REPOSITORY} { issues(states: OPEN, first: 100, after: $cursor) { ${PAGE} nodes { ${ISSUE_FIELDS} } } }
}`

/** Issues `$n0` to `$n<count - 1>`, under the aliases `i0` and so on. */
export function issuesByNumberQuery(count: number): string {
  const each = Array.from({ length: count }, (_, i) => i)
  return `query IssuesByNumber($owner: String!, $name: String!, ${each.map(i => `$n${i}: Int!`).join(', ')}) {
    ${REPOSITORY} { ${each.map(i => `i${i}: issue(number: $n${i}) { ${ISSUE_FIELDS} }`).join(' ')} }
  }`
}

export const COMMENTS_QUERY = `query Comments($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  ${REPOSITORY} { issue(number: $number) { comments(first: 100, after: $cursor) { ${PAGE} nodes { body url createdAt ${TRUST} } } } }
}`

/** The fields every pull request is read with. */
const PULL_FIELDS = `number title body url state headRefName baseRefName isCrossRepository ${AUTHOR}
  updatedAt lastEditedAt mergedAt mergeCommit { oid parents { totalCount } }`

const REVIEW_FIELDS = 'isDraft reviewDecision'

/** What only an open pull request needs, and is expensive for the host to compute. */
const openFields = (stacks: boolean) => `${REVIEW_FIELDS}
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { totalCount nodes {
    __typename ... on CheckRun { conclusion } ... on StatusContext { state }
  } } } } } }
  reviewThreads(first: 100) { nodes { isResolved } }
  ${stacks ? 'stack { number size baseRefName } stackEntry { position }' : ''}`

const pullsQuery = (operation: string, filter: string, order: 'CREATED_AT' | 'UPDATED_AT', fields: string) =>
  `query ${operation}($owner: String!, $name: String!, $cursor: String) {
    ${REPOSITORY} { pullRequests(${filter}, orderBy: { field: ${order}, direction: DESC }, after: $cursor) { ${PAGE} nodes { ${fields} } } }
  }`

// By creation, which no update changes, so none moves between pages and is skipped.
export const openPullRequestsQuery = (stacks: boolean) =>
  pullsQuery('OpenPullRequests', 'states: OPEN, first: 50', 'CREATED_AT', `${PULL_FIELDS} ${openFields(stacks)}`)

// By update, so the read can stop at the first old one. One updated while the pages are read moves to the
// front, past the cursor, and can be missed until the next run.
export const DONE_PULL_REQUESTS_QUERY = pullsQuery('DonePullRequests', 'states: [MERGED, CLOSED], first: 100', 'UPDATED_AT', PULL_FIELDS)

/** Without checks or review threads, which no reader of a single pull request needs. */
export const PULL_REQUEST_QUERY = `query PullRequest($owner: String!, $name: String!, $number: Int!) {
  ${REPOSITORY} { pullRequest(number: $number) { ${PULL_FIELDS} ${REVIEW_FIELDS} labels(first: 100) { nodes { name } } } }
}`

/** What `$s0` to `$s<count - 1>` name, under the aliases `o0` and so on; null for one the host does not have. */
export function objectsQuery(count: number): string {
  const each = Array.from({ length: count }, (_, i) => i)
  return `query Objects($owner: String!, $name: String!, ${each.map(i => `$s${i}: GitObjectID!`).join(', ')}) {
    ${REPOSITORY} { ${each.map(i => `o${i}: object(oid: $s${i}) { __typename }`).join(' ')} }
  }`
}

/** How `$s0` to `$s<count - 1>` stand to the branch `$ref`, under the aliases `c0` and so on. */
export function compareQuery(count: number): string {
  const each = Array.from({ length: count }, (_, i) => i)
  return `query Compare($owner: String!, $name: String!, $ref: String!, ${each.map(i => `$s${i}: String!`).join(', ')}) {
    ${REPOSITORY} { ref(qualifiedName: $ref) { ${each.map(i => `c${i}: compare(headRef: $s${i}) { status }`).join(' ')} } }
  }`
}

interface Author { __typename: string; login: string }
interface Trust { author: Author | null; authorAssociation: string; viewerDidAuthor: boolean }
interface Labels { nodes: { name: string }[] }

export interface IssueNode extends Trust {
  number: number; title: string; body: string; url: string; state: string
  createdAt: string; updatedAt: string
  labels: Labels
  timelineItems: { nodes: { createdAt: string }[] }
}

export interface CommentNode extends Trust { body: string; url: string; createdAt: string }

export interface PullRequestNode {
  number: number; title: string; body: string; url: string; state: HostPullRequest['state']
  headRefName: string; baseRefName: string; isCrossRepository: boolean
  author: Author | null
  updatedAt: string; lastEditedAt: string | null; mergedAt: string | null
  mergeCommit: { oid: string; parents: { totalCount: number } } | null
  // Read for open pull requests only:
  isDraft?: boolean
  reviewDecision?: ReviewDecision | null
  commits?: { nodes: { commit: { statusCheckRollup: { state: string; contexts: { totalCount: number; nodes: unknown[] } } | null } }[] }
  reviewThreads?: { nodes: { isResolved: boolean }[] }
  stack?: { number: number; size: number; baseRefName: string } | null
  stackEntry?: { position: number } | null
  labels?: Labels
}

/** Associations with write standing in the repository. */
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

const trusted = (node: Trust) => node.viewerDidAuthor || TRUSTED.has(node.authorAssociation)

export function toIssue(node: IssueNode): HostIssue {
  const reopenedAt = node.timelineItems.nodes.at(-1)?.createdAt
  return {
    number: node.number,
    title: node.title,
    body: node.body,
    url: node.url,
    state: node.state === 'OPEN' ? 'open' : 'closed',
    labels: node.labels.nodes.map(l => l.name),
    author: node.author?.login ?? '',
    trusted: trusted(node),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    ...(reopenedAt ? { reopenedAt } : {}),
  }
}

/** An app answers under its own type over GraphQL, and under a `[bot]` login in some other answers. */
export const isBot = (type: string | undefined, login: string) => type === 'Bot' || login.endsWith('[bot]')

export function toComment(node: CommentNode): HostComment {
  const author = node.author?.login ?? ''
  return {
    body: node.body, author, authorIsBot: isBot(node.author?.__typename, author), trusted: trusted(node),
    createdAt: node.createdAt, url: node.url,
  }
}

function failingChecks(node: PullRequestNode): number {
  const rollup = node.commits?.nodes[0]?.commit.statusCheckRollup
  if (!rollup) return 0
  const { totalCount, nodes } = rollup.contexts
  // A failing one may be past the contexts that were read. With all of them read, the state says nothing
  // more: it is also FAILURE for checks that do not count here, such as cancelled ones.
  const unread = totalCount > nodes.length && (rollup.state === 'FAILURE' || rollup.state === 'ERROR')
  return countFailingChecks(nodes) || (unread ? 1 : 0)
}

export function toPullRequest(node: PullRequestNode): HostPullRequest {
  const open = node.state === 'OPEN'
  const { mergeCommit, stack, stackEntry } = node
  const author = node.author?.login ?? ''
  return {
    number: node.number,
    title: node.title,
    body: node.body,
    url: node.url,
    state: node.state,
    head: node.headRefName,
    base: node.baseRefName,
    sameRepo: !node.isCrossRepository,
    author,
    authorIsBot: isBot(node.author?.__typename, author),
    updatedAt: node.updatedAt,
    ...(node.lastEditedAt ? { bodyEditedAt: node.lastEditedAt } : {}),
    ...(node.mergedAt ? { mergedAt: node.mergedAt } : {}),
    // A squash or a rebase leaves a commit with one parent.
    ...(mergeCommit ? { mergeCommit: mergeCommit.oid, rewritten: mergeCommit.parents.totalCount < 2 } : {}),
    isDraft: open && node.isDraft === true,
    reviewDecision: (open && node.reviewDecision) || '',
    failingChecks: open ? failingChecks(node) : 0,
    ...(open && node.reviewThreads ? { unresolvedThreads: node.reviewThreads.nodes.filter(t => !t.isResolved).length } : {}),
    ...(open && stack && stackEntry
      ? { stack: { number: stack.number, position: stackEntry.position, size: stack.size, base: stack.baseRefName } }
      : {}),
  }
}
