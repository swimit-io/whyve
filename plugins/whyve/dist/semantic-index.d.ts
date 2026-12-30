import { FileChange } from './filesystem';
import { Loaded, VaultView } from './vault';
import type { IndexCatalog, IndexCatalogItem, IndexOp, Kind, PreviewFile, Row, SourceEntry } from './host-types';
export declare const catalogPath = "context/index/catalog.index.md";
export declare const unindexedPath: (kind: Kind) => string;
interface Node extends IndexCatalogItem {
    state: 'current' | 'retired';
    merged_into?: string;
    created_at: string;
    updated_at: string;
    scopeBody: string;
    sources: SourceEntry[];
}
/** The Current key that a merged key now means. Callers pass nodes that validateNodes accepted. */
export declare function finalKey(nodes: ReadonlyMap<string, Node>, key: string): string;
export declare function readCatalog(view: VaultView): IndexCatalog;
export declare function requireGraphFormat(view: VaultView): void;
export declare function readNodes(view: VaultView): Map<string, Node>;
export declare const INDEX_OPS: IndexOp["action"][];
/** Applies every operation in memory and renders each changed node once. */
export declare function planNodes(view: VaultView, ops: IndexOp[], actor: string, now: string, recordId?: string): {
    changes: PreviewFile[];
    keys: string[];
    preconditions: {
        path: string;
        sha256: string | null;
    }[];
};
export declare function nodesAfter(view: VaultView, changes: PreviewFile[], records: Loaded[], repair?: boolean): Map<string, Node>;
export declare function projections(view: VaultView, nodes: Map<string, Node>, records: Loaded[], keys: ReadonlySet<string>, kinds: Kind[], catalog: boolean): FileChange[];
export declare function orphanedLists(view: VaultView, nodes: ReadonlyMap<string, Node>): FileChange[];
/** Current records of one kind without a topic, or null when the set is missing or damaged. */
export declare function readUnindexed(view: VaultView, kind: Kind): string[] | null;
/**
 * Checks the topic lists and unassigned sets against the Current rows of the areas read, without opening a record.
 * A Current record is in its kind's set or in a topic list, never both, so anything else means a row was lost or
 * altered. `doubtful` holds the records that only their own files can answer for.
 */
export declare function topicMembership(view: VaultView, kinds: Kind[], rows: Row[]): {
    listed: Map<string, Set<string>>;
    unassigned: Map<Kind, Set<string> | null>;
    doubtful: Set<string>;
    mismatched: Set<Kind>;
};
/** Follows merge records for a key that has no record list. Node files are read only then. */
export declare function resolveKey(view: VaultView, key: string): string;
/** The rows of one topic's record list, Current before History. */
export declare function readKeyList(view: VaultView, key: string): {
    rows: Row[];
    digest: string;
};
export declare function queryIndex(view: VaultView, keys: string[], match: 'all' | 'any', kinds: Kind[], strict: boolean): {
    rowsByKind: Map<Kind, Row[]>;
    missing: string[];
    unindexedCount: number;
    digest: string;
};
export {};
