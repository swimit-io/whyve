const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, record, capture, write, USER, rejects, tree, createWhyve } = require('./helpers.cjs');

const auth = { source: 'policy', decision: 'record', reason: 'Maintain semantic navigation.' };
const make = (indexKey, fields = {}) => ({ action: 'index_create', indexKey, name: indexKey, scopeBody: 'What this node covers.', summary: 'Short scope.', ...fields });
const link = (a, b, note = 'Related.') => ({ action: 'index_link', keys: [a, b], note });
const merge = (from, into) => ({ action: 'index_merge', from, into });
const unmerge = indexKey => ({ action: 'index_unmerge', indexKey });
const ROOT = 'context/context.index.md';
const read = (vault, relative) => fs.readFileSync(path.join(vault, relative), 'utf8');
const exists = (vault, relative) => fs.existsSync(path.join(vault, relative));
const put = (vault, relative, text) => fs.writeFileSync(path.join(vault, relative), text);
async function setup(t, options) {
    const f = await fixture(options);
    t.after(() => fs.rmSync(f.vault, { recursive: true, force: true }));
    return f;
}
async function mutate(w, indexOps, authorization = auth) {
    return w.prepare({ mutation: { action: 'index', indexOps, indexActor: 'agent/test', catalogDigest: (await w.catalog()).catalogDigest }, authorization });
}
async function ops(w, ...indexOps) {
    const prepared = await mutate(w, indexOps);
    assert.equal(prepared.status, 'prepared', JSON.stringify(prepared));
    return w.applyIndex(prepared.handle);
}
async function update(w, id, patch) {
    return write(w, { action: 'update', id, expectedDigest: (await w.read(id)).contentDigest, patch });
}
async function every(w, request) {
    const items = [];
    let cursor, coverage;
    do {
        const page = await w.candidates({ ...request, ...(cursor ? { cursor } : {}) });
        items.push(...page.items);
        coverage = page.coverage;
        cursor = page.nextCursor;
    } while (cursor);
    return { items, coverage };
}
const byId = items => new Map(items.map(item => [item.id, item.reasons.map(r => r.code + (r.via ? ':' + r.via : ''))]));
const listed = async (w, filters) => (await w.list(filters)).items.map(row => row.fields.id).sort();
const draft = (overrides = {}) => record('decision', { scope: 'app/search', key: 'ranking', ...overrides });

test('candidates unite parent, global, child, key and reference clues without an index and keep other records counted', async t => {
    const { w } = await setup(t);
    const parent = await capture(w, 'decision', { title: 'Parent policy', scope: 'app', key: 'storage' });
    const global = await capture(w, 'intent', { title: 'Global aim', scope: 'global', key: 'quality' });
    const child = await capture(w, 'intent', { title: 'Child aim', scope: 'app/search/ui', key: 'layout' });
    const sameKey = await capture(w, 'decision', { title: 'Elsewhere', scope: 'other', key: 'ranking' });
    const referenced = await capture(w, 'document', { title: 'Referenced', scope: 'far', key: 'contract' });
    const note = await capture(w, 'observation', { title: 'Seen', scope: 'app' });
    const unrelated = await capture(w, 'decision', { title: 'Unrelated', scope: 'apple', key: 'other' });
    const page = await w.candidates({ record: draft({ sources: [{ relation: 'source', ref: referenced }] }) });
    assert.equal(page.schema, 'whyve-candidates/v1');
    assert.deepEqual(page.items.map(i => i.id), [referenced, sameKey, parent, global, child], 'delivery order only');
    assert.deepEqual(byId(page.items).get(parent), ['scope_ancestor']);
    assert.deepEqual(byId(page.items).get(global), ['global_scope']);
    assert.deepEqual(byId(page.items).get(child), ['scope_descendant']);
    assert.deepEqual(byId(page.items).get(sameKey), ['same_key']);
    assert.deepEqual(byId(page.items).get(referenced), ['referenced']);
    assert.ok(page.items.every(i => !i.mandatory && i.title && i.summary && i.updatedAt && !i.sections));
    assert.deepEqual(page.coverage.otherKinds, { observation: 1 });
    assert.deepEqual(page.coverage.unindexedOutside, { decision: 1 });
    assert.deepEqual([page.coverage.total, page.coverage.remaining, page.coverage.complete, page.nextCursor], [5, 0, true, null]);
    assert.deepEqual(page.coverage.byReason, { referenced: 1, same_key: 1, scope_ancestor: 1, global_scope: 1, scope_descendant: 1 });
    assert.ok(!page.items.some(i => i.id === unrelated || i.id === note));
    assert.deepEqual((await w.candidates({ scope: 'app', kinds: ['observation'] })).items.map(i => i.id), [note]);
    assert.deepEqual((await w.candidates({ textContains: ['Unrel', 'Seen'] })).items.map(i => i.id), [global, unrelated], 'global records always come with a clue');
    await rejects(w.candidates({}), 'usage_invalid');
});

