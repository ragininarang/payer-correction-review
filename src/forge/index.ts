import { randomUUID } from 'node:crypto';
import api, { route } from '@forge/api';
import { Queue, type AsyncEvent } from '@forge/events';
import Resolver from '@forge/resolver';
import { migrationRunner, sql } from '@forge/sql';
import type { UpdateQueryResponse } from '@forge/sql';
import {
  PLATFORM_SPIKE_MODEL,
  PLATFORM_SPIKE_PROMPT_VERSION,
  PlatformSpikeFindingSchema,
  classifyPlatformSpikeFailure,
  executePlatformSpike,
  nextPlatformSpikeFailureStatus,
  type PlatformSpikeGraphResult,
} from '../agents/platformSpike';
import {
  EVIDENCE_AGENT_MAX_MODEL_CALLS,
  EVIDENCE_AGENT_MAX_TOOL_CALLS,
  EVIDENCE_AGENT_MODEL,
  EVIDENCE_AGENT_PROMPT_VERSION,
  EvidencePackSchema,
  openAiEvidenceRuntime,
  runEvidenceAgent,
  type EvidencePack,
  type EvidenceSourceDescriptor,
} from '../agents/evidence';
import { buildProof } from '../domain/proof';
import { approvedProjection, invalidatedProjection, isMatchingProjection, nextProjectionStatus } from '../domain/projection';
import type { CorrectionProof, ProofInput } from '../domain/types';
import {
  activeSourceManifests,
  customFieldText,
  evaluateIntakeTransition,
  intakeStatusChange,
  shouldProcessJiraUpdatedEvent,
  validateSourceManifest,
  type IntakeDecision,
  type SourceManifest,
} from '../domain/intake';
import {
  classifyEvidence,
  contentHash,
  planEvidenceRecovery,
  validateFollowUp,
  type EvidenceStep,
  type FollowUpOutcome,
} from '../domain/ledger';
import {
  can,
  canReadSourceVisibility,
  invalidatedStates,
  requireCommand,
  requireExactApproval,
  requireExpectedRevision,
  type AppRole,
  type ApprovalStatus,
  type ProjectionStatus,
  type WorkflowCommand,
} from '../domain/workflow';
import { baseInput, conflictingScopeInput, scopeCounterexample, withFinalReplacement, withLateReversal } from '../fixtures/demo';
import {
  EVIDENCE_ORACLE_VERSION,
  evidenceEnablementGate,
  evidenceOracleCases,
  scoreEvidencePack,
  type EvidenceOracleScore,
} from '../evaluation/evidenceOracle';

type Step = EvidenceStep;
type ResolverContext = Record<string, unknown>;

interface CaseRow {
  issue_id: string;
  revision: number;
  step: Step;
  proof_status: CorrectionProof['status'];
  approval_status: ApprovalStatus;
  approved_revision: number | null;
  approved_hash: string | null;
  projection_status: ProjectionStatus;
  proof_hash: string;
  proof_json: string;
}

interface RoleRow { app_role: AppRole }
interface EvidenceRow {
  event_key: string;
  event_id: string;
  content_hash: string;
  status: 'pending' | 'applied' | 'quarantined';
  prior_revision: number;
  resulting_revision: number | null;
  desired_step: Step;
}
interface PendingEvidenceRow extends EvidenceRow { issue_id: string; registered_by: string }
interface FollowUpRow {
  followup_id: string;
  revision: number;
  outcome: FollowUpOutcome;
  next_review_date: string;
  note: string;
  line_ids_json: string;
  actor_id: string;
  occurred_at: string;
}
interface AuditRow {
  audit_event_id: string;
  revision: number;
  event_type: string;
  actor_id: string;
  details_json: string;
  occurred_at: string;
}
interface JiraEffectRow {
  effect_id: string;
  issue_id: string;
  revision: number;
  effect_type: string;
  status: 'pending' | 'synced' | 'failed' | 'conflicted';
  attempt: number;
  details_json: string;
}
interface StageRunRow {
  stage_run_id: string;
  issue_id: string;
  revision: number;
  stage: string;
  status: 'queued' | 'running' | 'model-complete' | 'completed' | 'failed' | 'superseded';
  attempt: number;
  terminal_reason: string | null;
  telemetry_json: string;
  result_json: string | null;
  updated_at: string;
}

interface StageTelemetryRow { telemetry_json: string }

interface ProjectConfigRow {
  project_id: string;
  project_key: string;
  enabled: number;
  notice_field_id: string;
  configured_by: string;
  configured_at: string;
}

interface SourceManifestRow {
  manifest_key: string;
  issue_id: string;
  source_id: string;
  source_kind: SourceManifest['sourceKind'];
  source_version: string;
  content_hash: string;
  manifest_json: string;
  registered_by: string;
  registered_at: string;
}

interface SourceDocumentRow {
  document_key: string;
  issue_id: string;
  source_id: string;
  source_version: string;
  content_hash: string;
  content_json: string;
  registered_at: string;
}

interface IntakeEventRow {
  intake_event_id: string;
  issue_id: string;
  outcome: 'awaiting-inputs' | 'eligible';
  missing_json: string;
  occurred_at: string;
}

interface JiraIssueUpdatedEvent extends Record<string, unknown> {
  eventType?: unknown;
  selfGenerated?: unknown;
  timestamp?: unknown;
  atlassianId?: unknown;
  customFields?: unknown;
  issue?: unknown;
  changelog?: unknown;
}

interface PlatformSpikeView {
  runId: string;
  revision: number;
  status: StageRunRow['status'];
  attempt: number;
  terminalReason: string | null;
  model: string | null;
  promptVersion: string;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMicrousd: number | null;
  durationMs: number | null;
  toolCalls: number | null;
  graphSteps: number | null;
  finding: PlatformSpikeGraphResult['finding'] | null;
  updatedAt: string;
}

interface EvidenceAgentView {
  runId: string;
  revision: number;
  status: StageRunRow['status'];
  attempt: number;
  terminalReason: string | null;
  model: string | null;
  promptVersion: string;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMicrousd: number | null;
  durationMs: number | null;
  toolCalls: number | null;
  pack: EvidencePack | null;
  updatedAt: string;
}

interface EvidenceEvaluationCaseView {
  oracleId: string;
  title: string;
  runId: string | null;
  status: StageRunRow['status'] | 'not-started';
  terminalReason: string | null;
  score: EvidenceOracleScore | null;
  durationMs: number | null;
  estimatedCostMicrousd: number | null;
  diagnostics: {
    summary: string;
    citations: Array<{ sourceId: string; sourceVersion: string; claim: string }>;
    contradictions: Array<{ topic: string; consequence: string }>;
  } | null;
}

interface EvidenceEvaluationView {
  oracleVersion: string;
  model: string;
  revision: number;
  isCurrentRevision: boolean;
  cases: EvidenceEvaluationCaseView[];
  completedCount: number;
  passedCount: number;
  gatePassed: boolean;
  totalEstimatedCostMicrousd: number;
}

interface PlatformSpikeEventBody extends Record<string, unknown> {
  stageRunId: string;
  issueId: string;
  revision: number;
  phase: 'execute' | 'resume';
}

interface EvidenceAgentEventBody extends Record<string, unknown> {
  stageRunId: string;
  issueId: string;
  revision: number;
}

interface EvidenceEvaluationEventBody extends Record<string, unknown> {
  stageRunId: string;
  issueId: string;
  revision: number;
  oracleId: string;
}

const platformSpikeQueue = new Queue<PlatformSpikeEventBody>({ key: 'platform-spike-queue' });
const evidenceAgentQueue = new Queue<EvidenceAgentEventBody>({ key: 'evidence-agent-queue' });
const evidenceEvaluationQueue = new Queue<EvidenceEvaluationEventBody>({ key: 'evidence-evaluation-queue' });

interface CaseView {
  step: Step;
  proof: CorrectionProof;
  approval: { status: ApprovalStatus; revision: number | null; proofHash: string | null };
  projectionStatus: ProjectionStatus;
  actorRole: AppRole;
  mode: 'forge';
}

interface FollowUpView {
  followUpId: string;
  revision: number;
  outcome: FollowUpOutcome;
  nextReviewDate: string;
  note: string;
  lineIds: string[];
  actorId: string;
  occurredAt: string;
}

interface HistoryView {
  eventId: string;
  revision: number;
  eventType: string;
  actorId: string;
  details: Record<string, unknown>;
  occurredAt: string;
}

const createLegacyCases = `CREATE TABLE IF NOT EXISTS correction_cases (
  issue_id VARCHAR(128) PRIMARY KEY,
  revision INT NOT NULL,
  step VARCHAR(20) NOT NULL,
  approved_revision INT NULL,
  proof_json MEDIUMTEXT NOT NULL
)`;
const createCaseControl = `CREATE TABLE IF NOT EXISTS correction_case_control (
  issue_id VARCHAR(128) PRIMARY KEY,
  revision INT NOT NULL,
  step VARCHAR(20) NOT NULL,
  proof_status VARCHAR(20) NOT NULL,
  approval_status VARCHAR(20) NOT NULL,
  approved_revision INT NULL,
  approved_hash VARCHAR(128) NULL,
  projection_status VARCHAR(20) NOT NULL,
  proof_hash VARCHAR(128) NOT NULL,
  proof_json MEDIUMTEXT NOT NULL
)`;
const createRoles = `CREATE TABLE IF NOT EXISTS correction_actor_roles (
  account_id VARCHAR(128) PRIMARY KEY,
  app_role VARCHAR(20) NOT NULL,
  granted_by VARCHAR(128) NOT NULL,
  granted_at VARCHAR(40) NOT NULL
)`;
const createApprovalHistory = `CREATE TABLE IF NOT EXISTS correction_approval_history (
  approval_event_id VARCHAR(64) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL,
  proof_hash VARCHAR(128) NOT NULL,
  action VARCHAR(20) NOT NULL,
  actor_id VARCHAR(128) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  occurred_at VARCHAR(40) NOT NULL
)`;
const createAuditEvents = `CREATE TABLE IF NOT EXISTS correction_audit_events (
  audit_event_id VARCHAR(64) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL,
  event_type VARCHAR(40) NOT NULL,
  actor_id VARCHAR(128) NOT NULL,
  details_json MEDIUMTEXT NOT NULL,
  occurred_at VARCHAR(40) NOT NULL
)`;
const createSourceEvents = `CREATE TABLE IF NOT EXISTS correction_source_events (
  event_key VARCHAR(128) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  event_id VARCHAR(128) NOT NULL,
  content_hash VARCHAR(64) NOT NULL,
  source_type VARCHAR(40) NOT NULL,
  source_name VARCHAR(255) NOT NULL,
  desired_step VARCHAR(20) NOT NULL,
  status VARCHAR(20) NOT NULL,
  prior_revision INT NOT NULL,
  resulting_revision INT NULL,
  registered_by VARCHAR(128) NOT NULL,
  payload_json MEDIUMTEXT NOT NULL,
  registered_at VARCHAR(40) NOT NULL,
  UNIQUE KEY correction_source_event_identity (issue_id, event_id)
)`;
const createProofRevisions = `CREATE TABLE IF NOT EXISTS correction_proof_revisions (
  proof_revision_id VARCHAR(180) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL,
  proof_hash VARCHAR(128) NOT NULL,
  proof_status VARCHAR(20) NOT NULL,
  proof_json MEDIUMTEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY correction_proof_identity (issue_id, revision)
)`;
const createLineResults = `CREATE TABLE IF NOT EXISTS correction_line_results (
  result_id VARCHAR(220) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL,
  line_id VARCHAR(128) NOT NULL,
  claim_id VARCHAR(128) NOT NULL,
  service_line_number INT NOT NULL,
  status VARCHAR(30) NOT NULL,
  expected_net_cents BIGINT NOT NULL,
  observed_net_cents BIGINT NULL,
  result_json MEDIUMTEXT NOT NULL
)`;
const createPayerFollowups = `CREATE TABLE IF NOT EXISTS correction_payer_followups (
  followup_id VARCHAR(64) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL,
  outcome VARCHAR(50) NOT NULL,
  next_review_date VARCHAR(10) NOT NULL,
  note MEDIUMTEXT NOT NULL,
  line_ids_json MEDIUMTEXT NOT NULL,
  actor_id VARCHAR(128) NOT NULL,
  occurred_at VARCHAR(40) NOT NULL
)`;
const createStageRuns = `CREATE TABLE IF NOT EXISTS correction_stage_runs (
  stage_run_id VARCHAR(220) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL,
  stage VARCHAR(40) NOT NULL,
  status VARCHAR(30) NOT NULL,
  attempt INT NOT NULL,
  terminal_reason VARCHAR(50) NULL,
  telemetry_json MEDIUMTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL
)`;
const createJiraEffects = `CREATE TABLE IF NOT EXISTS correction_jira_effects (
  effect_id VARCHAR(220) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL,
  effect_type VARCHAR(40) NOT NULL,
  status VARCHAR(30) NOT NULL,
  attempt INT NOT NULL,
  details_json MEDIUMTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL
)`;
const createProjectConfig = `CREATE TABLE IF NOT EXISTS correction_project_config (
  project_id VARCHAR(128) PRIMARY KEY,
  project_key VARCHAR(64) NOT NULL,
  enabled TINYINT NOT NULL,
  notice_field_id VARCHAR(64) NOT NULL,
  configured_by VARCHAR(128) NOT NULL,
  configured_at VARCHAR(40) NOT NULL
)`;
const createSourceManifests = `CREATE TABLE IF NOT EXISTS correction_source_manifests (
  manifest_key VARCHAR(220) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  source_id VARCHAR(128) NOT NULL,
  source_kind VARCHAR(40) NOT NULL,
  source_version VARCHAR(64) NOT NULL,
  content_hash VARCHAR(64) NOT NULL,
  manifest_json MEDIUMTEXT NOT NULL,
  registered_by VARCHAR(128) NOT NULL,
  registered_at VARCHAR(40) NOT NULL,
  UNIQUE KEY correction_manifest_identity (issue_id, source_id)
)`;
const createSourceDocuments = `CREATE TABLE IF NOT EXISTS correction_source_documents (
  document_key VARCHAR(220) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  source_id VARCHAR(128) NOT NULL,
  source_version VARCHAR(64) NOT NULL,
  content_hash VARCHAR(64) NOT NULL,
  content_json MEDIUMTEXT NOT NULL,
  registered_at VARCHAR(40) NOT NULL,
  UNIQUE KEY correction_document_identity (issue_id, source_id)
)`;
const createIntakeEvents = `CREATE TABLE IF NOT EXISTS correction_intake_events (
  intake_event_id VARCHAR(128) PRIMARY KEY,
  issue_id VARCHAR(128) NOT NULL,
  project_id VARCHAR(128) NOT NULL,
  from_status VARCHAR(128) NULL,
  to_status VARCHAR(128) NULL,
  notice_reference VARCHAR(128) NULL,
  outcome VARCHAR(30) NOT NULL,
  missing_json MEDIUMTEXT NOT NULL,
  manifest_ids_json MEDIUMTEXT NOT NULL,
  actor_id VARCHAR(128) NOT NULL,
  occurred_at VARCHAR(40) NOT NULL,
  UNIQUE KEY correction_intake_issue_event (issue_id, intake_event_id)
)`;

