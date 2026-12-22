export const ShardBuildState = {
  QUEUED: 'QUEUED',
  BUILDING: 'BUILDING',
  COMPLETED: 'COMPLETED',
  UNANCHORED: 'UNANCHORED',
  EMPTY: 'EMPTY',
  FAILED: 'FAILED',
} as const;
export type ShardBuildState = (typeof ShardBuildState)[keyof typeof ShardBuildState];

export const TraceRunState = {
  RECEIVED: 'RECEIVED',
  VALIDATING: 'VALIDATING',
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  FAILED: 'FAILED',
  SUPERSEDED: 'SUPERSEDED',
} as const;
export type TraceRunState = (typeof TraceRunState)[keyof typeof TraceRunState];

export const AuditRunState = {
  PENDING: 'PENDING',
  EVALUATING: 'EVALUATING',
  PASSED: 'PASSED',
  PASSED_WITH_WARNINGS: 'PASSED_WITH_WARNINGS',
  UNTRACED: 'UNTRACED',
  VIOLATION_BLOCKED: 'VIOLATION_BLOCKED',
  OVERRIDE_APPROVED: 'OVERRIDE_APPROVED',
  FAILED: 'FAILED',
  ABORTED: 'ABORTED',
  SUPERSEDED: 'SUPERSEDED',
} as const;
export type AuditRunState = (typeof AuditRunState)[keyof typeof AuditRunState];

export const OverrideState = {
  REQUESTED: 'REQUESTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED',
  WITHDRAWN: 'WITHDRAWN',
} as const;
export type OverrideState = (typeof OverrideState)[keyof typeof OverrideState];

export const A2AJobState = {
  DISPATCHED: 'DISPATCHED',
  STREAMING: 'STREAMING',
  COMPLETED: 'COMPLETED',
  SKIPPED: 'SKIPPED',
  FAILED: 'FAILED',
  ABORTED: 'ABORTED',
} as const;
export type A2AJobState = (typeof A2AJobState)[keyof typeof A2AJobState];

export const BriefSource = {
  DETERMINISTIC: 'DETERMINISTIC',
  FORGE_LLM: 'FORGE_LLM',
  FORGE_LLM_FALLBACK: 'FORGE_LLM_FALLBACK',
} as const;
export type BriefSource = (typeof BriefSource)[keyof typeof BriefSource];

export const DataMode = {
  LIVE: 'LIVE',
  FIXTURE: 'FIXTURE',
} as const;
export type DataMode = (typeof DataMode)[keyof typeof DataMode];

export const FindingSeverity = {
  INFO: 'INFO',
  WARN: 'WARN',
  BLOCK: 'BLOCK',
} as const;
export type FindingSeverity = (typeof FindingSeverity)[keyof typeof FindingSeverity];

export const FROZEN_ENUMS = {
  ShardBuildState,
  TraceRunState,
  AuditRunState,
  OverrideState,
  A2AJobState,
  BriefSource,
  DataMode,
  FindingSeverity,
} as const;

export type StateMachineName =
  | 'ShardBuild'
  | 'TraceRun'
  | 'AuditRun'
  | 'OverrideRequest'
  | 'A2AConnectorJob';

type Transition = readonly [string, string];

interface StateMachineDefinition {
  readonly initial: string;
  readonly terminal: readonly string[];
  readonly transitions: readonly Transition[];
}