test('candidates put mandatory records first, page without loss and reject stale or foreign cursors', async t => {
    const { w, vault } = await setup(t);
    const slot = await capture(w, 'decision', { title: 'Current ranking', scope: 'app/search', key: 'ranking' });
    for (let i = 0; i < 5; i++) await capture(w, 'decision', { title: 'Neighbor ' + i, scope: 'app', key: 'k' + i });
    const request = { record: draft(), limit: 2 };
    const whole = await w.candidates({ record: draft() });
    const paged = await every(w, request);
    assert.deepEqual(paged.items, whole.items);
    assert.equal(whole.items[0].id, slot);
    assert.equal(whole.items[0].mandatory, true);
    assert.deepEqual(whole.items[0].reasons.map(r => r.code), ['exact_slot', 'same_key', 'same_scope']);
    assert.equal(paged.coverage.mandatoryTotal, 1);
    assert.equal(paged.coverage.complete, true);
    const first = await w.candidates(request);
    assert.deepEqual([first.coverage.returned, first.coverage.remaining, first.coverage.complete], [2, 4, false]);
    await rejects(w.candidates({ scope: 'app', cursor: first.nextCursor }), 'cursor_invalid');
    await capture(w, 'decision', { title: 'Late', scope: 'app', key: 'late' });
    await rejects(w.candidates({ ...request, cursor: first.nextCursor }), 'cursor_stale');

    const predecessor = { record: draft(), action: 'supersede', targetId: slot };
    const superseding = await w.candidates(predecessor);
    assert.equal(superseding.items[0].reasons[0].code, 'target');
    assert.equal(superseding.items[0].mandatory, true);
    const editing = await w.candidates({ record: draft(), action: 'update', targetId: slot });
    assert.ok(!editing.items.some(i => i.id === slot));
    const before = tree(vault);
    await w.candidates(predecessor);
    assert.deepEqual(tree(vault), before, 'candidates only reads');
});

test('candidates follow topics one neighbor step, keep misassigned records and report unread areas and lists', async t => {
    const { w, vault } = await setup(t);
    await ops(w, make('search'), make('ranking-signals'), make('billing'), make('far'), link('search', 'ranking-signals'), link('ranking-signals', 'far'));
    const onTopic = await capture(w, 'decision', { title: 'On topic', scope: 'x', key: 'a', indexKeys: ['search'] });
    const near = await capture(w, 'intent', { title: 'Near', scope: 'y', key: 'b', indexKeys: ['ranking-signals'] });
    const twoSteps = await capture(w, 'intent', { title: 'Two steps', scope: 'z', key: 'c', indexKeys: ['far'] });
    const misassigned = await capture(w, 'decision', { title: 'Misassigned', scope: 'app', key: 'ranking', indexKeys: ['billing'] });
    const worded = await capture(w, 'decision', { title: 'Worded', scope: 'w', key: 'd', keywords: ['bm25'], indexKeys: [] });
    const request = { record: draft({ indexKeys: ['search'], keywords: ['bm25'] }) };
    const page = await w.candidates(request);
    assert.deepEqual(byId(page.items).get(onTopic), ['index_key:search']);
    assert.deepEqual(byId(page.items).get(near), ['index_neighbor:ranking-signals']);
    assert.deepEqual(byId(page.items).get(misassigned), ['scope_overlap', 'same_key', 'scope_ancestor']);
    assert.deepEqual(byId(page.items).get(worded), ['keyword:bm25']);
    assert.ok(!byId(page.items).has(twoSteps));
    assert.ok(!byId((await w.candidates({ ...request, neighbors: false })).items).has(near));
    assert.deepEqual(page.coverage.unindexedOutside, {});

    const unknown = await w.candidates({ indexKeys: ['search', 'not-yet'] });
    assert.deepEqual([unknown.coverage.unresolvedIndexKeys, unknown.coverage.complete], [['not-yet'], false]);
    fs.rmSync(path.join(vault, 'context/index/search.index.md'));
    const lost = await w.candidates(request);
    assert.deepEqual(lost.coverage.unresolvedIndexKeys, ['search']);
    assert.ok(byId(lost.items).has(misassigned));
    await w.refresh(true);
    const intents = 'context/intent/intent.index.md';
    put(vault, intents, read(vault, intents).replace('<!-- END CONTEXT GENERATED:current -->', ''));
    const partial = await w.candidates(request);
    assert.deepEqual(partial.coverage.unqueried, [{ kind: 'intent', reason: 'index_invalid', recovery: 'refresh --fix' }]);
    assert.equal(partial.coverage.complete, false);
    assert.ok(byId(partial.items).has(onTopic));
});

