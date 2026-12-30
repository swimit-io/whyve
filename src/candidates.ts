/**
 * Collects every record that one of the given clues points to: the union of scope, key, reference,
 * topic, neighbor, keyword and text matches. It orders them for delivery and never drops one by rank.
 * The caller reads bodies and judges meaning.
 */
import { canonicalKey, canonicalScope, check, compareText, EXIT, nfc, requireId, WhyveError } from './common';
import { indexKey, indexKeys } from './index-format';
import { isKind } from './model';
import { readCatalog, readKeyList, resolveKey, topicMembership } from './semantic-index';
import { Loaded, rowOf, SlotView, VaultView } from './vault';
import type { CandidateCoverage, CandidateItem, CandidateReason, CandidateReasonCode, CandidatesRequest, CompareReason, Kind, Row } from './host-types';

const DEFAULT_KINDS: Kind[] = ['decision', 'intent', 'document', 'term', 'assumption'];
const KIND_ORDER: Kind[] = [...DEFAULT_KINDS, 'observation', 'snapshot', 'archive'];
/** Delivery order. Mandatory records come before all of these. */
const RANK: Partial<Record<CandidateReasonCode, number>> = {
    target: 1, requested: 1, referenced: 1, same_key: 2, same_scope: 3, scope_ancestor: 3, index_key: 4,
    global_scope: 5, scope_descendant: 6, index_neighbor: 7, keyword: 8, text: 8,
};
const DIRECT: CandidateReasonCode[] = ['target', 'requested', 'referenced'];
const RECORD_REF = /^ctx_[0-9a-f]{32}$/;
const RECOVERY = 'refresh --fix';
/** A broken area or list is reported as unread. An unsafe path is always an error. */
const tolerable = (error: unknown) => error instanceof WhyveError && !['path_unsafe', 'path_escape', 'symlink_path', 'file_type_invalid'].includes(error.code);

export interface CandidateContext {
    action: 'capture' | 'supersede' | 'update';
    /** Kinds enabled by the project, or null when it has no configuration. */
    enabled: Kind[] | null;
    /** The draft's slot, when a draft was given. */
    probe: SlotView | null;
    /** The records a later save must compare. `slots` is false when the draft's own area cannot be read. */
    mandatory: (slots: boolean) => { mandatory: Map<string, CompareReason[]>; loaded: Map<string, Loaded>; mismatched: Kind[] };
    /** What a record's own file says, for a row whose indexes disagree. */
    canonical: (row: Row) => { row: Row; keys: string[] | undefined };
}
export interface CandidateSet {
    items: CandidateItem[];
    coverage: Pick<CandidateCoverage, 'total' | 'mandatoryTotal' | 'byReason' | 'otherKinds' | 'unindexedOutside' | 'unqueried' | 'unresolvedIndexKeys' | 'unresolvedIds'>;
    partial: boolean;
}

function textList(value: unknown, name: string, maximum: number): string[] {
    if (value === undefined) return [];
    check(Array.isArray(value) && value.length >= 1 && value.length <= 12 && value.every(v => typeof v === 'string' && v.length > 0 && v.length <= maximum),
        'usage_invalid', `${name} must be a list of 1–12 non-empty strings of at most ${maximum} characters.`);
    return (value as string[]).map(nfc);
}

