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
export declare function readCatalog(view: VaultView): IndexCatalog;
export declare function requireGraphFormat(view: VaultView): void;
export declare function readNodes(view: VaultView): Map<string, Node>;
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
export declare function queryIndex(view: VaultView, keys: string[], match: 'all' | 'any', kinds: Kind[], strict: boolean): {
    rowsByKind: Map<Kind, Row[]>;
    missing: string[];
    unindexedCount: number;
    digest: string;
};
export {};
