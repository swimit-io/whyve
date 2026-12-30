import { check, compareText, exact, EXIT, object, fileBytes, normalizedKey, sha256, strictJson, timestamp, WhyveError, canonicalDigest } from './common';
import { bytes, FileChange, utf8 } from './filesystem';
import { INDEX_DIR, indexEntries, indexFileStat, indexKey, indexLine, nodePaths } from './index-format';
import { parseIndexNodeHeaders, parseSource, renderSource, validateSource } from './record';
import { parseNodeRow, renderRow } from './index-row';
import { Loaded, rowOf, VaultView } from './vault';
import type { IndexCatalog, IndexCatalogItem, IndexOp, Kind, PreviewFile, Row, SourceEntry } from './host-types';

const CATALOG = `${INDEX_DIR}/catalog.index.md`;
const nodePath = (key: string) => `${INDEX_DIR}/${key}.md`;
const listPath = (key: string) => `${INDEX_DIR}/${key}.index.md`;
export const catalogPath = CATALOG;
export const unindexedPath = (kind: Kind) => `${INDEX_DIR}/unindexed/${kind}.ids`;
const schema = 'context-index-node/v1';
const fold = (text: string) => normalizedKey(text).replace(/\p{White_Space}+/gu, ' ').replace(/^ | $/g, '');
const byAlias = (a: string, b: string) => compareText(fold(a), fold(b));

interface Node extends IndexCatalogItem {
    state: 'current' | 'retired';
    merged_into?: string;
    created_at: string;
    updated_at: string;
    scopeBody: string;
    sources: SourceEntry[];
}

function nodeOptions(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
    check(object(value) && Object.keys(value).every(key => fields.includes(key)), 'usage_invalid', 'Unexpected index operation field.');
}

function aliases(value: unknown): string[] {
    check(Array.isArray(value), 'index_node_invalid', 'Aliases must be a list of names.');
    return value.map(alias => indexLine(alias, 'alias'));
}

function scope(value: unknown): string {
    check(typeof value === 'string' && value.trim() && !value.includes('\0'), 'index_node_invalid', 'A node requires a scope body.');
    return value.replace(/\r\n?/g, '\n').trim();
}

function catalogItem(value: unknown): IndexCatalogItem {
    exact(value, ['index_key', 'name', 'aliases', 'summary', 'neighbors'], 'index_node_invalid');
    check(Array.isArray(value.neighbors), 'index_node_invalid', 'Neighbors must be an array.');
    const neighbors = value.neighbors.map((entry: unknown) => {
        exact(entry, ['key', 'note'], 'index_node_invalid');
        return { key: indexKey(entry.key), note: indexLine(entry.note, 'note') };
    });
    return { index_key: indexKey(value.index_key), name: indexLine(value.name, 'name'), aliases: aliases(value.aliases), summary: indexLine(value.summary, 'summary', 120), neighbors };
}

function parseNode(content: string, path: string): Node {
    const { headers, lines, closing } = parseIndexNodeHeaders(content);
    const { schema: version, state, merged_into, created_at, updated_at, ...fields } = headers;
    const item = catalogItem(fields);
    check(version === schema && path === nodePath(item.index_key) && (state === 'current' ? merged_into === undefined : state === 'retired' && typeof merged_into === 'string'),
        'index_node_invalid', 'Invalid node identity or state.', { path }, EXIT.integrity);
    check(typeof created_at === 'string' && typeof updated_at === 'string' && Date.parse(timestamp(created_at)) <= Date.parse(timestamp(updated_at)),
        'index_node_invalid', 'Invalid node timestamps.', { path }, EXIT.integrity);
    const sourcesAt = lines.lastIndexOf('## Sources');
    check(lines[closing + 1] === '' && lines[closing + 2] === '## 범위' && sourcesAt > closing + 3,
        'index_node_invalid', 'A node requires scope and audit sections.', { path }, EXIT.integrity);
    const sources = lines.slice(sourcesAt + 1).join('\n').trim().split('\n').map(parseSource);
    sources.forEach(validateSource);
    return { ...item, state: state as Node['state'], ...(merged_into === undefined ? {} : { merged_into: indexKey(merged_into) }), created_at, updated_at, scopeBody: scope(lines.slice(closing + 3, sourcesAt).join('\n')), sources };
}

