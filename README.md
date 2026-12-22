# Caliper

**Zero-LLM context and PR trace guardrails for coding agents on Atlassian Forge.**

Caliper cuts repository scan bloat by **94.5%**, surfaces caller blast radius and git co-change coupling before an agent edits code, and deterministically audits agent execution traces (**M1–M4**) on PRs — all at **$0** with **`LLM_ENABLED=false`**.

> Built for **Atlassian Codegeist 2026** (`Apps for Software Teams`).

---

## Demo Video

Watch the 98-second narrated & subtitled walkthrough: [`demo/caliper-final-with-audio.mp4`](demo/caliper-final-with-audio.mp4)

- **0:00 – 0:23** — Problem & zero-LLM architecture (how your coding agent writes/fixes code while Caliper scopes & audits it)
- **0:23 – 0:51** — Live Railway side-by-side: **Orient** (`31,133 B → 1,716 B`, `-94.5%`) & **Impact** (`8` blast-radius callers, `31` co-changed files)
- **0:51 – 1:23** — Live **RelateTrace** audit (`M1`–`M4` `BLOCK`/`WARN`) & interactive Graph Explorer
- **1:23 – 1:38** — Verified benchmarks (`20/30 → 23/30`, `astropy #13398` `0/3 → 3/3`, `-24%` tokens) & live deployments

---

## How Judges Can Test Caliper Right Now (No Setup Required)

The Railway backend runs live 24/7 over HTTPS with **`relate-db 1.6.0`** and CORS enabled (`*`). No API keys or logins are needed for the API tests below.

