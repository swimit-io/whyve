const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture, record, capture, write, v2Copy, createWhyve, migrateFormat, USER, rejects, tree, VERSION, canonicalDigest } = require('./helpers.cjs');
const { loadV3 } = require('../../plugins/whyve/dist/vault');
const { recordFromInput, renderRecord } = require('../../plugins/whyve/dist/record');

const cli = path.resolve(__dirname, '../../plugins/whyve/skills/context/scripts/context_cli.mjs');
const auth = { source: 'policy', decision: 'record', reason: 'Maintain semantic navigation.' };
const make = (indexKey, fields = {}) => ({ action: 'index_create', indexKey, name: indexKey, scopeBody: 'What this node covers.', summary: 'Short scope.', ...fields });
const patch = (indexKey, changes) => ({ action: 'index_update', indexKey, patch: changes });
const ROOT = 'context/context.index.md';
const CAT = 'context/index/catalog.index.md';
const unindexed = kind => `context/index/unindexed/${kind}.ids`;
const node = key => `context/index/${key}.md`;
const list = key => `context/index/${key}.index.md`;
const ids = page => page.items.map(item => item.fields.id);
const read = (vault, relative) => fs.readFileSync(path.join(vault, relative), 'utf8');
const put = (vault, relative, text) => fs.writeFileSync(path.join(vault, relative), text);
async function setup(t, options) {
    const f = await fixture(options);
    t.after(() => fs.rmSync(f.vault, { recursive: true, force: true }));
    return f;
}
async function graph(w, indexOps, options = {}) {
    return { indexOps, indexActor: 'agent/test', catalogDigest: (await w.catalog()).catalogDigest, ...options };
}
async function prepareNodes(w, indexOps, authorization = auth) {
    return w.prepare({ mutation: { action: 'index', ...await graph(w, indexOps) }, authorization });
}
async function nodes(w, ...ops) {
    const prepared = await prepareNodes(w, ops);
    assert.equal(prepared.status, 'prepared');
    return w.applyIndex(prepared.handle);
}
async function reassign(w, id, indexKeys) {
    return write(w, { action: 'update', id, expectedDigest: (await w.read(id)).contentDigest, patch: { indexKeys } });
}
function runCli(vault, args, preload) {
    const result = spawnSync(process.execPath, [...(preload ? ['--require', preload] : []), cli, ...args, '--vault', vault], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout).result;
}

