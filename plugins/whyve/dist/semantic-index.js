"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.INDEX_OPS = exports.unindexedPath = exports.catalogPath = void 0;
exports.finalKey = finalKey;
exports.readCatalog = readCatalog;
exports.requireGraphFormat = requireGraphFormat;
exports.readNodes = readNodes;
exports.planNodes = planNodes;
exports.nodesAfter = nodesAfter;
exports.projections = projections;
exports.orphanedLists = orphanedLists;
exports.readUnindexed = readUnindexed;
exports.topicMembership = topicMembership;
exports.resolveKey = resolveKey;
exports.readKeyList = readKeyList;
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
/** The Current key that a merged key now means. Callers pass nodes that validateNodes accepted. */
function finalKey(nodes, key) {
    let current = key;
    for (let node = nodes.get(current); node?.merged_into; node = nodes.get(current))
        current = node.merged_into;
    return current;
}
function renderCatalog(nodes) {
    const items = new Map();
    for (const [key, node] of nodes) {
        if (node.state === 'current')
            items.set(key, { index_key: key, name: node.name, aliases: [...node.aliases].sort(byAlias), summary: node.summary, neighbors: [] });
    }
    // Edges of merged topics move to their destination; an edge between the two current keys wins.
    const edges = new Map();
    for (const key of [...nodes.keys()].sort()) {
        for (const edge of nodes.get(key).neighbors) {
            const [a, b] = [finalKey(nodes, key), finalKey(nodes, edge.key)].sort();
            if (a === b)
                continue;
            const id = a + ' ' + b, direct = finalKey(nodes, key) === key && finalKey(nodes, edge.key) === edge.key;
            if (!edges.has(id) || (direct && !edges.get(id).direct))
                edges.set(id, { a, b, note: edge.note, direct });
        }
    }
    for (const { a, b, note } of edges.values()) {
        items.get(a).neighbors.push({ key: b, note });
        items.get(b).neighbors.push({ key: a, note });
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
const OP_FIELDS = {
    index_create: ['action', 'indexKey', 'name', 'aliases', 'summary', 'scopeBody'],
    index_update: ['action', 'indexKey', 'patch'],
    index_link: ['action', 'keys', 'note'],
    index_unlink: ['action', 'keys'],
    index_merge: ['action', 'from', 'into'],
    index_unmerge: ['action', 'indexKey'],
};
exports.INDEX_OPS = Object.keys(OP_FIELDS);
const labelsOf = (node) => [node.index_key, node.name, ...node.aliases];
/** Applies every operation in memory and renders each changed node once. */
function planNodes(view, ops, actor, now, recordId) {
    (0, common_1.check)(Array.isArray(ops), 'usage_invalid', 'indexOps must be an array.');
    (0, index_format_1.indexLine)(actor, 'indexActor');
    const nodes = readNodes(view), before = new Set(nodes.keys()), changes = [];
    const keys = new Set(), read = new Set(), dirty = new Set();
    const touch = (value) => { const key = (0, index_format_1.indexKey)(value); keys.add(key); read.add(key); return key; };
    const current = (value) => {
        const key = touch(value), node = nodes.get(key);
        (0, common_1.check)(node?.state === 'current', 'index_key_unknown', 'Current index key was not found.', { key }, common_1.EXIT.notFound);
        return node;
    };
    const pair = (value) => {
        (0, common_1.check)(Array.isArray(value) && value.length === 2, 'usage_invalid', 'keys must name two index keys.');
        const [a, b] = [current(value[0]).index_key, current(value[1]).index_key].sort();
        (0, common_1.check)(a !== b, 'usage_invalid', 'A topic cannot neighbor itself.', { key: a });
        return [a, b];
    };
    const save = (node, action) => {
        const source = { relation: action, ref: actor, note: recordId ? `${now} ${recordId}` : now };
        (0, record_1.validateSource)(source);
        nodes.set(node.index_key, { ...node, updated_at: now, sources: [...node.sources, source] });
        read.add(node.index_key);
        dirty.add(node.index_key);
    };
    for (const op of ops) {
        (0, common_1.check)((0, common_1.object)(op) && Object.hasOwn(OP_FIELDS, op.action), 'usage_invalid', 'Unsupported index operation.');
        nodeOptions(op, OP_FIELDS[op.action]);
        switch (op.action) {
            case 'index_create': {
                const key = touch(op.indexKey);
                (0, common_1.check)(!nodes.has(key), 'index_key_conflict', 'Index key already exists.', { key }, common_1.EXIT.conflict);
                save({ index_key: key, name: (0, index_format_1.indexLine)(op.name, 'name'), aliases: op.aliases === undefined ? [] : aliases(op.aliases).sort(byAlias),
                    summary: (0, index_format_1.indexLine)(op.summary, 'summary', 120), neighbors: [], state: 'current', created_at: now, updated_at: now, scopeBody: scope(op.scopeBody), sources: [] }, op.action);
                break;
            }
            case 'index_update': {
                const prior = current(op.indexKey);
                nodeOptions(op.patch, ['name', 'summary', 'scopeBody', 'aliases']);
                const patch = op.patch, next = { ...prior };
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
                if ((0, common_1.canonicalDigest)(next) !== (0, common_1.canonicalDigest)(prior))
                    save(next, op.action);
                break;
            }
            case 'index_link': {
                const [a, b] = pair(op.keys), node = nodes.get(a), note = (0, index_format_1.indexLine)(op.note, 'note');
                if (!node.neighbors.some(edge => edge.key === b && edge.note === note))
                    save({ ...node, neighbors: [...node.neighbors.filter(edge => edge.key !== b), { key: b, note }].sort((x, y) => (0, common_1.compareText)(x.key, y.key)) }, op.action);
                break;
            }
            case 'index_unlink': {
                // Edges carried over from merged topics are part of the same visible link.
                const wanted = pair(op.keys).join(' ');
                for (const node of [...nodes.values()]) {
                    const kept = node.neighbors.filter(edge => [finalKey(nodes, node.index_key), finalKey(nodes, edge.key)].sort().join(' ') !== wanted);
                    if (kept.length !== node.neighbors.length)
                        save({ ...node, neighbors: kept }, op.action);
                }
                break;
            }
            case 'index_merge': {
                const from = current(op.from), into = current(op.into);
                (0, common_1.check)(from.index_key !== into.index_key, 'usage_invalid', 'A topic cannot merge into itself.', { key: from.index_key });
                const held = new Set(labelsOf(into).map(fold)), moved = [];
                for (const label of labelsOf(from))
                    if (!held.has(fold(label))) {
                        held.add(fold(label));
                        moved.push(label);
                    }
                save({ ...from, state: 'retired', merged_into: into.index_key }, op.action);
                if (moved.length)
                    save({ ...into, aliases: [...into.aliases, ...moved].sort(byAlias) }, op.action);
                break;
            }
            case 'index_unmerge': {
                const key = touch(op.indexKey), node = nodes.get(key);
                (0, common_1.check)(node?.state === 'retired', 'index_key_unknown', 'No merged index key was found.', { key }, common_1.EXIT.notFound);
                const into = nodes.get(node.merged_into);
                keys.add(into.index_key);
                read.add(into.index_key);
                (0, common_1.check)(into.state === 'current', 'index_unmerge_order', 'The destination was merged later. Undo that merge first.', { key, into: into.index_key }, common_1.EXIT.conflict);
                const { merged_into: _, ...revived } = node;
                save({ ...revived, state: 'current' }, op.action);
                const moved = new Set(labelsOf(node).map(fold)), kept = into.aliases.filter(alias => !moved.has(fold(alias)));
                if (kept.length !== into.aliases.length)
                    save({ ...into, aliases: kept }, op.action);
                break;
            }
        }
    }
    validateNodes(nodes);
    const preconditions = [...read].sort().map(key => ({ path: nodePath(key), sha256: before.has(key) ? (0, common_1.sha256)((0, filesystem_1.bytes)(view.root, nodePath(key))) : null }));
    for (const key of [...dirty].sort()) {
        const path = nodePath(key), content = renderNode(nodes.get(key));
        parseNode(content, path);
        changes.push({ path, beforeDigest: before.has(key) ? (0, common_1.sha256)((0, filesystem_1.bytes)(view.root, path)) : null, afterDigest: (0, common_1.sha256)((0, common_1.fileBytes)(content)), content });
    }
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
        // A merged key stays valid: it resolves to its Current destination.
        for (const key of keys ?? [])
            (0, common_1.check)(nodes.has(key), 'index_key_unknown', 'Record references an unknown index key.', { key, id: record.id }, common_1.EXIT.conflict);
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
    const selected = new Map([...keys].flatMap(key => [key, finalKey(nodes, key)]).map(key => [key, []]));
    const unindexed = new Map(kinds.map(kind => [kind, []]));
    for (const record of records) {
        const assigned = record.record.headers.index_keys;
        if (assigned?.length)
            for (const key of new Set(assigned.map(key => finalKey(nodes, key))))
                selected.get(key)?.push(record);
        else if (record.state === 'current')
            unindexed.get(record.kind)?.push(record.id);
    }
    for (const [key, list] of selected) {
        if (nodes.get(key)?.state !== 'retired') {
            put(listPath(key), renderList(view, list));
            continue;
        }
        // A merged key has no list of its own, so a lookup goes through its node.
        const before = (0, filesystem_1.bytes)(view.root, listPath(key));
        if (before)
            changes.push({ path: listPath(key), content: null, expected: (0, common_1.sha256)(before) });
    }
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
/** Current records of one kind without a topic, or null when the set is missing or damaged. */
function readUnindexed(view, kind) {
    const text = (0, filesystem_1.bytes)(view.root, (0, exports.unindexedPath)(kind))?.toString('latin1');
    if (text === undefined || !/^(?:ctx_[0-9a-f]{32}\n)*$/.test(text))
        return null;
    const ids = text.split('\n').filter(Boolean);
    return new Set(ids).size === ids.length ? ids : null;
}
/**
 * Checks the topic lists and unassigned sets against the Current rows of the areas read, without opening a record.
 * A Current record is in its kind's set or in a topic list, never both, so anything else means a row was lost or
 * altered. `doubtful` holds the records that only their own files can answer for.
 */
function topicMembership(view, kinds, rows) {
    const listed = new Map(), listedKinds = new Map();
    for (const entry of (0, index_format_1.indexEntries)(view.root)) {
        const key = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.index\.md$/.exec(entry.name)?.[1];
        if (!key || key === 'catalog' || !(0, index_format_1.indexFileStat)(view.root, nodePath(key)))
            continue;
        let lines;
        // A damaged list accounts for nothing; the query that needs it reports it.
        try {
            lines = graphRows((0, filesystem_1.utf8)((0, filesystem_1.bytes)(view.root, listPath(key))), 'current');
        }
        catch (error) {
            if (error instanceof common_1.WhyveError && error.code === 'index_repair_required')
                continue;
            throw error;
        }
        for (const line of lines) {
            const [, id, kind] = /^.* · id=(ctx_[0-9a-f]{32}); kind=([a-z]+); state=current; /.exec(line) ?? [];
            if (!id)
                continue;
            if (!listed.has(id))
                listed.set(id, new Set());
            listed.get(id).add(key);
            listedKinds.set(id, kind);
        }
    }
    const unassigned = new Map(kinds.map(kind => [kind, readUnindexed(view, kind)]).map(([kind, ids]) => [kind, ids && new Set(ids)]));
    const current = new Set(), doubtful = new Set(), mismatched = new Set();
    for (const { fields: { id, kind, state } } of rows) {
        if (state !== 'current' || !unassigned.has(kind))
            continue;
        current.add(id);
        const set = unassigned.get(kind);
        if (set ? set.has(id) === listed.has(id) : !listed.has(id)) {
            doubtful.add(id);
            if (set)
                mismatched.add(kind);
        }
    }
    for (const kind of kinds)
        if ([...unassigned.get(kind) ?? []].some(id => !current.has(id)) || [...listedKinds].some(([id, of]) => of === kind && !current.has(id)))
            mismatched.add(kind);
    return { listed, unassigned, doubtful, mismatched };
}
/** Follows merge records for a key that has no record list. Node files are read only then. */
function resolveKey(view, key) {
    const seen = new Set();
    let current = key;
    while (!seen.has(current) && !(0, index_format_1.indexFileStat)(view.root, listPath(current)) && (0, index_format_1.indexFileStat)(view.root, nodePath(current))) {
        seen.add(current);
        const path = nodePath(current), into = parseNode((0, filesystem_1.utf8)((0, filesystem_1.bytes)(view.root, path)), path).merged_into;
        if (!into)
            break;
        current = into;
    }
    return current;
}
/** The rows of one topic's record list, Current before History. */
function readKeyList(view, key) {
    const path = listPath(key), raw = view.minimumVersion ? (0, filesystem_1.bytes)(view.root, path) : null;
    if (!raw) {
        (0, common_1.check)(view.minimumVersion && (0, index_format_1.indexFileStat)(view.root, nodePath(key)), 'index_key_unknown', 'Index key is not registered.', { key }, common_1.EXIT.notFound);
        (0, common_1.check)(false, 'index_repair_required', 'Index record list is missing. Run refresh --fix.', { path }, common_1.EXIT.integrity);
    }
    const text = (0, filesystem_1.utf8)(raw), seen = new Set();
    const rows = ['current', 'history'].flatMap(state => graphRows(text, state).map(rawLine => {
        const { relativePath, ...fields } = (0, index_row_1.parseNodeRow)(rawLine).fields;
        (0, common_1.check)(fields.state === state && view.kinds.includes(fields.kind) && !seen.has(fields.id), 'index_row_invalid', 'Wrong or duplicate row in semantic index.', { id: fields.id }, common_1.EXIT.integrity);
        seen.add(fields.id);
        return { rawLine, fields: { ...fields, path: `context/${fields.kind}/${relativePath}` } };
    }));
    return { rows, digest: (0, common_1.sha256)(raw) };
}
function queryIndex(view, keys, match, kinds, strict) {
    requireGraphFormat(view);
    const missing = [], digests = [], resolved = new Set();
    const found = new Map();
    for (const requested of keys) {
        let list;
        try {
            const key = view.minimumVersion ? resolveKey(view, requested) : requested;
            if (resolved.has(key))
                continue;
            resolved.add(key);
            list = readKeyList(view, key);
        }
        catch (error) {
            if (strict || (error instanceof common_1.WhyveError && ['path_unsafe', 'path_escape', 'symlink_path', 'index_key_unknown', 'file_type_invalid'].includes(error.code)))
                throw error;
            resolved.add(requested);
            missing.push(requested);
            digests.push([requested, null]);
            continue;
        }
        digests.push([requested, list.digest]);
        for (const row of list.rows) {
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
        if (match === 'all' && count !== resolved.size)
            continue;
        const list = rowsByKind.get(row.fields.kind);
        if (list)
            list.push(row);
        else
            rowsByKind.set(row.fields.kind, [row]);
    }
    return { rowsByKind, missing, unindexedCount, digest: (0, common_1.canonicalDigest)(digests) };
}
