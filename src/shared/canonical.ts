import { createHash } from 'node:crypto';

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const next = record[key];
      if (next !== undefined) sorted[key] = sortValue(next);
    }
    return sorted;
  }
  return value;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function nowIso(now: Date | string = new Date()): string {
  return typeof now === 'string' ? now : now.toISOString();
}

export function addSecondsIso(baseIso: string, seconds: number): string {
  return new Date(new Date(baseIso).getTime() + seconds * 1000).toISOString();
}

export function addHoursIso(baseIso: string, hours: number): string {
  return addSecondsIso(baseIso, hours * 3600);
}

export function addDaysIso(baseIso: string, days: number): string {
  return addSecondsIso(baseIso, days * 86400);
}

export function isAfter(nowIsoValue: string, deadlineIso: string): boolean {
  return new Date(nowIsoValue).getTime() >= new Date(deadlineIso).getTime();
}

export function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${sha256Hex(parts.join('\u0000')).slice(0, 24)}`;
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