function renderNode(node: Node): string {
    const { scopeBody, sources, ...fields } = node;
    return ['---', ...Object.entries({ schema, ...fields }).map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
        '---', '', '## 범위', '', scopeBody, '', '## Sources', '', ...sources.map(renderSource), ''].join('\n');
}

function validateNodes(nodes: Map<string, Node>): void {
    const vocabulary = new Map<string, string>();
    for (const node of nodes.values()) {
        const key = node.index_key;
        if (node.state === 'current') {
            const labels = new Set([fold(key), fold(node.name)]);
            for (const alias of node.aliases) {
                const label = fold(alias);
                check(!labels.has(label), 'index_alias_conflict', 'An index alias duplicates a name, key or alias.', { key, alias }, EXIT.conflict);
                labels.add(label);
            }
            for (const label of labels) {
                check(!vocabulary.has(label), 'index_alias_conflict', 'Index node vocabulary overlaps.', { key, other: vocabulary.get(label), label }, EXIT.conflict);
                vocabulary.set(label, key);
            }
        }
        const visited = new Set([key]);
        for (let target = node.merged_into; target; target = nodes.get(target)!.merged_into) {
            check(!visited.has(target) && nodes.has(target), 'index_node_invalid', 'Invalid merge destination or cycle.', { key, target }, EXIT.integrity);
            visited.add(target);
        }
        const neighbors = new Set<string>();
        for (const edge of node.neighbors) {
            check(key < edge.key && nodes.has(edge.key) && !neighbors.has(edge.key), 'index_node_invalid', 'Invalid or repeated neighbor.', { key, neighbor: edge.key }, EXIT.integrity);
            neighbors.add(edge.key);
        }
    }
}

const marker = (edge: 'BEGIN' | 'END', name: string) => `<!-- ${edge} CONTEXT GENERATED:${name} -->`;
function block(name: string, rows: string[]): string[] {
    return [marker('BEGIN', name), ...rows, marker('END', name)];
}
function graphRows(text: string, name: string): string[] {
    const lines = text.split('\n'), begin = marker('BEGIN', name), end = marker('END', name);
    const first = lines.indexOf(begin), last = lines.indexOf(end);
    check(first >= 0 && first < last && lines.lastIndexOf(begin) === first && lines.lastIndexOf(end) === last,
        'index_repair_required', 'A semantic index block is missing or duplicated. Run refresh --fix.', { block: name }, EXIT.integrity);
    return lines.slice(first + 1, last);
}

/** The Current key that a merged key now means. Callers pass nodes that validateNodes accepted. */
export function finalKey(nodes: ReadonlyMap<string, Node>, key: string): string {
    let current = key;
    for (let node = nodes.get(current); node?.merged_into; node = nodes.get(current)) current = node.merged_into;
    return current;
}

function renderCatalog(nodes: Map<string, Node>): Buffer {
    const items = new Map<string, IndexCatalogItem>();
    for (const [key, node] of nodes) {
        if (node.state === 'current') items.set(key, { index_key: key, name: node.name, aliases: [...node.aliases].sort(byAlias), summary: node.summary, neighbors: [] });
    }
    // Edges of merged topics move to their destination; an edge between the two current keys wins.
    const edges = new Map<string, { a: string; b: string; note: string; direct: boolean }>();
    for (const key of [...nodes.keys()].sort()) {
        for (const edge of nodes.get(key)!.neighbors) {
            const [a, b] = [finalKey(nodes, key), finalKey(nodes, edge.key)].sort();
            if (a === b) continue;
            const id = a + ' ' + b, direct = finalKey(nodes, key) === key && finalKey(nodes, edge.key) === edge.key;
            if (!edges.has(id) || (direct && !edges.get(id)!.direct)) edges.set(id, { a, b, note: edge.note, direct });
        }
    }
    for (const { a, b, note } of edges.values()) {
        items.get(a)!.neighbors.push({ key: b, note });
        items.get(b)!.neighbors.push({ key: a, note });
    }
    const lines = [...items.keys()].sort().map(key => {
        const item = items.get(key)!;
        item.neighbors.sort((a, b) => compareText(a.key, b.key));
        return '- ' + JSON.stringify(item);
    });
    return fileBytes(['# Index catalog', '', ...block('catalog', lines)].join('\n'));
}

