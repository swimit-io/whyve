#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createWhyve } from './store';
import { ObjectValue, toWhyveError, check, fail, strictJson, EXIT, VERSION, PROTOCOL } from './common';
import { MODEL, isKind } from './model';
import { migrateProject } from './migrate-project';
import { migrateFormat } from './migrate-format';
import { indexPlanApply, indexPlanInventory, indexPlanRead, indexPlanRollback, indexPlanVerify } from './index-plan';
import type { Authorization, HeaderCondition, ListOptions } from './host-types';

const BOOLEAN = new Set(['json', 'help', 'approved', 'apply', 'fix', 'dry-run', 'raw', 'include-history', 'confirm-legacy-stopped', 'strict-index', 'no-neighbors', 'confirm-minimum-version']);
const REPEATED = new Set(['index-key', 'kind', 'keyword', 'id', 'section', 'header', 'header-contains', 'header-regex', 'reference', 'select', 'text']);
const VALUES = new Set(['match', 'vault', 'project', 'input', 'state', 'scope', 'scope-match', 'key', 'keyword-match', 'order', 'index-state', 'action', 'target', 'plan', 'log', 'limit', 'cursor', 'max-bytes', 'features', 'approval-mode', 'host', 'policy-decision', 'policy-reason', 'meaning', 'lock-timeout-ms', 'to-format', 'plan-dir', 'apply-plan', 'rollback-plan', 'ref-headers', 'created-from', 'created-to', 'updated-from', 'updated-to', ...REPEATED]);
const USAGE = `whyve ${VERSION} (${PROTOCOL})
  status | capabilities | settings | schema [KIND] | catalog
  init [--features decision,intent] [--approval-mode explicit|auto|adaptive] [--host codex|claude-code]
  list [--input FILE|-] [--kind K]... [--state current|history|all] [--scope S [--scope-match exact|ancestor|descendant|overlap]]
       [--index-key KEY]... [--match all|any] [--key K] [--keyword W]... [--keyword-match all|any] [--id ID]... [--text T] [--header KEY=VALUE]...
       [--header-contains KEY=VALUE]... [--header-regex KEY=PATTERN]... [--index-state unreviewed|none|assigned] [--order recent] [--limit N] [--cursor C]
  candidates [--input FILE|-] [--scope S] [--key K] [--id ID]... [--index-key KEY]... [--keyword W]... [--text T]... [--kind K]...
       [--action capture|supersede|update --target ID] [--no-neighbors] [--limit N] [--cursor C]    (union of clues, metadata only)
  search-headers [same filters] --header... [--select KEY|NS.*]...
  read ID [--section NAME]... [--max-bytes N] [--cursor C] [--raw]
  check-slot --input FILE          ({record, options?})
  compare --input FILE [--cursor C]
  prepare --input FILE [--approved [--reference MSG]... [--meaning TEXT]] | [--policy-decision record|ask --policy-reason TEXT] [--apply]
  apply HANDLE
  refresh [--fix] | doctor
  migrate-project PATH [--dry-run]                       (migrate legacy .bobbin settings to .whyve)
  migrate-project PATH --to-format context-common/v3 --plan-dir DIR (--dry-run | --apply-plan FILE | --rollback-plan FILE) [--ref-headers howse|none]
  runtime recover | runtime adopt --confirm-legacy-stopped
  index-plan inventory [--kind K]... [--scope S] [--index-state unreviewed|none] [--limit N]
  index-plan read --id ID...
  index-plan apply --plan FILE --log FILE [--limit N] [--approved --reference MSG... | --policy-reason TEXT] [--confirm-minimum-version]
  index-plan verify --log FILE [--plan FILE]
  index-plan rollback --log FILE [--id ID]... [--approved --reference MSG... | --policy-reason TEXT]
Common: --vault DIR --project DIR --json. Output is one JSON envelope {ok, result|error}.`;

