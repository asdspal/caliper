# Caliper MCP workflow for external coding agents

Use this skill from Cursor, Claude Code, Rovo Dev, or any MCP client connected to Caliper. The managed MCP endpoint and OAuth consent remain subject to the live SPK-03 connection check; do not assume a particular endpoint URL is verified until that call succeeds.

## Authorization

Every tool requires the runtime-provided signed-in user principal (`principal.accountId`). Missing, app-only, or webhook identity is denied with `AUTH_FORBIDDEN`. The caller must be able to view the Jira issue. Identity is never accepted from tool arguments.

## 1. Fetch a bounded task shard

Call `get_task_code_shard`:

```json
{ "issue_key": "CAL-104", "commit_sha": "7ac1e92d4f0b3c5a6e7d8f9a0b1c2d3e4f5a6b7c" }
```

`commit_sha` is optional in FIXTURE mode; in LIVE mode an omitted value resolves the default branch HEAD when available. The response is a `ShardSnapshot` containing `shard_id`, `state` (`QUEUED`, `BUILDING`, `COMPLETED`, `UNANCHORED`, `EMPTY`, `FAILED`), `allowed_files`, `forbidden_files`, `symbol_anchors`, `adr_constraints`, `repo_token_est`, `shard_token_est`, `reduction_pct`, `shard_hash`, and `created_at`. `UNANCHORED` means no ADR anchored the context; `EMPTY` means no files were selected. Do not treat either as complete context.

## 2. Submit an execution trace

Call `submit_execution_trace` with exactly these fields:

```json
{
  "issue_key": "CAL-104",
  "pr_id": "84",
  "commit_sha": "7ac1e92d4f0b3c5a6e7d8f9a0b1c2d3e4f5a6b7c",
  "agent_name": "cursor",
  "steps": [
    { "step_idx": 0, "tool": "edit_file", "target_path": "src/auth/middleware.ts", "status": "OK", "error_code": null, "tokens": 80 }
  ],
  "files_touched": ["src/auth/middleware.ts"],
  "tests_run": ["npm test -- auth"],
  "tokens_used": 80
}
```

Do not send `tool_calls`; map source tool calls into `steps[]` first. The trace payload maximum is 262,144 serialized bytes. Malformed shapes return `INVALID_ARGUMENT` and are stored as `REJECTED`. Same-digest replay returns the existing trace and audit with HTTP 200. A new digest for a commit whose audit is already finalized is persisted as `ACCEPTED` lineage only and returns HTTP 409 with `code: "AUDIT_ALREADY_FINALIZED_FOR_COMMIT"` and `existing_audit`; it never rewrites the finalized audit.

## 3. Query audit results

- `audit_pr_against_shard` accepts `{ issue_key, pr_id, commit_sha, changed_files[] }` and returns the commit-keyed `AuditRun`.
- `get_audit_brief` accepts `{ issue_key, pr_id }` and returns `{ audit_id, state, brief_source, brief_text, findings }`.
- `list_violation_events` accepts optional `issue_key`, `severity` (`WARN` or `BLOCK`), opaque `cursor`, and `limit` (1–100, default 25) and returns `{ events, next_cursor }` ordered by `created_at DESC, audit_id DESC`.

## Failure handling

Typed `Problem` responses use `{ type, title, status, code, detail, correlation_id }` with codes including `AUTH_UNAUTHENTICATED`, `AUTH_FORBIDDEN`, `INVALID_ARGUMENT`, `NOT_FOUND`, `CONFLICT`, `PAYLOAD_TOO_LARGE`, `DEPENDENCY_TIMEOUT`, `STORAGE_ERROR`, and `AUDIT_ALREADY_FINALIZED_FOR_COMMIT`. Errors never include stack traces, credentials, issue text, or repository contents. Do not retry a 409 as if it were a transient failure; submit a new commit for a new audit.