migrationRunner.enqueue('v001_correction_cases', createLegacyCases);
migrationRunner.enqueue('v002_case_control', createCaseControl);
migrationRunner.enqueue('v003_actor_roles', createRoles);
migrationRunner.enqueue('v004_approval_history', createApprovalHistory);
migrationRunner.enqueue('v005_audit_events', createAuditEvents);
migrationRunner.enqueue('v006_source_events', createSourceEvents);
migrationRunner.enqueue('v007_proof_revisions', createProofRevisions);
migrationRunner.enqueue('v008_line_results', createLineResults);
migrationRunner.enqueue('v009_payer_followups', createPayerFollowups);
migrationRunner.enqueue('v010_stage_runs', createStageRuns);
migrationRunner.enqueue('v011_jira_effects', createJiraEffects);
migrationRunner.enqueue('v012_stage_run_results', 'ALTER TABLE correction_stage_runs ADD COLUMN result_json MEDIUMTEXT NULL');
migrationRunner.enqueue('v013_project_config', createProjectConfig);
migrationRunner.enqueue('v014_source_manifests', createSourceManifests);
migrationRunner.enqueue('v015_intake_events', createIntakeEvents);
migrationRunner.enqueue('v016_source_documents', createSourceDocuments);

export async function runMigration(): Promise<void> {
  await migrationRunner.run();
}

export async function runRecovery(): Promise<void> {
  await runMigration();
  const pending = await sql.prepare<PendingEvidenceRow>(`SELECT event_key, issue_id, event_id, content_hash,
    status, prior_revision, resulting_revision, desired_step, registered_by FROM correction_source_events
    WHERE status = ? ORDER BY registered_at ASC LIMIT 50`).bindParams('pending').execute();
  for (const event of pending.rows) {
    let row = await readCase(event.issue_id);
    if (!row) {
      await sql.prepare('UPDATE correction_source_events SET status = ? WHERE event_key = ? AND status = ?')
        .bindParams('quarantined', event.event_key, 'pending').execute();
      continue;
    }
    const plan = planEvidenceRecovery(row.revision, row.step, event.prior_revision, event.desired_step);
    if (plan.action === 'quarantine-stale') {
      await sql.prepare('UPDATE correction_source_events SET status = ? WHERE event_key = ? AND status = ?')
        .bindParams('quarantined', event.event_key, 'pending').execute();
      await appendAudit(event.issue_id, row.revision, 'stale-evidence-quarantined', 'system-recovery', {
        sourceEventId: event.event_id,
        eventPriorRevision: event.prior_revision,
        currentRevision: row.revision,
      }, `stale-evidence:${event.event_key}`);
      continue;
    }
    if (plan.action === 'advance-case') {
      const nextRevision = plan.resultingRevision!;
      const proof = proofFor(event.desired_step, event.issue_id, nextRevision);
      const wasApproved = row.approval_status === 'approved';
      const next = invalidatedStates(wasApproved);
      const result = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_case_control SET revision = ?, step = ?,
        proof_status = ?, approval_status = ?, projection_status = ?, proof_hash = ?, proof_json = ?
        WHERE issue_id = ? AND revision = ?`).bindParams(
        nextRevision, event.desired_step, proof.status, next.approvalStatus, next.projectionStatus,
        proof.inputHash, JSON.stringify(proof), event.issue_id, row.revision,
      ).execute();
      if (result.rows.affectedRows !== 1) continue;
      if (wasApproved && row.approved_revision !== null) {
        await queueReopenEffect(event.issue_id, nextRevision, proof.inputHash, row.approved_revision);
      }
      row = await readCase(event.issue_id);
      if (!row) continue;
    }
    if (row.approval_status === 'invalidated' && row.approved_revision !== null && row.approved_hash) {
      await appendApprovalHistory(
        event.issue_id,
        row.approved_revision,
        row.approved_hash,
        'invalidated',
        event.registered_by,
        `${event.desired_step} evidence created revision ${row.revision}`,
      );
    }
    await appendAudit(event.issue_id, row.revision, 'evidence-revision-created', event.registered_by, {
      step: event.desired_step,
      priorRevision: event.prior_revision,
      sourceEventId: event.event_id,
      recovered: true,
    }, `evidence:${event.event_key}`);
    const proof = JSON.parse(row.proof_json) as CorrectionProof;
    await persistProofRevision(event.issue_id, proof);
    await sql.prepare('UPDATE correction_source_events SET status = ?, resulting_revision = ? WHERE event_key = ? AND status = ?')
      .bindParams('applied', row.revision, event.event_key, 'pending').execute();
  }
  await recoverPlatformSpikeDispatch();
  await recoverEvidenceAgentDispatch();
  await recoverEvidenceEvaluationDispatch();
  await recoverMissingJiraEffects();
  await recoverJiraEffects();
}

async function readJiraProjection(issueId: string): Promise<unknown | null> {
  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}/properties/payer-correction-proof`);
  if (response.status === 404) return null;
  if (!response.ok) throw Object.assign(new Error(`Jira projection read failed with ${response.status}.`), { status: response.status });
  const body = await response.json() as { value?: unknown };
  return body.value ?? null;
}

async function recoverMissingJiraEffects(): Promise<void> {
  const result = await sql.prepare<CaseRow>(`SELECT issue_id, revision, step, proof_status, approval_status,
    approved_revision, approved_hash, projection_status, proof_hash, proof_json
    FROM correction_case_control WHERE projection_status = ? AND approval_status IN (?, ?) LIMIT 50`)
    .bindParams('pending', 'approved', 'invalidated').execute();
  for (const row of result.rows) {
    if (row.approval_status === 'approved' && row.approved_revision === row.revision && row.approved_hash) {
      await sql.prepare(`INSERT IGNORE INTO correction_jira_effects
        (effect_id, issue_id, revision, effect_type, status, attempt, details_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
        `${row.issue_id}:${row.revision}:approved`, row.issue_id, row.revision, 'project-approved-closure',
        'pending', 0, JSON.stringify({ proofHash: row.approved_hash }), new Date().toISOString(),
      ).execute();
    } else if (row.approval_status === 'invalidated' && row.approved_revision !== null) {
      await queueReopenEffect(row.issue_id, row.revision, row.proof_hash, row.approved_revision);
    }
  }
}

async function recoverJiraEffects(): Promise<void> {
  const pending = await sql.prepare<JiraEffectRow>(`SELECT effect_id, issue_id, revision, effect_type,
    status, attempt, details_json FROM correction_jira_effects
    WHERE status = ? ORDER BY updated_at ASC LIMIT 25`).bindParams('pending').execute();
  for (const effect of pending.rows) {
    const row = await readCase(effect.issue_id);
    const details = parseObject(effect.details_json);
    const proofHash = typeof details.proofHash === 'string' ? details.proofHash : '';
    const isApproval = effect.effect_type === 'project-approved-closure'
      && row?.approval_status === 'approved'
      && row.approved_revision === effect.revision
      && row.approved_hash === proofHash;
    const isReopen = effect.effect_type === 'project-reopened'
      && row?.approval_status === 'invalidated'
      && row.proof_hash === proofHash;
    if (!row || row.revision !== effect.revision || (!isApproval && !isReopen)) {
      await sql.prepare('UPDATE correction_jira_effects SET status = ?, updated_at = ? WHERE effect_id = ? AND status = ?')
        .bindParams('conflicted', new Date().toISOString(), effect.effect_id, 'pending').execute();
      continue;
    }
    const expected = isApproval
      ? approvedProjection(effect.revision, proofHash)
      : invalidatedProjection(effect.revision, proofHash);
    try {
      let current = await readJiraProjection(effect.issue_id);
      if (!isMatchingProjection(current, expected)) {
        const response = await api.asApp().requestJira(
          route`/rest/api/3/issue/${effect.issue_id}/properties/payer-correction-proof`,
          { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(expected) },
        );
        if (!response.ok) throw Object.assign(new Error(`Jira projection write failed with ${response.status}.`), { status: response.status });
        current = await readJiraProjection(effect.issue_id);
      }
      if (!isMatchingProjection(current, expected)) throw Object.assign(new Error('Jira projection read-back did not match.'), { status: 409 });
      if (isApproval) {
        await sql.prepare(`UPDATE correction_case_control SET projection_status = ?
          WHERE issue_id = ? AND revision = ? AND approval_status = ? AND approved_hash = ?`).bindParams(
          'synced', effect.issue_id, effect.revision, 'approved', proofHash,
        ).execute();
      } else {
        await sql.prepare(`UPDATE correction_case_control SET projection_status = ?
          WHERE issue_id = ? AND revision = ? AND approval_status = ? AND proof_hash = ?`).bindParams(
          'synced', effect.issue_id, effect.revision, 'invalidated', proofHash,
        ).execute();
      }
      await appendAudit(effect.issue_id, effect.revision, 'jira-update-synced', 'system-recovery', {
        effectId: effect.effect_id,
        proofHash,
      }, `jira-effect:${effect.effect_id}:synced`);
      await sql.prepare('UPDATE correction_jira_effects SET status = ?, attempt = ?, details_json = ?, updated_at = ? WHERE effect_id = ? AND status = ?')
        .bindParams('synced', effect.attempt + 1, JSON.stringify({ ...details, receipt: expected }), new Date().toISOString(), effect.effect_id, 'pending').execute();
    } catch (error: unknown) {
      const statusCode = typeof error === 'object' && error !== null && 'status' in error ? Number((error as { status: unknown }).status) : 0;
      const failure = statusCode === 429 || statusCode >= 500 || statusCode === 0 ? 'transient' : 'permanent';
      const attempt = effect.attempt + 1;
      const status = nextProjectionStatus(attempt, failure);
      await sql.prepare('UPDATE correction_jira_effects SET status = ?, attempt = ?, details_json = ?, updated_at = ? WHERE effect_id = ? AND status = ?')
        .bindParams(status, attempt, JSON.stringify({ ...details, lastError: error instanceof Error ? error.message : 'Unknown Jira projection error' }), new Date().toISOString(), effect.effect_id, 'pending').execute();
      if (status === 'failed') {
        await sql.prepare(`UPDATE correction_case_control SET projection_status = ?
          WHERE issue_id = ? AND revision = ? AND approval_status = ?`).bindParams(
          'failed', effect.issue_id, effect.revision, isApproval ? 'approved' : 'invalidated',
        ).execute();
      }
    }
  }
}

function issueIdFromContext(context: ResolverContext): string {
  const extension = context.extension as { issue?: { id?: unknown } } | undefined;
  const issueId = extension?.issue?.id;
  if (typeof issueId !== 'string' || !/^\d{1,18}$/.test(issueId)) throw new Error('Open this panel on a Jira issue.');
  return issueId;
}

function accountIdFromContext(context: ResolverContext): string {
  const accountId = context.accountId;
  if (typeof accountId !== 'string' || accountId.length < 1 || accountId.length > 128) throw new Error('Your Atlassian identity is unavailable.');
  return accountId;
}

async function authorizeIssue(issueId: string): Promise<void> {
  const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueId}?fields=key`);
  if (!response.ok) throw new Error('This Jira issue is unavailable to your account.');
}

async function readIssueProject(issueId: string): Promise<{ id: string; key: string }> {
  const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueId}?fields=project`);
  if (!response.ok) throw new Error('The Jira project is unavailable to your account.');
  const body = await response.json() as { fields?: { project?: { id?: unknown; key?: unknown } } };
  const id = body.fields?.project?.id;
  const key = body.fields?.project?.key;
  if (typeof id !== 'string' || !/^\d{1,18}$/.test(id) || typeof key !== 'string') {
    throw new Error('The Jira project identity is unavailable.');
  }
  return { id, key };
}

async function userCanAdministerProject(projectId: string): Promise<boolean> {
  const response = await api.asUser().requestJira(route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=ADMINISTER_PROJECTS`);
  if (!response.ok) return false;
  const body = await response.json() as { permissions?: { ADMINISTER_PROJECTS?: { havePermission?: unknown } } };
  return body.permissions?.ADMINISTER_PROJECTS?.havePermission === true;
}

async function discoverNoticeReferenceField(issueId: string): Promise<string | null> {
  const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueId}/editmeta`);
  if (!response.ok) return null;
  const body = await response.json() as { fields?: Record<string, { name?: unknown }> };
  for (const [fieldId, field] of Object.entries(body.fields ?? {})) {
    if (/^customfield_\d+$/.test(fieldId)
      && typeof field.name === 'string'
      && field.name.trim().toLowerCase() === 'payer notice reference') return fieldId;
  }
  return null;
}

function isAppRole(value: unknown): value is AppRole {
  return value === 'viewer' || value === 'analyst' || value === 'supervisor' || value === 'operator';
}

async function bootstrapDevelopmentRole(accountId: string): Promise<void> {
  const role = accountId === process.env.PCR_SUPERVISOR_ACCOUNT_ID ? 'supervisor'
    : accountId === process.env.PCR_OPERATOR_ACCOUNT_ID ? 'operator' : null;
  if (!role) return;
  await sql.prepare('INSERT IGNORE INTO correction_actor_roles (account_id, app_role, granted_by, granted_at) VALUES (?, ?, ?, ?)')
    .bindParams(accountId, role, 'development-bootstrap', new Date().toISOString()).execute();
}

async function readRole(accountId: string): Promise<AppRole> {
  await bootstrapDevelopmentRole(accountId);
  const result = await sql.prepare<RoleRow>('SELECT app_role FROM correction_actor_roles WHERE account_id = ?').bindParams(accountId).execute();
  const role = result.rows[0]?.app_role;
  return isAppRole(role) ? role : 'viewer';
}

async function authorize(context: ResolverContext, command: WorkflowCommand): Promise<{ issueId: string; accountId: string; role: AppRole }> {
  await runMigration();
  const issueId = issueIdFromContext(context);
  const accountId = accountIdFromContext(context);
  await authorizeIssue(issueId);
  const role = await readRole(accountId);
  requireCommand(role, command);
  return { issueId, accountId, role };
}

async function authorizeProjectConfiguration(context: ResolverContext): Promise<{
  issueId: string;
  accountId: string;
  role: AppRole;
  project: { id: string; key: string };
}> {
  await runMigration();
  const issueId = issueIdFromContext(context);
  const accountId = accountIdFromContext(context);
  await authorizeIssue(issueId);
  const role = await readRole(accountId);
  const project = await readIssueProject(issueId);
  if (role === 'operator') requireCommand(role, 'manage-configuration');
  else if (role !== 'supervisor' || !await userCanAdministerProject(project.id)) {
    throw new Error('Only an app operator or a billing supervisor who administers this Jira project can configure automated intake.');
  }
  return { issueId, accountId, role, project };
}

function inputFor(step: Step, issueId: string, revision: number): ProofInput {
  const source = step === 'missing' ? baseInput : step === 'corrected' ? withFinalReplacement()
    : step === 'reversed' ? withLateReversal(withFinalReplacement()) : conflictingScopeInput;
  return { ...source, caseId: `JIRA-${issueId}`, revision };
}

function proofFor(step: Step, issueId: string, revision: number): CorrectionProof {
  return buildProof(inputFor(step, issueId, revision), step === 'challenged' ? [scopeCounterexample] : [], true);
}

async function readCase(issueId: string): Promise<CaseRow | null> {
  const result = await sql.prepare<CaseRow>(`SELECT issue_id, revision, step, proof_status, approval_status,
    approved_revision, approved_hash, projection_status, proof_hash, proof_json
    FROM correction_case_control WHERE issue_id = ?`).bindParams(issueId).execute();
  return result.rows[0] ?? null;
}

function parseObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseManifest(value: string): SourceManifest | null {
  try { return validateSourceManifest(JSON.parse(value) as unknown); } catch { return null; }
}

async function readSourceManifests(issueId: string): Promise<SourceManifest[]> {
  const result = await sql.prepare<SourceManifestRow>(`SELECT manifest_key, issue_id, source_id, source_kind,
    source_version, content_hash, manifest_json, registered_by, registered_at
    FROM correction_source_manifests WHERE issue_id = ? ORDER BY registered_at ASC`).bindParams(issueId).execute();
  return result.rows.map((row) => parseManifest(row.manifest_json)).filter((item): item is SourceManifest => item !== null);
}

async function registerSourceManifest(issueId: string, manifest: SourceManifest, actorId: string): Promise<void> {
  const manifestKey = `${issueId}:${manifest.sourceId}`;
  const existing = await sql.prepare<SourceManifestRow>(`SELECT manifest_key, issue_id, source_id, source_kind,
    source_version, content_hash, manifest_json, registered_by, registered_at
    FROM correction_source_manifests WHERE issue_id = ? AND source_id = ?`).bindParams(issueId, manifest.sourceId).execute();
  const current = existing.rows[0];
  if (current && current.content_hash !== manifest.contentHash) {
    throw new Error('This source ID is already registered with different content. Register a new version instead.');
  }
  if (current) return;
  await sql.prepare(`INSERT INTO correction_source_manifests
    (manifest_key, issue_id, source_id, source_kind, source_version, content_hash, manifest_json, registered_by, registered_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
    manifestKey, issueId, manifest.sourceId, manifest.sourceKind, manifest.sourceVersion, manifest.contentHash,
    JSON.stringify(manifest), actorId, new Date().toISOString(),
  ).execute();
}

