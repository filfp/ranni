# Work Items

Read this reference only when you are creating a work item or a sub-item.

## Contents

- Decide Whether It Deserves One — when a work item pays for itself
- Write It — destination, identity, and shape
- Refine Into Sub-items — splitting without asking

## Decide Whether It Deserves One

Create a work item when the work will likely outlive one session, pass between agents,
or land in separate parts. Otherwise, do the work and leave no record.

## Write It

Write it in the work kind's root, taken from `relic.yaml`. The identity is the kind in
capitals, a hyphen and five random lowercase characters from Crockford's base32 alphabet
(`0-9` and `a-z` without `i`, `l`, `o`, `u`): `TICKET-k3x9p` for `ticket`. Draw it at
random, never from the other identities; draw again only if a current work item already
carries it. Older numeric identities such as `TICKET-042` stay as they are.
Name the file after the identity and a readable slug, for example
`TICKET-k3x9p-push-notifications.md`.

Set `created` to the current time in UTC, as ISO 8601 to the second. Never change it
afterwards, and never add it to an item that has none.

```markdown
---
id: TICKET-k3x9p
created: 2026-12-08T14:32:05Z
---

# Push notifications

## Intent

The outcome the developer wants, and why. Write it in their words; a rough intent is fine.

## Current frontier

Not started.

## Relationships

- [Notifications spec](../../specs/007-notifications/index.html)
- Depends on [TICKET-7wq2m](./TICKET-7wq2m-notification-api.md)
```

- Only `id` is required. `created` and `waiting` are Ranni's conventions; any other key
  is the project's.
- Express relationships as ordinary relative links in the body, never as frontmatter
  values, so they become edges in Relic's graph.
- Ask only the questions that block a first step. Do not specify the work completely
  upfront; the frontier refines it as it moves.

## Refine Into Sub-items

When the work splits into parts that can land, or be worked, separately, create one
sub-item per part, without asking:

- each sub-item's intent narrows its parent's intent and never changes it;
- link the sub-item to its parent, and list it under the parent's relationships;
- the parent's frontier says how the parts fit together.

A split that drops or changes scope is a change of intent. Set `waiting` instead.
