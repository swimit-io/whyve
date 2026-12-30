const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture, capture, write, tree, record, USER } = require('./helpers.cjs');

const dist = path.resolve(__dirname, '../../plugins/whyve/dist');
const { indexPlanApply, indexPlanRollback, indexPlanVerify } = require(dist);
const cli = path.resolve(__dirname, '../../plugins/whyve/skills/context/scripts/context_cli.mjs');
const node = (indexKey, fields = {}) => ({ indexKey, name: indexKey, summary: `About ${indexKey}.`, scopeBody: `Records about ${indexKey}.`, ...fields });
const plan = (assignments, extra = {}) => ({ schema: 'whyve-index-plan/v1', actor: 'agent/test', assignments: assignments.map(([id, indexKeys]) => ({ id, indexKeys })), ...extra });

/** A vault with three records of distinct kinds, outside the project log directory. */
async function setup(t, options = { approvalMode: 'auto' }) {
    const f = await fixture(options);
    const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whyve-plan-')));
    t.after(() => { fs.rmSync(f.vault, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true }); });
    const observation = await capture(f.w, 'observation');
    const decision = await capture(f.w, 'decision');
    const intent = await capture(f.w, 'intent');
    let n = 0;
    const save = value => { const file = path.join(work, `plan-${n++}.json`); fs.writeFileSync(file, JSON.stringify(value)); return file; };
    return { ...f, work, save, log: path.join(work, 'log.jsonl'), decision, intent, observation };
}
/** Runs the packaged CLI; `status` is the expected exit code. */
function run(vault, args, { status = 0, preload } = {}) {
    const env = { ...process.env };
    delete env.WHYVE_PROJECT_ROOT;
    const r = spawnSync(process.execPath, [...(preload ? ['--require', preload] : []), cli, ...args, '--vault', vault], { encoding: 'utf8', env });
    assert.equal(r.status, status, r.stdout + r.stderr);
    if (!r.stdout.trim()) return null;
    const envelope = JSON.parse(r.stdout);
    return envelope.ok ? envelope.result : envelope.error;
}
const keysOf = async (w, id) => (await w.read(id)).headers.index_keys;
const files = async (w, ...ids) => Promise.all(ids.map(async id => (await w.read(id, { raw: true })).raw));

test('inventory lists records without topics, decisions and intents first, with bounded output', async t => {
    const { vault, decision, intent, observation } = await setup(t);
    const result = run(vault, ['index-plan', 'inventory', '--limit', '2']);
    assert.deepEqual(result.records.map(r => r.id), [decision, intent]);
    assert.equal(result.remaining, 1);
    assert.deepEqual(result.unreviewed, { total: 3, byKind: { decision: 1, intent: 1, observation: 1 } });
    assert.equal(result.none.total, 0);
    assert.equal(result.indexActive, false);
    assert.equal(result.repositoryVault, false);
    assert.ok(!('sections' in result.records[0]));
    const read = run(vault, ['index-plan', 'read', '--id', observation]);
    assert.equal(read.records[0].indexKeys, null);
    assert.ok(read.records[0].sections.Observation);
});

test('apply writes only index keys, keeps update times and is repeatable', async t => {
    const { vault, w, save, log, decision, intent, observation } = await setup(t);
    const before = await Promise.all([decision, intent, observation].map(id => w.read(id)));
    const file = save(plan([[decision, ['storage']], [intent, ['sync', 'storage']], [observation, []]], {
        nodes: [node('storage', { aliases: ['persistence'] }), node('sync')], links: [{ keys: ['storage', 'sync'], note: 'Sync depends on storage.' }],
    }));
    const first = run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, '--policy-reason', 'test']);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.applied, 3);
    assert.deepEqual(first.nodes.created, ['storage', 'sync']);
    assert.equal(first.links.applied, 1);
    assert.equal(first.remaining.unreviewed.total, 0);
    assert.equal(first.remaining.none.total, 1);
    assert.deepEqual(await keysOf(w, decision), ['storage']);
    assert.deepEqual(await keysOf(w, intent), ['storage', 'sync']);
    assert.deepEqual(await keysOf(w, observation), []);
    for (const old of before) {
        const next = await w.read(old.id);
        assert.equal(next.updatedAt, old.updatedAt);
        assert.deepEqual(next.sections, old.sections);
        assert.deepEqual(next.sources, old.sources);
    }
    assert.equal((await w.catalog()).items.find(item => item.index_key === 'sync').neighbors[0].key, 'storage');

    const snapshot = tree(vault);
    const again = run(vault, ['index-plan', 'apply', '--plan', file, '--log', log]);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.applied, 0);
    assert.equal(again.alreadyApplied, 3);
    assert.deepEqual(again.nodes.created, []);
    assert.deepEqual(again.links, { applied: 0, existing: 1, deferred: 0 });
    assert.deepEqual(tree(vault), snapshot);

    const verified = run(vault, ['index-plan', 'verify', '--log', log, '--plan', file]);
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.entries.applied, 3);
    assert.equal(verified.plan.matched, 3);
});