export function readCatalog(view: VaultView): IndexCatalog {
    requireGraphFormat(view);
    const raw = view.minimumVersion ? bytes(view.root, CATALOG) : renderCatalog(new Map());
    check(raw, 'index_repair_required', 'Semantic index catalog is missing. Run refresh --fix.', { path: CATALOG }, EXIT.integrity);
    const items = graphRows(utf8(raw), 'catalog').map(line => {
        check(line.startsWith('- '), 'index_repair_required', 'Invalid catalog row. Run refresh --fix.', {}, EXIT.integrity);
        return catalogItem(strictJson(line.slice(2), 'index_repair_required'));
    });
    check(items.every((item, i) => i === 0 || items[i - 1].index_key < item.index_key),
        'index_repair_required', 'Catalog rows must be sorted and unique. Run refresh --fix.', {}, EXIT.integrity);
    return { items, catalogDigest: sha256(raw) };
}

export function requireGraphFormat(view: VaultView): void {
    check(view.format === 'v3', 'migration_required', 'Semantic indexes require a v3 vault.', {}, EXIT.conflict);
}

export function readNodes(view: VaultView): Map<string, Node> {
    const paths = nodePaths(view.root);
    check(view.minimumVersion || paths.length === 0, 'index_version_invalid', 'Restore the valid root marker before reading semantic index nodes.', {}, EXIT.integrity);
    const nodes = new Map<string, Node>();
    for (const path of paths) {
        const raw = bytes(view.root, path);
        check(raw, 'stale_input', 'Index node disappeared during read.', { path }, EXIT.conflict);
        const node = parseNode(utf8(raw), path);
        nodes.set(node.index_key, node);
    }
    validateNodes(nodes);
    return nodes;
}

const OP_FIELDS: Record<IndexOp['action'], string[]> = {
    index_create: ['action', 'indexKey', 'name', 'aliases', 'summary', 'scopeBody'],
    index_update: ['action', 'indexKey', 'patch'],
    index_link: ['action', 'keys', 'note'],
    index_unlink: ['action', 'keys'],
    index_merge: ['action', 'from', 'into'],
    index_unmerge: ['action', 'indexKey'],
};
export const INDEX_OPS = Object.keys(OP_FIELDS) as IndexOp['action'][];
const labelsOf = (node: Node) => [node.index_key, node.name, ...node.aliases];

