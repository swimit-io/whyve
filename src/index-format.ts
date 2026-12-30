import * as fs from 'node:fs';
import * as path from 'node:path';
import { check, codepoints, EXIT, filename, VERSION } from './common';
import { contained } from './filesystem';

export const INDEX_DIR = 'context/index';
export const ACTIVE_ROOT_SCHEMA = 'context-root-index/v3';
export const SEMANTIC_INDEX_MINIMUM = '0.4.0';
/** Records keep their old keys after a merge, which earlier writers reject as unknown. */
export const SEMANTIC_MERGE_MINIMUM = '0.6.0';

export function indexKey(value: unknown): string {
    check(typeof value === 'string' && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value !== 'catalog',
        'index_key_invalid', 'Expected a non-reserved lowercase ASCII index key of at most 64 characters.');
    filename(value + '.md');
    return value;
}

export function indexKeys(value: unknown, stored = false): string[] {
    check(Array.isArray(value) && value.length <= 16, 'index_keys_invalid', 'A record takes up to 16 index keys.');
    const keys = value.map(indexKey).sort();
    check(new Set(keys).size === keys.length && (!stored || keys.every((key, i) => key === value[i])),
        'index_keys_invalid', 'Index keys must be unique and stored in ASCII order.');
    return keys;
}

export function indexLine(value: unknown, field: string, max = Infinity): string {
    check(typeof value === 'string' && /[^\p{White_Space}]/u.test(value) && !/[\r\n\u0000\u0085\u2028\u2029]/u.test(value) && codepoints(value) <= max,
        'index_node_invalid', `${field} must be a non-empty single line.`, { field });
    return value;
}

const SEMVER = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function semver(value: string): string[] {
    const match = SEMVER.exec(value);
    check(match && !match[4]?.split('.').some(part => /^0[0-9]+$/.test(part)), 'index_version_invalid', 'Invalid minimum Whyve version.', { value }, EXIT.integrity);
    return match.slice(1, 4).concat(match[4]?.split('.') ?? []);
}
function compareSemver(a: string, b: string): number {
    const left = semver(a), right = semver(b);
    for (let i = 0; i < 3; i++) {
        if (BigInt(left[i]) !== BigInt(right[i])) return BigInt(left[i]) < BigInt(right[i]) ? -1 : 1;
    }
    if (left.length === 3 || right.length === 3) return Number(left.length === 3) - Number(right.length === 3);
    for (let i = 3; i < Math.min(left.length, right.length); i++) {
        const x = left[i], y = right[i];
        if (x === y) continue;
        const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
        if (nx && ny) return BigInt(x) < BigInt(y) ? -1 : 1;
        if (nx !== ny) return nx ? -1 : 1;
        return x < y ? -1 : 1;
    }
    return left.length - right.length;
}

export const belowVersion = (current: string | undefined, required: string) => current === undefined || compareSemver(current, required) < 0;
/** A vault inside a Git work tree is treated as shared with other clients. */
export function repositoryVault(vault: string): boolean {
    for (let directory = vault; ; directory = path.dirname(directory)) {
        if (fs.existsSync(path.join(directory, '.git'))) return true;
        if (path.dirname(directory) === directory) return false;
    }
}

export function minimumIndexVersion(header: string, schema?: string): string | undefined {
    const markers = header.split('\n').filter(line => /^min_whyve_version\s*:/.test(line));
    if (!markers.length && schema !== ACTIVE_ROOT_SCHEMA) return undefined;
    const minimum = markers.length === 1 ? /^min_whyve_version: "([^"]+)"$/.exec(markers[0])?.[1] : undefined;
    check(minimum, 'index_version_invalid', 'Restore the valid root index with its minimum Whyve version.', {}, EXIT.integrity);
    check(compareSemver(VERSION, minimum) >= 0, 'upgrade_required', `Whyve ${minimum} or newer is required (current: ${VERSION}).`,
        { current: VERSION, required: minimum }, EXIT.conflict);
    check(schema === ACTIVE_ROOT_SCHEMA && compareSemver(minimum, SEMANTIC_INDEX_MINIMUM) >= 0,
        'index_version_invalid', 'Restore the valid semantic index root marker.', {}, EXIT.integrity);
    return minimum;
}

export function indexFileStat(root: string, relative: string): fs.Stats | null {
    try {
        const stat = fs.lstatSync(contained(root, relative));
        check(stat.isFile() && stat.nlink === 1, 'path_unsafe', 'Semantic index paths must be regular files.', { path: relative }, EXIT.integrity);
        return stat;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

export function indexEntries(root: string): fs.Dirent[] {
    const directory = contained(root, INDEX_DIR);
    try { return fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
}

export function nodePaths(root: string): string[] {
    return indexEntries(root).filter(file => file.name.endsWith('.md') && !file.name.endsWith('.index.md')).map(file => {
        check(file.isFile(), 'path_unsafe', 'Index nodes must be regular files.', { path: file.name }, EXIT.integrity);
        return `${INDEX_DIR}/${indexKey(file.name.slice(0, -3))}.md`;
    }).sort();
}