test('disabled and unregistered kinds are declared instead of read', async t => {
    const { w, vault } = await setup(t);
    await capture(w, 'intent', { scope: 'app' });
    await w.initialize({ features: ['decision'] });
    const page = await w.candidates({ scope: 'app' });
    assert.deepEqual(page.items, []);
    assert.deepEqual(page.coverage.unqueried.map(u => [u.kind, u.reason]), [['assumption', 'feature_disabled'], ['document', 'feature_disabled'], ['intent', 'feature_disabled'], ['term', 'feature_disabled']]);
    assert.equal(page.coverage.complete, true, 'configuration is declared but is not a failed read');
    assert.equal((await createWhyve({ vault }).candidates({ scope: 'app', kinds: ['intent'] })).items.length, 1);
});

test('omitted, empty, null and assigned topics stay distinct through receipts, supersede and list', async t => {
    const { w, vault } = await setup(t);
    const inactive = await w.prepare({ mutation: { action: 'capture', record: record('decision', { key: 'inactive', indexKeys: [] }) }, authorization: USER });
    assert.deepEqual(inactive.index, { status: 'not_active', keys: [], inherited: false });
    const early = await w.apply(inactive.handle);
    assert.equal(early.index.status, 'not_active');
    assert.equal((await w.read(early.recordId)).headers.index_keys, undefined);
    assert.equal((await w.refresh()).ok, true);
    assert.equal((await update(w, early.recordId, { indexKeys: null })).index.status, 'not_active');

    await ops(w, make('search'), make('storage'));
    const omitted = await write(w, { action: 'capture', record: record('decision', { key: 'omitted' }) });
    const none = await write(w, { action: 'capture', record: record('decision', { key: 'none', indexKeys: [] }) });
    const assigned = await write(w, { action: 'capture', record: record('decision', { key: 'assigned', indexKeys: ['search'] }) });
    assert.deepEqual([omitted.index.status, none.index.status, assigned.index.status], ['unreviewed', 'none', 'assigned']);
    assert.deepEqual((await w.read(none.recordId)).headers.index_keys, []);
    const state = indexState => listed(w, { kinds: ['decision'], indexState });
    assert.deepEqual(await state('unreviewed'), [early.recordId, omitted.recordId].sort());
    assert.deepEqual(await state('none'), [none.recordId]);
    assert.deepEqual(await state('assigned'), [assigned.recordId]);
    assert.equal((await w.candidates({ scope: 'elsewhere' })).coverage.unindexedOutside.decision, 3, 'reviewed-none records stay counted');
    assert.equal((await w.refresh()).ok, true);

    const before = await w.read(assigned.recordId);
    assert.deepEqual((await update(w, before.id, { title: 'Renamed' })).index, { status: 'assigned', keys: ['search'], inherited: false });
    const successor = async (id, overrides = {}) => write(w, { action: 'supersede', id, expectedDigest: (await w.read(id)).contentDigest, reason: 'Revised.', successor: record('decision', { key: (await w.read(id)).key, ...overrides }) },
        { comparison: (await w.compare({ record: record('decision', { key: (await w.read(id)).key, ...overrides }), action: 'supersede', targetId: id })).receipt, semanticReview: { judgments: [{ id, judgment: 'replace', reason: 'Replaces it.' }] } });
    const inherited = await successor(assigned.recordId);
    assert.deepEqual(inherited.index, { status: 'assigned', keys: ['search'], inherited: true });
    const released = await successor(inherited.recordId, { indexKeys: [] });
    assert.deepEqual(released.index, { status: 'none', keys: [], inherited: false });
    assert.equal((await successor(released.recordId)).index.status, 'unreviewed', '"no topic fits" is reviewed again, not inherited');

    const snapshot = await w.read(none.recordId);
    await update(w, none.recordId, { indexKeys: null });
    const reset = await w.read(none.recordId);
    assert.equal(reset.headers.index_keys, undefined);
    assert.equal(reset.updatedAt, snapshot.updatedAt);
    assert.equal((await w.refresh()).ok, true);
});