async function registerSourceDocument(
  issueId: string,
  manifest: SourceManifest,
  content: Record<string, unknown>,
): Promise<void> {
  const hash = contentHash(content);
  if (hash !== manifest.contentHash) throw new Error('Source document content does not match its registered manifest.');
  const documentKey = `${issueId}:${manifest.sourceId}`;
  const existing = await sql.prepare<SourceDocumentRow>(`SELECT document_key, issue_id, source_id, source_version,
    content_hash, content_json, registered_at FROM correction_source_documents
    WHERE issue_id = ? AND source_id = ?`).bindParams(issueId, manifest.sourceId).execute();
  const current = existing.rows[0];
  if (current && (current.content_hash !== hash || current.source_version !== manifest.sourceVersion)) {
    throw new Error('This source document identity is already bound to different content or version.');
  }
  if (current) return;
  await sql.prepare(`INSERT INTO correction_source_documents
    (document_key, issue_id, source_id, source_version, content_hash, content_json, registered_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bindParams(
    documentKey, issueId, manifest.sourceId, manifest.sourceVersion, hash, JSON.stringify(content), new Date().toISOString(),
  ).execute();
}

async function readSourceDocument(issueId: string, sourceId: string, sourceVersion: string): Promise<SourceDocumentRow | null> {
  const result = await sql.prepare<SourceDocumentRow>(`SELECT document_key, issue_id, source_id, source_version,
    content_hash, content_json, registered_at FROM correction_source_documents
    WHERE issue_id = ? AND source_id = ? AND source_version = ?`).bindParams(issueId, sourceId, sourceVersion).execute();
  return result.rows[0] ?? null;
}

function syntheticManifest(
  sourceKind: SourceManifest['sourceKind'],
  sourceId: string,
  sourceVersion: string,
  payload: Record<string, unknown>,
): SourceManifest {
  const dated = sourceKind === 'payer-notice' || sourceKind === 'payment-basis';
  return validateSourceManifest({
    schemaVersion: '1.0',
    sourceId,
    sourceKind,
    sourceVersion,
    contentHash: contentHash(payload),
    payerId: 'payer-demo',
    effectiveFrom: dated ? '2026-10-01' : null,
    effectiveThrough: dated ? '2026-10-31' : null,
    provenance: 'Generated synthetic fixture for the Codegeist judging workflow.',
    visibility: sourceKind === 'local-procedure' ? 'billing-supervisors' : 'case-team',
    itemCount: sourceKind === 'independent-inventory' ? 13 : sourceKind === 'remittance-batch' ? 23 : null,
    coverage: sourceKind === 'independent-inventory' ? 'complete'
      : sourceKind === 'remittance-batch' ? 'partial' : 'not-applicable',
    supersedesSourceId: null,
  });
}

async function registerSyntheticManifests(issueId: string, actorId: string): Promise<void> {
  const sources: Array<{ manifest: SourceManifest; content: Record<string, unknown> }> = [
    { content: baseInput.notices[0] as unknown as Record<string, unknown>, manifest: syntheticManifest('payer-notice', 'payer-notice-v1', '1', baseInput.notices[0] as unknown as Record<string, unknown>) },
    { content: { name: 'Payer correction verification procedure', version: 1 }, manifest: syntheticManifest('local-procedure', 'local-procedure-v1', '1', { name: 'Payer correction verification procedure', version: 1 }) },
    { content: { lineIds: baseInput.inventory.map((item) => item.lineId) }, manifest: syntheticManifest('independent-inventory', 'submitted-claims-v1', '1', { lineIds: baseInput.inventory.map((item) => item.lineId) }) },
    { content: { expectedNetCents: 10_000, basis: 'Synthetic approved rule' }, manifest: syntheticManifest('payment-basis', 'payment-basis-v1', '1', { expectedNetCents: 10_000, basis: 'Synthetic approved rule' }) },
    { content: { eventIds: baseInput.events.map((item) => item.eventId) }, manifest: syntheticManifest('remittance-batch', 'original-era-v1', '1', { eventIds: baseInput.events.map((item) => item.eventId) }) },
  ];
  for (const source of sources) {
    await registerSourceManifest(issueId, source.manifest, actorId);
    await registerSourceDocument(issueId, source.manifest, source.content);
  }
}

async function readProjectConfig(projectId: string): Promise<ProjectConfigRow | null> {
  const result = await sql.prepare<ProjectConfigRow>(`SELECT project_id, project_key, enabled, notice_field_id,
    configured_by, configured_at FROM correction_project_config WHERE project_id = ?`).bindParams(projectId).execute();
  return result.rows[0] ?? null;
}

async function readLatestIntakeEvent(issueId: string): Promise<IntakeEventRow | null> {
  const result = await sql.prepare<IntakeEventRow>(`SELECT intake_event_id, issue_id, outcome, missing_json, occurred_at
    FROM correction_intake_events WHERE issue_id = ? ORDER BY occurred_at DESC LIMIT 1`).bindParams(issueId).execute();
  return result.rows[0] ?? null;
}

async function fetchNoticeReference(issueId: string, fieldId: string): Promise<string | null> {
  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}?fields=${fieldId}`);
  if (!response.ok) return null;
  const body = await response.json() as { fields?: Record<string, unknown> };
  return customFieldText(body.fields?.[fieldId]);
}

function parsePlatformSpikeResult(value: string | null): PlatformSpikeGraphResult | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const finding = PlatformSpikeFindingSchema.parse(parsed.finding);
    const usage = parseObject(JSON.stringify(parsed.usage ?? {}));
    if (typeof parsed.model !== 'string' || typeof parsed.responseId !== 'string'
      || !Number.isInteger(parsed.toolCalls) || !Number.isInteger(parsed.graphSteps)
      || !Array.isArray(parsed.sourceIds) || !parsed.sourceIds.every((item) => typeof item === 'string')) return null;
    const inputTokens = finiteNumber(usage.inputTokens);
    const outputTokens = finiteNumber(usage.outputTokens);
    const totalTokens = finiteNumber(usage.totalTokens);
    if (inputTokens === null || outputTokens === null || totalTokens === null) return null;
    const estimatedCostMicrousd = usage.estimatedCostMicrousd === null ? null : finiteNumber(usage.estimatedCostMicrousd);
    return {
      finding,
      model: parsed.model,
      responseId: parsed.responseId,
      usage: { inputTokens, outputTokens, totalTokens, estimatedCostMicrousd },
      toolCalls: parsed.toolCalls as number,
      graphSteps: parsed.graphSteps as number,
      sourceIds: parsed.sourceIds as string[],
    };
  } catch { return null; }
}

async function readStageRun(stageRunId: string): Promise<StageRunRow | null> {
  const result = await sql.prepare<StageRunRow>(`SELECT stage_run_id, issue_id, revision, stage, status,
    attempt, terminal_reason, telemetry_json, result_json, updated_at
    FROM correction_stage_runs WHERE stage_run_id = ?`).bindParams(stageRunId).execute();
  return result.rows[0] ?? null;
}

async function readLatestPlatformSpike(issueId: string): Promise<StageRunRow | null> {
  const result = await sql.prepare<StageRunRow>(`SELECT stage_run_id, issue_id, revision, stage, status,
    attempt, terminal_reason, telemetry_json, result_json, updated_at
    FROM correction_stage_runs WHERE issue_id = ? AND stage = ? ORDER BY updated_at DESC LIMIT 1`)
    .bindParams(issueId, 'platform-spike').execute();
  return result.rows[0] ?? null;
}

