import type { CandidatePage, CandidatesRequest, IndexCatalog, IndexPrepareRequest, IndexPreview, IndexWriteReceipt } from './host-types';
import { ObjectValue } from './common';
import type { HeaderValue, Authorization, RecordInput, ListOptions, RowPage, HeaderSearchOptions, IdPage, ReadOptions, RecordRead, ComparisonReceipt, CompareRequest, ComparisonPage, SlotPage, PrepareRequest, PrepareResult, WriteReceipt, Capabilities, Status, WhyveHost, PageOptions } from './host-types';
export type ApprovalMode = 'explicit' | 'auto' | 'adaptive';
export type Feature = 'decision' | 'assumption' | 'term' | 'intent' | 'document';
export interface WhyveOptions {
    vault?: string;
    project?: string;
    lockTimeoutMs?: number;
}
export interface InitializeOptions {
    features?: Feature[];
    approvalMode?: ApprovalMode;
    host?: 'codex' | 'claude-code';
}
/** Reads only the opening header block (at most 16 KiB); record bodies are never read. */
export declare function readHeaders(root: string, relative: string): Record<string, HeaderValue>;
export declare class Whyve implements WhyveHost {
    readonly vault: string;
    readonly project: string;
    private readonly storage;
    private readonly projectStorage;
    private readonly explicitVault;
    constructor(options: WhyveOptions);
    private locked;
    private view;
    private writableView;
    private binding;
    settings(): ObjectValue;
    capabilities(): Capabilities;
    status(): Promise<Status>;
    private indexDigest;
    adoptLegacy(confirmLegacyStopped: boolean): ObjectValue;
    recoverRuntime(): Promise<ObjectValue>;
    initialize(options?: InitializeOptions): Promise<ObjectValue>;
    /** Verifies records, links, slots and indexes. With fix, regenerates indexes and the registry from records. */
    private mergeAttributes;
    catalog(): Promise<IndexCatalog>;
    refresh(fix?: boolean): Promise<ObjectValue>;
    private selectKinds;
    private filterRows;
    private headerValues;
    /** What the record's own file says. A row that names another ID is replaced by the file's row. */
    private canonical;
    list(input?: ListOptions): Promise<RowPage>;
    searchHeaders(input: HeaderSearchOptions): Promise<IdPage>;
    read(id: string, input?: ReadOptions): Promise<RecordRead>;
    private readResult;
    private candidateView;
    checkSlot(input: RecordInput, o?: PageOptions & {
        existingId?: string;
        supersedeId?: string;
    }): Promise<SlotPage>;
    /** Mandatory and optional comparison sets (docs/record-model.md; design 3.4). Meaning is judged by the caller. */
    private comparisonSet;
    compare(request: CompareRequest): Promise<ComparisonPage>;
    validateReadReceipt(receipt: ComparisonReceipt): Promise<{
        valid: boolean;
        stale: string[];
    }>;
    /** Every record any clue points to, without bodies. Reading and judging them stays with the caller. */
    candidates(input: CandidatesRequest): Promise<CandidatePage>;
    private checkReceiptShape;
    private findCurrent;
    private destination;
    /** Renders the frozen mutation into file changes. Deterministic for the same vault state, now and IDs. */
    private plan;
    private checkIntegrity;
    private normalize;
    /** Fixes the topic keys a write stores, so a merge between prepare and apply cannot change the rendered bytes. */
    private freezeIndexKeys;
    /** Stores what each assigned key means once this request's node operations apply, so a key merged here is never written. */
    private resolveIndexKeys;
    private needsArchive;
    /** Returns null when writing may proceed, or the review the caller still owes. */
    private reviewGate;
    private checkAuthorization;
    private graphInput;
    private requireLocalIndex;
    private fullPlan;
    private checkGraphPreconditions;
    private preparedPath;
    private preparedBytes;
    private savePrepared;
    private loadPrepared;
    private cleanupPrepared;
    private preview;
    prepare(request: IndexPrepareRequest): Promise<IndexPreview>;
    prepare(request: {
        preparedHandle: `iprep_${string}`;
        authorization: Authorization;
    }): Promise<IndexPreview>;
    prepare(request: PrepareRequest): Promise<PrepareResult>;
    private checkBinding;
    private checkCompared;
    private approvePrepared;
    apply(handle: string): Promise<WriteReceipt>;
    applyIndex(handle: string): Promise<IndexWriteReceipt>;
    private applyPrepared;
}
export declare function createWhyve(options: WhyveOptions): Whyve;
