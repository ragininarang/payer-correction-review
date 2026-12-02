import { describe, expect, it } from 'vitest';
import { deterministicEvidenceBaseline } from '../src/evaluation/evidenceBaselines';
import { evidenceOracleCases } from '../src/evaluation/evidenceOracle';

function baseline(oracleId: (typeof evidenceOracleCases)[number]['oracleId']) {
  return deterministicEvidenceBaseline(evidenceOracleCases.find((item) => item.oracleId === oracleId)!);
}

describe('Evidence baselines', () => {
  it('retrieves required permitted sources and preserves access denial without a model', () => {
    expect(baseline('O1').selectedCriticalSourceIds).toEqual(['notice-v1', 'inventory-v1', 'payment-rule-v1', 'remittance-v1']);
    expect(baseline('O12').deniedCriticalSourceIds).toEqual(['payment-rule-restricted']);
    expect(baseline('O12').modelCalls).toBe(0);
  });

  it('resolves explicit supersession metadata but cannot interpret source-body conflicts', () => {
    expect(baseline('O6').supersedingSourceIds).toEqual(['notice-v2']);
    expect(baseline('O5').contentInterpretationAvailable).toBe(false);
    expect(baseline('O8').contentInterpretationAvailable).toBe(false);
  });
});