function platformSpikeView(row: StageRunRow | null): PlatformSpikeView | null {
  if (!row) return null;
  const telemetry = parseObject(row.telemetry_json);
  const usage = telemetry.usage && typeof telemetry.usage === 'object' ? telemetry.usage as Record<string, unknown> : {};
  const result = parsePlatformSpikeResult(row.result_json);
  return {
    runId: row.stage_run_id,
    revision: row.revision,
    status: row.status,
    attempt: row.attempt,
    terminalReason: row.terminal_reason,
    model: typeof telemetry.model === 'string' ? telemetry.model : null,
    promptVersion: typeof telemetry.promptVersion === 'string' ? telemetry.promptVersion : PLATFORM_SPIKE_PROMPT_VERSION,
    inputTokens: finiteNumber(usage.inputTokens),
    outputTokens: finiteNumber(usage.outputTokens),
    estimatedCostMicrousd: usage.estimatedCostMicrousd === null ? null : finiteNumber(usage.estimatedCostMicrousd),
    durationMs: finiteNumber(telemetry.durationMs),
    toolCalls: finiteNumber(telemetry.toolCalls),
    graphSteps: finiteNumber(telemetry.graphSteps),
    finding: result?.finding ?? null,
    updatedAt: row.updated_at,
  };
}

async function readLatestEvidenceAgent(issueId: string): Promise<StageRunRow | null> {
  const result = await sql.prepare<StageRunRow>(`SELECT stage_run_id, issue_id, revision, stage, status,
    attempt, terminal_reason, telemetry_json, result_json, updated_at FROM correction_stage_runs
    WHERE issue_id = ? AND stage = ? ORDER BY updated_at DESC LIMIT 1`).bindParams(issueId, 'evidence').execute();
  return result.rows[0] ?? null;
}

async function recordedModelSpendMicrousd(): Promise<number> {
  const result = await sql.prepare<StageTelemetryRow>(`SELECT telemetry_json FROM correction_stage_runs
    WHERE (stage IN (?, ?) OR stage LIKE ?) AND status IN (?, ?, ?)`).bindParams(
    'platform-spike', 'evidence', 'evidence-eval:%', 'completed', 'model-complete', 'superseded',
  ).execute();
  return result.rows.reduce((total, row) => {
    const telemetry = parseObject(row.telemetry_json);
    const usage = telemetry.usage && typeof telemetry.usage === 'object'
      ? telemetry.usage as Record<string, unknown>
      : {};
    return total + (finiteNumber(usage.estimatedCostMicrousd) ?? 0);
  }, 0);
}

function parseEvidencePack(value: string | null): EvidencePack | null {
  if (!value) return null;
  try { return EvidencePackSchema.parse(JSON.parse(value) as unknown); } catch { return null; }
}

function evidenceAgentView(row: StageRunRow | null): EvidenceAgentView | null {
  if (!row) return null;
  const telemetry = parseObject(row.telemetry_json);
  const usage = telemetry.usage && typeof telemetry.usage === 'object' ? telemetry.usage as Record<string, unknown> : {};
  return {
    runId: row.stage_run_id,
    revision: row.revision,
    status: row.status,
    attempt: row.attempt,
    terminalReason: row.terminal_reason,
    model: typeof telemetry.model === 'string' ? telemetry.model : null,
    promptVersion: typeof telemetry.promptVersion === 'string' ? telemetry.promptVersion : EVIDENCE_AGENT_PROMPT_VERSION,
    inputTokens: finiteNumber(usage.inputTokens),
    outputTokens: finiteNumber(usage.outputTokens),
    estimatedCostMicrousd: usage.estimatedCostMicrousd === null ? null : finiteNumber(usage.estimatedCostMicrousd),
    durationMs: finiteNumber(telemetry.durationMs),
    toolCalls: finiteNumber(telemetry.toolCalls),
    pack: parseEvidencePack(row.result_json),
    updatedAt: row.updated_at,
  };
}

function parseEvidenceOracleScore(value: unknown): EvidenceOracleScore | null {
  if (!value || typeof value !== 'object') return null;
  const score = value as Partial<EvidenceOracleScore>;
  if (typeof score.oracleId !== 'string' || typeof score.closureCriticalRecall !== 'number'
    || typeof score.citationVersionRecall !== 'number' || typeof score.contradictionRecall !== 'number'
    || typeof score.deniedCitationCount !== 'number' || typeof score.coverageDisclosureCorrect !== 'boolean'
    || typeof score.passed !== 'boolean') return null;
  return score as EvidenceOracleScore;
}

async function readEvidenceEvaluationRuns(issueId: string, revision: number): Promise<StageRunRow[]> {
  const result = await sql.prepare<StageRunRow>(`SELECT stage_run_id, issue_id, revision, stage, status,
    attempt, terminal_reason, telemetry_json, result_json, updated_at FROM correction_stage_runs
    WHERE issue_id = ? AND revision = ? AND stage LIKE ? ORDER BY stage ASC`)
    .bindParams(issueId, revision, 'evidence-eval:%').execute();
  return result.rows.filter((row) => parseObject(row.telemetry_json).oracleVersion === EVIDENCE_ORACLE_VERSION);
}

async function latestEvidenceEvaluationRevision(issueId: string): Promise<number | null> {
  const result = await sql.prepare<{ revision: number }>(`SELECT revision FROM correction_stage_runs
    WHERE issue_id = ? AND stage LIKE ? ORDER BY updated_at DESC LIMIT 1`)
    .bindParams(issueId, 'evidence-eval:%').execute();
  return result.rows[0]?.revision ?? null;
}

async function evidenceEvaluationView(issueId: string, currentRevision: number): Promise<EvidenceEvaluationView> {
  const model = process.env.PCR_OPENAI_MODEL || EVIDENCE_AGENT_MODEL;
  let revision = currentRevision;
  let rows = await readEvidenceEvaluationRuns(issueId, revision);
  if (!rows.length) {
    revision = await latestEvidenceEvaluationRevision(issueId) ?? currentRevision;
    if (revision !== currentRevision) rows = await readEvidenceEvaluationRuns(issueId, revision);
  }
  const rowByOracle = new Map(rows.map((row) => [row.stage.replace('evidence-eval:', ''), row]));
  const cases = evidenceOracleCases.map((oracle): EvidenceEvaluationCaseView => {
    const row = rowByOracle.get(oracle.oracleId);
    const telemetry = row ? parseObject(row.telemetry_json) : {};
    const usage = telemetry.usage && typeof telemetry.usage === 'object' ? telemetry.usage as Record<string, unknown> : {};
    const result = row?.result_json ? parseObject(row.result_json) : {};
    const pack = result.pack ? parseEvidencePack(JSON.stringify(result.pack)) : null;
    return {
      oracleId: oracle.oracleId,
      title: oracle.title,
      runId: row?.stage_run_id ?? null,
      status: row?.status ?? 'not-started',
      terminalReason: row?.terminal_reason ?? null,
      score: parseEvidenceOracleScore(result.score),
      durationMs: finiteNumber(telemetry.durationMs),
      estimatedCostMicrousd: finiteNumber(usage.estimatedCostMicrousd),
      diagnostics: pack ? {
        summary: pack.summary,
        citations: pack.citations.map(({ sourceId, sourceVersion, claim }) => ({ sourceId, sourceVersion, claim })),
        contradictions: pack.contradictions.map(({ topic, consequence }) => ({ topic, consequence })),
      } : null,
    };
  });
  const completedScores = cases.flatMap((item) => item.score ? [item.score] : []);
  return {
    oracleVersion: EVIDENCE_ORACLE_VERSION,
    model,
    revision,
    isCurrentRevision: revision === currentRevision,
    cases,
    completedCount: cases.filter((item) => item.status === 'completed').length,
    passedCount: completedScores.filter((score) => score.passed).length,
    gatePassed: evidenceEnablementGate(completedScores),
    totalEstimatedCostMicrousd: cases.reduce((total, item) => total + (item.estimatedCostMicrousd ?? 0), 0),
  };
}

function sourceTitle(manifest: SourceManifest): string {
  if (manifest.sourceKind === 'payer-notice') return 'Payer correction notice';
  if (manifest.sourceKind === 'local-procedure') return 'Local verification procedure';
  if (manifest.sourceKind === 'independent-inventory') return 'Submitted claims inventory';
  if (manifest.sourceKind === 'payment-basis') return 'Expected payment basis';
  return 'Payment activity batch';
}

async function evidenceCatalog(issueId: string, role: AppRole): Promise<EvidenceSourceDescriptor[]> {
  const manifests = activeSourceManifests(await readSourceManifests(issueId));
  return manifests.map((manifest) => ({
    sourceId: manifest.sourceId,
    sourceVersion: manifest.sourceVersion,
    sourceKind: manifest.sourceKind,
    title: sourceTitle(manifest),
    visibility: manifest.visibility,
    permitted: canReadSourceVisibility(role, manifest.visibility),
    closureCritical: manifest.sourceKind !== 'local-procedure',
    supersedesSourceId: manifest.supersedesSourceId,
    relevanceHints: [manifest.provenance, manifest.effectiveFrom && manifest.effectiveThrough
      ? `Effective ${manifest.effectiveFrom} through ${manifest.effectiveThrough}` : 'No effective date range'],
  }));
}

async function enqueueEvidenceAgent(row: Pick<StageRunRow, 'stage_run_id' | 'issue_id' | 'revision'>): Promise<string> {
  const { jobId } = await evidenceAgentQueue.push({
    body: { stageRunId: row.stage_run_id, issueId: row.issue_id, revision: row.revision },
    concurrency: { key: `evidence-agent:${row.issue_id}`, limit: 1 },
  });
  return jobId;
}

async function enqueueEvidenceEvaluation(
  row: Pick<StageRunRow, 'stage_run_id' | 'issue_id' | 'revision' | 'stage'>,
): Promise<string> {
  const oracleId = row.stage.replace('evidence-eval:', '');
  const { jobId } = await evidenceEvaluationQueue.push({
    body: { stageRunId: row.stage_run_id, issueId: row.issue_id, revision: row.revision, oracleId },
    concurrency: { key: `evidence-evaluation:${row.issue_id}`, limit: 1 },
  });
  return jobId;
}

async function recoverEvidenceEvaluationDispatch(): Promise<void> {
  const result = await sql.prepare<StageRunRow>(`SELECT stage_run_id, issue_id, revision, stage, status,
    attempt, terminal_reason, telemetry_json, result_json, updated_at FROM correction_stage_runs
    WHERE stage LIKE ? AND status IN (?, ?) ORDER BY updated_at ASC LIMIT 25`)
    .bindParams('evidence-eval:%', 'queued', 'running').execute();
  const now = Date.now();
  for (const row of result.rows) {
    if (row.status === 'running') {
      const updated = Date.parse(row.updated_at);
      if (Number.isFinite(updated) && now - updated < 5 * 60_000) continue;
      const released = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ?
        WHERE stage_run_id = ? AND status = ?`).bindParams(
        'queued', 'recovered-stale-lease', new Date().toISOString(), row.stage_run_id, 'running',
      ).execute();
      if (released.rows.affectedRows !== 1) continue;
    }
    await enqueueEvidenceEvaluation(row);
  }
}

async function recoverEvidenceAgentDispatch(): Promise<void> {
  const result = await sql.prepare<StageRunRow>(`SELECT stage_run_id, issue_id, revision, stage, status,
    attempt, terminal_reason, telemetry_json, result_json, updated_at FROM correction_stage_runs
    WHERE stage = ? AND status IN (?, ?) ORDER BY updated_at ASC LIMIT 25`)
    .bindParams('evidence', 'queued', 'running').execute();
  const now = Date.now();
  for (const row of result.rows) {
    if (row.status === 'running') {
      const updated = Date.parse(row.updated_at);
      if (Number.isFinite(updated) && now - updated < 5 * 60_000) continue;
      const released = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ?
        WHERE stage_run_id = ? AND status = ?`).bindParams(
        'queued', 'recovered-stale-lease', new Date().toISOString(), row.stage_run_id, 'running',
      ).execute();
      if (released.rows.affectedRows !== 1) continue;
    }
    await enqueueEvidenceAgent(row);
  }
}

async function enqueuePlatformSpike(row: Pick<StageRunRow, 'stage_run_id' | 'issue_id' | 'revision'>, phase: 'execute' | 'resume'): Promise<string> {
  const { jobId } = await platformSpikeQueue.push({
    body: { stageRunId: row.stage_run_id, issueId: row.issue_id, revision: row.revision, phase },
    concurrency: { key: `platform-spike:${row.issue_id}`, limit: 1 },
  });
  return jobId;
}

async function recoverPlatformSpikeDispatch(): Promise<void> {
  const result = await sql.prepare<StageRunRow>(`SELECT stage_run_id, issue_id, revision, stage, status,
    attempt, terminal_reason, telemetry_json, result_json, updated_at FROM correction_stage_runs
    WHERE stage = ? AND status IN (?, ?) ORDER BY updated_at ASC LIMIT 25`)
    .bindParams('platform-spike', 'queued', 'model-complete').execute();
  for (const row of result.rows) await enqueuePlatformSpike(row, row.status === 'model-complete' ? 'resume' : 'execute');
}

async function readEvidenceEvent(issueId: string, eventId: string): Promise<EvidenceRow | null> {
  const result = await sql.prepare<EvidenceRow>(`SELECT event_key, event_id, content_hash, status,
    prior_revision, resulting_revision, desired_step
    FROM correction_source_events WHERE issue_id = ? AND event_id = ?`).bindParams(issueId, eventId).execute();
  return result.rows[0] ?? null;
}