export const STATE_MACHINES: Readonly<Record<StateMachineName, StateMachineDefinition>> = {
  ShardBuild: {
    initial: ShardBuildState.QUEUED,
    terminal: [
      ShardBuildState.COMPLETED,
      ShardBuildState.UNANCHORED,
      ShardBuildState.EMPTY,
      ShardBuildState.FAILED,
    ],
    transitions: [
      [ShardBuildState.QUEUED, ShardBuildState.BUILDING],
      [ShardBuildState.QUEUED, ShardBuildState.FAILED],
      [ShardBuildState.BUILDING, ShardBuildState.COMPLETED],
      [ShardBuildState.BUILDING, ShardBuildState.UNANCHORED],
      [ShardBuildState.BUILDING, ShardBuildState.EMPTY],
      [ShardBuildState.BUILDING, ShardBuildState.FAILED],
    ],
  },
  TraceRun: {
    initial: TraceRunState.RECEIVED,
    terminal: [TraceRunState.REJECTED, TraceRunState.FAILED, TraceRunState.SUPERSEDED],
    transitions: [
      [TraceRunState.RECEIVED, TraceRunState.VALIDATING],
      [TraceRunState.VALIDATING, TraceRunState.ACCEPTED],
      [TraceRunState.VALIDATING, TraceRunState.REJECTED],
      [TraceRunState.VALIDATING, TraceRunState.FAILED],
      [TraceRunState.ACCEPTED, TraceRunState.SUPERSEDED],
    ],
  },
  AuditRun: {
    initial: AuditRunState.PENDING,
    terminal: [AuditRunState.FAILED, AuditRunState.ABORTED, AuditRunState.SUPERSEDED],
    transitions: [
      [AuditRunState.PENDING, AuditRunState.EVALUATING],
      [AuditRunState.PENDING, AuditRunState.ABORTED],
      [AuditRunState.PENDING, AuditRunState.SUPERSEDED],
      [AuditRunState.EVALUATING, AuditRunState.PASSED],
      [AuditRunState.EVALUATING, AuditRunState.PASSED_WITH_WARNINGS],
      [AuditRunState.EVALUATING, AuditRunState.UNTRACED],
      [AuditRunState.EVALUATING, AuditRunState.VIOLATION_BLOCKED],
      [AuditRunState.EVALUATING, AuditRunState.FAILED],
      [AuditRunState.EVALUATING, AuditRunState.SUPERSEDED],
      [AuditRunState.PASSED, AuditRunState.SUPERSEDED],
      [AuditRunState.PASSED_WITH_WARNINGS, AuditRunState.SUPERSEDED],
      [AuditRunState.UNTRACED, AuditRunState.SUPERSEDED],
      [AuditRunState.VIOLATION_BLOCKED, AuditRunState.OVERRIDE_APPROVED],
      [AuditRunState.VIOLATION_BLOCKED, AuditRunState.SUPERSEDED],
      [AuditRunState.OVERRIDE_APPROVED, AuditRunState.SUPERSEDED],
    ],
  },
  OverrideRequest: {
    initial: OverrideState.REQUESTED,
    terminal: [
      OverrideState.APPROVED,
      OverrideState.REJECTED,
      OverrideState.EXPIRED,
      OverrideState.WITHDRAWN,
    ],
    transitions: [
      [OverrideState.REQUESTED, OverrideState.APPROVED],
      [OverrideState.REQUESTED, OverrideState.REJECTED],
      [OverrideState.REQUESTED, OverrideState.EXPIRED],
      [OverrideState.REQUESTED, OverrideState.WITHDRAWN],
    ],
  },
  A2AConnectorJob: {
    initial: A2AJobState.DISPATCHED,
    terminal: [
      A2AJobState.COMPLETED,
      A2AJobState.SKIPPED,
      A2AJobState.FAILED,
      A2AJobState.ABORTED,
    ],
    transitions: [
      [A2AJobState.DISPATCHED, A2AJobState.STREAMING],
      [A2AJobState.DISPATCHED, A2AJobState.SKIPPED],
      [A2AJobState.DISPATCHED, A2AJobState.FAILED],
      [A2AJobState.STREAMING, A2AJobState.COMPLETED],
      [A2AJobState.STREAMING, A2AJobState.FAILED],
      [A2AJobState.STREAMING, A2AJobState.ABORTED],
    ],
  },
} as const;

export function isKnownState(machine: StateMachineName, state: unknown): boolean {
  if (typeof state !== 'string') return false;
  const definition = STATE_MACHINES[machine];
  if (state === definition.initial) return true;
  if (definition.terminal.includes(state)) return true;
  return definition.transitions.some(([from, to]) => from === state || to === state);
}

export function assertTransition(machine: StateMachineName, from: unknown, to: unknown): void {
  if (!isKnownState(machine, from) || !isKnownState(machine, to)) {
    throw new InvalidTransitionError(machine, from, to, 'unknown state');
  }
  const allowed = STATE_MACHINES[machine].transitions.some(
    ([edgeFrom, edgeTo]) => edgeFrom === from && edgeTo === to,
  );
  if (!allowed) {
    throw new InvalidTransitionError(machine, from, to, 'illegal transition');
  }
}

export class InvalidTransitionError extends Error {
  readonly machine: StateMachineName;
  readonly from: unknown;
  readonly to: unknown;
  readonly reason: string;

  constructor(machine: StateMachineName, from: unknown, to: unknown, reason: string) {
    super(`Invalid ${machine} transition: ${String(from)} -> ${String(to)} (${reason})`);
    this.name = 'InvalidTransitionError';
    this.machine = machine;
    this.from = from;
    this.to = to;
    this.reason = reason;
  }
}
