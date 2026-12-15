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

function renderCatalog(nodes: Map<string, Node>): Buffer {
    const items = new Map<string, IndexCatalogItem>();
    for (const [key, node] of nodes) {
        if (node.state === 'current') items.set(key, { index_key: key, name: node.name, aliases: [...node.aliases].sort(byAlias), summary: node.summary, neighbors: [] });
    }
    for (const [key, node] of nodes) {
        for (const edge of node.neighbors) {
            if (!items.has(key) || !items.has(edge.key)) continue;
            items.get(key)!.neighbors.push(edge);
            items.get(edge.key)!.neighbors.push({ key, note: edge.note });
        }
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

export function planNodes(view: VaultView, ops: IndexOp[], actor: string, now: string, recordId?: string) {
    check(Array.isArray(ops), 'usage_invalid', 'indexOps must be an array.');
    indexLine(actor, 'indexActor');
    const nodes = readNodes(view), changes: PreviewFile[] = [], keys = new Set<string>();
    const preconditions: { path: string; sha256: string | null }[] = [];
    for (const op of ops) {
        nodeOptions(op, op?.action === 'index_create' ? ['action', 'indexKey', 'name', 'aliases', 'summary', 'scopeBody'] : ['action', 'indexKey', 'patch']);
        const key = indexKey(op.indexKey), path = nodePath(key), prior = nodes.get(key);
        check(!keys.has(key), 'usage_invalid', 'Combine node changes into one operation per key.', { key });
        keys.add(key);
        const beforeDigest = prior ? sha256(bytes(view.root, path)!) : null;
        preconditions.push({ path, sha256: beforeDigest });
        let next: Node;
        if (op.action === 'index_create') {
            check(!prior, 'index_key_conflict', 'Index key already exists.', { key }, EXIT.conflict);
            next = { index_key: key, name: indexLine(op.name, 'name'), aliases: op.aliases === undefined ? [] : aliases(op.aliases).sort(byAlias),
                summary: indexLine(op.summary, 'summary', 120), neighbors: [], state: 'current', created_at: now, updated_at: now, scopeBody: scope(op.scopeBody), sources: [] };
        }
        else {
            check(op.action === 'index_update', 'usage_invalid', 'Unsupported index operation.');
            check(prior?.state === 'current', 'index_key_unknown', 'Current index key was not found.', { key }, EXIT.notFound);
            nodeOptions(op.patch, ['name', 'summary', 'scopeBody', 'aliases']);
            const patch = op.patch;
            next = { ...prior };
            if (patch.name !== undefined) next.name = indexLine(patch.name, 'name');
            if (patch.summary !== undefined) next.summary = indexLine(patch.summary, 'summary', 120);
            if (patch.scopeBody !== undefined) next.scopeBody = scope(patch.scopeBody);
            if (patch.aliases !== undefined) {
                nodeOptions(patch.aliases, ['add', 'remove']);
                const remove = new Set((patch.aliases.remove === undefined ? [] : aliases(patch.aliases.remove)).map(fold));
                const add = patch.aliases.add === undefined ? [] : aliases(patch.aliases.add);
                next.aliases = [...prior.aliases.filter(alias => !remove.has(fold(alias))), ...add].sort(byAlias);
            }
            if (canonicalDigest(next) === canonicalDigest(prior)) continue;
            next.updated_at = now;
        }
        const source = { relation: op.action, ref: actor, note: recordId ? `${now} ${recordId}` : now };
        validateSource(source);
        next.sources = [...next.sources, source];
        const content = renderNode(next);
        parseNode(content, path);
        nodes.set(key, next);
        changes.push({ path, beforeDigest, afterDigest: sha256(fileBytes(content)), content });
    }
    validateNodes(nodes);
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
        for (const key of keys ?? []) check(nodes.get(key)?.state === 'current',
            'index_key_unknown', 'Record references an unknown Current index key.', { key, id: record.id }, EXIT.conflict);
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
    const selected = new Map([...keys].map(key => [key, [] as Loaded[]]));
    const unindexed = new Map(kinds.map(kind => [kind, [] as string[]]));
    for (const record of records) {
        const assigned = record.record.headers.index_keys as string[] | undefined;
        if (assigned?.length) for (const key of assigned) selected.get(key)?.push(record);
        else if (record.state === 'current') unindexed.get(record.kind)?.push(record.id);
    }
    for (const [key, list] of selected) put(listPath(key), renderList(view, list));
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

export function queryIndex(view: VaultView, keys: string[], match: 'all' | 'any', kinds: Kind[], strict: boolean) {
    requireGraphFormat(view);
    const missing: string[] = [], digests: [string, string | null][] = [];
    const found = new Map<string, { row: Row; count: number }>();
    for (const key of keys) {
        const path = listPath(key);
        let rows: Row[], digest: string;
        try {
            const raw = view.minimumVersion ? bytes(view.root, path) : null;
            if (!raw) {
                check(view.minimumVersion && indexFileStat(view.root, nodePath(key)), 'index_key_unknown', 'Index key is not registered.', { key }, EXIT.notFound);
                check(false, 'index_repair_required', 'Index record list is missing. Run refresh --fix.', { path }, EXIT.integrity);
            }
            digest = sha256(raw);
            const text = utf8(raw), seen = new Set<string>();
            rows = (['current', 'history'] as const).flatMap(state => graphRows(text, state).map(rawLine => {
                const { relativePath, ...fields } = parseNodeRow(rawLine).fields;
                check(fields.state === state && view.kinds.includes(fields.kind) && !seen.has(fields.id),
                    'index_row_invalid', 'Wrong or duplicate row in semantic index.', { id: fields.id }, EXIT.integrity);
                seen.add(fields.id);
                return { rawLine, fields: { ...fields, path: `context/${fields.kind}/${relativePath}` } };
            }));
        }
        catch (error) {
            if (strict || (error instanceof WhyveError && ['path_unsafe', 'path_escape', 'symlink_path', 'index_key_unknown', 'file_type_invalid'].includes(error.code))) throw error;
            missing.push(key);
            digests.push([key, null]);
            continue;
        }
        digests.push([key, digest]);
        for (const row of rows) {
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
        if (match === 'all' && count !== keys.length) continue;
        const list = rowsByKind.get(row.fields.kind);
        if (list) list.push(row);
        else rowsByKind.set(row.fields.kind, [row]);
    }
    return { rowsByKind, missing, unindexedCount, digest: canonicalDigest(digests) };
}