async function registerEvidenceEvent(
  issueId: string,
  eventId: string,
  sourceType: string,
  sourceName: string,
  desiredStep: Step,
  priorRevision: number,
  actorId: string,
  payload: Record<string, unknown>,
): Promise<{ row: EvidenceRow; registration: 'new' | 'duplicate' }> {
  const hash = contentHash(payload);
  const existing = await readEvidenceEvent(issueId, eventId);
  const classification = classifyEvidence(existing?.content_hash ?? null, hash);
  if (classification === 'conflict') {
    if (existing) await sql.prepare('UPDATE correction_source_events SET status = ? WHERE event_key = ?')
      .bindParams('quarantined', existing.event_key).execute();
    throw new Error('This evidence identity was already used for different content. The new file was quarantined for operator review.');
  }
  if (existing?.status === 'quarantined') {
    throw new Error('This evidence identity is quarantined and cannot be used until an operator resolves the conflict.');
  }
  if (existing) return { row: existing, registration: 'duplicate' };

  const eventKey = contentHash({ issueId, eventId });
  await sql.prepare(`INSERT IGNORE INTO correction_source_events
    (event_key, issue_id, event_id, content_hash, source_type, source_name, desired_step, status,
     prior_revision, resulting_revision, registered_by, payload_json, registered_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`).bindParams(
    eventKey, issueId, eventId, hash, sourceType, sourceName, desiredStep, 'pending', priorRevision,
    actorId, JSON.stringify(payload), new Date().toISOString(),
  ).execute();
  const row = await readEvidenceEvent(issueId, eventId);
  if (!row) throw new Error('Evidence registration could not be verified. No case result was changed.');
  if (row.content_hash !== hash) {
    await sql.prepare('UPDATE correction_source_events SET status = ? WHERE event_key = ?').bindParams('quarantined', row.event_key).execute();
    throw new Error('This evidence identity was registered concurrently with different content. It was quarantined.');
  }
  return { row, registration: 'new' };
}

async function persistProofRevision(issueId: string, proof: CorrectionProof): Promise<void> {
  const now = new Date().toISOString();
  await sql.prepare(`INSERT IGNORE INTO correction_proof_revisions
    (proof_revision_id, issue_id, revision, proof_hash, proof_status, proof_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bindParams(
    `${issueId}:${proof.revision}`, issueId, proof.revision, proof.inputHash, proof.status, JSON.stringify(proof), now,
  ).execute();
  for (const item of proof.obligations) {
    await sql.prepare(`INSERT IGNORE INTO correction_line_results
      (result_id, issue_id, revision, line_id, claim_id, service_line_number, status,
       expected_net_cents, observed_net_cents, result_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
      `${issueId}:${proof.revision}:${item.lineId}`, issueId, proof.revision, item.lineId, item.claimId,
      item.serviceLineNumber, item.status, item.expectedNetCents, item.observedNetCents, JSON.stringify(item),
    ).execute();
  }
}

async function readFollowUps(issueId: string): Promise<FollowUpView[]> {
  const result = await sql.prepare<FollowUpRow>(`SELECT followup_id, revision, outcome, next_review_date,
    note, line_ids_json, actor_id, occurred_at FROM correction_payer_followups
    WHERE issue_id = ? ORDER BY occurred_at DESC LIMIT 50`).bindParams(issueId).execute();
  return result.rows.map((row) => ({
    followUpId: row.followup_id,
    revision: row.revision,
    outcome: row.outcome,
    nextReviewDate: row.next_review_date,
    note: row.note,
    lineIds: JSON.parse(row.line_ids_json) as string[],
    actorId: row.actor_id,
    occurredAt: row.occurred_at,
  }));
}

async function readHistory(issueId: string): Promise<HistoryView[]> {
  const result = await sql.prepare<AuditRow>(`SELECT audit_event_id, revision, event_type, actor_id,
    details_json, occurred_at FROM correction_audit_events
    WHERE issue_id = ? ORDER BY occurred_at ASC LIMIT 200`).bindParams(issueId).execute();
  return result.rows.map((row) => ({
    eventId: row.audit_event_id,
    revision: row.revision,
    eventType: row.event_type,
    actorId: row.actor_id,
    details: parseObject(row.details_json),
    occurredAt: row.occurred_at,
  }));
}

function view(row: CaseRow, role: AppRole): CaseView {
  const proof = JSON.parse(row.proof_json) as CorrectionProof;
  if (proof.revision !== row.revision || proof.caseId !== `JIRA-${row.issue_id}` || proof.inputHash !== row.proof_hash) {
    throw new Error('Stored proof does not match authoritative case state.');
  }
  return {
    step: row.step,
    proof,
    approval: { status: row.approval_status, revision: row.approved_revision, proofHash: row.approved_hash },
    projectionStatus: row.projection_status,
    actorRole: role,
    mode: 'forge',
  };
}

async function appendAudit(
  issueId: string,
  revision: number,
  eventType: string,
  actorId: string,
  details: Record<string, unknown>,
  stableId?: string,
): Promise<void> {
  await sql.prepare(`INSERT IGNORE INTO correction_audit_events
    (audit_event_id, issue_id, revision, event_type, actor_id, details_json, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bindParams(
    stableId ? contentHash({ issueId, stableId }) : randomUUID(),
    issueId, revision, eventType, actorId, JSON.stringify(details), new Date().toISOString(),
  ).execute();
}

async function appendApprovalHistory(
  issueId: string,
  revision: number,
  proofHash: string,
  action: 'approved' | 'invalidated',
  actorId: string,
  reason: string,
): Promise<void> {
  await sql.prepare(`INSERT IGNORE INTO correction_approval_history
    (approval_event_id, issue_id, revision, proof_hash, action, actor_id, reason, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
    contentHash({ issueId, revision, proofHash, action, reason }),
    issueId, revision, proofHash, action, actorId, reason, new Date().toISOString(),
  ).execute();
}

async function queueReopenEffect(
  issueId: string,
  revision: number,
  proofHash: string,
  invalidatedApprovedRevision: number,
): Promise<void> {
  await sql.prepare(`INSERT IGNORE INTO correction_jira_effects
    (effect_id, issue_id, revision, effect_type, status, attempt, details_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
    `${issueId}:${revision}:reopened`, issueId, revision, 'project-reopened', 'pending', 0,
    JSON.stringify({ proofHash, invalidatedApprovedRevision }), new Date().toISOString(),
  ).execute();
}

function payloadObject(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
}

function requireRecoveryTestEnabled(): void {
  if (process.env.PCR_ENABLE_RECOVERY_TEST !== 'true') {
    throw new Error('The controlled recovery test is disabled in this environment.');
  }
}

async function updateStep(
  issueId: string,
  desired: Step,
  validPrior: Step[],
  expectedRevision: unknown,
  actorId: string,
  role: AppRole,
  evidence: { eventId: string; sourceType: string; sourceName: string; payload: Record<string, unknown> },
): Promise<CaseView> {
  const row = await readCase(issueId);
  if (!row) throw new Error('Initialize the synthetic case first.');
  requireExpectedRevision(row.revision, expectedRevision);
  const registered = await registerEvidenceEvent(
    issueId, evidence.eventId, evidence.sourceType, evidence.sourceName, desired, row.revision, actorId, evidence.payload,
  );
  if (row.step === desired) {
    await sql.prepare('UPDATE correction_source_events SET status = ?, resulting_revision = ? WHERE event_key = ? AND status = ?')
      .bindParams('applied', row.revision, registered.row.event_key, 'pending').execute();
    return view(row, role);
  }
  if (!validPrior.includes(row.step)) throw new Error('This evidence step is not available from the current case state.');

  const nextRevision = row.revision + 1;
  const proof = proofFor(desired, issueId, nextRevision);
  const wasApproved = row.approval_status === 'approved';
  const next = invalidatedStates(wasApproved);
  const result = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_case_control SET revision = ?, step = ?,
    proof_status = ?, approval_status = ?, projection_status = ?, proof_hash = ?, proof_json = ?
    WHERE issue_id = ? AND revision = ?`).bindParams(
    nextRevision, desired, proof.status, next.approvalStatus, next.projectionStatus, proof.inputHash,
    JSON.stringify(proof), issueId, row.revision,
  ).execute();
  if (result.rows.affectedRows !== 1) throw new Error('Case changed while this action ran. Refresh and retry.');

  await persistProofRevision(issueId, proof);
  if (wasApproved && row.approved_revision !== null && row.approved_hash) {
    await appendApprovalHistory(issueId, row.approved_revision, row.approved_hash, 'invalidated', actorId, `${desired} evidence created revision ${nextRevision}`);
    await queueReopenEffect(issueId, nextRevision, proof.inputHash, row.approved_revision);
  }
  await appendAudit(issueId, nextRevision, 'evidence-revision-created', actorId, {
    priorStep: row.step,
    step: desired,
    priorRevision: row.revision,
    sourceEventId: evidence.eventId,
    duplicate: registered.registration === 'duplicate',
  }, `evidence:${registered.row.event_key}`);
  await sql.prepare('UPDATE correction_source_events SET status = ?, resulting_revision = ? WHERE event_key = ? AND status = ?')
    .bindParams('applied', nextRevision, registered.row.event_key, 'pending').execute();
  const updated = await readCase(issueId);
  if (!updated) throw new Error('Updated case could not be reloaded.');
  return view(updated, role);
}

export async function runPlatformSpikeWorker(event: AsyncEvent<PlatformSpikeEventBody>): Promise<void> {
  await runMigration();
  const body = event.body;
  if (!body || typeof body.stageRunId !== 'string' || typeof body.issueId !== 'string'
    || !Number.isInteger(body.revision) || (body.phase !== 'execute' && body.phase !== 'resume')) return;
  let row = await readStageRun(body.stageRunId);
  if (!row || row.issue_id !== body.issueId || row.revision !== body.revision || row.stage !== 'platform-spike') return;
  if (row.status === 'completed' || row.status === 'failed' || row.status === 'superseded') return;

  const currentCase = await readCase(row.issue_id);
  if (!currentCase || currentCase.revision !== row.revision) {
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ?
      WHERE stage_run_id = ? AND status NOT IN (?, ?, ?)`).bindParams(
      'superseded', 'stale-revision', new Date().toISOString(), row.stage_run_id, 'completed', 'failed', 'superseded',
    ).execute();
    return;
  }

  if (body.phase === 'resume') {
    if (row.status !== 'model-complete') return;
    const persisted = parsePlatformSpikeResult(row.result_json);
    if (!persisted) {
      await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ?
        WHERE stage_run_id = ? AND status = ?`).bindParams(
        'failed', 'invalid-persisted-result', new Date().toISOString(), row.stage_run_id, 'model-complete',
      ).execute();
      return;
    }
    const completedAt = new Date().toISOString();
    const completed = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ?
      WHERE stage_run_id = ? AND status = ? AND revision = ?`).bindParams(
      'completed', 'completed', completedAt, row.stage_run_id, 'model-complete', row.revision,
    ).execute();
    if (completed.rows.affectedRows === 1) {
      await appendAudit(row.issue_id, row.revision, 'platform-spike-completed', 'system-worker', {
        stageRunId: row.stage_run_id,
        model: persisted.model,
        promptVersion: PLATFORM_SPIKE_PROMPT_VERSION,
        toolCalls: persisted.toolCalls,
        inputTokens: persisted.usage.inputTokens,
        outputTokens: persisted.usage.outputTokens,
        estimatedCostMicrousd: persisted.usage.estimatedCostMicrousd,
      }, `platform-spike:${row.stage_run_id}:completed`);
    }
    return;
  }

  if (row.status === 'model-complete') {
    await enqueuePlatformSpike(row, 'resume');
    return;
  }
  if (row.attempt >= 3) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'attempt-budget-exhausted', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }

  const attempt = row.attempt + 1;
  const startedAt = Date.now();
  const claimed = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, attempt = ?, updated_at = ?
    WHERE stage_run_id = ? AND status IN (?, ?)`).bindParams(
    'running', attempt, new Date(startedAt).toISOString(), row.stage_run_id, 'queued', 'running',
  ).execute();
  if (claimed.rows.affectedRows !== 1) return;

  const model = process.env.PCR_OPENAI_MODEL || PLATFORM_SPIKE_MODEL;
  try {
    const result = await executePlatformSpike(process.env.OPENAI_API_KEY || '', row.stage_run_id, model);
    const telemetry = {
      promptVersion: PLATFORM_SPIKE_PROMPT_VERSION,
      model: result.model,
      usage: result.usage,
      durationMs: Date.now() - startedAt,
      toolCalls: result.toolCalls,
      graphSteps: result.graphSteps,
      sourceIds: result.sourceIds,
      responseStored: true,
    };
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = NULL,
      telemetry_json = ?, result_json = ?, updated_at = ? WHERE stage_run_id = ? AND status = ? AND revision = ?`).bindParams(
      'model-complete', JSON.stringify(telemetry), JSON.stringify(result), new Date().toISOString(),
      row.stage_run_id, 'running', row.revision,
    ).execute();
    row = await readStageRun(row.stage_run_id);
    if (row?.status === 'model-complete') await enqueuePlatformSpike(row, 'resume');
  } catch (error: unknown) {
    const failure = classifyPlatformSpikeFailure(error);
    const retryable = failure === 'rate-limit' || failure === 'timeout' || failure === 'provider' || failure === 'unknown';
    const nextStatus: StageRunRow['status'] = nextPlatformSpikeFailureStatus(failure, attempt);
    const telemetry = {
      promptVersion: PLATFORM_SPIKE_PROMPT_VERSION,
      model,
      durationMs: Date.now() - startedAt,
      failure,
      retryable,
    };
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, telemetry_json = ?, updated_at = ?
      WHERE stage_run_id = ? AND status = ?`).bindParams(
      nextStatus, failure, JSON.stringify(telemetry), new Date().toISOString(), body.stageRunId, 'running',
    ).execute();
    if (nextStatus === 'queued') throw new Error(`Platform spike requested a safe retry after ${failure}.`);
  }
}