export function collectCandidates(view: VaultView, o: CandidatesRequest, context: CandidateContext): CandidateSet {
    check(o.neighbors === undefined || typeof o.neighbors === 'boolean', 'usage_invalid', 'neighbors must be a boolean.');
    check(o.kinds === undefined || (Array.isArray(o.kinds) && o.kinds.length > 0 && o.kinds.every(isKind)), 'usage_invalid', 'kinds must be a non-empty list of record kinds.');
    check(o.ids === undefined || (Array.isArray(o.ids) && o.ids.length <= 500), 'usage_invalid', 'ids must be a list of at most 500 IDs.');
    check(o.indexKeys === undefined || (Array.isArray(o.indexKeys) && o.indexKeys.length > 0), 'usage_invalid', 'indexKeys must be a non-empty list.');
    o.ids?.forEach(id => requireId(id, 'ids'));
    const keywords = textList(o.keywords, 'keywords', 200), texts = textList(o.textContains, 'textContains', 200);
    const draft = o.record, target = o.targetId === undefined ? null : view.find(o.targetId);
    check(draft || target || o.scope !== undefined || o.key !== undefined || o.ids?.length || o.indexKeys || keywords.length || texts.length,
        'usage_invalid', 'candidates needs at least one clue: record, targetId, scope, key, ids, indexKeys, keywords, or textContains.');

    const scopes = new Set<string>(), keys = new Set<string>(), topics = new Set<string>(), words = new Set(keywords);
    const ids = new Set(o.ids ?? []), references = new Set<string>();
    if (o.scope !== undefined) scopes.add(canonicalScope(o.scope));
    if (o.key !== undefined) keys.add(canonicalKey(o.key));
    o.indexKeys?.forEach(key => topics.add(indexKey(key)));
    const refer = (sources: { ref: string }[] | undefined) => { for (const s of sources ?? []) if (RECORD_REF.test(s?.ref)) references.add(s.ref); };
    if (draft) {
        const probe = context.probe!;
        scopes.add(probe.scope);
        // A draft that has no key yet must not match on a placeholder.
        if (probe.key && (draft.kind === 'term' || typeof draft.key === 'string')) keys.add(probe.key);
        if (draft.indexKeys !== undefined) indexKeys(draft.indexKeys).forEach(key => topics.add(key));
        if (Array.isArray(draft.keywords)) draft.keywords.forEach(word => { if (typeof word === 'string') words.add(nfc(word)); });
        refer(draft.sources);
    }
    if (target) {
        const h = target.record.headers;
        if (!draft) { scopes.add(h.scope as string); if (h.key) keys.add(h.key as string); }
        // A successor or edit still belongs with the topics of the record it replaces.
        ((h.index_keys as string[] | undefined) ?? []).forEach(key => topics.add(key));
        refer(target.record.sources);
        references.delete(target.id);
    }

    const unqueried: CandidateCoverage['unqueried'] = [];
    const open = view.kinds.filter(kind => !context.enabled || context.enabled.includes(kind));
    let wanted: Kind[];
    if (o.kinds) {
        for (const kind of o.kinds.filter(kind => !view.kinds.includes(kind))) unqueried.push({ kind, reason: 'area_unavailable' });
        wanted = view.kinds.filter(kind => o.kinds!.includes(kind));
    }
    else {
        wanted = open.filter(kind => DEFAULT_KINDS.includes(kind));
        for (const kind of view.kinds.filter(kind => DEFAULT_KINDS.includes(kind) && !open.includes(kind))) unqueried.push({ kind, reason: 'feature_disabled' });
    }
    const readable = view.kinds.filter(kind => wanted.includes(kind) || open.includes(kind));
    const rows = new Map<string, Row>(), broken = new Set<Kind>();
    const damaged = (kind: string, reason: string) => {
        if (!unqueried.some(u => u.kind === kind && u.reason === reason)) unqueried.push({ kind, reason, recovery: RECOVERY });
    };
    for (const kind of readable) {
        try {
            const found = view.inventory(kind);
            for (const row of found.rows) {
                check(!rows.has(row.fields.id), 'index_duplicate_entry', 'Record ID is indexed more than once.', { id: row.fields.id }, EXIT.integrity);
                rows.set(row.fields.id, row);
            }
            if (found.mismatch) damaged(kind, 'index_mismatch');
        }
        catch (error) {
            if (!tolerable(error)) throw error;
            broken.add(kind);
            damaged(kind, 'index_invalid');
        }
    }

    // Active topic indexes are checked against the areas. Records they cannot account for are answered from their files.
    const healthy = readable.filter(kind => !broken.has(kind));
    const current = () => [...rows.values()].filter(row => row.fields.state === 'current' && !broken.has(row.fields.kind));
    const membership = view.minimumVersion ? topicMembership(view, healthy, current()) : null;
    const answers = new Map<string, string[] | undefined>();
    /** The keys the record itself holds, or null when its file cannot be read. */
    const fromFile = (row: Row): string[] | undefined | null => {
        const id = row.fields.id;
        if (answers.has(id)) return answers.get(id);
        try {
            const file = context.canonical(row);
            if (file.row.fields.id !== id) { rows.delete(id); rows.set(file.row.fields.id, file.row); damaged(row.fields.kind, 'index_mismatch'); }
            answers.set(file.row.fields.id, file.keys);
            return file.keys;
        }
        catch (error) {
            if (!tolerable(error)) throw error;
            damaged(row.fields.kind, 'index_mismatch');
            return null;
        }
    };
    if (membership) {
        for (const kind of healthy) if (!membership.unassigned.get(kind)) damaged(kind, 'unindexed_invalid');
        for (const kind of membership.mismatched) damaged(kind, 'index_mismatch');
        for (const row of current()) if (membership.doubtful.has(row.fields.id)) fromFile(row);
    }

    // A damaged area hides only its own slot; the target and typed references are still compared.
    const set = draft ? context.mandatory(!broken.has(context.probe!.kind)) : null;
    const mandatory = set?.mandatory ?? new Map<string, CompareReason[]>();
    set?.mismatched.forEach(kind => damaged(kind, 'index_mismatch'));

    // Topics: the named ones first, then one step of their neighbors.
    const topicHits = new Map<string, CandidateReason[]>(), unresolved: string[] = [], named = new Set<string>();
    const sought = new Map<string, 'index_key' | 'index_neighbor'>(), read = new Set<string>(), files = new Map<Kind, Set<string>>();
    const onDisk = (row: Row) => {
        const kind = row.fields.kind;
        if (!files.has(kind)) files.set(kind, new Set(view.paths(kind).map(nfc)));
        return files.get(kind)!.has(nfc(row.fields.path));
    };
    const addTopic = (id: string, code: 'index_key' | 'index_neighbor', key: string) => topicHits.set(id, [...(topicHits.get(id) ?? []), { code, via: key }]);
    const hit = (key: string, code: 'index_key' | 'index_neighbor') => {
        sought.set(key, code);
        for (const row of readKeyList(view, key).rows) {
            // A topic list is a second path to the records of a damaged area.
            if (broken.has(row.fields.kind) && !rows.has(row.fields.id) && onDisk(row)) rows.set(row.fields.id, row);
            addTopic(row.fields.id, code, key);
        }
        read.add(key);
    };
    for (const topic of [...topics].sort()) {
        try {
            const key = view.minimumVersion ? resolveKey(view, topic) : topic;
            if (named.has(key)) continue;
            hit(key, 'index_key');
            named.add(key);
        }
        catch (error) {
            if (!tolerable(error)) throw error;
            unresolved.push(topic);
        }
    }
    if ((o.neighbors ?? true) && named.size) {
        try {
            const near = new Set(readCatalog(view).items.filter(item => named.has(item.index_key)).flatMap(item => item.neighbors.map(n => n.key)));
            for (const key of [...near].filter(key => !named.has(key)).sort()) {
                try { hit(key, 'index_neighbor'); }
                catch (error) { if (!tolerable(error)) throw error; unresolved.push(key); }
            }
        }
        catch (error) {
            if (!tolerable(error)) throw error;
            damaged('catalog', 'index_invalid');
        }
    }

    // One lost row leaves a list well formed. Records outside a wanted list are asked whether they belong to it;
    // only unassigned ones are trusted not to. Unchanged files are not opened again in this process.
    if (membership && sought.size) {
        const final = new Map<string, string>();
        const resolve = (key: string) => {
            if (!final.has(key)) final.set(key, resolveKey(view, key));
            return final.get(key)!;
        };
        for (const row of current()) {
            const { id, kind } = row.fields;
            if (membership.unassigned.get(kind)?.has(id) && !membership.doubtful.has(id)) continue;
            if ([...sought.keys()].every(key => topicHits.get(id)?.some(r => r.via === key))) continue;
            for (const key of new Set((fromFile(row) ?? []).map(resolve))) {
                const code = sought.get(key);
                if (!code || topicHits.get(id)?.some(r => r.via === key)) continue;
                addTopic(id, code, key);
                if (read.has(key)) damaged(kind, 'index_mismatch');
            }
        }
    }

    // Global records apply to any piece of work. A bare ID lookup is none, and a global lookup already matches them by scope.
    const addGlobal = !scopes.has('global') && scopes.size + keys.size + topics.size + words.size + texts.length > 0;
    const matched = new Map<string, { row: Row; reasons: CandidateReason[] }>();
    const match = (row: Row) => {
        const f = row.fields, reasons: CandidateReason[] = [];
        const add = (code: CandidateReasonCode, via?: string) => {
            if (!reasons.some(r => r.code === code && r.via === via)) reasons.push(via === undefined ? { code } : { code, via });
        };
        mandatory.get(f.id)?.forEach(code => add(code));
        // The record being edited is the draft itself, not a candidate for it.
        if (context.action === 'update' && f.id === target?.id) return;
        if (f.id === target?.id) add('target');
        if (ids.has(f.id)) add('requested');
        if (references.has(f.id)) add('referenced');
        if (f.state === 'current') {
            if (keys.has(f.key)) add('same_key');
            for (const scope of scopes) {
                if (f.scope === scope) add('same_scope');
                else if (scope.startsWith(f.scope + '/')) add('scope_ancestor');
                else if (f.scope.startsWith(scope + '/')) add('scope_descendant');
            }
            if (addGlobal && f.scope === 'global') add('global_scope');
            topicHits.get(f.id)?.forEach(r => add(r.code, r.via));
            if (words.size) for (const word of f.keywords.map(nfc)) if (words.has(word)) add('keyword', word);
            for (const text of texts) if (nfc(f.title).includes(text) || nfc(f.summary).includes(text)) add('text', text);
        }
        if (reasons.length) matched.set(f.id, { row, reasons });
    };
    rows.forEach(match);
    // Named and mandatory records can sit outside the rows read above: a kind that was not read, a damaged area or a
    // stale index. They are looked up the way read(id) does it, and one that cannot be found is reported.
    const absent = new Set([...ids, ...references, ...mandatory.keys(), ...(target && context.action !== 'update' ? [target.id] : [])].filter(id => !rows.has(id)));
    const place = (row: Row) => { if (absent.delete(row.fields.id)) match(row); };
    for (const loaded of [...(set?.loaded.values() ?? []), ...(target ? [target] : [])]) place(rowOf(loaded, view.projections));
    const lookups = [
        (kind: Kind) => readable.includes(kind) ? [] : view.rows(kind),
        // The files themselves, read once per kind however many IDs are missing.
        (kind: Kind) => view.scan([kind]).map(loaded => rowOf(loaded, view.projections)),
    ];
    for (const lookup of lookups) for (const kind of view.kinds) {
        if (!absent.size) break;
        try { lookup(kind).forEach(place); }
        catch (error) { if (!tolerable(error)) throw error; }
    }
    const unresolvedIds = [...absent].sort(compareText);

    const otherKinds: CandidateCoverage['otherKinds'] = {}, byReason: CandidateCoverage['byReason'] = {};
    const ranked: { item: CandidateItem; rank: number; at: number }[] = [];
    for (const [id, { row: { fields: f }, reasons }] of matched) {
        const must = mandatory.has(id);
        if (!must && !wanted.includes(f.kind)) { otherKinds[f.kind] = (otherKinds[f.kind] ?? 0) + 1; continue; }
        const updatedAt = f.updatedAt || f.createdAt;
        ranked.push({
            rank: must ? 0 : Math.min(...reasons.map(r => DIRECT.includes(r.code) ? 1 : RANK[r.code]!)), at: Date.parse(updatedAt) || 0,
            item: { id, kind: f.kind, title: f.title, summary: f.summary, scope: f.scope, key: f.key, updatedAt, mandatory: must, reasons, ...(f.state === 'history' ? { state: 'history' as const } : {}) },
        });
        for (const code of new Set(reasons.map(r => r.code))) byReason[code] = (byReason[code] ?? 0) + 1;
    }
    ranked.sort((a, b) => a.rank - b.rank || KIND_ORDER.indexOf(a.item.kind) - KIND_ORDER.indexOf(b.item.kind) || b.at - a.at || compareText(a.item.id, b.item.id));

    // Current records without a topic that no clue reached: a reason to widen the search, not a match.
    const unindexedOutside: CandidateCoverage['unindexedOutside'] = {};
    for (const { fields: { id, kind } } of current()) {
        const unassigned = !membership ? true : answers.has(id) ? !answers.get(id)?.length : !!membership.unassigned.get(kind)?.has(id);
        if (unassigned && !matched.has(id) && id !== target?.id) unindexedOutside[kind] = (unindexedOutside[kind] ?? 0) + 1;
    }

    const items = ranked.map(r => r.item);
    unqueried.sort((a, b) => compareText(a.kind, b.kind) || compareText(a.reason, b.reason));
    return {
        items,
        coverage: { total: items.length, mandatoryTotal: items.filter(i => i.mandatory).length, byReason, otherKinds, unindexedOutside, unqueried, unresolvedIndexKeys: unresolved.sort(), unresolvedIds },
        // A disabled feature is configuration, not a failed read.
        partial: unresolved.length > 0 || unresolvedIds.length > 0 || unqueried.some(u => u.reason !== 'feature_disabled'),
    };
}