### 1. Open the interactive RelateTrace Graph Explorer
- **[https://caliper-sidecar-production.up.railway.app/relatetrace/explorer](https://caliper-sidecar-production.up.railway.app/relatetrace/explorer)**
- Shows **9 runs**, **22 spans**, **21 edges**, and **4 motif findings** (`M1`–`M4`). Click any run or motif (e.g. `M1` or `M4`) to inspect the exact span chain and error properties.

### 2. Verify live sidecar health
```bash
curl -s https://caliper-sidecar-production.up.railway.app/health | python3 -m json.tool
```
Expected: HTTP `200`, live status for both `reposhard` (`skeleton.rl`, `deps.rl`, `evolution.rl`) and `relatetrace` (`9` runs / `22` spans).

### 3. Test live RepoShard Orient comparison (`-94.5%` payload reduction)
```bash
curl -s "https://caliper-sidecar-production.up.railway.app/reposhard/compare?query=request&k=5" | python3 -m json.tool
```
Expected:
- `without_caliper`: `239` public APIs scanned, `226` unranked matches, **`31,133` bytes**
- `with_caliper`: `5` ranked rows from `skeleton.rl`, **`1,716` bytes**, **`reduction_pct: 94.5`**

### 4. Test live Blast Radius (`deps.rl`)
```bash
curl -s "https://caliper-sidecar-production.up.railway.app/reposhard/blast-radius?symbol_id=py:src/requests/api.py:request:function:6505cd3a&depth=2" | python3 -m json.tool
```
Expected: `ok: true`, `count: 8` downstream caller/import hits.

### 5. Test live Hidden Coupling (`evolution.rl` git history)
```bash
curl -s "https://caliper-sidecar-production.up.railway.app/reposhard/hidden-coupling?file_path=src/requests/sessions.py&min_weight=0.1" | python3 -m json.tool
```
Expected: `ok: true`, `count: 31` co-changed files (including `tests/compat.py` `0.75`, `requests/safe_mode.py` `0.50`, `src/requests/hooks.py` `0.46`).

### 6. Test live RelateTrace Motifs (`M1`–`M4`)
```bash
curl -s https://caliper-sidecar-production.up.railway.app/relatetrace/motifs | python3 -m json.tool
```
Expected: `finding_count: 4`, `counts_by_motif: { "M1": 1, "M2": 1, "M3": 1, "M4": 1 }`.

### 7. Test the RepoShard WASM Explorer
- **[https://reposhard.vercel.app](https://reposhard.vercel.app)** — client-side explorer for RepoShard graph shards.

### 8. Atlassian Cloud Forge App (`v3.0.0`, live on dev site)
- **App ID:** `ari:cloud:ecosystem::app/8b5506c2-1cef-4001-8a03-90343006a1b9`
- **Dev Site:** `https://vishleshak-dev.atlassian.net` *(requires Atlassian login)*
- **Admin Page:** `https://vishleshak-dev.atlassian.net/jira/settings/apps/8b5506c2-1cef-4001-8a03-90343006a1b9/753010be-bdb8-4cc8-b576-21a2ebfbbdd7`
- Installed and up-to-date in both **Jira** and **Confluence** with UI Kit 2 surfaces: Jira Issue Panel, Admin Page, and PR Audit Glance.

---

## Architecture

```text
Developer's Coding Agent                Atlassian Forge (v3.0.0, nodejs24.x)            Railway Free Sidecar (v1.1.0)
(Claude Code / Cursor / Copilot /       ├─ rovo:mcp (5 actions)                         ├─ FastAPI + uvicorn (HTTPS, CORS *)
 Droid / Rovo Dev)                      ├─ rovo:agent (4 actions) + rovo:skill          ├─ relate-db 1.6.0
        │                               ├─ rovo:agentConnector (A2A 1.0)                ├─ RepoShard shards:
        │  1. orient / blast_radius /   ├─ UI Kit 2: Issue Panel, Admin, PR Audit       │   skeleton.rl, deps.rl, evolution.rl
        │     hidden_coupling           ├─ Bitbucket webtrigger + scheduled triggers    └─ RelateTrace store:
        └──────────────────────────────►└─ LLM_ENABLED=false ($0 free quota) ──────────►    9 runs / 22 spans / M1–M4 Cypher
```

**No LLM API keys are needed inside Caliper.** The developer's own agent writes and fixes the PR code; Caliper deterministically scopes pre-edit context and audits execution traces, returning structured `BLOCK`/`WARN` evidence that the agent reads to fix issues.

---

## Repository Structure

```text
.
├── manifest.yml                 # Atlassian Forge manifest (nodejs24.x, rovo:mcp, rovo:agent, UI Kit 2)
├── package.json                 # Build, typecheck, test, and conformance scripts
├── tsconfig.json                # TypeScript config
├── tsconfig.forge.json          # Forge backend build config
├── src/
│   ├── forge/index.ts           # Forge resolvers, rovo:mcp/agent actions, triggers, Railway fetch
│   ├── frontend/                # UI Kit 2 entrypoints (issue-panel, admin-page, pr-audit)
│   └── ui/                      # Shared UI Kit 2 components (AdminPage, JiraIssuePanel, PrAuditGlance, StateBadge)
├── resources/skills/            # Rovo skill definition (trace-anomaly-audit)
├── tests/                       # Unit & resolver tests
├── scripts/verify_conformance.mjs
├── sidecar/                     # FastAPI/uvicorn Railway container wrapping RepoShard + RelateTrace
│   ├── app.py
│   ├── Dockerfile
│   ├── railway.toml
│   ├── requirements.txt
│   └── .dockerignore
└── demo/
    └── caliper-final-with-audio.mp4
```

---

## Verified Benchmark Results

From [`asdspal/reposhard`](https://github.com/asdspal/reposhard) (`bench/agentbench/REPORT.md`) and live Railway measurements:

| Metric | Without Caliper | With Caliper |
|---|---|---|
| Live `/reposhard/compare` (`request`, `k=5`) | `31,133 B` (226 matches) | `1,716 B` (5 ranked rows, **`-94.5%`**) |
| Haiku 4.5 accuracy | `20 / 30` | **`23 / 30`** |
| `astropy #13398` | `0 / 3` | **`3 / 3`** |
| Claude Sonnet 4.6 token usage | Baseline | **`-24%` tokens** |
| Caliper runtime LLM cost | — | **`$0` (`LLM_ENABLED=false`)** |

---

## Local Verification (Developers & Judges)

### Forge app
```bash
npm install
npm run typecheck
npm test
node scripts/verify_conformance.mjs
npm run build
forge lint
```

Observed results:
- `npm run typecheck` — exit `0`
- `npm test` — `35` passed, `0` failed, `4` skipped
- SQLite tests — `16/16` passed
- `node scripts/verify_conformance.mjs` — `49` files, `0` findings
- `forge lint` — `0` errors, `0` warnings
- `npm run build` — `PASS`

### Sidecar (optional local run)
Clone the two open-source engines into `sidecar/vendor/`:
```bash
git clone https://github.com/asdspal/reposhard.git sidecar/vendor/reposhard
git clone https://github.com/asdspal/relatetrace.git sidecar/vendor/relateTrace
python3 -m venv sidecar/.venv && source sidecar/.venv/bin/activate
pip install -r sidecar/requirements.txt
pip install --no-deps ./sidecar/vendor/reposhard
PYTHONPATH=sidecar/vendor/relateTrace uvicorn app:app --app-dir sidecar --port 8080
```

---

## Open-Source Engines
- **RepoShard:** [https://github.com/asdspal/reposhard](https://github.com/asdspal/reposhard)
- **RelateTrace:** [https://github.com/asdspal/relatetrace](https://github.com/asdspal/relatetrace)

## Notes for Reviewers
- When `caliper-sidecar-production.up.railway.app` wakes from idle sleep on the Railway Free plan, the first request may take a few seconds. The Forge backend uses a 6-second timeout and explicitly labels any fallback response (`SIDECAR_FALLBACK` / `FIXTURE`) rather than disguising synthetic data as live data.
