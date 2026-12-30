import * as fs from 'node:fs';
export declare const INDEX_DIR = "context/index";
export declare const ACTIVE_ROOT_SCHEMA = "context-root-index/v3";
export declare const SEMANTIC_INDEX_MINIMUM = "0.4.0";
/** Records keep their old keys after a merge, which earlier writers reject as unknown. */
export declare const SEMANTIC_MERGE_MINIMUM = "0.6.0";
export declare function indexKey(value: unknown): string;
export declare function indexKeys(value: unknown, stored?: boolean): string[];
export declare function indexLine(value: unknown, field: string, max?: number): string;
export declare const belowVersion: (current: string | undefined, required: string) => boolean;
/** A vault inside a Git work tree is treated as shared with other clients. */
export declare function repositoryVault(vault: string): boolean;
export declare function minimumIndexVersion(header: string, schema?: string): string | undefined;
export declare function indexFileStat(root: string, relative: string): fs.Stats | null;
export declare function indexEntries(root: string): fs.Dirent[];
export declare function nodePaths(root: string): string[];