test('a reviewed-none record can be assigned later and rolled back to where the run started', async t => {
    const { vault, w, save, log, decision, observation } = await setup(t);
    const original = await files(w, decision, observation);
    const first = save(plan([[decision, ['storage']], [observation, []]], { nodes: [node('storage')] }));
    run(vault, ['index-plan', 'apply', '--plan', first, '--log', log]);
    assert.deepEqual(run(vault, ['index-plan', 'inventory', '--index-state', 'none']).records.map(r => r.id), [observation]);
    const second = save(plan([[observation, ['storage']]]));
    assert.equal(run(vault, ['index-plan', 'apply', '--plan', second, '--log', log]).applied, 1);

    const undone = run(vault, ['index-plan', 'rollback', '--log', log]);
    assert.equal(undone.ok, true, JSON.stringify(undone));
    assert.equal(undone.restored, 2);
    assert.deepEqual(await files(w, decision, observation), original);
    assert.equal(await keysOf(w, observation), undefined);
    assert.equal((await w.catalog()).items.length, 1, 'topics stay');
    const again = run(vault, ['index-plan', 'rollback', '--log', log]);
    assert.equal(again.restored, 0);
    assert.equal(again.alreadyRestored, 2);
    assert.equal(run(vault, ['index-plan', 'verify', '--log', log]).entries.notApplied, 2);
});

test('rollback restores selected records only and keeps records edited afterwards', async t => {
    const { vault, w, save, log, decision, intent, observation } = await setup(t);
    const file = save(plan([[decision, ['storage']], [intent, ['storage']], [observation, ['storage']]], { nodes: [node('storage')] }));
    run(vault, ['index-plan', 'apply', '--plan', file, '--log', log]);
    await write(w, { action: 'update', id: intent, expectedDigest: (await w.read(intent)).contentDigest, patch: { keywords: ['later'] } });

    const one = run(vault, ['index-plan', 'rollback', '--log', log, '--id', observation]);
    assert.equal(one.restored, 1);
    assert.deepEqual(await keysOf(w, decision), ['storage']);
    const all = run(vault, ['index-plan', 'rollback', '--log', log], { status: 5 });
    assert.equal(all.restored, 1);
    assert.equal(all.alreadyRestored, 1);
    assert.deepEqual(all.skipped.map(row => [row.id, row.reason]), [[intent, 'modified_since']]);
    assert.deepEqual(await keysOf(w, intent), ['storage']);
    assert.equal(await keysOf(w, decision), undefined);
    const verified = run(vault, ['index-plan', 'verify', '--log', log, '--plan', file], { status: 5 });
    assert.deepEqual(verified.entries.changedSince.map(row => row.id), [intent]);
    assert.deepEqual(verified.plan.mismatched.map(row => row.id).sort(), [decision, observation].sort());
});

