---
name: index
description: Give existing records semantic index topics from a reviewable plan (resume, verify, selective rollback), check records still without a topic, and maintain topics (aliases, neighbor links, merge and undo).
---

Runtime: Node.js 20.20.0+. Run the `.mjs` entrypoints of this package; resolve `/loaded/whyve/skills/...` from this file's own path. Don't use Python, a global install, or `--help`, and don't read plugin scripts.

# Semantic index upkeep

Topics (index keys) only help find records. You choose them from the records' meaning; the core validates and writes. Follow the [recording policy](../context/references/recording-policy.md) for settings and approval. Never edit record files by hand.

| stored header | state | meaning |
|---|---|---|
| no `index_keys` | unreviewed | nobody has chosen yet |
| `[]` | none | reviewed, no topic fits; can be reviewed again |
| keys | assigned | |

Omitting `indexKeys` leaves a capture unreviewed and an update unchanged; a supersede inherits the predecessor's topics. `patch.indexKeys: null` returns a record to unreviewed.

## Give existing records topics

Do this when the user asks for it. Work in batches and keep one log for the whole run.

1. List what is left. Start small (decisions and intents of the most important scope) and check that the topics are neither too broad nor too narrow, then do all decisions, intents and documents, then the rest.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan inventory --kind decision --kind intent --limit 20
   ```

   The result holds the catalog, counts and records without a topic (title, summary, scope, key). `--scope S` narrows it, `--index-state none` reviews `[]` records again. Read a body only when title and summary don't settle the topic: `index-plan read --id ID`.

2. Write a plan. Reuse a catalog key whenever its meaning fits, synonyms included. Add a node only for a distinct meaning (`summary` at most 120 characters). Use `[]` when nothing fits; never force a key. `links` is optional.

   ```bash
   cat > /tmp/whyve-index-plan.json <<'EOF'
   {
     "schema": "whyve-index-plan/v1",
     "actor": "agent/indexer",
     "nodes": [
       { "indexKey": "storage", "name": "Storage", "aliases": ["Persistence"], "summary": "Where and how records are stored.", "scopeBody": "Storage backends, file layout and durability." }
     ],
     "assignments": [ { "id": "<id>", "indexKeys": ["storage"] } ]
   }
   EOF
   ```

3. Apply it. Try a few records first with `--limit`, then run the same command without it. A limited run adds only the topics and links of the records it writes (`deferred` counts the rest); the run that leaves nothing `pending` adds them all. If a vault has no topics yet and a limited run holds only `[]` records, it adds one planned topic, because `[]` can be stored only once a topic exists.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan apply --plan /tmp/whyve-index-plan.json --log .whyve/index-plan-log.jsonl
   ```

   - Keep the log until the migration is accepted; it must stay outside `context/`.
   - `explicit` mode: show the user the new topics and the assignments first. After approval add `--approved --reference 'MESSAGE'`, naming the message that approved this plan. In `auto`/`adaptive` the command records policy authorization; in `adaptive`, ask first when the new vocabulary is a real judgment call.
   - `repositoryVault: true` with `indexActive: false`: the first topic raises the minimum Whyve version, so other clients of the repository must upgrade. Ask the user, then add `--confirm-minimum-version`.
   - Applying the same plan again changes nothing. After an interruption run the same command again.
   - `conflicts` are records that already have other topics or are no longer Current; `failed` lists errors; `stopped` means a write would have changed more than the topics. Report them instead of working around them.
   - `remaining` is counted before the run's writes and adjusted by them. When it holds `unconfirmed`, the writes reported above still stand: run `inventory` for the counts.

4. Verify, then return to step 1. The migration is done only when `verify` returns `ok: true` with `remaining.unreviewed.total: 0`; an `inventory` count alone does not show it.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan verify --log .whyve/index-plan-log.jsonl --plan /tmp/whyve-index-plan.json
   ```

   - `integrity.ok: false` means a list or record is damaged, so the counts are `unconfirmed`. Show the issues; `refresh --fix` rebuilds lists. Then verify again.
   - `plan.notCurrent` lists planned records that have since become history. They are not counted as matches and cannot be written; their successors appear in `inventory` when they still need a topic.

To undo, restore the previous topics of records that are still exactly as this run wrote them. Records edited later are reported under `skipped` and kept; topics and links remain. `bytesDiffer` lists restored records whose file is formatted differently than before the run (it was not in canonical form); their content and topics are restored. Add `--id ID` to undo selected records only. Approval works as for apply.

```bash
node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan rollback --log .whyve/index-plan-log.jsonl
```

## Records still without a topic

`list --index-state unreviewed` shows them, and `candidates` reports the ones it could not match as `unindexedOutside`. When a write receipt says `index.status: "unreviewed"`, assign topics with an `update` whose patch holds only `indexKeys`; the record's update time is kept. At a natural pause, review up to 10 of the remaining ones with a small plan. In `explicit` mode, or in a vault shared by other projects, propose it instead of doing it unasked.

## Maintain topics

Read the whole `catalog` first. Topic-only changes are a mutation with `action: "index"`; policy authorization is enough for them in every mode. Use one operation per request.

| need | operation |
|---|---|
| a synonym for a topic | `{"action":"index_update","indexKey":K,"patch":{"aliases":{"add":["…"]}}}` (`remove` drops one) |
| two topics often needed together | `{"action":"index_link","keys":[A,B],"note":"why"}`; `index_unlink` with the same `keys` |
| two topics that mean the same | `{"action":"index_merge","from":A,"into":B}` |
| undo a merge | `{"action":"index_unmerge","indexKey":A}` (undo later merges first) |

`candidates` follows links one step. Merge only after reading both scopes and some of their records. Record headers keep their old keys, which resolve to the merged topic. The first merge raises the minimum Whyve version to 0.6.0. In a repository vault, ask the user before merging, and before creating its first topic (which raises the minimum to 0.4.0): policy authorization returns `needs_approval` there. Finish it like any other approval, or, when the user already agreed to the raise, add `--confirm-minimum-version` to `prepare`.

```bash
node /loaded/whyve/skills/context/scripts/context_cli.mjs catalog
cat > /tmp/whyve-index-link.json <<'EOF'
{
  "mutation": {
    "action": "index",
    "indexActor": "agent/indexer",
    "catalogDigest": "<catalogDigest>",
    "indexOps": [ { "action": "index_link", "keys": ["storage", "sync"], "note": "Sync rules depend on the storage layout." } ]
  }
}
EOF
node /loaded/whyve/skills/context/scripts/context_cli.mjs prepare --input /tmp/whyve-index-link.json --policy-decision record --policy-reason 'Maintain the semantic index.' --apply
```