test('neighbors are stored once, shown on both sides and changed together in one write', async t => {
    const { w, vault } = await setup(t);
    await ops(w, make('beta'), make('alpha'), make('gamma'));
    const receipt = await ops(w, link('beta', 'alpha', 'First.'), link('gamma', 'alpha', 'Second.'), { action: 'index_update', indexKey: 'alpha', patch: { summary: 'Changed.' } });
    assert.deepEqual(receipt.indexKeys, ['alpha', 'beta', 'gamma']);
    assert.ok(!receipt.changedPaths.includes(ROOT));
    assert.ok(!receipt.changedPaths.includes('context/index/beta.md'));
    const shown = async () => Object.fromEntries((await w.catalog()).items.map(i => [i.index_key, i.neighbors.map(n => n.key + ' ' + n.note)]));
    assert.deepEqual(await shown(), { alpha: ['beta First.', 'gamma Second.'], beta: ['alpha First.'], gamma: ['alpha Second.'] });
    await ops(w, link('alpha', 'beta', 'Replaced.'));
    assert.deepEqual((await shown()).beta, ['alpha Replaced.']);
    await ops(w, { action: 'index_unlink', keys: ['beta', 'alpha'] });
    assert.deepEqual((await shown()).beta, []);
    await rejects(mutate(w, [link('alpha', 'alpha')]), 'usage_invalid');
    await rejects(mutate(w, [link('alpha', 'missing')]), 'index_key_unknown');
    assert.match(read(vault, ROOT), /min_whyve_version: "0\.4\.0"/);
    assert.equal((await w.refresh()).ok, true);
    assert.deepEqual(w.capabilities().indexOps, ['index_create', 'index_update', 'index_link', 'index_unlink', 'index_merge', 'index_unmerge']);
    assert.ok(w.capabilities().methods.includes('candidates'));
});

test('merge resolves old keys everywhere, keeps records and history, and unmerge restores the lists', async t => {
    const { w, vault } = await setup(t);
    await ops(w, make('old', { aliases: ['legacy name'] }), make('new'), make('side'), link('old', 'side', 'Kept.'), link('old', 'new', 'Self after merge.'));
    const moved = await capture(w, 'decision', { title: 'Moved', scope: 'm', key: 'a', indexKeys: ['old'] });
    const both = await capture(w, 'intent', { title: 'Both', scope: 'm', key: 'b', indexKeys: ['new', 'old'] });
    const kept = await capture(w, 'decision', { title: 'Kept', scope: 'm', key: 'c', indexKeys: ['new'] });
    const retired = await capture(w, 'decision', { title: 'History', scope: 'm', key: 'd', indexKeys: ['old'] });
    await write(w, { action: 'retire', id: retired, expectedDigest: (await w.read(retired)).contentDigest, reason: 'withdrawn', note: 'Gone.' });
    const catalog = (await w.catalog()).items;
    const lists = async () => ({ old: await listed(w, { indexKeys: ['old'], state: 'all' }), new: await listed(w, { indexKeys: ['new'], state: 'all' }) });
    const before = await lists();
    const files = [moved, both, retired];
    const headers = async () => Promise.all(files.map(async id => (await w.read(id)).contentDigest));
    const records = await headers();

    const preview = await mutate(w, [merge('old', 'new')]);
    assert.ok(preview.preview.files.some(f => f.path === ROOT && f.content.includes('min_whyve_version: "0.6.0"')), 'the raise is visible before it happens');
    await w.applyIndex(preview.handle);
    assert.deepEqual(await headers(), records, 'record files are not rewritten');
    assert.ok(!exists(vault, 'context/index/old.index.md'));
    const all = [moved, both, kept, retired].sort();
    assert.deepEqual(await lists(), { old: all, new: all });
    assert.deepEqual(await listed(w, { indexKeys: ['old', 'new'], match: 'all', state: 'all' }), all);
    const after = (await w.catalog()).items;
    assert.deepEqual(after.map(i => i.index_key), ['new', 'side']);
    assert.deepEqual(after[0].aliases, ['legacy name', 'old']);
    assert.deepEqual(after[0].neighbors, [{ key: 'side', note: 'Kept.' }]);
    assert.deepEqual(after[1].neighbors, [{ key: 'new', note: 'Kept.' }]);
    assert.ok(byId((await w.candidates({ indexKeys: ['old'] })).items).get(moved).includes('index_key:new'));
    assert.equal((await w.refresh()).ok, true, JSON.stringify((await w.refresh()).issues));
    const late = await write(w, { action: 'capture', record: record('decision', { title: 'Late', scope: 'm', key: 'e', indexKeys: ['old'] }) });
    assert.deepEqual(late.index.keys, ['new']);
    await rejects(mutate(w, [{ action: 'index_update', indexKey: 'old', patch: { summary: 'x' } }]), 'index_key_unknown');
    await rejects(mutate(w, [make('old')]), 'index_key_conflict');

    await ops(w, unmerge('old'));
    const restored = await lists();
    assert.deepEqual(restored.old, before.old);
    assert.deepEqual(restored.new, [...before.new, late.recordId].sort());
    assert.deepEqual((await w.catalog()).items, catalog);
    assert.equal((await w.refresh()).ok, true);
    assert.match(read(vault, ROOT), /min_whyve_version: "0\.6\.0"/, 'undoing a merge does not lower the minimum');
    await rejects(mutate(w, [unmerge('old')]), 'index_key_unknown');

    await ops(w, merge('old', 'new'));
    await ops(w, merge('new', 'side'));
    assert.deepEqual(await listed(w, { indexKeys: ['old'], state: 'all' }), [moved, both, kept, retired, late.recordId].sort());
    await rejects(mutate(w, [unmerge('old')]), 'index_unmerge_order');
    await ops(w, unmerge('new'));
    await ops(w, unmerge('old'));
    assert.deepEqual((await lists()).old, before.old);
});

