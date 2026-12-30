import { Loaded, SlotView, VaultView } from './vault';
import type { CandidateCoverage, CandidateItem, CandidatesRequest, CompareReason, Kind, Row } from './host-types';
export interface CandidateContext {
    action: 'capture' | 'supersede' | 'update';
    /** Kinds enabled by the project, or null when it has no configuration. */
    enabled: Kind[] | null;
    /** The draft's slot, when a draft was given. */
    probe: SlotView | null;
    /** The records a later save must compare. `slots` is false when the draft's own area cannot be read. */
    mandatory: (slots: boolean) => {
        mandatory: Map<string, CompareReason[]>;
        loaded: Map<string, Loaded>;
        mismatched: Kind[];
    };
    /** What a record's own file says, for a row whose indexes disagree. */
    canonical: (row: Row) => {
        row: Row;
        keys: string[] | undefined;
    };
}
export interface CandidateSet {
    items: CandidateItem[];
    coverage: Pick<CandidateCoverage, 'total' | 'mandatoryTotal' | 'byReason' | 'otherKinds' | 'unindexedOutside' | 'unqueried' | 'unresolvedIndexKeys' | 'unresolvedIds'>;
    partial: boolean;
}
export declare function collectCandidates(view: VaultView, o: CandidatesRequest, context: CandidateContext): CandidateSet;