/** Applies every operation in memory and renders each changed node once. */
export function planNodes(view: VaultView, ops: IndexOp[], actor: string, now: string, recordId?: string) {
    check(Array.isArray(ops), 'usage_invalid', 'indexOps must be an array.');
    indexLine(actor, 'indexActor');
    const nodes = readNodes(view), before = new Set(nodes.keys()), changes: PreviewFile[] = [];
    const keys = new Set<string>(), read = new Set<string>(), dirty = new Set<string>();
    const touch = (value: unknown) => { const key = indexKey(value); keys.add(key); read.add(key); return key; };
    const current = (value: unknown) => {
        const key = touch(value), node = nodes.get(key);
        check(node?.state === 'current', 'index_key_unknown', 'Current index key was not found.', { key }, EXIT.notFound);
        return node;
    };
    const pair = (value: unknown) => {
        check(Array.isArray(value) && value.length === 2, 'usage_invalid', 'keys must name two index keys.');
        const [a, b] = [current(value[0]).index_key, current(value[1]).index_key].sort();
        check(a !== b, 'usage_invalid', 'A topic cannot neighbor itself.', { key: a });
        return [a, b];
    };
    const save = (node: Node, action: IndexOp['action']) => {
        const source = { relation: action, ref: actor, note: recordId ? `${now} ${recordId}` : now };
        validateSource(source);
        nodes.set(node.index_key, { ...node, updated_at: now, sources: [...node.sources, source] });
        read.add(node.index_key);
        dirty.add(node.index_key);
    };
    for (const op of ops) {
        check(object(op) && Object.hasOwn(OP_FIELDS, op.action), 'usage_invalid', 'Unsupported index operation.');
        nodeOptions(op, OP_FIELDS[op.action]);
        switch (op.action) {
            case 'index_create': {
                const key = touch(op.indexKey);
                check(!nodes.has(key), 'index_key_conflict', 'Index key already exists.', { key }, EXIT.conflict);
                save({ index_key: key, name: indexLine(op.name, 'name'), aliases: op.aliases === undefined ? [] : aliases(op.aliases).sort(byAlias),
                    summary: indexLine(op.summary, 'summary', 120), neighbors: [], state: 'current', created_at: now, updated_at: now, scopeBody: scope(op.scopeBody), sources: [] }, op.action);
                break;
            }
            case 'index_update': {
                const prior = current(op.indexKey);
                nodeOptions(op.patch, ['name', 'summary', 'scopeBody', 'aliases']);
                const patch = op.patch, next: Node = { ...prior };
                if (patch.name !== undefined) next.name = indexLine(patch.name, 'name');
                if (patch.summary !== undefined) next.summary = indexLine(patch.summary, 'summary', 120);
                if (patch.scopeBody !== undefined) next.scopeBody = scope(patch.scopeBody);
                if (patch.aliases !== undefined) {
                    nodeOptions(patch.aliases, ['add', 'remove']);
                    const remove = new Set((patch.aliases.remove === undefined ? [] : aliases(patch.aliases.remove)).map(fold));
                    const add = patch.aliases.add === undefined ? [] : aliases(patch.aliases.add);
                    next.aliases = [...prior.aliases.filter(alias => !remove.has(fold(alias))), ...add].sort(byAlias);
                }
                if (canonicalDigest(next) !== canonicalDigest(prior)) save(next, op.action);
                break;
            }
            case 'index_link': {
                const [a, b] = pair(op.keys), node = nodes.get(a)!, note = indexLine(op.note, 'note');
                if (!node.neighbors.some(edge => edge.key === b && edge.note === note))
                    save({ ...node, neighbors: [...node.neighbors.filter(edge => edge.key !== b), { key: b, note }].sort((x, y) => compareText(x.key, y.key)) }, op.action);
                break;
            }
            case 'index_unlink': {
                // Edges carried over from merged topics are part of the same visible link.
                const wanted = pair(op.keys).join(' ');
                for (const node of [...nodes.values()]) {
                    const kept = node.neighbors.filter(edge => [finalKey(nodes, node.index_key), finalKey(nodes, edge.key)].sort().join(' ') !== wanted);
                    if (kept.length !== node.neighbors.length) save({ ...node, neighbors: kept }, op.action);
                }
                break;
            }
            case 'index_merge': {
                const from = current(op.from), into = current(op.into);
                check(from.index_key !== into.index_key, 'usage_invalid', 'A topic cannot merge into itself.', { key: from.index_key });
                const held = new Set(labelsOf(into).map(fold)), moved: string[] = [];
                for (const label of labelsOf(from)) if (!held.has(fold(label))) { held.add(fold(label)); moved.push(label); }
                save({ ...from, state: 'retired', merged_into: into.index_key }, op.action);
                if (moved.length) save({ ...into, aliases: [...into.aliases, ...moved].sort(byAlias) }, op.action);
                break;
            }
            case 'index_unmerge': {
                const key = touch(op.indexKey), node = nodes.get(key);
                check(node?.state === 'retired', 'index_key_unknown', 'No merged index key was found.', { key }, EXIT.notFound);
                const into = nodes.get(node.merged_into!)!;
                keys.add(into.index_key);
                read.add(into.index_key);
                check(into.state === 'current', 'index_unmerge_order', 'The destination was merged later. Undo that merge first.', { key, into: into.index_key }, EXIT.conflict);
                const { merged_into: _, ...revived } = node;
                save({ ...revived, state: 'current' }, op.action);
                const moved = new Set(labelsOf(node).map(fold)), kept = into.aliases.filter(alias => !moved.has(fold(alias)));
                if (kept.length !== into.aliases.length) save({ ...into, aliases: kept }, op.action);
                break;
            }
        }
    }
    validateNodes(nodes);
    const preconditions = [...read].sort().map(key => ({ path: nodePath(key), sha256: before.has(key) ? sha256(bytes(view.root, nodePath(key))!) : null }));
    for (const key of [...dirty].sort()) {
        const path = nodePath(key), content = renderNode(nodes.get(key)!);
        parseNode(content, path);
        changes.push({ path, beforeDigest: before.has(key) ? sha256(bytes(view.root, path)!) : null, afterDigest: sha256(fileBytes(content)), content });
    }
    return { changes, keys: [...keys].sort(), preconditions };
}

