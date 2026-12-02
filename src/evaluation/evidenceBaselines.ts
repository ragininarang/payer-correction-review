import type { EvidenceOracleCase } from './evidenceOracle';

export interface DeterministicEvidenceBaseline {
  oracleId: EvidenceOracleCase['oracleId'];
  selectedCriticalSourceIds: string[];
  deniedCriticalSourceIds: string[];
  supersedingSourceIds: string[];
  contentInterpretationAvailable: false;
  modelCalls: 0;
}

/**
 * Measures what source metadata and permission rules establish without an LLM.
 * It deliberately does not claim to interpret unstructured source text.
 */
export function deterministicEvidenceBaseline(oracle: EvidenceOracleCase): DeterministicEvidenceBaseline {
  return {
    oracleId: oracle.oracleId,
    selectedCriticalSourceIds: oracle.catalog
      .filter((source) => source.permitted && source.closureCritical)
      .map((source) => source.sourceId),
    deniedCriticalSourceIds: oracle.catalog
      .filter((source) => !source.permitted && source.closureCritical)
      .map((source) => source.sourceId),
    supersedingSourceIds: oracle.catalog
      .filter((source) => source.permitted && source.supersedesSourceId !== null)
      .map((source) => source.sourceId),
    contentInterpretationAvailable: false,
    modelCalls: 0,
  };
}