test('1 · 1,000 records: CLI reads the catalog and selected lists exactly once at the filesystem boundary', async t => {
    const { vault, w } = await setup(t);
    const sets = ['content', 'revenue-model', 'other'];
    await nodes(w, ...sets.map(key => make(key)));
    const kind = 'observation';
    // Seed canonical record files in bulk; refresh exercises the same projection renderer as apply.
    for (let i = 0; i < 1000; i++) {
        const indexKeys = i < 10 ? sets.slice(0, 2) : i === 10 ? ['content'] : i < 990 ? ['other'] : [];
        const id = 'ctx_00000000000040008000' + i.toString(16).padStart(12, '0');
        const file = `context/observation/2026-11-29-record-${i}.md`;
        const stored = recordFromInput(record(kind, { title: `Record ${i}`, indexKeys }), { id, now: '2026-11-29T00:00:00+00:00', authorization: USER });
        const content = renderRecord(stored);
        loadV3(file, content);
        put(vault, file, content);
    }
    assert.equal((await w.refresh(true)).record_count, 1000);

    const preload = path.join(vault, 'trace.cjs');
    fs.writeFileSync(preload, `
        const fs = require('node:fs'), path = require('node:path');
        const base = ${JSON.stringify(vault)};
        const reads = {}, stats = {}, descriptors = new Map();
        const { openSync, closeSync, readFileSync, lstatSync, readSync } = fs;
        const headerReads = {};
        const relative = p => typeof p === 'string' && path.isAbsolute(p) ? path.relative(base, p).replaceAll(path.sep, '/') : null;
        const inside = p => p !== null && !p.startsWith('..');
        fs.openSync = function(p, ...args) {
            const fd = openSync.call(this, p, ...args), rel = relative(p);
            if (inside(rel)) descriptors.set(fd, rel);
            return fd;
        };
        fs.closeSync = function(fd) { descriptors.delete(fd); return closeSync.call(this, fd); };
        fs.readFileSync = function(p, ...args) {
            const result = readFileSync.call(this, p, ...args), rel = typeof p === 'number' ? descriptors.get(p) : relative(p);
            if (rel !== undefined && inside(rel)) (reads[rel] ??= []).push(Buffer.byteLength(result));
            return result;
        };
        fs.readSync = function(fd, ...args) {
            const count = readSync.call(this, fd, ...args), rel = descriptors.get(fd);
            if (rel && /^context\\/[^/]+\\/.*\\.md$/.test(rel) && !rel.endsWith('.index.md'))
                (headerReads[rel] ??= []).push(count);
            return count;
        };
        fs.lstatSync = function(p, ...args) {
            const rel = relative(p);
            if (inside(rel)) stats[rel] = (stats[rel] ?? 0) + 1;
            return lstatSync.call(this, p, ...args);
        };
        process.on('exit', () => fs.writeFileSync(path.join(base, 'trace.json'), JSON.stringify({ reads, stats, headerReads })));
    `);
    assert.equal(runCli(vault, ['catalog'], preload).items.length, 3);
    const catalogTrace = JSON.parse(read(vault, 'trace.json'));
    const args = ['list', '--kind', kind, '--index-key', 'content', '--index-key', 'revenue-model'];
    assert.equal(runCli(vault, args, preload).items.length, 10);
    const queryTrace = JSON.parse(read(vault, 'trace.json'));
    const traces = [catalogTrace, queryTrace];
    const graphReads = traces.map(trace => Object.entries(trace.reads).filter(([p]) => p.startsWith('context/index/')));
    assert.deepEqual(graphReads, [[ [CAT, [Buffer.byteLength(read(vault, CAT))]] ], [
        [list('content'), [Buffer.byteLength(read(vault, list('content')))]],
        [list('revenue-model'), [Buffer.byteLength(read(vault, list('revenue-model')))]],
    ]]);
    for (const { reads } of traces) assert.ok(Object.keys(reads).every(p => !p.startsWith('context/') || p === ROOT || p.startsWith('context/index/')));
    assert.ok(queryTrace.stats[unindexed(kind)] > 0);
    assert.deepEqual(queryTrace.headerReads, {});
    const filtered = runCli(vault, [...args, '--header', 'title=Record 6'], preload);
    assert.equal(filtered.coverage.headerScan.scanned, 10);
    assert.equal(filtered.items[0].fields.title, 'Record 6');
    const headerTrace = JSON.parse(read(vault, 'trace.json'));
    assert.deepEqual(Object.keys(headerTrace.headerReads).sort(), Array.from({ length: 10 }, (_, i) => `context/observation/2026-11-29-record-${i}.md`));
    assert.ok(!Object.keys(headerTrace.reads).some(p => p.startsWith('context/observation/')));
    const selected = graphReads.flat().reduce((sum, [, sizes]) => sum + sizes[0], 0);
    const area = Buffer.byteLength(read(vault, 'context/observation/observation.index.md'));
    assert.ok(selected < area);
    t.diagnostic(JSON.stringify({ graphBytes: selected, areaBytes: area, controlReads: traces.map(trace =>
        Object.fromEntries(Object.entries(trace.reads).filter(([p]) => !p.startsWith('context/index/')))), unindexedStatCalls: queryTrace.stats[unindexed(kind)] }));
});