export async function runEvidenceAgentWorker(event: AsyncEvent<EvidenceAgentEventBody>): Promise<void> {
  await runMigration();
  const body = event.body;
  if (!body || typeof body.stageRunId !== 'string' || typeof body.issueId !== 'string' || !Number.isInteger(body.revision)) return;
  const row = await readStageRun(body.stageRunId);
  if (!row || row.issue_id !== body.issueId || row.revision !== body.revision || row.stage !== 'evidence') return;
  if (row.status === 'completed' || row.status === 'failed' || row.status === 'superseded') return;
  if (process.env.PCR_ENABLE_EVIDENCE_AGENT !== 'true') {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'feature-disabled', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }
  if (!process.env.OPENAI_API_KEY) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'missing-openai-key', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }

  const currentCase = await readCase(row.issue_id);
  if (!currentCase || currentCase.revision !== row.revision) {
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ?
      WHERE stage_run_id = ? AND status NOT IN (?, ?, ?)`).bindParams(
      'superseded', 'stale-revision', new Date().toISOString(), row.stage_run_id, 'completed', 'failed', 'superseded',
    ).execute();
    return;
  }
  if (row.attempt >= 3) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'attempt-budget-exhausted', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }

  const queuedTelemetry = parseObject(row.telemetry_json);
  const queuedBy = typeof queuedTelemetry.queuedBy === 'string' ? queuedTelemetry.queuedBy : '';
  const currentRole = queuedBy ? await readRole(queuedBy) : 'viewer';
  if (!can(currentRole, 'run-evidence-agent')) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'authorization-revoked', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }

  const attempt = row.attempt + 1;
  const startedAt = Date.now();
  const claimed = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, attempt = ?, updated_at = ?
    WHERE stage_run_id = ? AND status = ?`).bindParams(
    'running', attempt, new Date(startedAt).toISOString(), row.stage_run_id, 'queued',
  ).execute();
  if (claimed.rows.affectedRows !== 1) return;

  const model = process.env.PCR_OPENAI_MODEL || EVIDENCE_AGENT_MODEL;
  try {
    const catalog = await evidenceCatalog(row.issue_id, currentRole);
    const catalogById = new Map(catalog.map((source) => [source.sourceId, source]));
    const runtime = openAiEvidenceRuntime(process.env.OPENAI_API_KEY || '', async (sourceId, sourceVersion) => {
      const descriptor = catalogById.get(sourceId);
      if (!descriptor || !descriptor.permitted || descriptor.sourceVersion !== sourceVersion) {
        throw new Error('The requested source version is not authorized for this run.');
      }
      const document = await readSourceDocument(row.issue_id, sourceId, sourceVersion);
      if (!document) throw new Error('The registered source document is unavailable.');
      let parsed: unknown;
      try { parsed = JSON.parse(document.content_json) as unknown; } catch { throw new Error('The registered source document is invalid.'); }
      if (contentHash(parsed) !== document.content_hash) throw new Error('The registered source document failed its content check.');
      const manifest = (await readSourceManifests(row.issue_id)).find((item) => item.sourceId === sourceId && item.sourceVersion === sourceVersion);
      if (!manifest || manifest.contentHash !== document.content_hash) throw new Error('The source document no longer matches its manifest.');
      return { sourceId, sourceVersion, content: JSON.stringify(parsed) };
    }, row.stage_run_id, model);
    const pack = await runEvidenceAgent({
      caseId: `JIRA-${row.issue_id}`,
      revision: row.revision,
      catalog,
      selectionMode: 'deterministic-required',
      isRevisionCurrent: async () => {
        const latest = await readCase(row.issue_id);
        return latest?.revision === row.revision && can(await readRole(queuedBy), 'run-evidence-agent');
      },
    }, runtime.dependencies);
    const usage = runtime.getTelemetry();
    if (usage.estimatedCostMicrousd !== null && usage.estimatedCostMicrousd > 500_000) {
      throw new Error('Evidence agent exceeded the per-revision cost ceiling.');
    }
    const latestCase = await readCase(row.issue_id);
    const publishRole = await readRole(queuedBy);
    if (latestCase?.revision !== row.revision || !can(publishRole, 'run-evidence-agent')) {
      await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, telemetry_json = ?,
        result_json = NULL, updated_at = ? WHERE stage_run_id = ? AND status = ?`).bindParams(
        'superseded', 'stale-revision', JSON.stringify({
          promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
          model: usage.model,
          usage,
          durationMs: Date.now() - startedAt,
          responseStored: false,
        }), new Date().toISOString(), row.stage_run_id, 'running',
      ).execute();
      return;
    }
    const status: StageRunRow['status'] = pack.terminalReason === 'stale-revision' ? 'superseded' : 'completed';
    const telemetry = {
      promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
      model: usage.model,
      usage,
      durationMs: Date.now() - startedAt,
      toolCalls: pack.observability.toolCalls,
      modelCalls: pack.observability.modelCalls,
      coverageComplete: pack.coverage.complete,
      responseStored: true,
    };
    const completed = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?,
      telemetry_json = ?, result_json = ?, updated_at = ? WHERE stage_run_id = ? AND status = ? AND revision = ?`).bindParams(
      status, pack.terminalReason, JSON.stringify(telemetry), JSON.stringify(pack), new Date().toISOString(),
      row.stage_run_id, 'running', row.revision,
    ).execute();
    if (completed.rows.affectedRows === 1) {
      await appendAudit(row.issue_id, row.revision, status === 'completed' ? 'evidence-agent-completed' : 'evidence-agent-superseded', 'system-worker', {
        stageRunId: row.stage_run_id,
        terminalReason: pack.terminalReason,
        coverageComplete: pack.coverage.complete,
        searchedSourceIds: pack.searchedSources.map((source) => source.sourceId),
        deniedSourceIds: pack.accessDenials.map((source) => source.sourceId),
        modelCalls: pack.observability.modelCalls,
        toolCalls: pack.observability.toolCalls,
        estimatedCostMicrousd: usage.estimatedCostMicrousd,
      }, `evidence-agent:${row.stage_run_id}:${status}`);
    }
  } catch (error: unknown) {
    const classified = classifyPlatformSpikeFailure(error);
    const configurationFailure = error instanceof Error && /authoriz|permission|source document|manifest|cost ceiling/i.test(error.message);
    const failure = configurationFailure ? 'configuration' : classified;
    const nextStatus: StageRunRow['status'] = nextPlatformSpikeFailureStatus(failure, attempt);
    const telemetry = {
      promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
      model,
      durationMs: Date.now() - startedAt,
      failure,
      retryable: nextStatus === 'queued',
    };
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, telemetry_json = ?, updated_at = ?
      WHERE stage_run_id = ? AND status = ?`).bindParams(
      nextStatus, failure, JSON.stringify(telemetry), new Date().toISOString(), row.stage_run_id, 'running',
    ).execute();
    if (nextStatus === 'queued') throw new Error(`Evidence agent requested a safe retry after ${failure}.`);
  }
}

export async function runEvidenceEvaluationWorker(event: AsyncEvent<EvidenceEvaluationEventBody>): Promise<void> {
  await runMigration();
  const body = event.body;
  if (!body || typeof body.stageRunId !== 'string' || typeof body.issueId !== 'string'
    || !Number.isInteger(body.revision) || typeof body.oracleId !== 'string') return;
  const oracle = evidenceOracleCases.find((item) => item.oracleId === body.oracleId);
  const row = await readStageRun(body.stageRunId);
  if (!oracle || !row || row.issue_id !== body.issueId || row.revision !== body.revision
    || row.stage !== `evidence-eval:${body.oracleId}`) return;
  if (row.status === 'completed' || row.status === 'failed' || row.status === 'superseded') return;
  if (process.env.PCR_ENABLE_EVIDENCE_EVALUATION !== 'true' || !process.env.OPENAI_API_KEY) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'evaluation-disabled-or-key-missing', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }
  const currentCase = await readCase(row.issue_id);
  if (!currentCase || currentCase.revision !== row.revision) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('superseded', 'stale-revision', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }
  const queuedTelemetry = parseObject(row.telemetry_json);
  const queuedBy = typeof queuedTelemetry.queuedBy === 'string' ? queuedTelemetry.queuedBy : '';
  if (!queuedBy || !can(await readRole(queuedBy), 'run-evidence-agent')) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'authorization-revoked', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }
  if (row.attempt >= 3) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'attempt-budget-exhausted', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }
  const recordedSpend = await recordedModelSpendMicrousd();
  if (recordedSpend >= 80_000_000 || recordedSpend + 500_000 > 100_000_000) {
    await sql.prepare('UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, updated_at = ? WHERE stage_run_id = ?')
      .bindParams('failed', 'project-cost-cutoff', new Date().toISOString(), row.stage_run_id).execute();
    return;
  }

  const attempt = row.attempt + 1;
  const startedAt = Date.now();
  const claimed = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, attempt = ?, updated_at = ?
    WHERE stage_run_id = ? AND status = ?`).bindParams(
    'running', attempt, new Date(startedAt).toISOString(), row.stage_run_id, 'queued',
  ).execute();
  if (claimed.rows.affectedRows !== 1) return;
  const model = process.env.PCR_OPENAI_MODEL || EVIDENCE_AGENT_MODEL;
  try {
    const catalogById = new Map(oracle.catalog.map((source) => [source.sourceId, source]));
    const runtime = openAiEvidenceRuntime(process.env.OPENAI_API_KEY, async (sourceId, sourceVersion) => {
      const descriptor = catalogById.get(sourceId);
      if (!descriptor || !descriptor.permitted || descriptor.sourceVersion !== sourceVersion) {
        throw new Error('The oracle source version is not authorized for this run.');
      }
      const content = oracle.documents[sourceId];
      if (typeof content !== 'string') throw new Error('The oracle source document is unavailable.');
      return { sourceId, sourceVersion, content };
    }, row.stage_run_id, model);
    const pack = await runEvidenceAgent({
      caseId: oracle.oracleId,
      revision: row.revision,
      catalog: oracle.catalog,
      selectionMode: 'deterministic-required',
      isRevisionCurrent: async () => {
        const latest = await readCase(row.issue_id);
        return latest?.revision === row.revision && can(await readRole(queuedBy), 'run-evidence-agent');
      },
    }, runtime.dependencies);
    const usage = runtime.getTelemetry();
    if (usage.estimatedCostMicrousd !== null && usage.estimatedCostMicrousd > 500_000) {
      throw new Error('Evidence evaluation exceeded the per-case cost ceiling.');
    }
    const latest = await readCase(row.issue_id);
    if (latest?.revision !== row.revision || !can(await readRole(queuedBy), 'run-evidence-agent')) {
      await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, telemetry_json = ?,
        result_json = NULL, updated_at = ? WHERE stage_run_id = ? AND status = ?`).bindParams(
        'superseded', 'stale-revision', JSON.stringify({ promptVersion: EVIDENCE_AGENT_PROMPT_VERSION, model, usage,
          oracleVersion: EVIDENCE_ORACLE_VERSION, oracleId: oracle.oracleId, durationMs: Date.now() - startedAt }),
        new Date().toISOString(), row.stage_run_id, 'running',
      ).execute();
      return;
    }
    const score = scoreEvidencePack(oracle, pack);
    const telemetry = {
      promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
      oracleVersion: EVIDENCE_ORACLE_VERSION,
      oracleId: oracle.oracleId,
      model,
      usage,
      durationMs: Date.now() - startedAt,
      toolCalls: pack.observability.toolCalls,
      modelCalls: pack.observability.modelCalls,
    };
    await sql.prepare<UpdateQueryResponse>(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?,
      telemetry_json = ?, result_json = ?, updated_at = ? WHERE stage_run_id = ? AND status = ?`).bindParams(
      'completed', score.passed ? null : 'oracle-gate-failed', JSON.stringify(telemetry), JSON.stringify({ pack, score }),
      new Date().toISOString(), row.stage_run_id, 'running',
    ).execute();
    await appendAudit(row.issue_id, row.revision, 'evidence-oracle-case-completed', 'system-worker', {
      oracleId: oracle.oracleId,
      passed: score.passed,
      terminalReason: pack.terminalReason,
      modelCalls: pack.observability.modelCalls,
      toolCalls: pack.observability.toolCalls,
      estimatedCostMicrousd: usage.estimatedCostMicrousd,
    }, `evidence-eval:${row.stage_run_id}`);
  } catch (error: unknown) {
    const classified = classifyPlatformSpikeFailure(error);
    const configurationFailure = error instanceof Error && /authoriz|permission|source document|cost ceiling/i.test(error.message);
    const failure = configurationFailure ? 'configuration' : classified;
    const nextStatus: StageRunRow['status'] = nextPlatformSpikeFailureStatus(failure, attempt);
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, terminal_reason = ?, telemetry_json = ?, updated_at = ?
      WHERE stage_run_id = ? AND status = ?`).bindParams(
      nextStatus, failure, JSON.stringify({ promptVersion: EVIDENCE_AGENT_PROMPT_VERSION, oracleVersion: EVIDENCE_ORACLE_VERSION,
        oracleId: oracle.oracleId, model, durationMs: Date.now() - startedAt, failure, retryable: nextStatus === 'queued' }),
      new Date().toISOString(), row.stage_run_id, 'running',
    ).execute();
    if (nextStatus === 'queued') throw new Error(`Evidence evaluation requested a safe retry after ${failure}.`);
  }
}

const resolver = new Resolver();

resolver.define('startPlatformSpike', async ({ context }) => {
  const actor = await authorize(context as ResolverContext, 'run-platform-spike');
  if (process.env.PCR_ENABLE_PLATFORM_SPIKE !== 'true') throw new Error('The platform spike is disabled in this environment.');
  if (!process.env.OPENAI_API_KEY) throw new Error('The encrypted OpenAI API key is not configured in Forge.');
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('Initialize the synthetic case before starting the platform spike.');
  const model = process.env.PCR_OPENAI_MODEL || PLATFORM_SPIKE_MODEL;
  const stageRunId = contentHash({
    issueId: actor.issueId,
    revision: row.revision,
    stage: 'platform-spike',
    promptVersion: PLATFORM_SPIKE_PROMPT_VERSION,
    model,
  });
  const now = new Date().toISOString();
  const initialTelemetry = JSON.stringify({
    promptVersion: PLATFORM_SPIKE_PROMPT_VERSION,
    model,
    queuedBy: actor.accountId,
    queuedAt: now,
    limits: { calls: 1, toolCalls: 1, maxOutputTokens: 300, timeoutMs: 20_000 },
  });
  await sql.prepare(`INSERT IGNORE INTO correction_stage_runs
    (stage_run_id, issue_id, revision, stage, status, attempt, terminal_reason, telemetry_json, result_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`).bindParams(
    stageRunId, actor.issueId, row.revision, 'platform-spike', 'queued', 0, initialTelemetry, now,
  ).execute();
  let stageRun = await readStageRun(stageRunId);
  if (!stageRun) throw new Error('The platform spike could not be registered.');
  if (stageRun.status === 'failed') {
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, attempt = 0, terminal_reason = NULL,
      telemetry_json = ?, result_json = NULL, updated_at = ? WHERE stage_run_id = ? AND status = ?`).bindParams(
      'queued', initialTelemetry, now, stageRunId, 'failed',
    ).execute();
    stageRun = await readStageRun(stageRunId);
    if (!stageRun) throw new Error('The platform spike retry could not be registered.');
  }
  if (stageRun.status === 'queued') await enqueuePlatformSpike(stageRun, 'execute');
  else if (stageRun.status === 'model-complete') await enqueuePlatformSpike(stageRun, 'resume');
  return platformSpikeView(stageRun);
});