test('--limit and a killed run resume with the same command and log', async t => {
    const { vault, w, work, save, log, decision, intent, observation } = await setup(t);
    const file = save(plan([[decision, ['storage']], [intent, ['storage']], [observation, ['storage']]], { nodes: [node('storage')] }));
    const partial = run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, '--limit', '1']);
    assert.equal(partial.applied, 1);
    assert.equal(partial.pending, 2);

    // Dies inside the next record write: its log line is flushed, the write is not, and the vault lock stays behind.
    const preload = path.join(work, 'kill.cjs');
    fs.writeFileSync(preload, `const { Filesystem } = require(${JSON.stringify(path.join(dist, 'filesystem.js'))});
        Filesystem.prototype.transaction = function () { process.exit(99); };`);
    run(vault, ['index-plan', 'apply', '--plan', file, '--log', log], { status: 99, preload });
    assert.equal(await keysOf(w, intent).catch(error => error.code), 'lock_owner_dead');
    fs.appendFileSync(log, '{"id":"ctx_trunc');

    const resumed = run(vault, ['index-plan', 'apply', '--plan', file, '--log', log]);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.applied, 2);
    assert.equal(resumed.alreadyApplied, 1);
    assert.equal(run(vault, ['index-plan', 'verify', '--log', log, '--plan', file]).ok, true);
    assert.equal(run(vault, ['index-plan', 'rollback', '--log', log]).restored, 3);
});

test('a limited run adds only the topics and links of the records it writes', async t => {
    const { vault, w, save, log, decision, intent, observation } = await setup(t);
    const file = save(plan([[decision, ['storage']], [intent, ['sync']], [observation, ['ui']]], {
        nodes: [node('storage'), node('sync'), node('ui'), node('unused')],
        links: [{ keys: ['storage', 'sync'], note: 'Sync depends on storage.' }, { keys: ['ui', 'unused'], note: 'Not used by a record.' }],
    }));
    const step = () => run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, '--limit', '1']);
    const topics = async () => (await w.catalog()).items.map(item => item.index_key).sort();

    const first = step();
    assert.deepEqual(first.nodes, { created: ['storage'], existing: [], deferred: ['sync', 'ui', 'unused'] });
    assert.deepEqual(first.links, { applied: 0, existing: 0, deferred: 2 });
    assert.deepEqual([first.applied, first.pending], [1, 2]);
    assert.deepEqual(await topics(), ['storage']);

    const second = step();
    assert.deepEqual(second.nodes.created, ['sync']);
    assert.deepEqual(second.links, { applied: 1, existing: 0, deferred: 1 });
    assert.deepEqual(await topics(), ['storage', 'sync']);

    // The run that leaves nothing pending completes the plan.
    const last = step();
    assert.deepEqual([last.applied, last.pending], [1, 0]);
    assert.deepEqual(last.nodes.created, ['ui', 'unused']);
    assert.deepEqual(last.links, { applied: 1, existing: 1, deferred: 0 });
});

test('a limited first run writes a topic before "no topic fits"', async t => {
    const { vault, w, save, log, decision, observation } = await setup(t);
    const file = save(plan([[observation, []], [decision, ['storage']]], { nodes: [node('storage')] }));
    const step = () => run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, '--limit', '1']);
    const first = step();
    assert.deepEqual([first.applied, first.pending, first.notActive], [1, 1, []]);
    assert.deepEqual(await keysOf(w, decision), ['storage']);
    assert.equal(step().applied, 1);
    assert.deepEqual(await keysOf(w, observation), []);
});

test('a limited run of only "no topic fits" activates the index with a single topic', async t => {
    const { vault, w, save, log, decision, intent } = await setup(t);
    const file = save(plan([[decision, []], [intent, []]], {
        nodes: [node('storage'), node('sync'), node('ui')], links: [{ keys: ['storage', 'sync'], note: 'Sync depends on storage.' }],
    }));
    const step = () => run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, '--limit', '1']);
    const first = step();
    assert.deepEqual([first.applied, first.pending, first.notActive], [1, 1, []]);
    assert.deepEqual(first.nodes, { created: ['storage'], existing: [], deferred: ['sync', 'ui'] });
    assert.deepEqual(first.links, { applied: 0, existing: 0, deferred: 1 });
    assert.deepEqual((await w.catalog()).items.map(item => item.index_key), ['storage']);
    assert.deepEqual(await keysOf(w, decision), []);

    const last = step();
    assert.deepEqual([last.applied, last.pending, last.nodes.created, last.links.applied], [1, 0, ['sync', 'ui'], 1]);
});

