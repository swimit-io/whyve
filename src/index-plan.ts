/**
 * Gives existing records their semantic index keys from an explicit, reviewable plan.
 * The caller chooses every key from the records' meaning; this module only lists what is
 * unreviewed, writes through the ordinary prepare/apply path and can undo its own writes.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalDigest, check, compareText, EXIT, fail, normalizedKey, object, ObjectValue, sha256, strictJson, timestamp, toWhyveError } from './common';
import { repositoryVault } from './index-format';
import { KINDS } from './model';
import { parseRecordText } from './record';
import { rootMinimumVersion } from './vault';
import type { Whyve } from './store';
import type { Authorization, IndexCatalog, IndexOp, Kind, ListOptions, Mutation, RecordRead } from './host-types';

export const INDEX_PLAN_SCHEMA = 'whyve-index-plan/v1';
const PLAN_SCHEMAS = [INDEX_PLAN_SCHEMA, 'howse-index-plan/v1'];
const LOG_SCHEMA = 'whyve-index-plan-log/v1';
const KIND_ORDER: Kind[] = ['decision', 'intent', 'document', 'term', 'assumption', 'observation', 'snapshot', 'archive'];
const MAX_FAILURES = 20;
const POLICY_REASON = 'Semantic index upkeep of an existing record.';

export interface IndexPlanNode { indexKey: string; name: string; aliases?: string[]; summary: string; scopeBody: string }
export interface IndexPlan {
    schema: string;
    /** Host role ID or an explicit caller ID, kept in each node's audit sources. */
    actor: string;
    nodes?: IndexPlanNode[];
    /** `indexKeys: []` records that no topic fits. */
    assignments: { id: string; indexKeys: string[] }[];
    links?: { keys: [string, string]; note: string }[];
}
/** `approved` is the user's approval of this exact plan; otherwise the configured policy decides. */
export interface IndexPlanApproval { approved?: boolean; references?: string[]; policyReason?: string }
export interface IndexPlanApplyOptions extends IndexPlanApproval {
    plan: IndexPlan;
    /** Append-only apply log. Resume, verify and rollback read it. */
    log: string;
    limit?: number;
    /** A repository vault raises its minimum Whyve version with its first topic. */
    confirmMinimumVersion?: boolean;
}
export interface IndexPlanRollbackOptions extends IndexPlanApproval { log: string; ids?: string[] }
export interface IndexPlanInventoryOptions { kinds?: Kind[]; scope?: string; indexState?: 'unreviewed' | 'none'; limit?: number }
/** One record write. It is appended before the write, so an interrupted run stays explainable. */
interface LogEntry { id: string; path: string; before: string; after: string; previousKeys: string[] | null; keys: string[] | null; at: string; restore?: true }

