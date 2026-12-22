import type {
  A2AJobState,
  AuditRunState,
  BriefSource,
  DataMode,
  FindingSeverity,
  OverrideState,
  ShardBuildState,
  TraceRunState,
} from './enums.ts';

export type SourceMode = 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
export type ServiceFallback = 'TWG_FALLBACK' | 'DEV_FALLBACK' | 'FORGE_LLM_FALLBACK';

export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  correlation_id: string;
}

export type AuthContext =
  | { kind: 'user'; accountId: string; cloudId?: string; isSiteAdmin?: boolean }
  | { kind: 'webhook'; installationId: string; eventId: string; cloudId?: string }
  | { kind: 'app'; accountId?: string }
  | { kind: 'anonymous' };

export interface OrgContextBundle {
  issue_key: string;
  issue_ari: string;
  adr_aris: string[];
  adr_constraints: string[];
  owning_team_id: string | null;
  forbidden_team_paths: string[];
  goal_aris: string[];
  anchored: boolean;
  source_mode: SourceMode;
}

export interface ShardSnapshot {
  shard_id: string;
  issue_key: string;
  repo_slug: string;
  commit_sha: string;
  state: ShardBuildState;
  allowed_files: string[];
  forbidden_files: string[];
  symbol_anchors: string[];
  adr_constraints: string[];
  repo_token_est: number;
  shard_token_est: number;
  reduction_pct: number;
  shard_hash: string;
  created_at: string;
}

export interface TraceStep {
  step_idx: number;
  tool: string;
  target_path: string | null;
  status: 'OK' | 'ERROR';
  error_code: string | null;
  tokens: number;
}

export interface TracePayload {
  trace_id: string;
  issue_key: string;
  pr_id: string;
  commit_sha: string;
  agent_name: string;
  trace_digest: string;
  state: TraceRunState;
  steps: TraceStep[];
  files_touched: string[];
  tests_run: string[];
  tokens_used: number;
  received_at: string;
  rejection_reason?: string;
}

export interface AuditFinding {
  finding_id: string;
  code: string;
  severity: FindingSeverity;
  target_path: string | null;
  evidence_ref: string;
  message: string;
}

export interface AuditRun {
  audit_id: string;
  issue_key: string;
  pr_id: string;
  commit_sha: string;
  shard_id: string;
  trace_id: string | null;
  state: AuditRunState;
  findings: AuditFinding[];
  brief_text: string;
  brief_source: BriefSource;
  is_latest: boolean;
  created_at: string;
  superseded_by_audit_id: string | null;
}

export interface OverrideRequest {
  override_id: string;
  audit_id: string;
  requested_by: string;
  decided_by: string | null;
  rationale: string;
  state: OverrideState;
  created_at: string;
  decided_at: string | null;
}

export interface A2AJobRecord {
  job_id: string;
  audit_id: string | null;
  endpoint_url: string | null;
  state: A2AJobState;
  created_at: string;
  updated_at: string;
  request_digest: string;
  response_digest: string | null;
  error_code: string | null;
}

export interface WorkspaceConfig {
  llm_enabled: boolean;
  llm_token_cap: number;
  bitbucket_base_url: string;
  a2a_endpoint_url: string;
  a2a_allowed_hosts: string[];
}

export interface SeedMeta {
  seed_key: string;
  seed_version: string;
  mode: DataMode;
  completed: boolean;
  updated_at: string;
}

export interface RepoFile {
  path: string;
  content: string;
  size?: number;
}

export interface DependencyGraph {
  repo_slug: string;
  issue_key?: string;
  commit_sha?: string;
  files: RepoFile[];
  fileMap: Map<string, RepoFile>;
  edges: Map<string, string[]>;
  reverseEdges: Map<string, string[]>;
  symbols: Map<string, string[]>;
  symbol_anchors: string[];
  issue_component_path_hints: string[];
  issue_path_hints: string[];
}

export interface PageInfo {
  cursor?: string;
  limit?: number;
}

export interface AuditRunInternal extends AuditRun {
  commit_timestamp_ms: number;
  commit_timestamp_source: 'LIVE' | 'FIXTURE' | 'MISSING_ZERO';
  data_mode: DataMode;
  integrity_events_json: string;
  integrity_hash: string;
}