test('a preview waiting for approval survives a merge of its topic', async t => {
    const { w } = await setup(t);
    await ops(w, make('old'), make('new'));
    const waiting = await w.prepare({ mutation: { action: 'capture', record: record('decision', { indexKeys: ['old'] }) }, authorization: auth });
    assert.equal(waiting.status, 'needs_approval');
    await ops(w, merge('old', 'new'));
    const approved = await w.prepare({ preparedHandle: waiting.handle, authorization: USER });
    const receipt = await w.apply(approved.handle);
    assert.deepEqual(await listed(w, { indexKeys: ['new'] }), [receipt.recordId]);
    assert.equal((await w.refresh()).ok, true);
});

test('a policy does not raise the minimum version of a repository vault on its own', async t => {
    const { w, vault } = await setup(t);
    fs.mkdirSync(path.join(vault, '.git'));
    // The first topic raises the minimum too.
    const empty = tree(vault);
    const first = await mutate(w, [make('old'), make('new'), link('old', 'new')]);
    assert.equal(first.status, 'needs_approval');
    assert.match(first.reason, /0\.4\.0/);
    assert.ok(first.preview.files.some(f => f.path === ROOT && f.content.includes('min_whyve_version: "0.4.0"')), 'the raise is visible before it happens');
    assert.deepEqual(tree(vault), empty);
    await w.applyIndex((await w.prepare({ preparedHandle: first.handle, authorization: USER })).handle);
    const before = tree(vault);
    const waiting = await mutate(w, [merge('old', 'new')]);
    assert.equal(waiting.status, 'needs_approval');
    assert.match(waiting.reason, /0\.6\.0/);
    assert.deepEqual(tree(vault), before);
    await rejects(w.applyIndex(waiting.handle), 'approval_required');
    const approved = await w.prepare({ preparedHandle: waiting.handle, authorization: USER });
    await w.applyIndex(approved.handle);
    assert.match(read(vault, ROOT), /min_whyve_version: "0\.6\.0"/);
    assert.equal((await mutate(w, [unmerge('old')])).status, 'prepared', 'the raise happens once');
});