// ---------------------------------------------------------------- vault state
async function open(whyve: Whyve) {
    try { await whyve.status(); }
    catch (error) {
        // A killed run leaves its lock behind. Recovery refuses while that process is still alive.
        if (toWhyveError(error).code !== 'lock_owner_dead') throw error;
        await whyve.recoverRuntime();
    }
    const status = await whyve.status();
    check(status.format === 'context-common/v3', 'migration_required', 'Index plans need a context-common/v3 vault.', {}, EXIT.conflict);
    return status;
}
const indexActive = (whyve: Whyve) => !!rootMinimumVersion(whyve.vault);
async function listAll(whyve: Whyve, options: ListOptions & ObjectValue) {
    const rows = [];
    let cursor: string | undefined;
    do {
        const page = await whyve.list({ ...options, limit: 100, ...(cursor ? { cursor } : {}) });
        rows.push(...page.items.map(item => item.fields));
        cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return rows;
}
const tally = (rows: { kind: Kind }[]) => {
    const byKind: Partial<Record<Kind, number>> = {};
    for (const { kind } of rows) byKind[kind] = (byKind[kind] ?? 0) + 1;
    return { total: rows.length, byKind };
};
/** Current records still to review, split into those this project may write and disabled kinds. */
async function pending(whyve: Whyve, status: Awaited<ReturnType<typeof open>>, indexState: 'unreviewed' | 'none', filter: { kinds?: Kind[]; scope?: string } = {}) {
    const kinds = KINDS.filter(kind => status.registered.includes(kind) && (!filter.kinds || filter.kinds.includes(kind)));
    const rows = kinds.length ? await listAll(whyve, { kinds, indexState, ...(filter.scope ? { scope: { value: filter.scope, match: 'descendant' } } : {}) }) : [];
    const writable = (kind: Kind) => !status.enabled || status.enabled.includes(kind);
    return { open: rows.filter(row => writable(row.kind)), disabled: rows.filter(row => !writable(row.kind)) };
}
/**
 * What is still to review, counted once. A run that writes counts before its first write and moves
 * its own records afterwards, so another full scan can neither fail nor hide what it already did.
 */
async function countStates(whyve: Whyve, status: Awaited<ReturnType<typeof open>>) {
    try {
        const scan = async (state: 'unreviewed' | 'none') => new Map((await pending(whyve, status, state)).open.map(row => [row.id, row.kind]));
        const unreviewed = await scan('unreviewed'), none = await scan('none');
        const count = (states: Map<string, Kind>) => tally([...states.values()].map(kind => ({ kind })));
        return {
            moved({ id, kind }: RecordRead, keys: string[] | null): void {
                unreviewed.delete(id);
                none.delete(id);
                if (!keys) unreviewed.set(id, kind);
                else if (!keys.length) none.set(id, kind);
            },
            remaining: (): ObjectValue => ({ unreviewed: count(unreviewed), none: count(none) }),
        };
    }
    catch (error) {
        const { code, message } = toWhyveError(error);
        return { moved(): void {}, remaining: (): ObjectValue => ({ unconfirmed: { code, message } }) };
    }
}
/** Stored header value: null means never reviewed, [] means reviewed and no topic fits. */
const storedKeys = (record: RecordRead): string[] | null => Array.isArray(record.headers.index_keys) ? [...record.headers.index_keys] : null;
const sameKeys = (a: string[] | null, b: string[] | null) => canonicalDigest(a) === canonicalDigest(b);
const readHead = (whyve: Whyve, id: string) => whyve.read(id, { maxBytes: 256 });
async function readExisting(whyve: Whyve, id: string): Promise<RecordRead | null> {
    try { return await readHead(whyve, id); }
    catch (error) {
        if (toWhyveError(error).code !== 'not_found') throw error;
        return null;
    }
}

export async function indexPlanInventory(whyve: Whyve, options: IndexPlanInventoryOptions = {}) {
    const status = await open(whyve), indexState = options.indexState ?? 'unreviewed', limit = options.limit ?? 50;
    check(['unreviewed', 'none'].includes(indexState), 'usage_invalid', 'indexState must be unreviewed or none.');
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 500, 'usage_invalid', 'limit must be an integer from 1 to 500.');
    const selected = await pending(whyve, status, indexState, options);
    const other = await pending(whyve, status, indexState === 'unreviewed' ? 'none' : 'unreviewed', options);
    selected.open.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id));
    const records = selected.open.slice(0, limit).map(({ id, kind, title, summary, scope, key }) => ({ id, kind, title, summary, scope, ...(key ? { key } : {}) }));
    return {
        indexActive: indexActive(whyve), repositoryVault: repositoryVault(whyve.vault), mode: status.mode,
        catalog: (await whyve.catalog()).items,
        unreviewed: tally(indexState === 'unreviewed' ? selected.open : other.open),
        none: tally(indexState === 'none' ? selected.open : other.open),
        ...(selected.disabled.length ? { disabled: tally(selected.disabled) } : {}),
        indexState, records, remaining: selected.open.length - records.length,
    };
}

export async function indexPlanRead(whyve: Whyve, ids: string[]) {
    await open(whyve);
    check(Array.isArray(ids) && ids.length >= 1 && ids.length <= 50, 'usage_invalid', 'Read between 1 and 50 record IDs.');
    const records = [];
    for (const id of ids) {
        const record = await whyve.read(id, { maxBytes: 262144 });
        records.push({ id, kind: record.kind, title: record.title, scope: record.scope, state: record.state, indexKeys: storedKeys(record), sections: record.sections, complete: record.complete });
    }
    return { records };
}