export function nodesAfter(view: VaultView, changes: PreviewFile[], records: Loaded[], repair = false): Map<string, Node> {
    const nodes = readNodes(view);
    for (const change of changes.filter(c => c.path.startsWith(INDEX_DIR + '/'))) {
        check(change.content !== null, 'plan_invalid', 'A node cannot be removed.');
        const node = parseNode(change.content, change.path);
        nodes.set(node.index_key, node);
    }
    validateNodes(nodes);
    for (const record of records) {
        const keys = record.record.headers.index_keys as string[] | undefined;
        if (repair) check(view.minimumVersion || keys === undefined, 'index_version_invalid', 'Restore the valid root marker before repairing assigned records.', { id: record.id }, EXIT.integrity);
        // A merged key stays valid: it resolves to its Current destination.
        for (const key of keys ?? []) check(nodes.has(key),
            'index_key_unknown', 'Record references an unknown index key.', { key, id: record.id }, EXIT.conflict);
    }
    return nodes;
}

function renderList(view: VaultView, records: Loaded[]): Buffer {
    const lines = (state: 'current' | 'history') => records.filter(record => record.state === state)
        .sort((a, b) => compareText(a.record.headers.created_at as string, b.record.headers.created_at as string) || compareText(a.id, b.id))
        .map(record => {
            const { path, ...fields } = rowOf(record, view.projections).fields;
            return renderRow({ ...fields, relativePath: '../' + path.slice('context/'.length) });
        });
    return fileBytes(['# Index records', '', '## Current', ...block('current', lines('current')), '', '## History', ...block('history', lines('history'))].join('\n'));
}