test('named IDs and references are never dropped silently, and only a lookup with a work context brings global records', async t => {
    const { w, vault } = await setup(t);
    const aim = await capture(w, 'intent', { title: 'Disabled later', scope: 'far', key: 'aim' });
    const global = await capture(w, 'decision', { title: 'Global rule', scope: 'global', key: 'rule' });
    const local = await capture(w, 'decision', { title: 'Local', scope: 'app', key: 'local' });
    const missing = 'ctx_' + '0'.repeat(12) + '4' + '000' + '8' + '0'.repeat(15);

    const bare = await w.candidates({ ids: [local, missing] });
    assert.deepEqual(bare.items.map(i => i.id), [local], 'a bare ID lookup asks for nothing else');
    assert.deepEqual([bare.coverage.unresolvedIds, bare.coverage.complete], [[missing], false]);
    assert.deepEqual(byId((await w.candidates({ scope: 'global' })).items).get(global), ['same_scope']);
    assert.deepEqual(byId((await w.candidates({ scope: 'app' })).items).get(global), ['global_scope']);

    await w.initialize({ features: ['decision'] });
    for (const request of [{ ids: [aim] }, { record: draft({ sources: [{ relation: 'source', ref: aim }] }) }, { targetId: aim }]) {
        const page = await w.candidates(request);
        if (request.record === undefined && request.targetId !== undefined) assert.equal(page.coverage.otherKinds.intent, 1, 'the named target is counted');
        else assert.deepEqual(page.coverage.otherKinds, { intent: 1 });
        assert.deepEqual(page.coverage.unresolvedIds, []);
        assert.ok(!page.items.some(i => i.id === aim), 'a disabled kind is counted, not listed, unless it is asked for');
    }
    assert.deepEqual((await w.candidates({ ids: [aim], kinds: ['intent'] })).items.map(i => i.id), [aim]);

    // A record the index no longer lists is still found on disk.
    const area = 'context/decision/decision.index.md';
    put(vault, area, read(vault, area).split('\n').filter(line => !line.includes(local)).join('\n'));
    assert.deepEqual((await w.candidates({ ids: [local] })).items.map(i => i.id), [local]);
});

test('a damaged area keeps the target, typed references and topic lists, and a damaged unassigned set is not complete', async t => {
    const { w, vault } = await setup(t);
    await ops(w, make('search'));
    const aim = await capture(w, 'intent', { title: 'Aim', scope: 'app', key: 'aim' });
    const old = await capture(w, 'decision', { title: 'Old ranking', scope: 'app/search', key: 'ranking' });
    const listedOnly = await capture(w, 'decision', { title: 'On topic', scope: 'elsewhere', key: 'other', indexKeys: ['search'] });
    const set = 'context/index/unindexed/intent.ids', intact = read(vault, set);

    put(vault, set, intact.slice(0, -1));
    const uncounted = await w.candidates({ scope: 'app' });
    assert.deepEqual(uncounted.coverage.unqueried, [{ kind: 'intent', reason: 'unindexed_invalid', recovery: 'refresh --fix' }]);
    assert.equal(uncounted.coverage.complete, false);
    put(vault, set, intact);

    const area = 'context/decision/decision.index.md';
    put(vault, area, read(vault, area).replace('<!-- END CONTEXT GENERATED:current -->', ''));
    const page = await w.candidates({ record: draft({ indexKeys: ['search'], sources: [{ relation: 'serves:intent', ref: aim }] }), targetId: old });
    assert.deepEqual(page.coverage.unqueried, [{ kind: 'decision', reason: 'index_invalid', recovery: 'refresh --fix' }]);
    assert.equal(page.coverage.complete, false);
    assert.equal(page.coverage.mandatoryTotal, 2);
    assert.ok(byId(page.items).get(old).includes('target'));
    assert.ok(byId(page.items).get(aim).includes('referenced'));
    assert.deepEqual(byId(page.items).get(listedOnly), ['index_key:search']);
});

test('a topic merged in the same write is recorded under its destination', async t => {
    const { w } = await setup(t);
    await ops(w, make('old'), make('new'));
    const combined = async (operations, overrides) => {
        const prepared = await w.prepare({ mutation: { action: 'capture', record: record('decision', overrides), indexOps: operations, indexActor: 'agent/test', catalogDigest: (await w.catalog()).catalogDigest }, authorization: USER });
        assert.equal(prepared.status, 'prepared', JSON.stringify(prepared));
        assert.equal((await w.refresh()).ok, true);
        return w.apply(prepared.handle);
    };
    const merged = await combined([merge('old', 'new')], { key: 'first', indexKeys: ['old'] });
    assert.deepEqual(merged.index.keys, ['new']);
    assert.deepEqual((await w.read(merged.recordId)).headers.index_keys, ['new']);
    const restored = await combined([unmerge('old')], { key: 'second', indexKeys: ['old'] });
    assert.deepEqual((await w.read(restored.recordId)).headers.index_keys, ['old']);
    assert.deepEqual(await listed(w, { indexKeys: ['old'] }), [restored.recordId]);
    assert.equal((await w.refresh()).ok, true);
});