// ---------------------------------------------------------------- plan
function parsePlan(value: unknown): Required<IndexPlan> {
    const invalid = (message: string, details: ObjectValue = {}) => fail('plan_invalid', message, details, EXIT.usage);
    if (!object(value) || !PLAN_SCHEMAS.includes(value.schema as string) || typeof value.actor !== 'string' || !value.actor.trim()) invalid(`The plan needs schema ${INDEX_PLAN_SCHEMA}, actor and assignments.`);
    const plan = value as ObjectValue, nodes = plan.nodes ?? [], links = plan.links ?? [], assignments = plan.assignments;
    if (!Array.isArray(nodes) || !Array.isArray(links) || !Array.isArray(assignments) || Object.keys(plan).some(k => !['schema', 'actor', 'nodes', 'assignments', 'links'].includes(k))) invalid('A plan holds schema, actor, nodes, assignments and links.');
    const ids = new Set<string>();
    for (const row of assignments as ObjectValue[]) {
        if (!object(row) || typeof row.id !== 'string' || ids.has(row.id) || !Array.isArray(row.indexKeys) || !row.indexKeys.every(k => typeof k === 'string'))
            invalid('Each assignment needs a distinct id and an indexKeys list ([] when no topic fits).', { id: (row as ObjectValue)?.id });
        ids.add(row.id as string);
    }
    const planned = new Set<string>();
    for (const node of nodes as ObjectValue[]) {
        if (!object(node) || typeof node.indexKey !== 'string' || planned.has(node.indexKey)) invalid('Each node needs a distinct indexKey.');
        planned.add(node.indexKey as string);
    }
    for (const link of links as ObjectValue[])
        if (!object(link) || !Array.isArray(link.keys) || link.keys.length !== 2 || !link.keys.every(k => typeof k === 'string') || link.keys[0] === link.keys[1] || typeof link.note !== 'string' || !link.note.trim())
            invalid('Each link needs two different keys and a note.');
    return { schema: plan.schema, actor: plan.actor, nodes, assignments, links } as Required<IndexPlan>;
}
/** A key merged into another topic lives on as that topic's alias. */
function keyResolver(catalog: IndexCatalog, planned: string[] = []) {
    const current = new Set([...catalog.items.map(item => item.index_key), ...planned]), aliases = new Map<string, string>();
    for (const item of catalog.items) for (const alias of item.aliases) if (!current.has(alias)) aliases.set(alias, item.index_key);
    const resolve = (key: string) => current.has(key) ? key : aliases.get(key) ?? key;
    return { current, resolve, keys: (keys: string[]) => [...new Set(keys.map(resolve))].sort() };
}
function nodeOperations(plan: Required<IndexPlan>, catalog: IndexCatalog) {
    const known = new Map(catalog.items.map(item => [item.index_key, item]));
    const ops: IndexOp[] = [], created: string[] = [], existing: string[] = [];
    for (const node of plan.nodes) {
        const prior = known.get(node.indexKey);
        if (!prior) { ops.push({ ...node, action: 'index_create' }); created.push(node.indexKey); continue; }
        check(prior.name === node.name && prior.summary === node.summary, 'node_conflict', 'A planned key already names another node. Reuse its name and summary or choose another key.', { indexKey: node.indexKey }, EXIT.conflict);
        existing.push(node.indexKey);
        const have = new Set([prior.index_key, prior.name, ...prior.aliases].map(normalizedKey));
        const add = (node.aliases ?? []).filter(alias => !have.has(normalizedKey(alias)));
        if (add.length) ops.push({ action: 'index_update', indexKey: node.indexKey, patch: { aliases: { add } } });
    }
    return { ops, created, existing };
}

