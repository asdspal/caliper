#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(new URL('..', import.meta.url).pathname);
const args = process.argv.slice(2);
const releaseGate = args.includes('--release-gate');
const evidenceDirIndex = args.indexOf('--evidence-dir');
const evidenceDir = evidenceDirIndex >= 0 ? args[evidenceDirIndex + 1] : 'plan/evidence';

const REQUIRED_FILES = [
  'manifest.yml',
  'package.json',
  'tsconfig.json',
  'README.md',
  'skills/caliper-mcp/SKILL.md',
  'resources/agent/system.md',
  'resources/skills/trace-anomaly-audit/SKILL.md',
  'scripts/verify_conformance.mjs',
  'src/shared/types.ts',
  'src/shared/enums.ts',
  'src/shared/errors.ts',
  'src/storage/sqlSchema.ts',
  'src/storage/repositories.ts',
  'src/config/workspaceConfig.ts',
  'src/fixtures/seedDemoData.ts',
  'src/twg/client.ts',
  'src/twg/contextResolver.ts',
  'src/bitbucket/client.ts',
  'src/bitbucket/webhookHandler.ts',
  'src/reposhard/graphBuilder.ts',
  'src/reposhard/slicer.ts',
  'src/reposhard/compressionMetrics.ts',
  'src/reposhard/shardService.ts',
  'src/relatetrace/normalizer.ts',
  'src/relatetrace/loopDetector.ts',
  'src/relatetrace/boundaryDiff.ts',
  'src/audit/stateMachine.ts',
  'src/audit/auditEngine.ts',
  'src/audit/llmBriefAdapter.ts',
  'src/audit/overrideService.ts',
  'src/audit/auditService.ts',
  'src/mcp/schemas.ts',
  'src/mcp/authGuard.ts',
  'src/mcp/handlers.ts',
  'src/rovo/agentActions.ts',
  'src/rovo/a2aConnector.ts',
  'src/ui/resolvers.ts',
  'src/ui/JiraIssuePanel.tsx',
  'src/ui/PrAuditGlance.tsx',
  'src/ui/AdminPage.tsx',
  'src/ui/components/StateBadge.tsx',
  'tests/fixtures/sample_repo.json',
  'tests/fixtures/sample_traces.json',
  'tests/s1_storage_and_seed.test.ts',
  'tests/s2_reposhard_and_twg.test.ts',
  'tests/s3_relatetrace_and_audit.test.ts',
  'tests/s4_mcp_actions.test.ts',
  'tests/s5_rovo_and_a2a.test.ts',
  'tests/s6_ui_resolvers.test.ts',
];

const findings = [];
const addFinding = (code, detail) => findings.push({ code, detail });

for (const file of REQUIRED_FILES) {
  if (!existsSync(join(root, file))) addFinding('MISSING_FILE', file);
}

const manifestPath = join(root, 'manifest.yml');
if (existsSync(manifestPath)) {
  const manifest = readFileSync(manifestPath, 'utf8');
  const requiredManifestTokens = [
    'read:jira-work',
    'read:confluence-content',
    'api.bitbucket.org',
    'read:teamwork-graph',
    'storage:app',
    'rovo:mcp',
    'rovo:agent',
    'rovo:skill',
    'rovo:agentConnector',
    'rovo:',
    'get_task_code_shard',
    'submit_execution_trace',
    'fetch_shard_summary',
    'explain_audit_violations',
    'draft_pr_review_comment',
    'request_override_note',
    'scheduledTrigger',
    'bitbucket:pullRequest',
  ];
  for (const token of requiredManifestTokens) {
    if (!manifest.includes(token)) addFinding('MANIFEST_MISSING', token);
  }
  if (manifest.includes('graph:connector')) addFinding('MANIFEST_FORBIDDEN', 'graph:connector present');
  const resourceKeys = new Set();
  for (const match of manifest.matchAll(/^\s*-\s*key:\s*([^\s]+)\n\s*path:\s*([^\s]+)/gm)) {
    resourceKeys.add(match[1]);
    if (!existsSync(join(root, match[2]))) addFinding('MANIFEST_RESOURCE_PATH', match[2]);
  }
  for (const match of manifest.matchAll(/^\s*handler:\s*([^\s]+)/gm)) {
    const raw = match[1];
    const dotIndex = raw.lastIndexOf('.');
    const modulePath = dotIndex > 0 ? raw.slice(0, dotIndex) : raw;
    const candidates = [
      raw,
      modulePath,
      `${modulePath}.ts`,
      `${modulePath}.tsx`,
      `${modulePath}.js`,
      `${modulePath}.mjs`,
      join('src', `${modulePath}.ts`),
      join('src', `${modulePath}.tsx`),
      join('src', `${modulePath}.js`),
      join('src', `${modulePath}.mjs`),
    ];
    if (!candidates.some((candidate) => existsSync(join(root, candidate)))) {
      addFinding('MANIFEST_HANDLER_PATH', raw);
    }
  }
  for (const match of manifest.matchAll(/^\s*resource:\s*([^\s]+)/gm)) {
    if (!match[1].startsWith('resource:') && !resourceKeys.has(match[1])) {
      addFinding('MANIFEST_RESOURCE_KEY', match[1]);
    }
  }
}

const SECRET_PATTERNS = [
  /\bATATT[A-Za-z0-9_-]{8,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-[A-Za-z0-9]{16,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/,
];

function scanSecrets(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === '.env' || entry === 'package-lock.json') continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (relative(root, full) === 'tests') continue;
      scanSecrets(full);
      continue;
    }
    if (!/\.(ts|tsx|js|mjs|json|yml|yaml|md|svg|txt)$/.test(entry)) continue;
    const text = readFileSync(full, 'utf8');
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(text)) addFinding('SECRET_PATTERN', relative(root, full));
    }
  }
}
scanSecrets(root);

