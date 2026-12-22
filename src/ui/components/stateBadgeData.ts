export interface StateBadgeMeta {
  symbol: string;
  label: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
}

export const STATE_BADGE_META: Readonly<Record<string, StateBadgeMeta>> = {
  QUEUED: { symbol: '○', label: 'Queued', tone: 'neutral' },
  BUILDING: { symbol: '◐', label: 'Building', tone: 'info' },
  COMPLETED: { symbol: '✓', label: 'Completed', tone: 'success' },
  UNANCHORED: { symbol: '!', label: 'Unanchored', tone: 'warning' },
  EMPTY: { symbol: '∅', label: 'Empty', tone: 'warning' },
  FAILED: { symbol: '✕', label: 'Failed', tone: 'danger' },
  RECEIVED: { symbol: '↓', label: 'Received', tone: 'neutral' },
  VALIDATING: { symbol: '◐', label: 'Validating', tone: 'info' },
  ACCEPTED: { symbol: '✓', label: 'Accepted', tone: 'success' },
  REJECTED: { symbol: '✕', label: 'Rejected', tone: 'danger' },
  SUPERSEDED: { symbol: '↷', label: 'Superseded', tone: 'neutral' },
  PENDING: { symbol: '○', label: 'Pending', tone: 'neutral' },
  EVALUATING: { symbol: '◐', label: 'Evaluating', tone: 'info' },
  PASSED: { symbol: '✓', label: 'Passed', tone: 'success' },
  PASSED_WITH_WARNINGS: { symbol: '⚠', label: 'Passed with warnings', tone: 'warning' },
  UNTRACED: { symbol: '?', label: 'Untraced', tone: 'warning' },
  VIOLATION_BLOCKED: { symbol: '⛔', label: 'Violation blocked', tone: 'danger' },
  OVERRIDE_APPROVED: { symbol: '✔', label: 'Override approved', tone: 'success' },
  ABORTED: { symbol: '■', label: 'Aborted', tone: 'danger' },
  REQUESTED: { symbol: '○', label: 'Requested', tone: 'neutral' },
  APPROVED: { symbol: '✓', label: 'Approved', tone: 'success' },
  EXPIRED: { symbol: '⌛', label: 'Expired', tone: 'warning' },
  WITHDRAWN: { symbol: '↩', label: 'Withdrawn', tone: 'neutral' },
  DISPATCHED: { symbol: '→', label: 'Dispatched', tone: 'info' },
  STREAMING: { symbol: '◐', label: 'Streaming', tone: 'info' },
  SKIPPED: { symbol: '–', label: 'Skipped', tone: 'neutral' },
  DETERMINISTIC: { symbol: '§', label: 'Deterministic', tone: 'neutral' },
  FORGE_LLM: { symbol: '✦', label: 'Forge LLM', tone: 'info' },
  FORGE_LLM_FALLBACK: { symbol: '↩', label: 'Forge LLM fallback', tone: 'warning' },
  LIVE: { symbol: '●', label: 'Live', tone: 'info' },
  FIXTURE: { symbol: '◇', label: 'Fixture', tone: 'neutral' },
  INFO: { symbol: 'ℹ', label: 'Info', tone: 'info' },
  WARN: { symbol: '⚠', label: 'Warning', tone: 'warning' },
  BLOCK: { symbol: '⛔', label: 'Block', tone: 'danger' },
};

export function getStateBadgeMeta(state: string): StateBadgeMeta {
  return STATE_BADGE_META[state] ?? { symbol: '?', label: state, tone: 'neutral' };
}