test('verify keeps records that became history apart from matches', async t => {
    const { vault, w, save, log, decision, intent } = await setup(t);
    const file = save(plan([[decision, ['storage']], [intent, ['storage']]], { nodes: [node('storage')] }));
    run(vault, ['index-plan', 'apply', '--plan', file, '--log', log]);
    await write(w, { action: 'supersede', id: intent, expectedDigest: (await w.read(intent)).contentDigest, reason: 'changed',
        successor: record('intent', { title: 'new intent' }) }, await review(w, intent));
    const verified = run(vault, ['index-plan', 'verify', '--plan', file, '--log', log]);
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.plan.matched, 1);
    assert.deepEqual(verified.plan.notCurrent.map(row => [row.id, row.state, row.actual]), [[intent, 'history', ['storage']]]);
    assert.deepEqual(verified.plan.mismatched, []);
});

test('verify does not count a vault as complete while a topic-state list is wrong', async t => {
    const { vault, save, log, decision, intent } = await setup(t);
    const file = save(plan([[intent, ['storage']]], { nodes: [node('storage')] }));
    run(vault, ['index-plan', 'apply', '--plan', file, '--log', log]);
    // Losing a whole line keeps the list well formed, so the unreviewed decision looks assigned.
    const list = path.join(vault, 'context/index/unindexed/decision.ids');
    fs.writeFileSync(list, fs.readFileSync(list, 'utf8').replace(`${decision}\n`, ''));
    const verified = run(vault, ['index-plan', 'verify', '--plan', file, '--log', log], { status: 5 });
    assert.equal(verified.integrity.ok, false);
    assert.equal(verified.remaining.unconfirmed.code, 'integrity_error');
    assert.equal(verified.remaining.unreviewed, undefined);
});

test('rollback of a record that was not canonical restores its keys and says the bytes differ', async t => {
    const { vault, w, save, log, decision } = await setup(t);
    const source = path.join(vault, (await w.read(decision)).path);
    fs.appendFileSync(source, '\n');
    await w.refresh(true);
    const original = await w.read(decision);
    run(vault, ['index-plan', 'apply', '--plan', save(plan([[decision, ['storage']]], { nodes: [node('storage')] })), '--log', log]);

    const undone = run(vault, ['index-plan', 'rollback', '--log', log]);
    assert.equal(undone.ok, true, JSON.stringify(undone));
    assert.deepEqual([undone.restored, undone.bytesDiffer, undone.skipped], [1, [decision], []]);
    const restored = await w.read(decision);
    assert.equal(restored.headers.index_keys, undefined);
    assert.notEqual(restored.contentDigest, original.contentDigest);
    assert.deepEqual(restored.sections, original.sections);
    const again = run(vault, ['index-plan', 'rollback', '--log', log]);
    assert.deepEqual([again.ok, again.restored, again.alreadyRestored], [true, 0, 1]);
    assert.equal(run(vault, ['index-plan', 'verify', '--log', log]).entries.notApplied, 1);
});

test('what a run wrote is reported even when the records cannot be counted', async t => {
    const { w, log, decision, intent } = await setup(t);
    const list = w.list.bind(w), apply = w.apply.bind(w);
    const stale = () => Promise.reject(Object.assign(new Error('changed'), { code: 'cursor_stale' }));
    // Another writer changes the vault once this run has started writing.
    w.apply = handle => { w.list = stale; return apply(handle); };
    const applied = await indexPlanApply(w, { plan: plan([[decision, ['storage']]], { nodes: [node('storage')] }), log });
    assert.equal(applied.applied, 1);
    assert.deepEqual([applied.remaining.basis, applied.remaining.unreviewed.total], ['before_writes', 2]);

    w.apply = apply;
    w.list = stale;
    const second = await indexPlanApply(w, { plan: plan([[intent, ['storage']]]), log });
    assert.equal(second.applied, 1);
    assert.ok(second.remaining.unconfirmed, JSON.stringify(second.remaining));
    const undone = await indexPlanRollback(w, { log });
    assert.equal(undone.restored, 2);
    assert.ok(undone.remaining.unconfirmed);
    w.list = list;
    assert.equal((await indexPlanVerify(w, { log })).remaining.unreviewed.total, 3);
});

