---
name: trace-anomaly-audit
description: Inspect a Caliper execution trace against a bounded task code shard using deterministic boundary diff and loop-detection rules.
allowed-tools: get_task_code_shard submit_execution_trace get_audit_brief
---

# Trace anomaly audit skill

Use this skill with another agent to inspect a Caliper execution trace against a bounded shard.

## Stable contracts

1. Fetch the shard with `get_task_code_shard({ "issue_key": "<KEY>", "commit_sha": "<SHA>" })`. The response is a `ShardSnapshot` with `state`, `allowed_files`, `forbidden_files`, `adr_constraints`, `shard_token_est`, `repo_token_est`, `reduction_pct`, and `shard_hash`.
2. Submit the trace with `submit_execution_trace`. Required fields: `issue_key`, `pr_id`, `commit_sha`, `agent_name`, `steps[]`, `files_touched[]`, `tests_run[]`, `tokens_used`. Each step has `step_idx`, `tool`, `target_path`, `status` (`OK` or `ERROR`), `error_code`, and `tokens`. If a source payload uses `tool_calls`, map each item to a canonical step before submission; do not add `tool_calls` to the public payload.
3. Read the result with `get_audit_brief({ "issue_key": "<KEY>", "pr_id": "<PR>" })`.

## Deterministic checks

- Boundary diff: forbidden paths win over allowed paths. Valid out-of-shard paths emit `OUT_OF_SHARD` (WARN). Forbidden paths emit `FORBIDDEN_TEAM_BOUNDARY` (BLOCK). Invalid paths (NUL, absolute, drive-prefixed, `..`) emit `INVALID_TRACE_PATH` (BLOCK). Allowed paths emit no finding.
- Repeated failing tool calls: group `ERROR` steps by `(tool, normalized target_path or null, error_code)`; count >= 3 emits one `REPEATED_TOOL_FAILURE` (WARN).
- File edit thrash: group successful `OK` mutating steps (`write_file`, `edit_file`, `apply_patch`, `create_file`, `delete_file`, `move_file`) by normalized path; count >= 4 emits `FILE_EDIT_THRASH` (WARN).
- Changed code without tests: a successful mutating step on `.ts`, `.tsx`, `.js`, `.jsx`, or `.py` with no non-empty `tests_run` entry emits `CODE_CHANGED_WITHOUT_TESTS` (BLOCK).

## Reporting

Report only finding codes, severities, evidence references, and the persisted audit state. A finalized audit is immutable; a later trace for the same commit is retained unattached and returns `AUDIT_ALREADY_FINALIZED_FOR_COMMIT`. Missing traces do not pass: before the 24-hour deadline the audit remains `EVALUATING`, then becomes `UNTRACED`.
