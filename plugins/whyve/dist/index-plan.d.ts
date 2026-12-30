import { ObjectValue } from './common';
import type { Whyve } from './store';
import type { Kind } from './host-types';
export declare const INDEX_PLAN_SCHEMA = "whyve-index-plan/v1";
export interface IndexPlanNode {
    indexKey: string;
    name: string;
    aliases?: string[];
    summary: string;
    scopeBody: string;
}
export interface IndexPlan {
    schema: string;
    /** Host role ID or an explicit caller ID, kept in each node's audit sources. */
    actor: string;
    nodes?: IndexPlanNode[];
    /** `indexKeys: []` records that no topic fits. */
    assignments: {
        id: string;
        indexKeys: string[];
    }[];
    links?: {
        keys: [string, string];
        note: string;
    }[];
}
/** `approved` is the user's approval of this exact plan; otherwise the configured policy decides. */
export interface IndexPlanApproval {
    approved?: boolean;
    references?: string[];
    policyReason?: string;
}
export interface IndexPlanApplyOptions extends IndexPlanApproval {
    plan: IndexPlan;
    /** Append-only apply log. Resume, verify and rollback read it. */
    log: string;
    limit?: number;
    /** A repository vault raises its minimum Whyve version with its first topic. */
    confirmMinimumVersion?: boolean;
}
export interface IndexPlanRollbackOptions extends IndexPlanApproval {
    log: string;
    ids?: string[];
}
export interface IndexPlanInventoryOptions {
    kinds?: Kind[];
    scope?: string;
    indexState?: 'unreviewed' | 'none';
    limit?: number;
}
export declare function indexPlanInventory(whyve: Whyve, options?: IndexPlanInventoryOptions): Promise<{
    indexState: "none" | "unreviewed";
    records: {
        key?: string | undefined;
        id: string;
        kind: Kind;
        title: string;
        summary: string;
        scope: string;
    }[];
    remaining: number;
    disabled?: {
        total: number;
        byKind: Partial<Record<Kind, number>>;
    } | undefined;
    indexActive: boolean;
    repositoryVault: boolean;
    mode: "explicit" | "auto" | "adaptive";
    catalog: import("./host-types").IndexCatalogItem[];
    unreviewed: {
        total: number;
        byKind: Partial<Record<Kind, number>>;
    };
    none: {
        total: number;
        byKind: Partial<Record<Kind, number>>;
    };
}>;
export declare function indexPlanRead(whyve: Whyve, ids: string[]): Promise<{
    records: {
        id: string;
        kind: Kind;
        title: string;
        scope: string;
        state: import("./host-types").RecordState;
        indexKeys: string[] | null;
        sections: Record<string, string>;
        complete: boolean;
    }[];
}>;
export declare function indexPlanApply(whyve: Whyve, options: IndexPlanApplyOptions): Promise<{
    remaining: ObjectValue;
    ok: boolean;
    log: string;
    nodes: {
        created: string[];
        existing: string[];
        deferred: string[];
    };
    links: {
        applied: number;
        existing: number;
        deferred: number;
    };
    applied: number;
    alreadyApplied: number;
    notActive: string[];
    conflicts: ObjectValue[];
    failed: ObjectValue[];
    pending: number;
    stopped: ObjectValue | null;
}>;
/** Checks the log and, when given, the plan against the vault. Writes nothing. */
export declare function indexPlanVerify(whyve: Whyve, options: {
    log?: string;
    plan?: IndexPlan;
}): Promise<ObjectValue>;
/** Restores the keys of records that are still byte for byte what this migration wrote. Topics stay. */
export declare function indexPlanRollback(whyve: Whyve, options: IndexPlanRollbackOptions): Promise<{
    remaining: ObjectValue;
    ok: boolean;
    log: string;
    restored: number;
    alreadyRestored: number;
    bytesDiffer: string[];
    skipped: ObjectValue[];
    failed: ObjectValue[];
    notInLog: string[];
    pending: number;
}>;