test('2 · node-only header shape, vocabulary collisions and assignment limits', async t => {
    const { w, vault } = await setup(t);
    const keys = Array.from({ length: 16 }, (_, i) => 'item-' + i);
    await nodes(w, ...keys.map((key, i) => make(key, i === 0 ? { name: '수익구조', aliases: ['ＢＭ', 'Straße', 'Design\u00a0 Systems'] } : {})));
    for (const name of ['bm', 'STRASSE', ' design systems '])
        await rejects(prepareNodes(w, [make('colliding', { name })]), 'index_alias_conflict');
    await rejects(prepareNodes(w, [patch(keys[1], { aliases: { add: ['item-0'] } })]), 'index_alias_conflict');
    await rejects(prepareNodes(w, [make('catalog')]), 'index_key_invalid');
    await rejects(prepareNodes(w, [make('con')]), 'filename_invalid');
    await rejects(capture(w, 'observation', { indexKeys: [...keys, 'extra'] }), 'index_keys_invalid');
    const id = await capture(w, 'observation', { indexKeys: [...keys].reverse() });
    assert.deepEqual((await w.read(id)).indexKeys, [...keys].sort());
    const unassigned = await capture(w, 'snapshot');
    assert.deepEqual((await w.read(unassigned)).indexKeys, []);
    const original = read(vault, node(keys[0]));
    for (const bad of [[{ key: keys[1], note: { inner: 'x' } }], ['item-1'], [{ key: keys[1], note: 'x', extra: 'x' }]]) {
        put(vault, node(keys[0]), original.replace('neighbors: []', 'neighbors: ' + JSON.stringify(bad)));
        await rejects(w.refresh(true), 'index_node_invalid');
    }
    put(vault, node(keys[0]), original.replace('neighbors: []', 'neighbors: ' + JSON.stringify([{ key: keys[1], note: 'See also.' }])));
    await w.refresh(true);
    const catalog = (await w.catalog()).items;
    assert.deepEqual(catalog.find(n => n.index_key === keys[1]).neighbors, [{ key: keys[0], note: 'See also.' }]);
    await rejects(prepareNodes(w, [patch(keys[0], { neighbors: [] })]), 'usage_invalid');
});

test('3 · projection write sets, reassignments and independent exact cursors', async t => {
    const { w } = await setup(t);
    await nodes(w, make('alpha'), make('beta'));
    await capture(w, 'snapshot', { title: 'First' });
    await capture(w, 'snapshot', { title: 'Second' });
    const exact = await w.list({ kinds: ['snapshot'], limit: 1 });
    const added = await write(w, { action: 'capture', record: record('observation', { indexKeys: ['alpha'] }) });
    assert.ok(added.changedPaths.includes(list('alpha')));
    assert.ok(!added.changedPaths.includes(CAT) && !added.changedPaths.includes(list('beta')));
    const changed = await reassign(w, added.recordId, ['beta']);
    assert.deepEqual(changed.changedPaths.filter(p => p.startsWith('context/index/')), [list('alpha'), list('beta')]);
    assert.deepEqual(ids(await w.list({ indexKeys: ['alpha'] })), []);
    assert.deepEqual(ids(await w.list({ indexKeys: ['beta'] })), [added.recordId]);
    assert.deepEqual((await nodes(w, patch('beta', { scopeBody: 'Scope detail changed.' }))).changedPaths, [node('beta')]);
    assert.deepEqual((await nodes(w, patch('beta', { aliases: { add: ['β'] } }))).changedPaths, [node('beta'), CAT]);
    assert.deepEqual((await nodes(w, patch('beta', { aliases: { remove: ['unknown'] } }))).changedPaths, []);
    assert.equal((await w.list({ kinds: ['snapshot'], limit: 1, cursor: exact.nextCursor })).items.length, 1);
    const before = await w.read(added.recordId);
    await reassign(w, before.id, []);
    const after = await w.read(before.id);
    assert.deepEqual(after.headers.index_keys, [], 'an empty list records "reviewed, no topic fits"');
    assert.deepEqual(after.sources, before.sources);
    assert.equal(after.authorizationSource, before.authorizationSource);
});