const readmePath = join(root, 'README.md');
if (existsSync(readmePath)) {
  const readme = readFileSync(readmePath, 'utf8');
  for (const token of ['Install', 'FIXTURE', 'LIVE', 'Submission checklist', 'SPK-01', 'verify_conformance', 'typecheck']) {
    if (!readme.includes(token)) addFinding('README_MISSING', token);
  }
}

try {
  const enumsUrl = pathToFileURL(join(root, 'src/shared/enums.ts')).href;
  const enums = await import(enumsUrl);
  for (const [machine, definition] of Object.entries(enums.STATE_MACHINES)) {
    for (const [from, to] of definition.transitions) {
      try {
        enums.assertTransition(machine, from, to);
      } catch {
        addFinding('TRANSITION_LEGAL_FAILED', `${machine}:${from}->${to}`);
      }
    }
    try {
      enums.assertTransition(machine, definition.initial, 'NOT_A_STATE');
      addFinding('TRANSITION_UNKNOWN_ACCEPTED', machine);
    } catch (error) {
      if (!(error instanceof enums.InvalidTransitionError)) addFinding('TRANSITION_ERROR_TYPE', machine);
    }
  }
} catch (error) {
  addFinding('TRANSITION_IMPORT_FAILED', String(error));
}

try {
  const sqlUrl = pathToFileURL(join(root, 'src/storage/sqlSchema.ts')).href;
  const repoUrl = pathToFileURL(join(root, 'src/storage/repositories.ts')).href;
  const seedUrl = pathToFileURL(join(root, 'src/fixtures/seedDemoData.ts')).href;
  const sql = await import(sqlUrl);
  const repo = await import(repoUrl);
  const seed = await import(seedUrl);
  const db = await sql.openSqliteTestDb();
  sql.applyMigrations(db);
  sql.applyMigrations(db);
  const kv = new repo.MemoryKvStore();
  const repos = new repo.Repositories(db, kv);
  const first = await seed.seedDemoWorkspace(repos, { now: '2026-12-22T00:00:00.000Z' });
  const writesAfterFirst = kv.writes;
  const second = await seed.seedDemoWorkspace(repos, { now: '2026-12-22T00:00:00.000Z' });
  const writesAfterSecond = kv.writes;
  if (JSON.stringify(first.counts) !== JSON.stringify(second.counts)) {
    addFinding('FIXTURE_REPLAY_COUNTS', `${JSON.stringify(first.counts)} != ${JSON.stringify(second.counts)}`);
  }
  if (first.shard_id !== second.shard_id || first.audit_id !== second.audit_id) {
    addFinding('FIXTURE_REPLAY_IDS', 'fixture IDs changed on replay');
  }
  if (writesAfterSecond !== writesAfterFirst) addFinding('FIXTURE_REPLAY_KVS_WRITES', `${writesAfterFirst} -> ${writesAfterSecond}`);
  const shard = await repos.getShardById(first.shard_id);
  if (!shard || shard.state !== 'COMPLETED') addFinding('FIXTURE_SHARD_STATE', String(shard?.state));
  if (second.audit.state !== 'VIOLATION_BLOCKED') addFinding('FIXTURE_AUDIT_STATE', second.audit.state);
  if (kv.writes !== writesAfterSecond) addFinding('PAGE_READ_KVS_WRITE', 'read path wrote KVS');
} catch (error) {
  addFinding('FIXTURE_REPLAY_FAILED', String(error));
}

if (releaseGate) {
  const dir = resolve(root, evidenceDir);
  const indexPath = join(dir, 'index.json');
  const requiredArtifacts = [
    'suite_s1',
    'suite_s2',
    'suite_s3',
    'suite_s4',
    'suite_s5',
    'suite_s6',
    'spk_01',
    'spk_02',
    'spk_03',
    'spk_04',
    'spk_05',
    'spk_06',
    'spk_07',
    'spk_08',
    'spk_09',
    'deployment',
    'a11y_rendered',
    'a11y_manual',
  ];
  if (!existsSync(indexPath)) {
    addFinding('EVIDENCE_INDEX_MISSING', indexPath);
  } else {
    let index;
    try {
      index = JSON.parse(readFileSync(indexPath, 'utf8'));
    } catch {
      addFinding('EVIDENCE_INDEX_INVALID', indexPath);
    }
    if (index) {
      const artifacts = index.artifacts ?? {};
      for (const key of requiredArtifacts) {
        const entry = artifacts[key];
        if (!entry) {
          addFinding('EVIDENCE_ARTIFACT_MISSING', key);
          continue;
        }
        if (String(entry.status).toUpperCase() !== 'PASS') {
          addFinding('EVIDENCE_ARTIFACT_NOT_PASS', `${key}:${entry.status}`);
        }
        if (!entry.file || !existsSync(join(dir, entry.file))) {
          addFinding('EVIDENCE_FILE_MISSING', `${key}:${entry.file}`);
        } else {
          const content = readFileSync(join(dir, entry.file), 'utf8');
          if (content.trim().length === 0) addFinding('EVIDENCE_FILE_EMPTY', `${key}:${entry.file}`);
          if (!/pass/i.test(content)) addFinding('EVIDENCE_FILE_NO_PASS', `${key}:${entry.file}`);
        }
      }
    }
  }
}

const summary = {
  status: findings.length === 0 ? 'pass' : 'fail',
  mode: releaseGate ? 'release-gate' : 'base',
  required_files: REQUIRED_FILES.length,
  findings,
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
process.exit(findings.length === 0 ? 0 : 1);