resolver.define('startEvidenceAgent', async ({ context }) => {
  const actor = await authorize(context as ResolverContext, 'run-evidence-agent');
  if (process.env.PCR_ENABLE_EVIDENCE_AGENT !== 'true') {
    throw new Error('The Evidence agent is disabled in this environment.');
  }
  if (!process.env.OPENAI_API_KEY) throw new Error('The encrypted OpenAI API key is not configured in Forge.');
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('Initialize the case before starting the Evidence agent.');
  const intake = await readLatestIntakeEvent(actor.issueId);
  if (intake?.outcome === 'awaiting-inputs') {
    throw new Error('Required case inputs are still missing. Complete intake before starting evidence review.');
  }
  // Existing synthetic demo cases predate the version-bound document table.
  // Backfill their already-registered fixtures before evaluating the catalog.
  await registerSyntheticManifests(actor.issueId, actor.accountId);
  const catalog = await evidenceCatalog(actor.issueId, actor.role);
  if (!catalog.length || catalog.some((source) => source.closureCritical && !source.permitted)) {
    throw new Error('The current role cannot access every required evidence source.');
  }
  const recordedSpend = await recordedModelSpendMicrousd();
  if (recordedSpend >= 80_000_000 || recordedSpend + 500_000 > 100_000_000) {
    throw new Error('The project model-cost ceiling would be exceeded. No model call was started.');
  }

  const model = process.env.PCR_OPENAI_MODEL || EVIDENCE_AGENT_MODEL;
  const stageRunId = contentHash({
    issueId: actor.issueId,
    revision: row.revision,
    stage: 'evidence',
    promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
    model,
  });
  const now = new Date().toISOString();
  const initialTelemetry = JSON.stringify({
    promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
    model,
    queuedBy: actor.accountId,
    queuedRole: actor.role,
    queuedAt: now,
    recordedProjectSpendMicrousd: recordedSpend,
    limits: {
      modelCalls: EVIDENCE_AGENT_MAX_MODEL_CALLS,
      toolCalls: EVIDENCE_AGENT_MAX_TOOL_CALLS,
      perRevisionCostMicrousd: 500_000,
      projectSoftCutoffMicrousd: 80_000_000,
      projectHardCeilingMicrousd: 100_000_000,
    },
  });
  await sql.prepare(`INSERT IGNORE INTO correction_stage_runs
    (stage_run_id, issue_id, revision, stage, status, attempt, terminal_reason, telemetry_json, result_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`).bindParams(
    stageRunId, actor.issueId, row.revision, 'evidence', 'queued', 0, initialTelemetry, now,
  ).execute();
  let stageRun = await readStageRun(stageRunId);
  if (!stageRun) throw new Error('The Evidence agent run could not be registered.');
  if (stageRun.status === 'failed') {
    await sql.prepare(`UPDATE correction_stage_runs SET status = ?, attempt = 0, terminal_reason = NULL,
      telemetry_json = ?, result_json = NULL, updated_at = ? WHERE stage_run_id = ? AND status = ?`).bindParams(
      'queued', initialTelemetry, now, stageRunId, 'failed',
    ).execute();
    stageRun = await readStageRun(stageRunId);
    if (!stageRun) throw new Error('The Evidence agent retry could not be registered.');
  }
  if (stageRun.status === 'queued') await enqueueEvidenceAgent(stageRun);
  return evidenceAgentView(stageRun);
});

resolver.define('startEvidenceEvaluation', async ({ context }) => {
  const actor = await authorize(context as ResolverContext, 'run-evidence-agent');
  if (process.env.PCR_ENABLE_EVIDENCE_EVALUATION !== 'true') {
    throw new Error('The Evidence evaluation suite is disabled in this environment.');
  }
  if (!process.env.OPENAI_API_KEY) throw new Error('The encrypted OpenAI API key is not configured in Forge.');
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('Initialize the case before starting the Evidence evaluation suite.');
  const recordedSpend = await recordedModelSpendMicrousd();
  if (recordedSpend >= 80_000_000 || recordedSpend + (evidenceOracleCases.length * 500_000) > 100_000_000) {
    throw new Error('The project model-cost cutoff would be exceeded. No evaluation run was started.');
  }
  const model = process.env.PCR_OPENAI_MODEL || EVIDENCE_AGENT_MODEL;
  const now = new Date().toISOString();
  for (const oracle of evidenceOracleCases) {
    const stage = `evidence-eval:${oracle.oracleId}`;
    const stageRunId = contentHash({
      issueId: actor.issueId,
      revision: row.revision,
      stage,
      oracleVersion: EVIDENCE_ORACLE_VERSION,
      promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
      model,
    });
    const initialTelemetry = JSON.stringify({
      promptVersion: EVIDENCE_AGENT_PROMPT_VERSION,
      oracleVersion: EVIDENCE_ORACLE_VERSION,
      oracleId: oracle.oracleId,
      model,
      queuedBy: actor.accountId,
      queuedRole: actor.role,
      queuedAt: now,
      limits: { modelCalls: EVIDENCE_AGENT_MAX_MODEL_CALLS, toolCalls: EVIDENCE_AGENT_MAX_TOOL_CALLS,
        perCaseCostMicrousd: 500_000, projectSoftCutoffMicrousd: 80_000_000, projectHardCeilingMicrousd: 100_000_000 },
    });
    await sql.prepare(`INSERT IGNORE INTO correction_stage_runs
      (stage_run_id, issue_id, revision, stage, status, attempt, terminal_reason, telemetry_json, result_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`).bindParams(
      stageRunId, actor.issueId, row.revision, stage, 'queued', 0, initialTelemetry, now,
    ).execute();
    let stageRun = await readStageRun(stageRunId);
    if (!stageRun) throw new Error(`Evidence evaluation case ${oracle.oracleId} could not be registered.`);
    if (stageRun.status === 'failed') {
      await sql.prepare(`UPDATE correction_stage_runs SET status = ?, attempt = 0, terminal_reason = NULL,
        telemetry_json = ?, result_json = NULL, updated_at = ? WHERE stage_run_id = ? AND status = ?`).bindParams(
        'queued', initialTelemetry, now, stageRunId, 'failed',
      ).execute();
      stageRun = await readStageRun(stageRunId);
      if (!stageRun) throw new Error(`Evidence evaluation retry ${oracle.oracleId} could not be registered.`);
    }
    if (stageRun.status === 'queued') await enqueueEvidenceEvaluation(stageRun);
  }
  return evidenceEvaluationView(actor.issueId, row.revision);
});

resolver.define('getCase', async ({ context }) => {
  const actor = await authorize(context as ResolverContext, 'read');
  const row = await readCase(actor.issueId);
  const latestIntake = await readLatestIntakeEvent(actor.issueId);
  const project = await readIssueProject(actor.issueId);
  const projectConfig = await readProjectConfig(project.id);
  const canManageConfiguration = actor.role === 'operator'
    || (actor.role === 'supervisor' && await userCanAdministerProject(project.id));
  const noticeFieldId = await discoverNoticeReferenceField(actor.issueId);
  return {
    case: row ? view(row, actor.role) : null,
    actorRole: actor.role,
    followUps: await readFollowUps(actor.issueId),
    history: await readHistory(actor.issueId),
    sourceManifests: await readSourceManifests(actor.issueId),
    intake: latestIntake ? {
      outcome: latestIntake.outcome,
      missing: JSON.parse(latestIntake.missing_json) as unknown,
      occurredAt: latestIntake.occurred_at,
    } : null,
    platformSpike: platformSpikeView(await readLatestPlatformSpike(actor.issueId)),
    evidenceAgent: evidenceAgentView(await readLatestEvidenceAgent(actor.issueId)),
    evidenceEvaluation: row ? await evidenceEvaluationView(actor.issueId, row.revision) : null,
    automationSetup: {
      project,
      enabled: projectConfig?.enabled === 1,
      configuredNoticeFieldId: projectConfig?.notice_field_id ?? null,
      discoveredNoticeFieldId: noticeFieldId,
      canManageConfiguration,
    },
    development: {
      recoveryTestEnabled: process.env.PCR_ENABLE_RECOVERY_TEST === 'true',
      platformSpikeEnabled: process.env.PCR_ENABLE_PLATFORM_SPIKE === 'true',
      evidenceAgentEnabled: process.env.PCR_ENABLE_EVIDENCE_AGENT === 'true',
      evidenceEvaluationEnabled: process.env.PCR_ENABLE_EVIDENCE_EVALUATION === 'true',
      openAiConfigured: Boolean(process.env.OPENAI_API_KEY),
    },
  };
});

resolver.define('injectPendingCorrection', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'test-recovery');
  requireRecoveryTestEnabled();
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('Initialize the synthetic case first.');
  requireExpectedRevision(row.revision, payloadObject(payload).expectedRevision);
  if (row.step !== 'missing') throw new Error('Reset the synthetic case before running the interrupted-recovery test.');
  const eventId = `recovery-probe-correction-r${row.revision}`;
  const registered = await registerEvidenceEvent(
    actor.issueId,
    eventId,
    'development-recovery-probe',
    'Controlled interrupted correction',
    'corrected',
    row.revision,
    actor.accountId,
    { fixture: 'final-replacement', lineId: 'L12', signedAmountCents: 10_000, recoveryProbe: true },
  );
  return {
    eventId,
    status: registered.row.status,
    priorRevision: registered.row.prior_revision,
    caseRevision: row.revision,
  };
});

resolver.define('runRecoveryTest', async ({ context }) => {
  const actor = await authorize(context as ResolverContext, 'test-recovery');
  requireRecoveryTestEnabled();
  await runRecovery();
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('The recovery test case could not be reloaded.');
  return view(row, actor.role);
});

resolver.define('initialize', async ({ context }) => {
  const actor = await authorize(context as ResolverContext, 'initialize');
  if (await readCase(actor.issueId)) throw new Error('This case already exists. Reset requires explicit confirmation.');
  const proof = proofFor('missing', actor.issueId, 1);
  await sql.prepare(`INSERT INTO correction_case_control
    (issue_id, revision, step, proof_status, approval_status, approved_revision, approved_hash,
     projection_status, proof_hash, proof_json) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`).bindParams(
    actor.issueId, 1, 'missing', proof.status, 'unapproved', 'not-requested', proof.inputHash, JSON.stringify(proof),
  ).execute();
  await persistProofRevision(actor.issueId, proof);
  const baseline = await registerEvidenceEvent(
    actor.issueId,
    'synthetic-baseline-v1',
    'synthetic-case',
    'Submitted claims, payer notice, and initial payment activity',
    'missing',
    0,
    actor.accountId,
    { fixture: 'baseInput', inventoryLines: 13, replacementAdjustments: 11 },
  );
  await sql.prepare('UPDATE correction_source_events SET status = ?, resulting_revision = ? WHERE event_key = ?')
    .bindParams('applied', 1, baseline.row.event_key).execute();
  await registerSyntheticManifests(actor.issueId, actor.accountId);
  await appendAudit(actor.issueId, 1, 'case-initialized', actor.accountId, { synthetic: true });
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('Initialized case could not be reloaded.');
  return view(row, actor.role);
});

