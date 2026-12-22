"""Caliper live sidecar wrapping the real asdspal/reposhard and asdspal/relateTrace stores."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse

from reposhard.tools.blast import reposhard_blast_radius
from reposhard.tools.hidden import reposhard_hidden_coupling
from reposhard.tools.orient import reposhard_orient
from relatetrace.backends import as_runner
from relatetrace.exporter import build_export, render_html
from relatetrace.motifs import RUN_LIST, run_m1_m3_m4, scan_findings
from relatetrace.store import open_read_only

BASE_DIR = Path(__file__).resolve().parent
SHARDS_DIR = Path(os.environ.get("REPOSHARD_SHARDS_DIR", str(BASE_DIR / "vendor/reposhard/shards")))
RELATETRACE_STORE = Path(
    os.environ.get("RELATETRACE_STORE_DIR", str(BASE_DIR / "vendor/relateTrace/store/relatetrace"))
)

app = FastAPI(
    title="Caliper Sidecar (RepoShard + RelateTrace)",
    description="Live read-only API backed by real Relate 1.6.0 stores from asdspal/reposhard and asdspal/relateTrace.",
    version="1.1.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "OPTIONS"],
    allow_headers=["*"],
)

_cached_explorer_html: Optional[str] = None


def _rt_conn():
    if not RELATETRACE_STORE.exists():
        raise HTTPException(status_code=503, detail=f"RelateTrace store not found at {RELATETRACE_STORE}")
    return open_read_only(RELATETRACE_STORE)


@app.get("/health")
def health():
    shards_ok = (SHARDS_DIR / "current").exists() or (SHARDS_DIR / "web/skeleton.rl").exists()
    rt_ok = RELATETRACE_STORE.exists()
    run_count = 0
    span_count = 0
    if rt_ok:
        conn = _rt_conn()
        runner = as_runner(conn)
        run_count = int(runner("MATCH (r:Run) RETURN count(r) AS n")[0]["n"])
        span_count = int(runner("MATCH (s:Span) RETURN count(s) AS n")[0]["n"])
    return {
        "ok": shards_ok and rt_ok,
        "service": "caliper-sidecar",
        "relate_db": "1.6.0",
        "reposhard": {"ready": shards_ok, "shards_dir": str(SHARDS_DIR)},
        "relatetrace": {"ready": rt_ok, "runs": run_count, "spans": span_count},
    }


@app.get("/reposhard/orient")
def api_orient(query: str = Query(..., min_length=1, max_length=200), k: Optional[int] = Query(None, ge=1, le=20)):
    return reposhard_orient(str(SHARDS_DIR), query, k=k)


@app.get("/reposhard/compare")
def api_compare(query: str = Query("request", min_length=1, max_length=200), k: int = Query(5, ge=1, le=20)):
    """Real live comparison: full skeleton.rl module/API scan vs bounded reposhard_orient(k)."""
    import json
    from reposhard.readpath import open_current
    from reposhard.snapshot import Snapshot

    full_orient = reposhard_orient(str(SHARDS_DIR), query, k=20)
    bounded_orient = reposhard_orient(str(SHARDS_DIR), query, k=k)

    handle = open_current(str(SHARDS_DIR))
    with Snapshot(handle) as snap:
        all_apis = [
            dict(r)
            for r in snap.execute(
                "skeleton.rl",
                "MATCH (m:Module)-[:EXPOSES]->(a:PublicAPI) "
                "RETURN m.path AS path, a.name AS name, a.signature AS signature "
                "ORDER BY path, name LIMIT 5000",
            )
        ]
    unscoped_hits = [
        r for r in all_apis if query.lower() in f"{r['path']} {r['name']} {r['signature']}".lower()
    ]
    unscoped_bytes = len(json.dumps(unscoped_hits))
    bounded_bytes = len(json.dumps(bounded_orient))
    reduction_pct = round(((unscoped_bytes - bounded_bytes) / unscoped_bytes) * 100, 1) if unscoped_bytes else 0.0

    return {
        "query": query,
        "without_caliper": {
            "method": "Full unscoped skeleton.rl scan (substring match across all public APIs)",
            "total_public_apis_scanned": len(all_apis),
            "match_count": len(unscoped_hits),
            "response_bytes": unscoped_bytes,
            "sample_matches": unscoped_hits[:8],
        },
        "with_caliper": {
            "method": f"reposhard_orient(k={k}) ranked shard lookup",
            "match_count": bounded_orient.get("count", 0),
            "response_bytes": bounded_bytes,
            "reduction_pct": reduction_pct,
            "shard": bounded_orient.get("shard"),
            "rows": bounded_orient.get("rows", []),
        },
        "full_k20_count": full_orient.get("count", 0),
    }


@app.get("/reposhard/blast-radius")
def api_blast_radius(
    symbol_id: str = Query(..., min_length=1, max_length=300),
    depth: Optional[int] = Query(None, ge=1, le=4),
):
    return reposhard_blast_radius(str(SHARDS_DIR), symbol_id, depth=depth)


@app.get("/reposhard/hidden-coupling")
def api_hidden_coupling(
    file_path: str = Query(..., min_length=1, max_length=300),
    min_weight: Optional[float] = Query(None, ge=0.0, le=1.0),
):
    return reposhard_hidden_coupling(str(SHARDS_DIR), file_path, min_weight=min_weight)


@app.get("/relatetrace/runs")
def api_runs():
    conn = _rt_conn()
    runner = as_runner(conn)
    runs = [row["run_id"] for row in runner(RUN_LIST)]
    details = []
    for run_id in runs:
        span_count = int(
            runner("MATCH (s:Span {run_id: $run}) RETURN count(s) AS n", {"run": run_id})[0]["n"]
        )
        summary = run_m1_m3_m4(conn, run_id)
        details.append({"run_id": run_id, "span_count": span_count, "motifs": summary})
    return {"store": str(RELATETRACE_STORE.name), "run_count": len(details), "runs": details}


@app.get("/relatetrace/motifs")
def api_motifs(run_id: Optional[str] = Query(None, max_length=128)):
    conn = _rt_conn()
    runner = as_runner(conn)
    target_runs = [run_id] if run_id else [row["run_id"] for row in runner(RUN_LIST)]
    all_findings = []
    for rid in target_runs:
        all_findings.extend(scan_findings(conn, rid))
    counts: dict[str, int] = {}
    for finding in all_findings:
        motif = str(finding["motif"])
        counts[motif] = counts.get(motif, 0) + 1
    return {
        "runs_scanned": len(target_runs),
        "finding_count": len(all_findings),
        "counts_by_motif": counts,
        "findings": all_findings,
    }


@app.get("/relatetrace/explorer", response_class=HTMLResponse)
def api_explorer():
    global _cached_explorer_html
    if _cached_explorer_html is None:
        conn = _rt_conn()
        _cached_explorer_html = render_html(build_export(conn))
    return HTMLResponse(content=_cached_explorer_html)