function defaultProject(): string {
    const current = process.env.WHYVE_PROJECT_ROOT ? path.resolve(process.env.WHYVE_PROJECT_ROOT) : process.cwd();
    for (let candidate = current; ; candidate = path.dirname(candidate)) {
        if (fs.existsSync(path.join(candidate, '.whyve')) || fs.existsSync(path.join(candidate, 'context/context.index.md'))) return candidate;
        if (path.dirname(candidate) === candidate) break;
    }
    return current;
}
function loadJson(source: unknown): any {
    check(typeof source === 'string' && source.length > 0, 'usage_invalid', 'Provide --input FILE or --input - for stdin.');
    const text = source === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(source as string, 'utf8');
    check(Buffer.byteLength(text) <= 8 * 1024 * 1024, 'input_too_large', 'Input exceeds 8 MiB.');
    return strictJson(text);
}
function parse(argv: string[]): { flags: ObjectValue; positional: string[] } {
    const flags: ObjectValue = {}, positional: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith('--') || arg === '--') { positional.push(arg); continue; }
        const key = arg.slice(2);
        check(BOOLEAN.has(key) || VALUES.has(key), 'usage_invalid', `Unknown option --${key}.`);
        if (BOOLEAN.has(key)) { flags[key] = true; continue; }
        check(i + 1 < argv.length && !(argv[i + 1].startsWith('--') && argv[i + 1] !== '-'), 'usage_invalid', `Missing value for ${arg}.`);
        const value = argv[++i];
        if (REPEATED.has(key)) (flags[key] ??= []).push(value);
        else { check(flags[key] === undefined, 'usage_invalid', `--${key} can be given only once.`); flags[key] = value; }
    }
    return { flags, positional };
}
const int = (value: unknown, name: string) => { if (value === undefined) return undefined; const n = Number(value); check(Number.isSafeInteger(n), 'usage_invalid', `--${name} must be an integer.`); return n; };
function headerConditions(flags: ObjectValue): { conditions: HeaderCondition[] } | undefined {
    const conditions: HeaderCondition[] = [];
    for (const [flag, op] of [['header', 'eq'], ['header-contains', 'contains'], ['header-regex', 'regex']] as const)
        for (const raw of flags[flag] ?? []) {
            const at = raw.indexOf('=');
            check(at > 0, 'usage_invalid', `--${flag} expects KEY=VALUE.`);
            let value = raw.slice(at + 1), extra: { flags?: string } = {};
            const slash = op === 'regex' ? /^\/(.*)\/(i?)$/s.exec(value) : null;
            if (slash) { value = slash[1]; if (slash[2]) extra = { flags: 'i' }; }
            conditions.push({ key: raw.slice(0, at), op, value, ...extra });
        }
    return conditions.length ? { conditions } : undefined;
}
function listOptions(flags: ObjectValue, defaultKind?: string): ListOptions & ObjectValue {
    const base: ObjectValue = flags.input !== undefined ? loadJson(flags.input) : {};
    const kinds = flags.kind ?? (defaultKind && !base.kinds ? [defaultKind] : undefined);
    check(flags.text === undefined || flags.text.length === 1, 'usage_invalid', '--text can be given only once here.');
    const range = (from: string, to: string) => flags[from] || flags[to] ? { ...(flags[from] ? { from: flags[from] } : {}), ...(flags[to] ? { to: flags[to] } : {}) } : undefined;
    const extra: ObjectValue = {
        indexKeys: flags['index-key'], match: flags.match, kinds, state: flags.state ?? (flags['include-history'] ? 'all' : undefined), scope: flags.scope ? { value: flags.scope, ...(flags['scope-match'] ? { match: flags['scope-match'] } : {}) } : undefined,
        key: flags.key, keywords: flags.keyword ? { values: flags.keyword, ...(flags['keyword-match'] ? { match: flags['keyword-match'] } : {}) } : undefined, ids: flags.id, textContains: flags.text?.[0], indexState: flags['index-state'],
        headers: headerConditions(flags), created: range('created-from', 'created-to'), updated: range('updated-from', 'updated-to'), order: flags.order, limit: int(flags.limit, 'limit'), cursor: flags.cursor,
        strictIndex: flags['strict-index'] ? true : undefined, select: flags.select,
    };
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) base[k] = v;
    return base as ListOptions;
}
/** Candidate clues form a union, so every text and keyword is passed as a list. */
function candidateRequest(flags: ObjectValue): ObjectValue {
    const base: ObjectValue = flags.input !== undefined ? loadJson(flags.input) : {};
    const extra: ObjectValue = {
        scope: flags.scope, key: flags.key, ids: flags.id, indexKeys: flags['index-key'], keywords: flags.keyword, textContains: flags.text, kinds: flags.kind,
        action: flags.action, targetId: flags.target, neighbors: flags['no-neighbors'] ? false : undefined, limit: int(flags.limit, 'limit'), cursor: flags.cursor,
    };
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) base[k] = v;
    return base;
}
async function indexPlan(whyve: ReturnType<typeof createWhyve>, action: string | undefined, flags: ObjectValue): Promise<ObjectValue> {
    const approval = { approved: !!flags.approved, references: flags.reference, policyReason: flags['policy-reason'] };
    const file = () => { check(flags.plan !== undefined, 'usage_invalid', 'Provide --plan FILE.'); return loadJson(flags.plan); };
    const limit = int(flags.limit, 'limit');
    switch (action) {
        case 'inventory': return indexPlanInventory(whyve, { kinds: flags.kind, scope: flags.scope, indexState: flags['index-state'], limit });
        case 'read': return indexPlanRead(whyve, flags.id ?? []);
        case 'apply': return indexPlanApply(whyve, { ...approval, plan: file(), log: flags.log, limit, confirmMinimumVersion: !!flags['confirm-minimum-version'] });
        case 'verify': return indexPlanVerify(whyve, { log: flags.log, plan: flags.plan === undefined ? undefined : file() });
        case 'rollback': return indexPlanRollback(whyve, { ...approval, log: flags.log, ids: flags.id });
        default: return fail('usage_invalid', 'Expected "index-plan inventory|read|apply|verify|rollback".');
    }
}
function authorization(flags: ObjectValue, fallback?: Authorization): Authorization {
    if (flags['policy-decision'] || flags['policy-reason']) return { source: 'policy', decision: flags['policy-decision'], reason: flags['policy-reason'] } as Authorization;
    if (flags.approved) return { source: 'user', ...(flags.reference ? { references: flags.reference } : {}), ...(flags.meaning ? { meaning: flags.meaning } : {}) };
    return fallback ?? fail('approval_required', 'Use --approved only after the user has approved this exact content, or supply --policy-decision and --policy-reason for the configured policy.', {}, EXIT.conflict);
}