// ---------------------------------------------------------------- writing
function authorizationFor(mode: string, options: IndexPlanApproval): Authorization {
    if (options.approved) {
        check(mode !== 'explicit' || !!options.references?.length, 'approval_required', 'This vault is in explicit mode: name the user message that approved this plan with --reference.', {}, EXIT.conflict);
        return { source: 'user', ...(options.references?.length ? { references: options.references } : {}) };
    }
    check(mode !== 'explicit', 'approval_required', 'This vault is in explicit mode. Show the user the plan and, after approval, run again with --approved --reference MESSAGE.', {}, EXIT.conflict);
    return { source: 'policy', decision: 'record', reason: options.policyReason ?? POLICY_REASON };
}
async function prepared(whyve: Whyve, mutation: Mutation, authorization: Authorization) {
    const result = await whyve.prepare({ mutation, authorization });
    if (result.status !== 'prepared') fail(result.status, ('reason' in result && result.reason) || 'The write was not prepared.', {}, EXIT.conflict);
    return result as Extract<typeof result, { status: 'prepared' }>;
}
async function writeNodes(whyve: Whyve, actor: string, indexOps: IndexOp[], authorization: Authorization, confirmMinimumVersion?: boolean): Promise<void> {
    const preview = await whyve.prepare({ mutation: { action: 'index', indexActor: actor, indexOps, catalogDigest: (await whyve.catalog()).catalogDigest }, authorization,
        ...(confirmMinimumVersion ? { confirmMinimumVersion } : {}) });
    check(preview.status === 'prepared', 'needs_approval', preview.reason ?? 'The topic change was not prepared.', {}, EXIT.conflict);
    await whyve.applyIndex(preview.handle);
}
/** Header and body parts that differ besides the index keys. */
function otherChanges(before: string, after: string): string[] {
    const a = parseRecordText(before), b = parseRecordText(after);
    const changed = [...new Set([...Object.keys(a.headers), ...Object.keys(b.headers)])]
        .filter(key => key !== 'index_keys' && JSON.stringify(a.headers[key]) !== JSON.stringify(b.headers[key]));
    if (JSON.stringify(a.sections) !== JSON.stringify(b.sections)) changed.push('body');
    if (JSON.stringify(a.sources) !== JSON.stringify(b.sources)) changed.push('sources');
    return changed;
}
/** Sets (or with null removes) one record's keys, after checking the frozen preview. */
async function writeKeys(whyve: Whyve, record: RecordRead, keys: string[] | null, authorization: Authorization, log?: (entry: LogEntry) => void) {
    const preview = await prepared(whyve, { action: 'update', id: record.id, expectedDigest: record.contentDigest, patch: { indexKeys: keys } }, authorization);
    const file = preview.preview.files.find(change => change.path === record.path);
    check(file?.content, 'index_write_unsupported', 'The preview does not rewrite this record.', { id: record.id }, EXIT.conflict);
    const next = parseRecordText(file.content).headers.index_keys as string[] | undefined;
    check(sameKeys(next ?? null, keys), 'index_write_unsupported', 'This Whyve would not store the planned keys as given.', { id: record.id }, EXIT.conflict);
    const changed = otherChanges(fs.readFileSync(path.join(whyve.vault, record.path), 'utf8'), file.content);
    const after = file.afterDigest!;
    if (changed.length) return { changed, after };
    log?.({ id: record.id, path: record.path, before: record.contentDigest, after, previousKeys: storedKeys(record), keys, at: timestamp() });
    await whyve.apply(preview.handle);
    return { changed, after };
}

