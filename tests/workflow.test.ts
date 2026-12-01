import { describe, expect, it } from 'vitest';
import { buildProof } from '../src/domain/proof';
import { can, canReadSourceVisibility, invalidatedStates, requireExactApproval, requireExpectedRevision } from '../src/domain/workflow';
import { baseInput, withFinalReplacement } from '../src/fixtures/demo';

describe('workflow safety policy', () => {
  it('keeps financial approval exclusive to supervisors', () => {
    expect(can('viewer', 'approve')).toBe(false);
    expect(can('analyst', 'approve')).toBe(false);
    expect(can('operator', 'approve')).toBe(false);
    expect(can('supervisor', 'approve')).toBe(true);
  });

  it('restricts reset and role management', () => {
    expect(can('analyst', 'reset')).toBe(false);
    expect(can('supervisor', 'reset')).toBe(true);
    expect(can('operator', 'reset')).toBe(true);
    expect(can('supervisor', 'manage-roles')).toBe(false);
    expect(can('operator', 'manage-roles')).toBe(true);
    expect(can('viewer', 'test-recovery')).toBe(false);
    expect(can('analyst', 'test-recovery')).toBe(false);
    expect(can('supervisor', 'test-recovery')).toBe(true);
    expect(can('operator', 'test-recovery')).toBe(true);
    expect(can('viewer', 'run-platform-spike')).toBe(false);
    expect(can('analyst', 'run-platform-spike')).toBe(false);
    expect(can('supervisor', 'run-platform-spike')).toBe(true);
    expect(can('operator', 'run-platform-spike')).toBe(true);
    expect(can('supervisor', 'manage-configuration')).toBe(false);
    expect(can('operator', 'manage-configuration')).toBe(true);
    expect(can('viewer', 'register-source')).toBe(false);
    expect(can('analyst', 'register-source')).toBe(true);
  });

  it('allows payer follow-up only for workflow participants', () => {
    expect(can('viewer', 'record-follow-up')).toBe(false);
    expect(can('operator', 'record-follow-up')).toBe(false);
    expect(can('analyst', 'record-follow-up')).toBe(true);
    expect(can('supervisor', 'record-follow-up')).toBe(true);
  });

  it('separates agent execution from source visibility', () => {
    expect(can('viewer', 'run-evidence-agent')).toBe(false);
    expect(can('analyst', 'run-evidence-agent')).toBe(false);
    expect(can('supervisor', 'run-evidence-agent')).toBe(true);
    expect(can('operator', 'run-evidence-agent')).toBe(true);
    expect(canReadSourceVisibility('supervisor', 'case-team')).toBe(true);
    expect(canReadSourceVisibility('supervisor', 'billing-supervisors')).toBe(true);
    expect(canReadSourceVisibility('supervisor', 'operators')).toBe(false);
    expect(canReadSourceVisibility('operator', 'operators')).toBe(true);
  });

  it('rejects a stale displayed revision', () => {
    expect(() => requireExpectedRevision(2, 1)).toThrow(/changed after it was displayed/i);
    expect(() => requireExpectedRevision(2, 2)).not.toThrow();
  });

  it('binds approval to both the exact revision and proof hash', () => {
    const proof = buildProof(withFinalReplacement(), [], true);
    expect(() => requireExactApproval(proof, proof.revision, proof.inputHash)).not.toThrow();
    expect(() => requireExactApproval(proof, proof.revision + 1, proof.inputHash)).toThrow(/changed/i);
    expect(() => requireExactApproval(proof, proof.revision, `${proof.inputHash}-changed`)).toThrow(/fingerprint/i);
  });

  it('rejects approval for an incomplete proof', () => {
    const proof = buildProof(baseInput, [], true);
    expect(() => requireExactApproval(proof, proof.revision, proof.inputHash)).toThrow(/not eligible/i);
  });

  it('separates approval invalidation from Jira projection work', () => {
    expect(invalidatedStates(true)).toEqual({ approvalStatus: 'invalidated', projectionStatus: 'pending' });
    expect(invalidatedStates(false)).toEqual({ approvalStatus: 'unapproved', projectionStatus: 'not-requested' });
  });
});