test('filtering by topic state opens only the files the unassigned sets cannot answer for, once', async t => {
    const { w, vault } = await setup(t);
    const plain = [];
    for (let i = 0; i < 3; i++) plain.push(await capture(w, 'decision', { title: 'Plain ' + i, key: 'p' + i }));
    const opened = [];
    const counted = async work => {
        const open = fs.openSync;
        opened.length = 0;
        fs.openSync = function (file, ...rest) { if (/context\/decision\/(?!decision\.index)[^/]+\.md$/.test(String(file))) opened.push(file); return open.call(fs, file, ...rest); };
        try { return await work(); }
        finally { fs.openSync = open; }
    };
    const state = (indexState, more = {}) => counted(() => w.list({ kinds: ['decision'], indexState, ...more }));

    // Without a semantic index nothing has a topic state to read.
    assert.equal((await state('unreviewed')).items.length, 3);
    assert.equal(opened.length, 0);
    assert.equal((await state('none')).items.length, 0);

    await ops(w, make('search'));
    const assigned = await capture(w, 'decision', { title: 'Assigned', key: 'assigned', indexKeys: ['search'] });
    const none = await capture(w, 'decision', { title: 'None', key: 'none', indexKeys: [] });
    assert.deepEqual((await state('assigned')).items.map(r => r.fields.id), [assigned]);
    assert.equal(opened.length, 0);
    const first = await state('unreviewed', { limit: 2 });
    assert.equal(opened.length, 4, 'only the unassigned files are read');
    const second = await state('unreviewed', { limit: 2, cursor: first.nextCursor });
    assert.equal(opened.length, 0, 'an unchanged file is not read again');
    assert.deepEqual([...first.items, ...second.items].map(r => r.fields.id).sort(), [...plain].sort());
    assert.deepEqual((await state('none')).items.map(r => r.fields.id), [none]);

    await update(w, plain[0], { indexKeys: [] });
    assert.deepEqual((await state('none')).items.map(r => r.fields.id).sort(), [none, plain[0]].sort());
    await rejects(w.list({ kinds: ['decision'], indexState: 'unreviewed', limit: 2, cursor: first.nextCursor }), 'cursor_stale');

    // A damaged set is reported and the files answer instead.
    put(vault, 'context/index/unindexed/decision.ids', 'broken');
    const damaged = await state('assigned');
    assert.deepEqual([damaged.items.map(r => r.fields.id), damaged.warnings], [[assigned], [{ code: 'unindexed_invalid', kind: 'decision', recovery: 'refresh --fix' }]]);
});

/** Removes the one index line that names a record, leaving the file well formed. */
const drop = (vault, relative, text) => {
    const lines = read(vault, relative).split('\n'), kept = lines.filter(line => !line.includes(text));
    assert.equal(kept.length, lines.length - 1, relative);
    put(vault, relative, kept.join('\n'));
};
const mismatch = [{ kind: 'decision', reason: 'index_mismatch', recovery: 'refresh --fix' }];

test('one lost line in any index is reported and the other paths still deliver the record', async t => {
    const { w, vault } = await setup(t);
    await ops(w, make('card'), make('pay'));
    const single = await capture(w, 'decision', { title: 'Single', scope: 'x', key: 'a', indexKeys: ['card'] });
    const double = await capture(w, 'decision', { title: 'Double', scope: 'y', key: 'b', indexKeys: ['card', 'pay'] });
    const slot = await capture(w, 'decision', { title: 'Slot', scope: 'app/search', key: 'ranking' });
    const whole = await w.candidates({ indexKeys: ['card'] });
    assert.deepEqual([whole.items.length, whole.coverage.unqueried, whole.coverage.complete], [2, [], true]);
    const check = async (request, ids) => {
        const page = await w.candidates(request);
        assert.deepEqual(page.items.map(i => i.id).sort(), [...ids].sort());
        assert.deepEqual([page.coverage.unqueried, page.coverage.complete], [mismatch, false]);
        return page;
    };
    const area = 'context/decision/decision.index.md';
    for (const [file, id] of [['context/index/card.index.md', single], ['context/index/card.index.md', double], [area, single]]) {
        drop(vault, file, id);
        await check({ indexKeys: ['card'] }, [single, double]);
        assert.equal((await w.refresh()).ok, false);
        await w.refresh(true);
        assert.equal((await w.candidates({ indexKeys: ['card'] })).coverage.complete, true);
    }

    // A record the area index lost stays a mandatory comparison, before and after a save is attempted.
    drop(vault, area, slot);
    const page = await check({ record: draft() }, [slot]);
    assert.equal(page.items[0].mandatory, true);
    const compared = await w.compare({ record: draft() });
    assert.deepEqual(compared.receipt.mandatory, [slot]);
    assert.deepEqual(compared.warnings, [{ code: 'index_mismatch', kind: 'decision', recovery: 'refresh --fix' }]);
    assert.equal((await w.list({ kinds: ['decision'] })).items.length, 3);
    const listing = await w.list({ kinds: ['decision'] });
    assert.deepEqual([listing.coverage.unqueried.filter(u => u.reason !== 'not_requested'), listing.coverage.complete], [mismatch, false]);
    await w.refresh(true);
    assert.equal((await w.compare({ record: draft() })).warnings, undefined);
});