test('conflicts and invalid plans are reported without overwriting anything', async t => {
    const { vault, w, save, log, decision, intent } = await setup(t);
    run(vault, ['index-plan', 'apply', '--plan', save(plan([[decision, ['storage']]], { nodes: [node('storage'), node('sync')] })), '--log', log]);
    const successor = (await write(w, { action: 'supersede', id: intent, expectedDigest: (await w.read(intent)).contentDigest, reason: 'changed',
        successor: record('intent', { title: 'new intent' }) }, await review(w, intent))).recordId;
    const result = run(vault, ['index-plan', 'apply', '--plan', save(plan([[decision, ['sync']], [intent, ['sync']], [successor, ['sync']]])), '--log', log], { status: 5 });
    assert.deepEqual(result.conflicts.map(row => [row.id, row.reason]), [[decision, 'has_other_keys'], [intent, 'not_current']]);
    assert.equal(result.applied, 1);
    assert.deepEqual(await keysOf(w, decision), ['storage']);

    const snapshot = tree(vault);
    const bad = value => run(vault, ['index-plan', 'apply', '--plan', save(value), '--log', log], { status: 5 }).code;
    assert.equal(bad(plan([[decision, ['missing']]])), 'unknown_key');
    assert.equal(bad(plan([], { nodes: [node('storage', { name: 'Other meaning' })] })), 'node_conflict');
    assert.equal(run(vault, ['index-plan', 'apply', '--plan', save({ schema: 'other' }), '--log', log], { status: 2 }).code, 'plan_invalid');
    assert.equal(run(vault, ['index-plan', 'apply', '--plan', save(plan([])), '--log', path.join(vault, 'context/log.jsonl')], { status: 2 }).code, 'usage_invalid');
    assert.deepEqual(tree(vault), snapshot);
});
/** Judgments for a supersede, taken from the compare page as a caller would. */
async function review(w, id) {
    const page = await w.compare({ record: record('intent', { title: 'new intent' }), action: 'supersede', targetId: id });
    return { comparison: page.receipt, semanticReview: { judgments: page.receipt.mandatory.map(m => ({ id: m, judgment: m === id ? 'replace' : 'separate', reason: 'test' })) } };
}

test('a plan adds missing aliases, follows merged keys and reads the Howse plan schema', async t => {
    const { vault, w, save, log, decision, intent } = await setup(t);
    run(vault, ['index-plan', 'apply', '--plan', save(plan([[decision, ['storage']]], { nodes: [node('storage'), node('disk')] })), '--log', log]);
    const howse = { ...plan([[intent, ['disk']]], { nodes: [node('storage', { aliases: ['persistence'] })] }), schema: 'howse-index-plan/v1' };
    assert.equal(run(vault, ['index-plan', 'apply', '--plan', save(howse), '--log', log]).applied, 1);
    assert.deepEqual((await w.catalog()).items.find(item => item.index_key === 'storage').aliases, ['persistence']);
    const merge = await w.prepare({ mutation: { action: 'index', indexActor: 'agent/test', catalogDigest: (await w.catalog()).catalogDigest,
        indexOps: [{ action: 'index_merge', from: 'disk', into: 'storage' }] }, authorization: USER });
    await w.applyIndex(merge.handle);
    const snapshot = tree(vault);
    const after = run(vault, ['index-plan', 'apply', '--plan', save(plan([[decision, ['disk']], [intent, ['storage']]])), '--log', log]);
    assert.equal(after.alreadyApplied, 2, JSON.stringify(after));
    assert.deepEqual(tree(vault), snapshot);
});

test('explicit mode needs the approving message for apply and rollback', async t => {
    const { vault, save, log, w, decision } = await setup(t, { approvalMode: 'explicit' });
    const file = save(plan([[decision, ['storage']]], { nodes: [node('storage')] }));
    const snapshot = tree(vault);
    for (const extra of [[], ['--approved']])
        assert.equal(run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, ...extra], { status: 5 }).code, 'approval_required');
    assert.deepEqual(tree(vault), snapshot);
    assert.equal(run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, '--approved', '--reference', 'msg/approval']).applied, 1);
    assert.equal(run(vault, ['index-plan', 'rollback', '--log', log], { status: 5 }).code, 'approval_required');
    assert.equal(run(vault, ['index-plan', 'rollback', '--log', log, '--approved', '--reference', 'msg/undo']).restored, 1);
    assert.equal(await keysOf(w, decision), undefined);
});

