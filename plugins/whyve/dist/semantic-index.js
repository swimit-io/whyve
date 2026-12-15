"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.unindexedPath = exports.catalogPath = void 0;
exports.readCatalog = readCatalog;
exports.requireGraphFormat = requireGraphFormat;
exports.readNodes = readNodes;
exports.planNodes = planNodes;
exports.nodesAfter = nodesAfter;
exports.projections = projections;
exports.orphanedLists = orphanedLists;
exports.queryIndex = queryIndex;
const common_1 = require("./common");
const filesystem_1 = require("./filesystem");
const index_format_1 = require("./index-format");
const record_1 = require("./record");
const index_row_1 = require("./index-row");
const vault_1 = require("./vault");
const CATALOG = `${index_format_1.INDEX_DIR}/catalog.index.md`;
const nodePath = (key) => `${index_format_1.INDEX_DIR}/${key}.md`;
const listPath = (key) => `${index_format_1.INDEX_DIR}/${key}.index.md`;
exports.catalogPath = CATALOG;
const unindexedPath = (kind) => `${index_format_1.INDEX_DIR}/unindexed/${kind}.ids`;
exports.unindexedPath = unindexedPath;
const schema = 'context-index-node/v1';
const fold = (text) => (0, common_1.normalizedKey)(text).replace(/\p{White_Space}+/gu, ' ').replace(/^ | $/g, '');
const byAlias = (a, b) => (0, common_1.compareText)(fold(a), fold(b));
function nodeOptions(value, fields) {
    (0, common_1.check)((0, common_1.object)(value) && Object.keys(value).every(key => fields.includes(key)), 'usage_invalid', 'Unexpected index operation field.');
}
function aliases(value) {
    (0, common_1.check)(Array.isArray(value), 'index_node_invalid', 'Aliases must be a list of names.');
    return value.map(alias => (0, index_format_1.indexLine)(alias, 'alias'));
}
function scope(value) {
    (0, common_1.check)(typeof value === 'string' && value.trim() && !value.includes('\0'), 'index_node_invalid', 'A node requires a scope body.');
    return value.replace(/\r\n?/g, '\n').trim();
}
function catalogItem(value) {
    (0, common_1.exact)(value, ['index_key', 'name', 'aliases', 'summary', 'neighbors'], 'index_node_invalid');
    (0, common_1.check)(Array.isArray(value.neighbors), 'index_node_invalid', 'Neighbors must be an array.');
    const neighbors = value.neighbors.map((entry) => {
        (0, common_1.exact)(entry, ['key', 'note'], 'index_node_invalid');
        return { key: (0, index_format_1.indexKey)(entry.key), note: (0, index_format_1.indexLine)(entry.note, 'note') };
    });
    return { index_key: (0, index_format_1.indexKey)(value.index_key), name: (0, index_format_1.indexLine)(value.name, 'name'), aliases: aliases(value.aliases), summary: (0, index_format_1.indexLine)(value.summary, 'summary', 120), neighbors };
}
function parseNode(content, path) {
    const { headers, lines, closing } = (0, record_1.parseIndexNodeHeaders)(content);
    const { schema: version, state, merged_into, created_at, updated_at, ...fields } = headers;
    const item = catalogItem(fields);
    (0, common_1.check)(version === schema && path === nodePath(item.index_key) && (state === 'current' ? merged_into === undefined : state === 'retired' && typeof merged_into === 'string'), 'index_node_invalid', 'Invalid node identity or state.', { path }, common_1.EXIT.integrity);
    (0, common_1.check)(typeof created_at === 'string' && typeof updated_at === 'string' && Date.parse((0, common_1.timestamp)(created_at)) <= Date.parse((0, common_1.timestamp)(updated_at)), 'index_node_invalid', 'Invalid node timestamps.', { path }, common_1.EXIT.integrity);
    const sourcesAt = lines.lastIndexOf('## Sources');
    (0, common_1.check)(lines[closing + 1] === '' && lines[closing + 2] === '## 범위' && sourcesAt > closing + 3, 'index_node_invalid', 'A node requires scope and audit sections.', { path }, common_1.EXIT.integrity);
    const sources = lines.slice(sourcesAt + 1).join('\n').trim().split('\n').map(record_1.parseSource);
    sources.forEach(record_1.validateSource);
    return { ...item, state: state, ...(merged_into === undefined ? {} : { merged_into: (0, index_format_1.indexKey)(merged_into) }), created_at, updated_at, scopeBody: scope(lines.slice(closing + 3, sourcesAt).join('\n')), sources };
}
function renderNode(node) {
    const { scopeBody, sources, ...fields } = node;
    return ['---', ...Object.entries({ schema, ...fields }).map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
        '---', '', '## 범위', '', scopeBody, '', '## Sources', '', ...sources.map(record_1.renderSource), ''].join('\n');
}
function validateNodes(nodes) {
    const vocabulary = new Map();
    for (const node of nodes.values()) {
        const key = node.index_key;
        if (node.state === 'current') {
            const labels = new Set([fold(key), fold(node.name)]);
            for (const alias of node.aliases) {
                const label = fold(alias);
                (0, common_1.check)(!labels.has(label), 'index_alias_conflict', 'An index alias duplicates a name, key or alias.', { key, alias }, common_1.EXIT.conflict);
                labels.add(label);
            }
            for (const label of labels) {
                (0, common_1.check)(!vocabulary.has(label), 'index_alias_conflict', 'Index node vocabulary overlaps.', { key, other: vocabulary.get(label), label }, common_1.EXIT.conflict);
                vocabulary.set(label, key);
            }
        }
        const visited = new Set([key]);
        for (let target = node.merged_into; target; target = nodes.get(target).merged_into) {
            (0, common_1.check)(!visited.has(target) && nodes.has(target), 'index_node_invalid', 'Invalid merge destination or cycle.', { key, target }, common_1.EXIT.integrity);
            visited.add(target);
        }
        const neighbors = new Set();
        for (const edge of node.neighbors) {
            (0, common_1.check)(key < edge.key && nodes.has(edge.key) && !neighbors.has(edge.key), 'index_node_invalid', 'Invalid or repeated neighbor.', { key, neighbor: edge.key }, common_1.EXIT.integrity);
            neighbors.add(edge.key);
        }
    }
}
const marker = (edge, name) => `<!-- ${edge} CONTEXT GENERATED:${name} -->`;
function block(name, rows) {
    return [marker('BEGIN', name), ...rows, marker('END', name)];
}
function graphRows(text, name) {
    const lines = text.split('\n'), begin = marker('BEGIN', name), end = marker('END', name);
    const first = lines.indexOf(begin), last = lines.indexOf(end);
    (0, common_1.check)(first >= 0 && first < last && lines.lastIndexOf(begin) === first && lines.lastIndexOf(end) === last, 'index_repair_required', 'A semantic index block is missing or duplicated. Run refresh --fix.', { block: name }, common_1.EXIT.integrity);
    return lines.slice(first + 1, last);
}
function renderCatalog(nodes) {
    const items = new Map();
    for (const [key, node] of nodes) {
        if (node.state === 'current')
            items.set(key, { index_key: key, name: node.name, aliases: [...node.aliases].sort(byAlias), summary: node.summary, neighbors: [] });
    }
    for (const [key, node] of nodes) {
        for (const edge of node.neighbors) {
            if (!items.has(key) || !items.has(edge.key))
                continue;
            items.get(key).neighbors.push(edge);
            items.get(edge.key).neighbors.push({ key, note: edge.note });
        }
    }
    const lines = [...items.keys()].sort().map(key => {
        const item = items.get(key);
        item.neighbors.sort((a, b) => (0, common_1.compareText)(a.key, b.key));
        return '- ' + JSON.stringify(item);
    });
    return (0, common_1.fileBytes)(['# Index catalog', '', ...block('catalog', lines)].join('\n'));
}
function readCatalog(view) {
    requireGraphFormat(view);
    const raw = view.minimumVersion ? (0, filesystem_1.bytes)(view.root, CATALOG) : renderCatalog(new Map());
    (0, common_1.check)(raw, 'index_repair_required', 'Semantic index catalog is missing. Run refresh --fix.', { path: CATALOG }, common_1.EXIT.integrity);
    const items = graphRows((0, filesystem_1.utf8)(raw), 'catalog').map(line => {
        (0, common_1.check)(line.startsWith('- '), 'index_repair_required', 'Invalid catalog row. Run refresh --fix.', {}, common_1.EXIT.integrity);
        return catalogItem((0, common_1.strictJson)(line.slice(2), 'index_repair_required'));
    });
    (0, common_1.check)(items.every((item, i) => i === 0 || items[i - 1].index_key < item.index_key), 'index_repair_required', 'Catalog rows must be sorted and unique. Run refresh --fix.', {}, common_1.EXIT.integrity);
    return { items, catalogDigest: (0, common_1.sha256)(raw) };
}
function requireGraphFormat(view) {
    (0, common_1.check)(view.format === 'v3', 'migration_required', 'Semantic indexes require a v3 vault.', {}, common_1.EXIT.conflict);
}
function readNodes(view) {
    const paths = (0, index_format_1.nodePaths)(view.root);
    (0, common_1.check)(view.minimumVersion || paths.length === 0, 'index_version_invalid', 'Restore the valid root marker before reading semantic index nodes.', {}, common_1.EXIT.integrity);
    const nodes = new Map();
    for (const path of paths) {
        const raw = (0, filesystem_1.bytes)(view.root, path);
        (0, common_1.check)(raw, 'stale_input', 'Index node disappeared during read.', { path }, common_1.EXIT.conflict);
        const node = parseNode((0, filesystem_1.utf8)(raw), path);
        nodes.set(node.index_key, node);
    }
    validateNodes(nodes);
    return nodes;
}
function planNodes(view, ops, actor, now, recordId) {
    (0, common_1.check)(Array.isArray(ops), 'usage_invalid', 'indexOps must be an array.');
    (0, index_format_1.indexLine)(actor, 'indexActor');
    const nodes = readNodes(view), changes = [], keys = new Set();
    const preconditions = [];
    for (const op of ops) {
        nodeOptions(op, op?.action === 'index_create' ? ['action', 'indexKey', 'name', 'aliases', 'summary', 'scopeBody'] : ['action', 'indexKey', 'patch']);
        const key = (0, index_format_1.indexKey)(op.indexKey), path = nodePath(key), prior = nodes.get(key);
        (0, common_1.check)(!keys.has(key), 'usage_invalid', 'Combine node changes into one operation per key.', { key });
        keys.add(key);
        const beforeDigest = prior ? (0, common_1.sha256)((0, filesystem_1.bytes)(view.root, path)) : null;
        preconditions.push({ path, sha256: beforeDigest });
        let next;
        if (op.action === 'index_create') {
            (0, common_1.check)(!prior, 'index_key_conflict', 'Index key already exists.', { key }, common_1.EXIT.conflict);
            next = { index_key: key, name: (0, index_format_1.indexLine)(op.name, 'name'), aliases: op.aliases === undefined ? [] : aliases(op.aliases).sort(byAlias),
                summary: (0, index_format_1.indexLine)(op.summary, 'summary', 120), neighbors: [], state: 'current', created_at: now, updated_at: now, scopeBody: scope(op.scopeBody), sources: [] };
        }
        else {
            (0, common_1.check)(op.action === 'index_update', 'usage_invalid', 'Unsupported index operation.');
            (0, common_1.check)(prior?.state === 'current', 'index_key_unknown', 'Current index key was not found.', { key }, common_1.EXIT.notFound);
            nodeOptions(op.patch, ['name', 'summary', 'scopeBody', 'aliases']);
            const patch = op.patch;
            next = { ...prior };
            if (patch.name !== undefined)
                next.name = (0, index_format_1.indexLine)(patch.name, 'name');
            if (patch.summary !== undefined)
                next.summary = (0, index_format_1.indexLine)(patch.summary, 'summary', 120);
            if (patch.scopeBody !== undefined)
                next.scopeBody = scope(patch.scopeBody);
            if (patch.aliases !== undefined) {
                nodeOptions(patch.aliases, ['add', 'remove']);
                const remove = new Set((patch.aliases.remove === undefined ? [] : aliases(patch.aliases.remove)).map(fold));
                const add = patch.aliases.add === undefined ? [] : aliases(patch.aliases.add);
                next.aliases = [...prior.aliases.filter(alias => !remove.has(fold(alias))), ...add].sort(byAlias);
            }
            if ((0, common_1.canonicalDigest)(next) === (0, common_1.canonicalDigest)(prior))
                continue;
            next.updated_at = now;
        }
        const source = { relation: op.action, ref: actor, note: recordId ? `${now} ${recordId}` : now };
        (0, record_1.validateSource)(source);
        next.sources = [...next.sources, source];
        const content = renderNode(next);
        parseNode(content, path);
        nodes.set(key, next);
        changes.push({ path, beforeDigest, afterDigest: (0, common_1.sha256)((0, common_1.fileBytes)(content)), content });
    }
    validateNodes(nodes);
    return { changes, keys: [...keys].sort(), preconditions };
}
function nodesAfter(view, changes, records, repair = false) {
    const nodes = readNodes(view);
    for (const change of changes.filter(c => c.path.startsWith(index_format_1.INDEX_DIR + '/'))) {
        (0, common_1.check)(change.content !== null, 'plan_invalid', 'A node cannot be removed.');
        const node = parseNode(change.content, change.path);
        nodes.set(node.index_key, node);
    }
    validateNodes(nodes);
    for (const record of records) {
        const keys = record.record.headers.index_keys;
        if (repair)
            (0, common_1.check)(view.minimumVersion || keys === undefined, 'index_version_invalid', 'Restore the valid root marker before repairing assigned records.', { id: record.id }, common_1.EXIT.integrity);
        for (const key of keys ?? [])
            (0, common_1.check)(nodes.get(key)?.state === 'current', 'index_key_unknown', 'Record references an unknown Current index key.', { key, id: record.id }, common_1.EXIT.conflict);
    }
    return nodes;
}
function renderList(view, records) {
    const lines = (state) => records.filter(record => record.state === state)
        .sort((a, b) => (0, common_1.compareText)(a.record.headers.created_at, b.record.headers.created_at) || (0, common_1.compareText)(a.id, b.id))
        .map(record => {
        const { path, ...fields } = (0, vault_1.rowOf)(record, view.projections).fields;
        return (0, index_row_1.renderRow)({ ...fields, relativePath: '../' + path.slice('context/'.length) });
    });
    return (0, common_1.fileBytes)(['# Index records', '', '## Current', ...block('current', lines('current')), '', '## History', ...block('history', lines('history'))].join('\n'));
}
function projections(view, nodes, records, keys, kinds, catalog) {
    const changes = [];
    const put = (path, content) => {
        const before = (0, filesystem_1.bytes)(view.root, path);
        if (!before?.equals(content))
            changes.push({ path, content, expected: before ? (0, common_1.sha256)(before) : null });
    };
    if (catalog)
        put(CATALOG, renderCatalog(nodes));
    const selected = new Map([...keys].map(key => [key, []]));
    const unindexed = new Map(kinds.map(kind => [kind, []]));
    for (const record of records) {
        const assigned = record.record.headers.index_keys;
        if (assigned?.length)
            for (const key of assigned)
                selected.get(key)?.push(record);
        else if (record.state === 'current')
            unindexed.get(record.kind)?.push(record.id);
    }
    for (const [key, list] of selected)
        put(listPath(key), renderList(view, list));
    for (const [kind, ids] of unindexed)
        put((0, exports.unindexedPath)(kind), Buffer.from(ids.sort().map(id => id + '\n').join(''), 'ascii'));
    return changes;
}
function orphanedLists(view, nodes) {
    const changes = [];
    for (const entry of (0, index_format_1.indexEntries)(view.root)) {
        const key = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.index\.md$/.exec(entry.name)?.[1];
        if (!key || key.length > 64 || key === 'catalog' || nodes.has(key))
            continue;
        const path = listPath(key), before = (0, filesystem_1.bytes)(view.root, path);
        if (before)
            changes.push({ path, content: null, expected: (0, common_1.sha256)(before) });
    }
    return changes.sort((a, b) => (0, common_1.compareText)(a.path, b.path));
}
function queryIndex(view, keys, match, kinds, strict) {
    requireGraphFormat(view);
    const missing = [], digests = [];
    const found = new Map();
    for (const key of keys) {
        const path = listPath(key);
        let rows, digest;
        try {
            const raw = view.minimumVersion ? (0, filesystem_1.bytes)(view.root, path) : null;
            if (!raw) {
                (0, common_1.check)(view.minimumVersion && (0, index_format_1.indexFileStat)(view.root, nodePath(key)), 'index_key_unknown', 'Index key is not registered.', { key }, common_1.EXIT.notFound);
                (0, common_1.check)(false, 'index_repair_required', 'Index record list is missing. Run refresh --fix.', { path }, common_1.EXIT.integrity);
            }
            digest = (0, common_1.sha256)(raw);
            const text = (0, filesystem_1.utf8)(raw), seen = new Set();
            rows = ['current', 'history'].flatMap(state => graphRows(text, state).map(rawLine => {
                const { relativePath, ...fields } = (0, index_row_1.parseNodeRow)(rawLine).fields;
                (0, common_1.check)(fields.state === state && view.kinds.includes(fields.kind) && !seen.has(fields.id), 'index_row_invalid', 'Wrong or duplicate row in semantic index.', { id: fields.id }, common_1.EXIT.integrity);
                seen.add(fields.id);
                return { rawLine, fields: { ...fields, path: `context/${fields.kind}/${relativePath}` } };
            }));
        }
        catch (error) {
            if (strict || (error instanceof common_1.WhyveError && ['path_unsafe', 'path_escape', 'symlink_path', 'index_key_unknown', 'file_type_invalid'].includes(error.code)))
                throw error;
            missing.push(key);
            digests.push([key, null]);
            continue;
        }
        digests.push([key, digest]);
        for (const row of rows) {
            const prior = found.get(row.fields.id);
            (0, common_1.check)(!prior || prior.row.rawLine === row.rawLine, 'index_conflicting_rows', 'Index lists have conflicting rows for one record.', { id: row.fields.id }, common_1.EXIT.integrity);
            if (prior)
                prior.count++;
            else
                found.set(row.fields.id, { row, count: 1 });
        }
    }
    let unindexedCount = 0;
    for (const kind of kinds) {
        const path = (0, exports.unindexedPath)(kind), stat = (0, index_format_1.indexFileStat)(view.root, path);
        (0, common_1.check)(stat && stat.size % 37 === 0, 'index_repair_required', 'Invalid unassigned-record set. Run refresh --fix.', { path }, common_1.EXIT.integrity);
        unindexedCount += stat.size / 37;
    }
    const rowsByKind = new Map();
    for (const { row, count } of found.values()) {
        if (match === 'all' && count !== keys.length)
            continue;
        const list = rowsByKind.get(row.fields.kind);
        if (list)
            list.push(row);
        else
            rowsByKind.set(row.fields.kind, [row]);
    }
    return { rowsByKind, missing, unindexedCount, digest: (0, common_1.canonicalDigest)(digests) };
}
