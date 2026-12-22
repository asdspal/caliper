import type { AuditFinding, ShardSnapshot, TracePayload } from '../shared/types.ts';
import { AuditRunState, FindingSeverity, ShardBuildState, TraceRunState } from '../shared/enums.ts';
import { addHoursIso } from '../shared/canonical.ts';

export interface AuditEvaluationInput {
  shard: ShardSnapshot;
  trace: TracePayload | null;
  findings: AuditFinding[];
  audit_created_at: string;
  now: string;
  deadlineHours?: number;
  invalidInput?: boolean;
}

export interface AuditEvaluation {
  state: AuditRunState;
  findings: AuditFinding[];
  brief_text: string;
  counts: { INFO: number; WARN: number; BLOCK: number; total: number };
}

export function evaluateAudit(input: AuditEvaluationInput): AuditEvaluation {
  const findings = input.findings;
  const state = selectAuditState(input, findings);
  const counts = countFindings(findings);
  const briefText = synthesizeBrief({ state, shard: input.shard, trace: input.trace, findings, counts });
  return { state, findings, brief_text: briefText, counts };
}

export function selectAuditState(input: AuditEvaluationInput, findings: AuditFinding[]): AuditRunState {
  const { shard, trace } = input;
  if (
    input.invalidInput ||
    shard.state === ShardBuildState.FAILED ||
    shard.state === ShardBuildState.EMPTY ||
    (trace !== null && (trace.state === TraceRunState.REJECTED || trace.state === TraceRunState.FAILED))
  ) {
    return AuditRunState.FAILED;
  }
  if (trace === null) {
    const deadlineHours = input.deadlineHours ?? 24;
    const deadline = addHoursIso(input.audit_created_at, deadlineHours);
    if (new Date(input.now).getTime() >= new Date(deadline).getTime()) {
      return AuditRunState.UNTRACED;
    }
    return AuditRunState.EVALUATING;
  }
  if (trace.state !== TraceRunState.ACCEPTED) return AuditRunState.FAILED;
  if (findings.some((finding) => finding.severity === FindingSeverity.BLOCK)) {
    return AuditRunState.VIOLATION_BLOCKED;
  }
  if (shard.state === ShardBuildState.UNANCHORED || findings.some((f) => f.severity === FindingSeverity.WARN)) {
    return AuditRunState.PASSED_WITH_WARNINGS;
  }
  return AuditRunState.PASSED;
}

export function countFindings(findings: AuditFinding[]): {
  INFO: number;
  WARN: number;
  BLOCK: number;
  total: number;
} {
  const counts = { INFO: 0, WARN: 0, BLOCK: 0, total: findings.length };
  for (const finding of findings) {
    if (finding.severity === FindingSeverity.INFO) counts.INFO += 1;
    else if (finding.severity === FindingSeverity.WARN) counts.WARN += 1;
    else if (finding.severity === FindingSeverity.BLOCK) counts.BLOCK += 1;
  }
  return counts;
}

export function synthesizeBrief(input: {
  state: AuditRunState;
  shard: ShardSnapshot;
  trace: TracePayload | null;
  findings: AuditFinding[];
  counts: { INFO: number; WARN: number; BLOCK: number; total: number };
}): string {
  const { state, shard, trace, findings, counts } = input;
  const lines: string[] = [];
  lines.push(`Caliper deterministic audit brief`);
  lines.push(`State: ${state}`);
  lines.push(`Shard: ${shard.shard_id} (${shard.state})`);
  lines.push(`Commit: ${shard.commit_sha}`);
  lines.push(
    `Measured token estimate: repo=${shard.repo_token_est}, shard=${shard.shard_token_est}, reduction=${shard.reduction_pct.toFixed(1)}%`,
  );
  lines.push(`ADR anchored: ${shard.adr_constraints.length > 0 ? 'yes' : 'no'}`);
  if (shard.adr_constraints.length > 0) {
    for (const constraint of shard.adr_constraints) lines.push(`ADR constraint: ${constraint}`);
  }
  if (trace === null) {
    lines.push('Trace: none supplied');
  } else {
    lines.push(
      `Trace: ${trace.trace_id} state=${trace.state} agent=${trace.agent_name} steps=${trace.steps.length} tests=${trace.tests_run.length}`,
    );
  }
  lines.push(`Findings: total=${counts.total} INFO=${counts.INFO} WARN=${counts.WARN} BLOCK=${counts.BLOCK}`);
  for (const finding of findings) {
    lines.push(
      `- [${finding.severity}] ${finding.code} target=${finding.target_path ?? 'none'} evidence=${finding.evidence_ref} id=${finding.finding_id}: ${finding.message}`,
    );
  }
  if (findings.length === 0) lines.push('- No findings recorded.');
  if (state === AuditRunState.VIOLATION_BLOCKED) {
    lines.push('Next step: review evidence and request a named human override or return to the agent.');
  } else if (state === AuditRunState.EVALUATING) {
    lines.push('Next step: await trace evidence before the missing-trace deadline.');
  } else if (state === AuditRunState.UNTRACED) {
    lines.push('Next step: missing-trace deadline expired without an accepted trace.');
  }
  return lines.join('\n');
}
