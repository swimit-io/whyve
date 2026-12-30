---
name: context
description: Check each new user turn once for context worth recalling or saving; recall only what could change the answer, and route ready items to the right record type.
---

Runtime: Node.js 20.20.0+. Run the `.mjs` entrypoints of this package; resolve `/loaded/whyve/skills/...` from this file's own path. Don't use Python, a global install, or `--help`, and don't read plugin scripts.

# Context

Follow the [recording policy](references/recording-policy.md) for settings, approval modes and the write flow. Use the active language for user text and English for machine fields ([active language](references/active-language.md)); preserve artifact prose.

Audit each user turn's new meaning once. No durable signal means zero context calls and no audit status or capture question. For a mechanical local edit that changes no behavior or contract, skip guidance discovery and leave `context/` alone: use the named path, or infer one task subtree and search it once. Never use `.`, `--hidden`, repository-wide globs or the root; ask for the path instead of widening. Keep only scope/anchor, IDs and `contentDigest`s of bodies already read, and pending/dismissed references in a session-only ledger.

1. Recall only when prior context can change the answer. A user choice is a signal; executing a request is not. Gather related records once before settling on a direction, then escalate step by step: metadata, `read` of the rows that matter, mention it only if the action changes, a question only if an answer is required.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs candidates --scope pkg/storage --keyword offline --limit 20
   node /loaded/whyve/skills/context/scripts/context_cli.mjs read '<id>'
   ```

   `candidates` unions every clue: scope ancestors, descendants and `global`, `--key`, `--id`, `--index-key` topics and their linked neighbors, `--keyword` and `--text`. It returns metadata with the matching reasons, never bodies, and ranks nothing away. Pick topics from `catalog` by name, alias and scope summary. `coverage.complete` means every match of these clues was delivered (follow `nextCursor`), not that everything relevant was found: check `otherKinds`, `unindexedOutside`, `unqueried` and `unresolvedIndexKeys`, and add clues when they matter. A failed or partial source is not an empty one. To narrow instead, `list` applies all its filters together; `read` returns actual sections and `doNotFollow` for history.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs catalog
   node /loaded/whyve/skills/context/scripts/context_cli.mjs list --index-key content --index-key revenue-model --match all
   ```

2. Judge meaning from actual bodies, scope and rationale; IDs, digests and metadata are not semantic evidence. Report a conflict or changed reason before the conclusion and hold the affected action: "keep" means the action is not performed; "supersede" goes ahead only after the user explicitly chooses it. A satisfied revisit condition permits reassessment, not implementation. The user's choice settles what is recorded; ask no separate storage question.
3. Finish the primary request first, then propose mature context once per milestone. Route by meaning: user choice → decision, desired direction → intent, verified fact or lesson → observation, unverified premise → assumption, project term → term, living current-state text → document, resume state → snapshot, immutable source → archive. Only enabled kinds participate automatically.
4. Before recording, run `candidates` once with the draft (`--input` file holding `{"record": …, "action": "capture"}`). `compare` delivers the mandatory records with their bodies; add other candidates that may conflict as `expand.ids`. Report a real conflict to the user and let them keep or supersede.
5. Only the core writes, after checking the frozen preview, settings, slots, lifecycle, indexes, file digests (CAS), lock and atomic write.

For a record already selected for capture or update, match its meaning against the latest complete catalog. Reuse a key for synonymous wording. If a distinct meaning needs a new node, include its `index_create` operation and assignment in the same prepared write. Use `index_update` to add an observed synonym as an alias on an existing node. Set `indexKeys: []` when no topic fits. See [recording policy](references/recording-policy.md) for the write payload and approval rules, and the [index skill](../index/SKILL.md) for existing records without a topic, links and merges.

Discovery, compare, prepare and a refused apply change no record bytes.