test('a repository vault confirms the minimum version before its first topic', async t => {
    const { vault, save, log, decision } = await setup(t);
    fs.mkdirSync(path.join(vault, '.git'));
    const file = save(plan([[decision, ['storage']]], { nodes: [node('storage')] }));
    const snapshot = tree(vault);
    assert.equal(run(vault, ['index-plan', 'inventory']).repositoryVault, true);
    assert.equal(run(vault, ['index-plan', 'apply', '--plan', file, '--log', log], { status: 5 }).code, 'minimum_version_confirmation_required');
    assert.deepEqual(tree(vault), snapshot);
    assert.equal(run(vault, ['index-plan', 'apply', '--plan', file, '--log', log, '--confirm-minimum-version']).applied, 1);
});

test('CLI prepare passes the agreement to raise a repository vault\'s minimum version', async t => {
    const { vault, w, save } = await setup(t);
    fs.mkdirSync(path.join(vault, '.git'));
    const input = save({ mutation: { action: 'index', indexActor: 'agent/test', catalogDigest: (await w.catalog()).catalogDigest,
        indexOps: [{ action: 'index_create', ...node('storage') }] } });
    const policy = ['prepare', '--input', input, '--policy-decision', 'record', '--policy-reason', 'test'];
    assert.equal(run(vault, policy).status, 'needs_approval');
    assert.equal(run(vault, [...policy, '--confirm-minimum-version']).status, 'prepared');
});

test('without any topic, "no topic fits" is reported instead of stored', async t => {
    const { vault, save, log, decision } = await setup(t);
    const result = run(vault, ['index-plan', 'apply', '--plan', save(plan([[decision, []]])), '--log', log]);
    assert.deepEqual(result.notActive, [decision]);
    assert.equal(result.applied, 0);
    assert.equal(result.remaining.unreviewed.total, 3);
});

test('a log of another vault is rejected', async t => {
    const one = await setup(t), two = await setup(t);
    run(one.vault, ['index-plan', 'apply', '--plan', one.save(plan([], { nodes: [node('storage')] })), '--log', one.log]);
    assert.equal(run(two.vault, ['index-plan', 'rollback', '--log', one.log], { status: 5 }).code, 'plan_log_invalid');
    assert.equal(run(two.vault, ['index-plan', 'verify', '--log', two.log], { status: 3 }).code, 'plan_log_invalid');
});

test('CLI passes candidate clues as a union and filters list by topic state', async t => {
    const { vault, save, log, decision, intent, observation } = await setup(t);
    run(vault, ['index-plan', 'apply', '--plan', save(plan([[decision, ['storage']], [observation, []]], {
        nodes: [node('storage'), node('sync')], links: [{ keys: ['storage', 'sync'], note: 'related' }] })), '--log', log]);
    const state = name => run(vault, ['list', '--index-state', name]).items.map(item => item.fields.id);
    assert.deepEqual(state('unreviewed'), [intent]);
    assert.deepEqual(state('none'), [observation]);
    assert.deepEqual(state('assigned'), [decision]);
    const found = args => run(vault, ['candidates', ...args]).items.map(item => item.id).sort();
    assert.deepEqual(found(['--text', 'decision 기록', '--text', 'intent 기록']), [decision, intent].sort());
    assert.deepEqual(found(['--index-key', 'sync']), [decision]);
    assert.deepEqual(found(['--index-key', 'sync', '--no-neighbors']), []);
    assert.deepEqual(found(['--id', observation, '--kind', 'observation']), [observation]);
    const draft = save({ record: record('decision') });
    assert.ok(run(vault, ['candidates', '--input', draft]).items.some(item => item.id === decision && item.mandatory));
    assert.equal(run(vault, ['list', '--text', 'a', '--text', 'b'], { status: 2 }).code, 'usage_invalid');
});