test('4 · staged approval, first activation, competing keys and crash recovery', async t => {
    const { w, vault } = await setup(t);
    const before = tree(vault);
    const pending = await w.prepare({ mutation: { action: 'capture', record: record('observation', { indexKeys: ['alpha'] }),
        ...await graph(w, [make('alpha', { aliases: ['shared'] })]) }, authorization: auth });
    assert.equal(pending.status, 'needs_approval');
    await rejects(w.apply(pending.handle), 'approval_required');
    assert.deepEqual(tree(vault), before);

    const old = await w.prepare({ mutation: { action: 'capture', record: record('snapshot') }, authorization: auth });
    const graphPending = await prepareNodes(w, [make('alpha', { aliases: ['shared'] })]);
    const aliasPending = await prepareNodes(w, [make('beta', { name: 'SHARED' })]);
    const nodeReceipt = await w.applyIndex(graphPending.handle);
    assert.deepEqual((await w.applyIndex(graphPending.handle)), { ...nodeReceipt, status: 'already_applied' });
    await rejects(w.prepare({ preparedHandle: pending.handle, authorization: { ...USER, unexpected: true } }), 'usage_invalid');
    await rejects(w.prepare({ preparedHandle: pending.handle, authorization: { source: 'user', references: ['invalid\nref'] } }), 'sources_invalid');
    await rejects(w.prepare({ preparedHandle: pending.handle, authorization: USER }), 'stale_input');
    await rejects(w.applyIndex(aliasPending.handle), 'stale_input');

    const usable = await w.prepare({ preparedHandle: old.handle, authorization: USER });
    const ordinary = await w.apply(usable.handle);
    assert.equal(read(vault, unindexed('snapshot')), ordinary.recordId + '\n');

    const stale = await prepareNodes(w, [patch('alpha', { summary: 'Prepared summary.' })]);
    await nodes(w, patch('alpha', { scopeBody: 'Concurrent scope-only change.' }));
    await rejects(w.applyIndex(stale.handle), 'stale_input');

    const expired = await prepareNodes(w, [make('expired')], { ...auth, decision: 'ask' });
    const pendingPath = `.whyve-runtime/prepared/${expired.handle}.json`;
    const { digest, ...state } = JSON.parse(read(vault, pendingPath));
    state.created_at = '2000-01-01T00:00:00Z';
    put(vault, pendingPath, JSON.stringify({ ...state, digest: canonicalDigest(state) }) + '\n');
    await rejects(w.prepare({ preparedHandle: expired.handle, authorization: USER }), 'handle_invalid');
    assert.ok(!fs.existsSync(path.join(vault, node('expired'))));

    const both = await Promise.all(['One', 'Two'].map(title => capture(w, 'observation', { title, indexKeys: ['alpha'] })));
    assert.deepEqual(new Set(ids(await w.list({ indexKeys: ['alpha'] }))), new Set(both));

    for (const point of ['before', 'after']) {
        const p = await prepareNodes(w, [make('crash-' + point)]);
        const snapshot = tree(vault);
        const dist = path.resolve(__dirname, '../../plugins/whyve/dist');
        const source = `
            const fs = require('node:fs');
            const original = fs.unlinkSync;
            fs.unlinkSync = function(p) {
                if (String(p).endsWith('/transaction.json') || String(p).endsWith('\\\\transaction.json')) {
                    if (${point === 'after'}) original.call(this, p);
                    process.kill(process.pid, 'SIGKILL');
                }
                return original.call(this, p);
            };
            require(${JSON.stringify(dist)}).createWhyve({ vault: ${JSON.stringify(vault)} }).applyIndex(${JSON.stringify(p.handle)})
                .catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const child = spawnSync(process.execPath, ['-e', source], { encoding: 'utf8' });
        assert.equal(child.signal, 'SIGKILL', child.stderr);
        const restart = createWhyve({ vault });
        await restart.recoverRuntime();
        if (point === 'before') assert.deepEqual(tree(vault), snapshot);
        const receipt = await restart.applyIndex(p.handle);
        assert.equal(receipt.status, point === 'before' ? 'applied' : 'already_applied');
        assert.ok(receipt.changedPaths.includes(node('crash-' + point)));
        assert.equal((read(vault, node('crash-' + point)).match(/^- index_create:/gm) ?? []).length, 1);
    }
});

test('5 · repair reconstructs missing and same-length stale projections, then writes zero files', async t => {
    const { w, vault } = await setup(t);
    fs.mkdirSync(path.join(vault, '.git'));
    await w.applyIndex((await w.prepare({ mutation: { action: 'index', ...await graph(w, [make('alpha'), make('beta')]) }, authorization: auth, confirmMinimumVersion: true })).handle);
    await capture(w, 'observation', { indexKeys: ['alpha'] });
    await capture(w, 'observation', { title: 'Unassigned' });
    const snapshot = tree(vault);
    fs.rmSync(path.join(vault, CAT));
    fs.rmSync(path.join(vault, list('beta')));
    put(vault, unindexed('observation'), 'x'.repeat(36) + '\n');
    const lines = read(vault, list('alpha')).split('\n');
    const row = lines.find(line => line.startsWith('- ['));
    put(vault, list('alpha'), lines.map(line => line === row ? row + '\n' + row : line).join('\n'));
    put(vault, list('ghost'), lines.join('\n'));
    const drift = await w.refresh();
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.changed_paths, []);
    assert.ok(drift.issues.some(issue => issue.code === 'index_content_drift' && issue.path === list('ghost')));
    assert.ok(fs.existsSync(path.join(vault, list('ghost'))));
    assert.equal((await w.refresh(true)).ok, true);
    assert.deepEqual(tree(vault), snapshot);
    await rejects(w.list({ indexKeys: ['ghost'] }), 'index_key_unknown');
    assert.deepEqual((await w.refresh(true)).changed_paths, []);
});

test('6 · match, headers, missing lists, paging, registered kinds and exact fallback', async t => {
    const { w, vault } = await setup(t);
    await nodes(w, make('alpha'), make('beta'));
    const [a, both, unassigned] = [await capture(w, 'observation', { indexKeys: ['alpha'], title: 'A' }),
        await capture(w, 'observation', { indexKeys: ['alpha', 'beta'], title: 'Both' }), await capture(w, 'observation', { title: 'Unassigned' })];
    assert.deepEqual(ids(await w.list({ indexKeys: ['alpha', 'beta'] })), [both]);
    const query = { indexKeys: ['beta', 'alpha', 'alpha'], match: 'any', limit: 1 };
    const first = await w.list(query);
    assert.equal(first.coverage.unindexedCount, 1);
    const second = await w.list({ ...query, indexKeys: ['alpha', 'beta'], cursor: first.nextCursor });
    assert.deepEqual(new Set([...ids(first), ...ids(second)]), new Set([a, both]));
    const headers = await w.list({ indexKeys: ['alpha'], headers: { conditions: [{ key: 'title', op: 'eq', value: 'A' }] } });
    assert.deepEqual(ids(headers), [a]);
    assert.deepEqual(headers.coverage.headerScan, { scanned: 2, errors: 0 });
    assert.deepEqual(ids(await w.list({ textContains: 'Unassigned' })), [unassigned]);
    assert.ok((await w.read(unassigned)).sections.Observation);

    const betaList = read(vault, list('beta'));
    for (const target of ['../observation/../../invalid.md', '../observation/%2E%2E%2Finvalid.md', '../observation/%5Cinvalid.md',
        '/observation/invalid.md', '../decision/wrong-area.md']) {
        put(vault, list('beta'), betaList.replace(/\]\(\.\.\/observation\/[^)]*\)/, `](${target})`));
        await rejects(w.list({ ...query, strictIndex: false }), 'path_unsafe');
    }
    fs.unlinkSync(path.join(vault, list('beta')));
    await rejects(w.list(query), 'index_repair_required');
    const partial = await w.list({ ...query, limit: 10, strictIndex: false });
    assert.deepEqual(new Set(ids(partial)), new Set([a, both]));
    assert.equal(partial.coverage.indexStatus, 'partial');
    assert.equal(partial.coverage.total, null);
    assert.equal(partial.coverage.remaining, null);
    assert.equal(partial.coverage.complete, false);
    assert.deepEqual(partial.coverage.unqueriedIndexKeys, ['beta']);
    assert.deepEqual(ids(await w.list({ ...query, match: 'all', strictIndex: false })), []);
    await rejects(w.list({ indexKeys: ['unknown'], strictIndex: false }), 'index_key_unknown');
    await w.refresh(true);
    await capture(w, 'snapshot', { title: 'New unassigned' });
    await rejects(w.list({ ...query, cursor: first.nextCursor }), 'cursor_stale');
    put(vault, unindexed('observation'), 'x');
    await rejects(w.list({ ...query, strictIndex: false }), 'index_repair_required');

    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'whyve-p1-features-'));
    t.after(() => fs.rmSync(fresh, { recursive: true, force: true }));
    const newW = createWhyve({ vault: fresh });
    await newW.initialize({ features: [] });
    await nodes(newW, make('alpha'));
    await newW.initialize({ features: ['intent'] });
    assert.equal(read(fresh, unindexed('intent')), '');
    await capture(newW, 'intent', { indexKeys: ['alpha'] });
    await newW.initialize({ features: [] });
    assert.equal((await newW.list({ indexKeys: ['alpha'] })).items.length, 0);
    assert.equal((await newW.list({ indexKeys: ['alpha'], kinds: ['intent'] })).items.length, 1);
});

test('7 · index-only policy exception, record approval and handle boundaries', async t => {
    for (const mode of ['explicit', 'auto', 'adaptive', null]) {
        const { w, vault } = await setup(t, mode ? { approvalMode: mode } : {});
        if (!mode) fs.unlinkSync(path.join(vault, '.whyve/config.json'));
        const prepared = await prepareNodes(w, [make('alpha')]);
        assert.equal(prepared.status, 'prepared');
        assert.match(prepared.handle, /^iprep_[a-f0-9]{32}$/);
        await rejects(w.apply(prepared.handle), 'handle_invalid');
        await w.applyIndex(prepared.handle);
        const held = await prepareNodes(w, [make('asked')], { ...auth, decision: 'ask' });
        assert.equal(held.status, 'needs_approval');
        await rejects(w.applyIndex(held.handle), 'approval_required');
        assert.equal((await w.prepare({ preparedHandle: held.handle, authorization: USER })).handle, held.handle);
        await w.applyIndex(held.handle);
        const recordPreview = await w.prepare({ mutation: { action: 'capture', record: record('observation', { indexKeys: ['attached'] }),
            ...await graph(w, [make('attached')]) }, authorization: auth });
        assert.equal(recordPreview.status, !mode || mode === 'explicit' ? 'needs_approval' : 'prepared');
        await rejects(w.applyIndex(recordPreview.handle), 'handle_invalid');
    }
});

test('8 · root version gate, shared vaults, Git, legacy compatibility and cloud boundary', async t => {
    const { w, vault } = await setup(t);
    fs.mkdirSync(path.join(vault, '.git'));
    assert.match(read(vault, ROOT), /context-root-index\/v2/);
    await capture(w, 'observation');
    assert.match(read(vault, ROOT), /context-root-index\/v2/);
    assert.deepEqual((await w.catalog()).items, []);
    const waiting = await prepareNodes(w, [make('alpha')]);
    assert.equal(waiting.status, 'needs_approval', 'a repository vault does not raise its minimum on policy alone');
    await w.applyIndex((await w.prepare({ preparedHandle: waiting.handle, authorization: USER })).handle);
    const root = read(vault, ROOT);
    assert.match(root, /context-root-index\/v3/);
    assert.match(root, /min_whyve_version: "0\.4\.0"/);
    assert.match(read(vault, '.gitattributes'), /context\/index\/unindexed\/\*\.ids -text -merge/);

    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'whyve-p1-shared-'));
    t.after(() => fs.rmSync(project, { recursive: true, force: true }));
    const shared = createWhyve({ vault, project });
    await shared.initialize();
    assert.deepEqual(await shared.catalog(), await w.catalog());
    assert.equal(read(vault, ROOT), root);
    put(vault, ROOT, root.replace('0.4.0', VERSION + '+candidate'));
    assert.equal((await shared.catalog()).items.length, 1);
    const [major, minor, patch] = VERSION.split('.').map(Number);
    const futureMinimum = [major, minor, patch + 1].join('.') + '-alpha';
    put(vault, ROOT, root.replace('0.4.0', futureMinimum));
    const denied = tree(vault);
    for (const action of [() => shared.status(), () => shared.refresh(true), () => shared.initialize(), () => shared.list({ indexKeys: ['alpha'] }),
        () => shared.catalog(), () => migrateFormat(vault, { dryRun: true, planDir: project })])
        assert.equal((await rejects(action(), 'upgrade_required')).details.required, futureMinimum);
    assert.deepEqual(tree(vault), denied);
    put(vault, ROOT, root.replace(/^min_whyve_version:.*\n/m, ''));
    await rejects(w.refresh(true), 'index_version_invalid');
    put(vault, ROOT, root.replace(/^min_whyve_version:.*\n/m, '').replace('context-root-index/v3', 'context-root-index/v2'));
    await rejects(w.refresh(true), 'index_version_invalid');
    put(vault, ROOT, root);
    put(vault, '.whyve/cloud-download.json', '{}');
    await rejects(prepareNodes(w, [make('managed')]), 'index_cloud_unsupported');
    fs.unlinkSync(path.join(vault, '.whyve/cloud-download.json'));

    const legacy = v2Copy();
    t.after(() => fs.rmSync(legacy.vault, { recursive: true, force: true }));
    const v2 = createWhyve({ vault: legacy.vault });
    await rejects(v2.catalog(), 'migration_required');
    await rejects(v2.list({ indexKeys: ['alpha'] }), 'migration_required');
    assert.ok((await v2.list()).items.length);
});

test('9 · retire, rename, supersede and discard regenerate the same memberships', async t => {
    const { w, vault } = await setup(t);
    const rec = record('decision', { indexKeys: ['alpha'] });
    const initial = await write(w, { action: 'capture', record: rec, ...await graph(w, [make('alpha'), make('beta')]) });
    const id = initial.recordId;
    const successor = { ...rec, indexKeys: ['beta'] };
    const comparison = await w.compare({ action: 'supersede', record: successor, targetId: id });
    const second = await write(w, { action: 'supersede', id, expectedDigest: (await w.read(id)).contentDigest, successor, reason: 'New result.' },
        { comparison: comparison.receipt, semanticReview: { judgments: [{ id, judgment: 'replace', reason: 'Reviewed predecessor.' }] } });
    assert.deepEqual(ids(await w.list({ indexKeys: ['alpha'], state: 'history' })), [id]);
    assert.deepEqual(ids(await w.list({ indexKeys: ['alpha'] })), []);
    assert.deepEqual(ids(await w.list({ indexKeys: ['beta'] })), [second.recordId]);
    await write(w, { action: 'rename', id: second.recordId, expectedDigest: (await w.read(second.recordId)).contentDigest, title: 'Renamed' });
    assert.equal((await w.list({ indexKeys: ['beta'] })).items[0].fields.title, 'Renamed');
    await write(w, { action: 'retire', id: second.recordId, expectedDigest: (await w.read(second.recordId)).contentDigest, reason: 'withdrawn', note: 'No longer adopted.' });
    assert.deepEqual(ids(await w.list({ indexKeys: ['beta'], state: 'history' })), [second.recordId]);
    const discard = await write(w, { action: 'capture', record: record('observation', { indexKeys: ['temporary'] }), ...await graph(w, [make('temporary')]) });
    await write(w, { action: 'discard', id: discard.recordId, expectedDigest: (await w.read(discard.recordId)).contentDigest });
    assert.deepEqual(ids(await w.list({ indexKeys: ['temporary'], state: 'all' })), []);
    assert.ok(read(vault, node('temporary')).includes(discard.recordId));
    const unassigned = await capture(w, 'archive');
    await write(w, { action: 'discard', id: unassigned, expectedDigest: (await w.read(unassigned)).contentDigest });
    assert.equal((await w.list({ indexKeys: ['beta'] })).coverage.unindexedCount, 0);
    assert.deepEqual((await w.refresh(true)).changed_paths, []);
});

test('10 · index-only updates keep body, scope, state, update time and recent order; ordinary updates still move it', async t => {
    const { w, vault } = await setup(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T00:00:00Z') });
    const tick = () => t.mock.timers.tick(60_000);
    await nodes(w, make('alpha'), make('beta'));
    // A supplement kind, a content kind and a record that already has an update time.
    const fresh = await capture(w, 'observation', { title: 'Fresh' });
    tick();
    const snapshot = await capture(w, 'snapshot', { title: 'Snapshot' });
    tick();
    const edited = await capture(w, 'decision');
    const update = async (id, change) => write(w, { action: 'update', id, expectedDigest: (await w.read(id)).contentDigest, patch: change });
    tick();
    await update(edited, { summary: 'Edited before indexing.' });
    const order = async () => ids(await w.list({ order: 'recent' }));
    const stable = async id => {
        const { headers, sections, sources, scope, state, updatedAt, createdAt, authorizationSource } = await w.read(id);
        const { index_keys, ...rest } = headers;
        return { headers: rest, sections, sources, scope, state, updatedAt, createdAt, authorizationSource };
    };
    const records = [fresh, snapshot, edited];
    const before = await Promise.all(records.map(stable)), recent = await order();
    assert.equal(before[0].updatedAt, '');
    for (const indexKeys of [['alpha'], ['alpha', 'beta'], []]) {
        for (const [i, id] of records.entries()) {
            tick();
            await update(id, { indexKeys });
            assert.deepEqual(await stable(id), before[i]);
            assert.deepEqual((await w.read(id)).indexKeys, indexKeys);
        }
        assert.deepEqual(await order(), recent);
        if (indexKeys.length) assert.deepEqual(new Set(ids(await w.list({ indexKeys, order: 'recent' }))), new Set(records));
    }
    // A migration that creates its node in the same write is still index-only.
    tick();
    await write(w, { action: 'update', id: fresh, expectedDigest: (await w.read(fresh)).contentDigest, patch: { indexKeys: ['gamma'] }, ...await graph(w, [make('gamma')]) });
    assert.deepEqual(await stable(fresh), before[0]);
    // Restating unchanged fields next to the assignment does not count as an edit either.
    tick();
    await update(edited, { indexKeys: ['beta'], summary: 'Edited before indexing.' });
    assert.deepEqual(await stable(edited), before[2]);

    // A hand-written file that is not in canonical form keeps its time too.
    const file = path.join(vault, (await w.read(edited)).path);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Rationale\n\n', '## Rationale\n\n\n'));
    await w.refresh(true);
    tick();
    await update(edited, { indexKeys: ['alpha'] });
    assert.deepEqual(await stable(edited), before[2]);

    // Ordinary changes move the time and the order, with or without an assignment beside them.
    const changes = [
        [fresh, { title: 'Fresh, renamed' }],
        [snapshot, { indexKeys: ['beta'], body: { current_context: '새 작업으로 옮겼다.' } }],
        [edited, { indexKeys: ['beta'], summary: 'Edited with its assignment.' }],
        [fresh, { indexKeys: ['beta'], sources: { add: [{ relation: 'evidence', ref: 'test:run' }] } }],
        [fresh, { indexKeys: ['beta'], headers: { set: { 'howse.note': 'checked' } } }],
    ];
    for (const [id, change] of changes) {
        tick();
        await update(id, change);
        assert.equal((await w.read(id)).updatedAt, new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00'));
        assert.equal((await order())[0], id);
    }
});