export function projections(view: VaultView, nodes: Map<string, Node>, records: Loaded[], keys: ReadonlySet<string>, kinds: Kind[], catalog: boolean): FileChange[] {
    const changes: FileChange[] = [];
    const put = (path: string, content: Buffer) => {
        const before = bytes(view.root, path);
        if (!before?.equals(content)) changes.push({ path, content, expected: before ? sha256(before) : null });
    };
    if (catalog) put(CATALOG, renderCatalog(nodes));
    const selected = new Map([...keys].flatMap(key => [key, finalKey(nodes, key)]).map(key => [key, [] as Loaded[]]));
    const unindexed = new Map(kinds.map(kind => [kind, [] as string[]]));
    for (const record of records) {
        const assigned = record.record.headers.index_keys as string[] | undefined;
        if (assigned?.length) for (const key of new Set(assigned.map(key => finalKey(nodes, key)))) selected.get(key)?.push(record);
        else if (record.state === 'current') unindexed.get(record.kind)?.push(record.id);
    }
    for (const [key, list] of selected) {
        if (nodes.get(key)?.state !== 'retired') { put(listPath(key), renderList(view, list)); continue; }
        // A merged key has no list of its own, so a lookup goes through its node.
        const before = bytes(view.root, listPath(key));
        if (before) changes.push({ path: listPath(key), content: null, expected: sha256(before) });
    }
    for (const [kind, ids] of unindexed) put(unindexedPath(kind), Buffer.from(ids.sort().map(id => id + '\n').join(''), 'ascii'));
    return changes;
}

export function orphanedLists(view: VaultView, nodes: ReadonlyMap<string, Node>): FileChange[] {
    const changes: FileChange[] = [];
    for (const entry of indexEntries(view.root)) {
        const key = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.index\.md$/.exec(entry.name)?.[1];
        if (!key || key.length > 64 || key === 'catalog' || nodes.has(key)) continue;
        const path = listPath(key), before = bytes(view.root, path);
        if (before) changes.push({ path, content: null, expected: sha256(before) });
    }
    return changes.sort((a, b) => compareText(a.path, b.path));
}

/** Current records of one kind without a topic, or null when the set is missing or damaged. */
export function readUnindexed(view: VaultView, kind: Kind): string[] | null {
    const text = bytes(view.root, unindexedPath(kind))?.toString('latin1');
    if (text === undefined || !/^(?:ctx_[0-9a-f]{32}\n)*$/.test(text)) return null;
    const ids = text.split('\n').filter(Boolean);
    return new Set(ids).size === ids.length ? ids : null;
}

/**
 * Checks the topic lists and unassigned sets against the Current rows of the areas read, without opening a record.
 * A Current record is in its kind's set or in a topic list, never both, so anything else means a row was lost or
 * altered. `doubtful` holds the records that only their own files can answer for.
 */
export function topicMembership(view: VaultView, kinds: Kind[], rows: Row[]) {
    const listed = new Map<string, Set<string>>(), listedKinds = new Map<string, string>();
    for (const entry of indexEntries(view.root)) {
        const key = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.index\.md$/.exec(entry.name)?.[1];
        if (!key || key === 'catalog' || !indexFileStat(view.root, nodePath(key))) continue;
        let lines: string[];
        // A damaged list accounts for nothing; the query that needs it reports it.
        try { lines = graphRows(utf8(bytes(view.root, listPath(key))!), 'current'); }
        catch (error) { if (error instanceof WhyveError && error.code === 'index_repair_required') continue; throw error; }
        for (const line of lines) {
            const [, id, kind] = /^.* · id=(ctx_[0-9a-f]{32}); kind=([a-z]+); state=current; /.exec(line) ?? [];
            if (!id) continue;
            if (!listed.has(id)) listed.set(id, new Set());
            listed.get(id)!.add(key);
            listedKinds.set(id, kind);
        }
    }
    const unassigned = new Map(kinds.map(kind => [kind, readUnindexed(view, kind)] as const).map(([kind, ids]) => [kind, ids && new Set(ids)] as const));
    const current = new Set<string>(), doubtful = new Set<string>(), mismatched = new Set<Kind>();
    for (const { fields: { id, kind, state } } of rows) {
        if (state !== 'current' || !unassigned.has(kind)) continue;
        current.add(id);
        const set = unassigned.get(kind);
        if (set ? set.has(id) === listed.has(id) : !listed.has(id)) {
            doubtful.add(id);
            if (set) mismatched.add(kind);
        }
    }
    for (const kind of kinds)
        if ([...unassigned.get(kind) ?? []].some(id => !current.has(id)) || [...listedKinds].some(([id, of]) => of === kind && !current.has(id))) mismatched.add(kind);
    return { listed, unassigned, doubtful, mismatched };
}