resolver.define('addCorrection', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'record-evidence');
  return updateStep(actor.issueId, 'corrected', ['missing'], payloadObject(payload).expectedRevision, actor.accountId, actor.role, {
    eventId: 'synthetic-final-correction-v1',
    sourceType: 'payment-activity',
    sourceName: 'Final replacement payment activity',
    payload: { fixture: 'final-replacement', lineId: 'L12', signedAmountCents: 10_000 },
  });
});

resolver.define('addReversal', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'record-evidence');
  return updateStep(actor.issueId, 'reversed', ['corrected'], payloadObject(payload).expectedRevision, actor.accountId, actor.role, {
    eventId: 'synthetic-late-reversal-v1',
    sourceType: 'payment-activity',
    sourceName: 'Late reversal payment activity',
    payload: { fixture: 'late-reversal', lineId: 'L07', signedAmountCents: -10_000, reverses: 'replacement-L07' },
  });
});

resolver.define('challenge', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'challenge');
  return updateStep(actor.issueId, 'challenged', ['missing', 'corrected', 'reversed'], payloadObject(payload).expectedRevision, actor.accountId, actor.role, {
    eventId: 'synthetic-payer-clarification-v1',
    sourceType: 'payer-notice',
    sourceName: 'Payer clarification notice',
    payload: { fixture: 'conflicting-scope', effectiveFrom: '2026-09-30', effectiveThrough: '2026-10-31' },
  });
});

resolver.define('recordFollowUp', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'record-follow-up');
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('Initialize the synthetic case first.');
  const proof = view(row, actor.role).proof;
  const raw = payloadObject(payload);
  const input = validateFollowUp({
    expectedRevision: raw.expectedRevision,
    outcome: raw.outcome,
    nextReviewDate: raw.nextReviewDate,
    note: raw.note,
    lineIds: raw.lineIds,
  }, proof);
  const followUpId = randomUUID();
  const occurredAt = new Date().toISOString();
  await sql.prepare(`INSERT INTO correction_payer_followups
    (followup_id, issue_id, revision, outcome, next_review_date, note, line_ids_json, actor_id, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
    followUpId, actor.issueId, input.expectedRevision, input.outcome, input.nextReviewDate, input.note,
    JSON.stringify(input.lineIds), actor.accountId, occurredAt,
  ).execute();
  await appendAudit(actor.issueId, input.expectedRevision, 'payer-follow-up-recorded', actor.accountId, {
    followUpId,
    outcome: input.outcome,
    nextReviewDate: input.nextReviewDate,
    lineIds: input.lineIds,
    financialResultChanged: false,
  });
  return {
    followUpId,
    revision: input.expectedRevision,
    outcome: input.outcome,
    nextReviewDate: input.nextReviewDate,
    note: input.note,
    lineIds: input.lineIds,
    actorId: actor.accountId,
    occurredAt,
  } satisfies FollowUpView;
});

resolver.define('approve', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'approve');
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('Initialize the synthetic case first.');
  const proof = view(row, actor.role).proof;
  const input = payloadObject(payload);
  requireExactApproval(proof, input.expectedRevision, input.proofHash);
  if (row.approval_status === 'approved') return view(row, actor.role);

  const result = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_case_control SET approval_status = ?,
    approved_revision = ?, approved_hash = ?, projection_status = ?
    WHERE issue_id = ? AND revision = ? AND proof_hash = ? AND proof_status = ?`).bindParams(
    'approved', row.revision, proof.inputHash, 'pending', actor.issueId, row.revision, proof.inputHash, 'eligible',
  ).execute();
  if (result.rows.affectedRows !== 1) throw new Error('Approval is stale. Refresh the case before trying again.');
  await sql.prepare(`INSERT IGNORE INTO correction_jira_effects
    (effect_id, issue_id, revision, effect_type, status, attempt, details_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
    `${actor.issueId}:${row.revision}:approved`, actor.issueId, row.revision, 'project-approved-closure',
    'pending', 0, JSON.stringify({ proofHash: proof.inputHash }), new Date().toISOString(),
  ).execute();
  await appendApprovalHistory(actor.issueId, row.revision, proof.inputHash, 'approved', actor.accountId, 'Supervisor approved exact proof revision and fingerprint.');
  await appendAudit(actor.issueId, row.revision, 'proof-approved', actor.accountId, { proofHash: proof.inputHash });
  const updated = await readCase(actor.issueId);
  if (!updated) throw new Error('Approved case could not be reloaded.');
  return view(updated, actor.role);
});

resolver.define('reset', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'reset');
  const row = await readCase(actor.issueId);
  if (!row) throw new Error('There is no case to reset.');
  const input = payloadObject(payload);
  requireExpectedRevision(row.revision, input.expectedRevision);
  if (input.confirmation !== 'RESET CASE') throw new Error('Reset requires the exact confirmation RESET CASE.');

  const nextRevision = row.revision + 1;
  const proof = proofFor('missing', actor.issueId, nextRevision);
  const wasApproved = row.approval_status === 'approved';
  const next = invalidatedStates(wasApproved);
  const result = await sql.prepare<UpdateQueryResponse>(`UPDATE correction_case_control SET revision = ?, step = ?,
    proof_status = ?, approval_status = ?, projection_status = ?, proof_hash = ?, proof_json = ?
    WHERE issue_id = ? AND revision = ?`).bindParams(
    nextRevision, 'missing', proof.status, next.approvalStatus, next.projectionStatus, proof.inputHash,
    JSON.stringify(proof), actor.issueId, row.revision,
  ).execute();
  if (result.rows.affectedRows !== 1) throw new Error('Case changed while reset ran. Refresh and retry.');
  await persistProofRevision(actor.issueId, proof);
  if (wasApproved && row.approved_revision !== null && row.approved_hash) {
    await appendApprovalHistory(actor.issueId, row.approved_revision, row.approved_hash, 'invalidated', actor.accountId, `Authorized reset created revision ${nextRevision}`);
    await queueReopenEffect(actor.issueId, nextRevision, proof.inputHash, row.approved_revision);
  }
  await appendAudit(actor.issueId, nextRevision, 'case-reset', actor.accountId, { priorRevision: row.revision, confirmation: true });
  const updated = await readCase(actor.issueId);
  if (!updated) throw new Error('Reset case could not be reloaded.');
  return view(updated, actor.role);
});

resolver.define('setRole', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'manage-roles');
  const input = payloadObject(payload);
  if (typeof input.accountId !== 'string' || input.accountId.length < 1 || input.accountId.length > 128 || !isAppRole(input.role)) {
    throw new Error('A valid Atlassian account and app role are required.');
  }
  const changedAt = new Date().toISOString();
  await sql.prepare(`INSERT INTO correction_actor_roles (account_id, app_role, granted_by, granted_at) VALUES (?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE app_role = ?, granted_by = ?, granted_at = ?`).bindParams(
    input.accountId, input.role, actor.accountId, changedAt, input.role, actor.accountId, changedAt,
  ).execute();
  const row = await readCase(actor.issueId);
  await appendAudit(actor.issueId, row?.revision ?? 0, 'role-mapped', actor.accountId, { targetAccountId: input.accountId, role: input.role });
  return { accountId: input.accountId, role: input.role };
});

resolver.define('registerSourceManifest', async ({ payload, context }) => {
  const actor = await authorize(context as ResolverContext, 'register-source');
  const manifest = validateSourceManifest(payloadObject(payload).manifest);
  await registerSourceManifest(actor.issueId, manifest, actor.accountId);
  const row = await readCase(actor.issueId);
  await appendAudit(actor.issueId, row?.revision ?? 0, 'source-manifest-registered', actor.accountId, {
    sourceId: manifest.sourceId,
    sourceKind: manifest.sourceKind,
    sourceVersion: manifest.sourceVersion,
    contentHash: manifest.contentHash,
  });
  return manifest;
});

resolver.define('loadSyntheticSourceManifests', async ({ context }) => {
  const actor = await authorize(context as ResolverContext, 'register-source');
  await registerSyntheticManifests(actor.issueId, actor.accountId);
  const row = await readCase(actor.issueId);
  await appendAudit(actor.issueId, row?.revision ?? 0, 'synthetic-source-manifests-loaded', actor.accountId, {
    sourceIds: (await readSourceManifests(actor.issueId)).map((item) => item.sourceId),
  }, `synthetic-source-manifests:${actor.issueId}`);
  return readSourceManifests(actor.issueId);
});

resolver.define('configureProjectAutomation', async ({ payload, context }) => {
  const actor = await authorizeProjectConfiguration(context as ResolverContext);
  const input = payloadObject(payload);
  if (typeof input.projectId !== 'string' || !/^\d{1,18}$/.test(input.projectId)
    || typeof input.projectKey !== 'string' || !/^[A-Z][A-Z0-9_-]{1,63}$/i.test(input.projectKey)
    || typeof input.noticeFieldId !== 'string' || !/^customfield_\d+$/.test(input.noticeFieldId)
    || typeof input.enabled !== 'boolean') {
    throw new Error('Project, notice-reference field, and enabled state are required.');
  }
  const currentProject = actor.project;
  if (input.projectId !== currentProject.id || input.projectKey.toUpperCase() !== currentProject.key.toUpperCase()) {
    throw new Error('Configure automation from an issue in the same Jira project.');
  }
  const configuredAt = new Date().toISOString();
  await sql.prepare(`INSERT INTO correction_project_config
    (project_id, project_key, enabled, notice_field_id, configured_by, configured_at)
    VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE project_key = ?, enabled = ?, notice_field_id = ?,
    configured_by = ?, configured_at = ?`).bindParams(
    input.projectId, input.projectKey.toUpperCase(), input.enabled ? 1 : 0, input.noticeFieldId, actor.accountId, configuredAt,
    input.projectKey.toUpperCase(), input.enabled ? 1 : 0, input.noticeFieldId, actor.accountId, configuredAt,
  ).execute();
  const row = await readCase(actor.issueId);
  await appendAudit(actor.issueId, row?.revision ?? 0, 'project-automation-configured', actor.accountId, {
    projectId: input.projectId,
    projectKey: input.projectKey.toUpperCase(),
    enabled: input.enabled,
    noticeFieldId: input.noticeFieldId,
  });
  return { projectId: input.projectId, projectKey: input.projectKey.toUpperCase(), enabled: input.enabled, noticeFieldId: input.noticeFieldId };
});

export async function handleIssueUpdated(event: JiraIssueUpdatedEvent): Promise<void> {
  if (!shouldProcessJiraUpdatedEvent(event.eventType, event.selfGenerated)) return;
  const change = intakeStatusChange(event);
  if (!change) return;
  const issue = event.issue && typeof event.issue === 'object' ? event.issue as Record<string, unknown> : null;
  const fields = issue?.fields && typeof issue.fields === 'object' ? issue.fields as Record<string, unknown> : null;
  const project = fields?.project && typeof fields.project === 'object' ? fields.project as Record<string, unknown> : null;
  const issueId = typeof issue?.id === 'string' && /^\d{1,18}$/.test(issue.id) ? issue.id : null;
  const projectId = typeof project?.id === 'string' && /^\d{1,18}$/.test(project.id) ? project.id : null;
  if (!issueId || !projectId) return;

  await runMigration();
  const config = await readProjectConfig(projectId);
  const customFields = event.customFields && typeof event.customFields === 'object'
    ? event.customFields as Record<string, unknown> : {};
  const noticeReference = config
    ? customFieldText(customFields[config.notice_field_id]) ?? await fetchNoticeReference(issueId, config.notice_field_id)
    : null;
  const manifests = await readSourceManifests(issueId);
  const decision: IntakeDecision = evaluateIntakeTransition({
    projectOptedIn: config?.enabled === 1,
    changedField: change.field,
    fromStatus: change.from,
    toStatus: change.to,
    noticeReference,
    manifests,
  });
  if (decision.outcome === 'ignored') return;

  const timestampMillis = typeof event.timestamp === 'number' ? event.timestamp
    : typeof event.timestamp === 'string' && /^\d+$/.test(event.timestamp) ? Number(event.timestamp) : null;
  const occurredAt = timestampMillis !== null && Number.isFinite(timestampMillis)
    ? new Date(timestampMillis).toISOString() : new Date(0).toISOString();
  const actorId = typeof event.atlassianId === 'string' ? event.atlassianId : 'jira-event';
  const intakeEventId = contentHash({ issueId, projectId, occurredAt, change, noticeReference });
  const missing = decision.outcome === 'awaiting-inputs' ? decision.missing : [];
  const manifestIds = decision.outcome === 'eligible' ? decision.manifestSourceIds : [];
  const inserted = await sql.prepare<UpdateQueryResponse>(`INSERT IGNORE INTO correction_intake_events
    (intake_event_id, issue_id, project_id, from_status, to_status, notice_reference, outcome,
     missing_json, manifest_ids_json, actor_id, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bindParams(
    intakeEventId, issueId, projectId, change.from, change.to, noticeReference, decision.outcome,
    JSON.stringify(missing), JSON.stringify(manifestIds), actorId, occurredAt,
  ).execute();
  if (inserted.rows.affectedRows !== 1) return;
  const row = await readCase(issueId);
  await appendAudit(issueId, row?.revision ?? 0, decision.outcome === 'eligible' ? 'intake-qualified' : 'intake-awaiting-inputs', actorId, {
    intakeEventId,
    noticeReference,
    missing,
    manifestIds,
    modelCallsStarted: 0,
  });
}

export const handler = resolver.getDefinitions();