test('a damaged unassigned set or a wrong ID never turns an unreviewed record into an assigned one', async t => {
    const { w, vault } = await setup(t);
    await ops(w, make('card'));
    const open = await capture(w, 'decision', { title: 'Open', scope: 'app', key: 'open' });
    const tagged = await capture(w, 'decision', { title: 'Tagged', scope: 'app', key: 'tagged', indexKeys: ['card'] });
    const set = 'context/index/unindexed/decision.ids', intact = read(vault, set);
    const state = async indexState => (await w.list({ kinds: ['decision'], indexState })).items.map(row => row.fields.id);
    for (const [content, reason] of [['', 'index_mismatch'], ['ctx_' + '!'.repeat(32) + '\n', 'unindexed_invalid'], [intact.replace(/.\n$/, 'x\n'), 'unindexed_invalid'], [intact + intact, 'unindexed_invalid']]) {
        put(vault, set, content);
        assert.deepEqual([await state('unreviewed'), await state('assigned')], [[open], [tagged]], reason);
        const page = await w.candidates({ scope: 'elsewhere' });
        assert.deepEqual([page.coverage.unqueried.map(u => u.reason), page.coverage.unindexedOutside, page.coverage.complete], [[reason], { decision: 1 }, false]);
    }
    put(vault, set, intact);

    const topical = await w.list({ indexKeys: ['card'], indexState: 'assigned' });
    assert.deepEqual([topical.items.map(row => row.fields.id), topical.warnings, topical.coverage.complete], [[tagged], [], true]);

    // A row carrying another well-formed ID is answered by the file it points to.
    const area = 'context/decision/decision.index.md', other = 'ctx_' + '0'.repeat(12) + '4000' + '8' + '0'.repeat(15);
    put(vault, area, read(vault, area).replace('id=' + open, 'id=' + other));
    const page = await w.candidates({ scope: 'app' });
    assert.deepEqual(page.items.map(i => i.id).sort(), [open, tagged].sort());
    assert.deepEqual([page.coverage.unqueried, page.coverage.complete], [mismatch, false]);
    assert.deepEqual(await state('unreviewed'), [open]);
    // The wrong ID cannot move the slot occupant out of the mandatory comparison.
    const draftRecord = record('decision', { scope: 'app', key: 'open' });
    assert.deepEqual((await w.compare({ record: draftRecord })).receipt.mandatory, [open]);
    const slot = await w.candidates({ record: draftRecord });
    assert.deepEqual([slot.items.filter(i => i.mandatory).map(i => i.id), slot.coverage.unresolvedIds], [[open], []]);
});

test('a first topic written with a record waits for the same confirmation', async t => {
    const { w, vault } = await setup(t, { approvalMode: 'auto' });
    fs.mkdirSync(path.join(vault, '.git'));
    const request = { mutation: { action: 'capture', record: record('decision', { indexKeys: ['card'] }), indexOps: [make('card')], indexActor: 'agent/test', catalogDigest: (await w.catalog()).catalogDigest }, authorization: auth };
    const before = tree(vault);
    const held = await w.prepare(request);
    assert.equal(held.status, 'needs_approval');
    assert.match(held.reason, /0\.4\.0/);
    await rejects(w.apply(held.handle), 'approval_required');
    assert.deepEqual(tree(vault), before);
    await rejects(w.prepare({ ...request, confirmMinimumVersion: 'yes' }), 'usage_invalid');
    const confirmed = await w.prepare({ ...request, confirmMinimumVersion: true });
    assert.equal(confirmed.status, 'prepared', JSON.stringify(confirmed));
    await w.apply(confirmed.handle);
    assert.match(read(vault, ROOT), /min_whyve_version: "0\.4\.0"/);
    assert.equal((await w.refresh()).ok, true);
});