/** Follows merge records for a key that has no record list. Node files are read only then. */
export function resolveKey(view: VaultView, key: string): string {
    const seen = new Set<string>();
    let current = key;
    while (!seen.has(current) && !indexFileStat(view.root, listPath(current)) && indexFileStat(view.root, nodePath(current))) {
        seen.add(current);
        const path = nodePath(current), into = parseNode(utf8(bytes(view.root, path)!), path).merged_into;
        if (!into) break;
        current = into;
    }
    return current;
}

/** The rows of one topic's record list, Current before History. */
export function readKeyList(view: VaultView, key: string): { rows: Row[]; digest: string } {
    const path = listPath(key), raw = view.minimumVersion ? bytes(view.root, path) : null;
    if (!raw) {
        check(view.minimumVersion && indexFileStat(view.root, nodePath(key)), 'index_key_unknown', 'Index key is not registered.', { key }, EXIT.notFound);
        check(false, 'index_repair_required', 'Index record list is missing. Run refresh --fix.', { path }, EXIT.integrity);
    }
    const text = utf8(raw), seen = new Set<string>();
    const rows = (['current', 'history'] as const).flatMap(state => graphRows(text, state).map(rawLine => {
        const { relativePath, ...fields } = parseNodeRow(rawLine).fields;
        check(fields.state === state && view.kinds.includes(fields.kind) && !seen.has(fields.id),
            'index_row_invalid', 'Wrong or duplicate row in semantic index.', { id: fields.id }, EXIT.integrity);
        seen.add(fields.id);
        return { rawLine, fields: { ...fields, path: `context/${fields.kind}/${relativePath}` } };
    }));
    return { rows, digest: sha256(raw) };
}

export function queryIndex(view: VaultView, keys: string[], match: 'all' | 'any', kinds: Kind[], strict: boolean) {
    requireGraphFormat(view);
    const missing: string[] = [], digests: [string, string | null][] = [], resolved = new Set<string>();
    const found = new Map<string, { row: Row; count: number }>();
    for (const requested of keys) {
        let list: ReturnType<typeof readKeyList>;
        try {
            const key = view.minimumVersion ? resolveKey(view, requested) : requested;
            if (resolved.has(key)) continue;
            resolved.add(key);
            list = readKeyList(view, key);
        }
        catch (error) {
            if (strict || (error instanceof WhyveError && ['path_unsafe', 'path_escape', 'symlink_path', 'index_key_unknown', 'file_type_invalid'].includes(error.code))) throw error;
            resolved.add(requested);
            missing.push(requested);
            digests.push([requested, null]);
            continue;
        }
        digests.push([requested, list.digest]);
        for (const row of list.rows) {
            const prior = found.get(row.fields.id);
            check(!prior || prior.row.rawLine === row.rawLine, 'index_conflicting_rows', 'Index lists have conflicting rows for one record.', { id: row.fields.id }, EXIT.integrity);
            if (prior) prior.count++;
            else found.set(row.fields.id, { row, count: 1 });
        }
    }
    let unindexedCount = 0;
    for (const kind of kinds) {
        const path = unindexedPath(kind), stat = indexFileStat(view.root, path);
        check(stat && stat.size % 37 === 0, 'index_repair_required', 'Invalid unassigned-record set. Run refresh --fix.', { path }, EXIT.integrity);
        unindexedCount += stat.size / 37;
    }
    const rowsByKind = new Map<Kind, Row[]>();
    for (const { row, count } of found.values()) {
        if (match === 'all' && count !== resolved.size) continue;
        const list = rowsByKind.get(row.fields.kind);
        if (list) list.push(row);
        else rowsByKind.set(row.fields.kind, [row]);
    }
    return { rowsByKind, missing, unindexedCount, digest: canonicalDigest(digests) };
}