export async function runCli(argv: string[]): Promise<number> {
    try {
        const { flags, positional } = parse(argv);
        let command = positional.shift() ?? 'help', defaultKind: string | undefined;
        // `whyve decision list ...` narrows discovery to one kind (skill wrappers use this form).
        if (isKind(command)) { defaultKind = command; command = positional.shift() ?? 'help'; }
        if (command === 'help' || flags.help) { process.stdout.write(JSON.stringify({ ok: true, result: { usage: USAGE } }) + '\n'); return 0; }
        if (command === 'migrate-project') {
            check(positional.length === 1, 'usage_invalid', 'Usage: whyve migrate-project PATH ...');
            let result: ObjectValue;
            if (flags['to-format'] !== undefined) {
                check(flags['to-format'] === MODEL.protocol, 'usage_invalid', `--to-format supports only ${MODEL.protocol}.`);
                check(['howse', 'none', undefined].includes(flags['ref-headers']), 'usage_invalid', '--ref-headers must be howse or none.');
                result = await migrateFormat(positional[0], { vault: flags.vault, planDir: flags['plan-dir'], dryRun: !!flags['dry-run'], applyPlan: flags['apply-plan'], rollbackPlan: flags['rollback-plan'], refHeaders: flags['ref-headers'] === 'none' ? null : 'howse', lockTimeoutMs: int(flags['lock-timeout-ms'], 'lock-timeout-ms') });
            }
            else result = migrateProject(positional[0], { dryRun: !!flags['dry-run'] });
            process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
            return result.status === 'blocked' ? EXIT.conflict : 0;
        }
        const whyve = createWhyve({ vault: flags.vault, project: flags.project ?? (flags.vault ? undefined : defaultProject()), lockTimeoutMs: int(flags['lock-timeout-ms'], 'lock-timeout-ms') });
        let result: ObjectValue;
        switch (command) {
            case 'status': result = await whyve.status(); break;
            case 'capabilities': result = whyve.capabilities(); break;
            case 'settings': result = whyve.settings(); break;
            case 'schema': {
                const kind = positional[0] ?? defaultKind;
                result = kind ? (check(isKind(kind), 'usage_invalid', 'Unknown kind.'), { kind, ...MODEL.kinds[kind as keyof typeof MODEL.kinds], common: MODEL.common, limits: MODEL.limits }) : MODEL;
                break;
            }
            case 'init': {
                // `whyve decision init` adds that feature to the existing selection.
                const existing = whyve.settings(), selected = flags.features !== undefined ? String(flags.features).split(',').filter(Boolean)
                    : defaultKind ? [...new Set([...(existing.config?.features ?? existing.registered_features), ...(['decision', 'assumption', 'term', 'intent', 'document'].includes(defaultKind) ? [defaultKind] : [])])] : undefined;
                result = await whyve.initialize({ features: selected as any, approvalMode: flags['approval-mode'], host: flags.host });
                break;
            }
            case 'catalog': result = await whyve.catalog(); break;
            case 'list': result = await whyve.list(listOptions(flags, defaultKind)); break;
            case 'candidates': result = await whyve.candidates(candidateRequest(flags) as any); break;
            case 'index-plan': result = await indexPlan(whyve, positional[0], flags); break;
            case 'search-headers': result = await whyve.searchHeaders(listOptions(flags, defaultKind) as any); break;
            case 'read': result = await whyve.read(positional[0], { ...(flags.section ? { sections: flags.section } : {}), maxBytes: int(flags['max-bytes'], 'max-bytes'), cursor: flags.cursor, raw: flags.raw }); break;
            case 'check-slot': { const input = loadJson(flags.input); result = await whyve.checkSlot(input.record, input.options); break; }
            case 'compare': { const input = loadJson(flags.input); result = await whyve.compare({ ...input, ...(flags.cursor ? { cursor: flags.cursor } : {}) }); break; }
            case 'prepare': {
                const input = loadJson(flags.input);
                const request = input.preparedHandle ? { preparedHandle: input.preparedHandle, authorization: authorization(flags, input.authorization) }
                    : { ...input, authorization: authorization(flags, input.authorization), ...(flags['confirm-minimum-version'] ? { confirmMinimumVersion: true } : {}) };
                result = await whyve.prepare(request);
                if (flags.apply && result.status === 'prepared') result = { prepared: result, receipt: await (result.action === 'index' ? whyve.applyIndex(result.handle) : whyve.apply(result.handle)) };
                break;
            }
            case 'apply': result = await (positional[0]?.startsWith('iprep_') ? whyve.applyIndex(positional[0]) : whyve.apply(positional[0])); break;
            case 'refresh': result = await whyve.refresh(!!flags.fix); break;
            case 'doctor': result = { version: VERSION, protocol: PROTOCOL, runtime: { node: process.versions.node, electron: process.versions.electron ?? null }, vault: whyve.vault, project: whyve.project, ...await whyve.refresh(false) }; break;
            case 'runtime':
                if (positional[0] === 'adopt') result = whyve.adoptLegacy(!!flags['confirm-legacy-stopped']);
                else if (positional[0] === 'recover') result = await whyve.recoverRuntime();
                else fail('usage_invalid', 'Expected "runtime adopt" or "runtime recover".');
                break;
            default: fail('usage_invalid', `Unknown command: ${command}. Run help to list the commands.`);
        }
        if ((command === 'refresh' || command === 'doctor') && result.ok === false) {
            process.stdout.write(JSON.stringify({ ok: false, error: { code: 'integrity_error', message: 'Record or index validation found issues.', details: result } }) + '\n');
            return EXIT.integrity;
        }
        process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
        return command === 'index-plan' && result.ok === false ? EXIT.conflict : 0;
    }
    catch (error) {
        const e = toWhyveError(error);
        process.stdout.write(JSON.stringify(e.envelope()) + '\n');
        return e.exitCode;
    }
}
if (require.main === module) runCli(process.argv.slice(2)).then(code => { process.exitCode = code; });