// ---------------------------------------------------------------- apply log
function logLines(file: string): ObjectValue[] {
    return fs.readFileSync(file, 'utf8').split('\n').flatMap(line => {
        // A line that does not parse was never flushed completely, so its write never started.
        try { return line ? [strictJson(line) as ObjectValue] : []; }
        catch { return []; }
    });
}
function appendLine(file: string, value: ObjectValue): void {
    const fd = fs.openSync(file, 'a+', 0o600);
    try {
        const size = fs.fstatSync(fd).size, last = Buffer.alloc(1);
        const open = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
        fs.writeSync(fd, (open ? '\n' : '') + JSON.stringify(value) + '\n');
        fs.fsyncSync(fd);
    }
    finally { fs.closeSync(fd); }
}
function openLog(whyve: Whyve, file: string, create: boolean): { file: string; entries: LogEntry[] } {
    check(typeof file === 'string' && file, 'usage_invalid', 'Provide --log FILE.');
    const target = path.resolve(file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const real = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
    check(!['context', '.whyve-runtime'].some(area => real.startsWith(path.join(whyve.vault, area) + path.sep)), 'usage_invalid', 'Keep the apply log outside the vault records.');
    const identity = sha256(Buffer.from(whyve.vault));
    const lines = fs.existsSync(real) ? logLines(real) : [];
    if (!lines.length) {
        check(create, 'plan_log_invalid', 'No apply log was found at this path.', { log: real }, EXIT.notFound);
        check(!fs.existsSync(real) || !fs.statSync(real).size, 'plan_log_invalid', 'This file is not an apply log.', { log: real }, EXIT.conflict);
        appendLine(real, { schema: LOG_SCHEMA, vault: identity, createdAt: timestamp() });
        return { file: real, entries: [] };
    }
    check(lines[0].schema === LOG_SCHEMA && lines[0].vault === identity, 'plan_log_invalid', 'This apply log belongs to another vault.', { log: real }, EXIT.conflict);
    return { file: real, entries: lines.slice(1) as unknown as LogEntry[] };
}

export async function indexPlanApply(whyve: Whyve, options: IndexPlanApplyOptions) {
    const status = await open(whyve), plan = parsePlan(options.plan), limit = options.limit ?? Infinity;
    check(limit === Infinity || (Number.isSafeInteger(limit) && limit >= 1), 'usage_invalid', 'limit must be a positive integer.');
    const authorization = authorizationFor(status.mode, options);
    const catalog = await whyve.catalog(), nodes = nodeOperations(plan, catalog), resolver = keyResolver(catalog, nodes.created);
    const unknown = [...new Set([...plan.assignments.flatMap(row => row.indexKeys), ...plan.links.flatMap(link => link.keys)]
        .filter(key => !resolver.current.has(resolver.resolve(key))))];
    check(!unknown.length, 'unknown_key', 'The plan uses keys that are neither in the catalog nor planned.', { unknown }, EXIT.conflict);
    check(indexActive(whyve) || !nodes.created.length || !repositoryVault(whyve.vault) || options.confirmMinimumVersion, 'minimum_version_confirmation_required',
        'The first topic raises the minimum Whyve version of this repository vault; older clients can no longer open it. Ask the user, then run again with --confirm-minimum-version.', {}, EXIT.conflict);
    const log = openLog(whyve, options.log, true), counts = await countStates(whyve, status);
    const report = {
        ok: true, log: log.file, nodes: { created: [] as string[], existing: nodes.existing, deferred: [] as string[] }, links: { applied: 0, existing: 0, deferred: 0 },
        applied: 0, alreadyApplied: 0, notActive: [] as string[], conflicts: [] as ObjectValue[], failed: [] as ObjectValue[], pending: 0,
        stopped: null as ObjectValue | null,
    };
    const failed = (id: string, error: unknown) => {
        const e = toWhyveError(error);
        report.failed.push({ id, code: e.code, message: e.message });
        if (report.failed.length >= MAX_FAILURES) report.stopped = { id, reason: 'repeated_failures' };
    };
    /** The record when it still needs these keys; otherwise the reason is counted and nothing returns. */
    const writable = async (id: string, wanted: string[], activates: boolean) => {
        const record = await readHead(whyve, id), stored = storedKeys(record);
        if (record.state !== 'current') report.conflicts.push({ id, reason: 'not_current' });
        else if (stored && sameKeys(resolver.keys(stored), wanted)) report.alreadyApplied++;
        else if (stored?.length) report.conflicts.push({ id, reason: 'has_other_keys', indexKeys: stored });
        // A vault without topics cannot store "no topic fits".
        else if (!wanted.length && !activates) report.notActive.push(id);
        else return record;
        return null;
    };

    // This run's records are chosen before any write, so a limited run adds only the topics they need.
    // While the vault has no topics, records with keys go first: they create the topics that let `[]` be stored.
    const active = indexActive(whyve), batch: { id: string; wanted: string[] }[] = [];
    const rows = active ? plan.assignments : [...plan.assignments].sort((a, b) => Number(!a.indexKeys.length) - Number(!b.indexKeys.length));
    for (const { id, indexKeys } of rows) {
        if (report.stopped || batch.length >= limit) { report.pending++; continue; }
        try {
            const wanted = resolver.keys(indexKeys);
            if (await writable(id, wanted, active || nodes.created.length > 0)) batch.push({ id, wanted });
        }
        catch (error) { failed(id, error); }
    }

    // A run that leaves nothing pending completes the plan, so every planned topic and link belongs to it.
    const complete = !report.pending, used = new Set(batch.flatMap(row => row.wanted));
    // "No topic fits" needs an active index: with no keyed record in this batch, one planned topic turns it on.
    const activator = !active && batch.length && !used.size ? nodes.created[0] : undefined;
    const ops = report.stopped ? [] : (nodes.ops as (IndexOp & { indexKey: string })[]).filter(op => complete || used.has(op.indexKey) || op.indexKey === activator);
    if (ops.length) await writeNodes(whyve, plan.actor, ops, authorization, options.confirmMinimumVersion);
    report.nodes.created = nodes.created.filter(key => ops.some(op => op.action === 'index_create' && op.indexKey === key));
    report.nodes.deferred = nodes.created.filter(key => !report.nodes.created.includes(key));

    for (const { id, wanted } of batch) {
        if (report.stopped) { report.pending++; continue; }
        try {
            // Read again: the record may have changed since it was chosen.
            const record = await writable(id, wanted, indexActive(whyve));
            if (!record) continue;
            const { changed } = await writeKeys(whyve, record, wanted, authorization, entry => appendLine(log.file, entry as unknown as ObjectValue));
            if (changed.length) report.stopped = { id, reason: 'other_changes', changed };
            else { report.applied++; counts.moved(record, wanted); }
        }
        catch (error) { failed(id, error); }
    }

    const topics = new Set([...catalog.items.map(item => item.index_key), ...report.nodes.created]);
    for (const link of plan.links) {
        const [a, b] = link.keys.map(resolver.resolve);
        if (report.stopped || !(complete || (topics.has(a) && topics.has(b) && (used.has(a) || used.has(b))))) { report.links.deferred++; continue; }
        try {
            const edge = (await whyve.catalog()).items.find(item => item.index_key === a)?.neighbors.find(n => n.key === b);
            if (a === b || edge?.note === link.note) { report.links.existing++; continue; }
            await writeNodes(whyve, plan.actor, [{ action: 'index_link', keys: [a, b], note: link.note }], authorization);
            report.links.applied++;
        }
        catch (error) {
            const e = toWhyveError(error);
            report.failed.push({ link: link.keys, code: e.code, message: e.message });
        }
    }
    report.ok = !report.stopped && !report.failed.length && !report.conflicts.length;
    return { ...report, remaining: { basis: 'before_writes', ...counts.remaining() } as ObjectValue };
}

const byId = (entries: LogEntry[]) => {
    const groups = new Map<string, LogEntry[]>();
    for (const entry of entries) {
        const group = groups.get(entry.id);
        if (group) group.push(entry);
        else groups.set(entry.id, [entry]);
    }
    return groups;
};

/** Checks the log and, when given, the plan against the vault. Writes nothing. */
export async function indexPlanVerify(whyve: Whyve, options: { log?: string; plan?: IndexPlan }) {
    const status = await open(whyve);
    check(options.log || options.plan, 'usage_invalid', 'Provide --log FILE, --plan FILE or both.');
    const report: ObjectValue = { ok: true };
    if (options.log) {
        const entries = { applied: 0, notApplied: 0, changedSince: [] as ObjectValue[], missing: [] as string[] };
        const logged = openLog(whyve, options.log, false).entries, restores = byId(logged.filter(e => e.restore));
        for (const [id, group] of byId(logged.filter(e => !e.restore))) {
            const record = await readExisting(whyve, id);
            if (!record) entries.missing.push(id);
            else if (group.some(e => e.after === record.contentDigest)) entries.applied++;
            else if (record.contentDigest === group[0].before || restores.get(id)?.some(e => e.after === record.contentDigest)) entries.notApplied++;
            else entries.changedSince.push({ id, indexKeys: storedKeys(record) });
        }
        report.entries = entries;
        report.ok = !entries.missing.length;
    }
    if (options.plan) {
        const plan = parsePlan(options.plan), resolver = keyResolver(await whyve.catalog());
        // History cannot be written again, so it is neither a match nor something left to apply.
        const result = { matched: 0, mismatched: [] as ObjectValue[], notCurrent: [] as ObjectValue[] };
        for (const { id, indexKeys } of plan.assignments) {
            const record = await readExisting(whyve, id), actual = record && storedKeys(record), expected = resolver.keys(indexKeys);
            if (record && record.state !== 'current') result.notCurrent.push({ id, state: record.state, expected, actual });
            else if (actual && sameKeys(resolver.keys(actual), expected)) result.matched++;
            else result.mismatched.push({ id, expected, actual: record ? actual : 'missing' });
        }
        report.plan = result;
        report.ok = report.ok && !result.mismatched.length;
    }
    const integrity = await whyve.refresh(false);
    report.integrity = { ok: integrity.ok, ...(integrity.ok ? {} : { issues: integrity.issues }) };
    report.ok = report.ok && integrity.ok;
    // The counts come from the same lists, so they prove nothing while a list is wrong.
    const remaining = integrity.ok ? (await countStates(whyve, status)).remaining()
        : { unconfirmed: { code: 'integrity_error', message: 'Repair the index lists or the records named in integrity.issues, then verify again.' } };
    return { ...report, remaining } as ObjectValue;
}

/** Restores the keys of records that are still byte for byte what this migration wrote. Topics stay. */
export async function indexPlanRollback(whyve: Whyve, options: IndexPlanRollbackOptions) {
    const status = await open(whyve), authorization = authorizationFor(status.mode, options), log = openLog(whyve, options.log, false);
    const groups = byId(log.entries.filter(e => !e.restore)), restores = byId(log.entries.filter(e => e.restore));
    const counts = await countStates(whyve, status);
    const report = {
        ok: true, log: log.file, restored: 0, alreadyRestored: 0, bytesDiffer: [] as string[], skipped: [] as ObjectValue[], failed: [] as ObjectValue[],
        notInLog: (options.ids ?? []).filter(id => !groups.has(id)), pending: 0,
    };
    for (const [id, group] of groups) {
        if (options.ids && !options.ids.includes(id)) continue;
        if (report.failed.length >= MAX_FAILURES) { report.pending++; continue; }
        try {
            const record = await readExisting(whyve, id);
            if (!record) { report.skipped.push({ id, reason: 'missing' }); continue; }
            // Walk back over every write of this migration that leads to the current bytes.
            let digest = record.contentDigest, target: LogEntry | undefined;
            const used = new Set<LogEntry>();
            for (let step; (step = [...group].reverse().find(e => !used.has(e) && e.after === digest)); digest = step.before) { used.add(step); target = step; }
            if (!target) {
                if (group.some(e => e.before === record.contentDigest) || restores.get(id)?.some(e => e.after === record.contentDigest)) report.alreadyRestored++;
                else report.skipped.push({ id, reason: 'modified_since', indexKeys: storedKeys(record) });
                continue;
            }
            // A file that was not canonical before the migration gets its keys back, not its old formatting.
            // Such a restore is logged so that a later run recognizes it.
            const original = target.before;
            const { changed, after } = await writeKeys(whyve, record, target.previousKeys, authorization,
                entry => { if (entry.after !== original) appendLine(log.file, { ...entry, restore: true }); });
            if (changed.length) { report.skipped.push({ id, reason: 'other_changes', changed }); continue; }
            report.restored++;
            if (after !== original) report.bytesDiffer.push(id);
            counts.moved(record, target.previousKeys);
        }
        catch (error) {
            const e = toWhyveError(error);
            report.failed.push({ id, code: e.code, message: e.message });
        }
    }
    report.ok = !report.failed.length && !report.skipped.length && !report.notInLog.length;
    return { ...report, remaining: { basis: 'before_writes', ...counts.remaining() } as ObjectValue };
}
