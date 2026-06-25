# Plan — Hosted CodeGraph MCP on Cloudflare (D1, multi-codebase)

Status: **draft / planning**. Owner: stevenn. Last updated: 2026-06-19.

## Goal

Serve CodeGraph's MCP tools (`explore`, `node`, `callers`, `search`, `status`) for
**multiple codebases** from a hosted Cloudflare endpoint, so agents (Claude Code,
Cursor, …) connect over HTTP instead of spawning a local subprocess. Indexing
stays off-platform (runs the existing engine — including our VB.NET build); the
Worker only **serves** a prebuilt graph.

Non-goal (for now): running tree-sitter indexing on Cloudflare; replacing the
local-first CLI; an SSO/dashboard product.

## Decisions already made (and why)

| Decision | Rationale |
|---|---|
| **Read path on Cloudflare, write path off it** | Indexing is CPU/FS-heavy (parse 1000s of files); Workers can't. Queries are light and map cleanly to serverless. |
| **D1 (not a single DO-SQLite)** | Yuki measured **648 MB / 267k nodes / 766k edges / 15.8k files (~1M rows)**. One DO is single-instance + 128 MB working memory + serialized — strained at this size. D1 is built for larger read-heavy data with read replication. Cost: `QueryBuilder`'s sync calls become `async`. |
| **One D1 DB, `codebase` column on every table** | True multi-tenancy with one binding; adding a codebase = an ingest push, no redeploy. Every index leads with `codebase` so each tenant stays selective. |
| **Per-codebase D1 graduation path** | When a single codebase nears the 10 GB D1 cap, move *that one* to its own D1 — schema unchanged. |
| **Versioned cache keys (`cb:gen:tool:args`), not TTL** | The graph is immutable between re-indexes → bump a `generation` on ingest and staleness becomes impossible (old keys are never read again). No purges. |
| **McpAgent (DO) for the session, D1 for the graph** | The DO holds the live MCP/SSE connection + an L1 in-memory cache; the data lives in D1. |

## Architecture

```
 indexer (off-CF, our build)            Cloudflare
 ────────────────────────────           ─────────────────────────────────────────────
 codegraph init  →  .codegraph.db        POST /index/:cb (Bearer)   ┌─ R2 (stage big dumps)
        │  push.mjs (dump + chunk)  ───────────────────────────────▶│
        ▼                                                           └─▶ ingest() → D1.batch()
 git push → CI re-index (webhook)                                        + bump generation
                                                                              │
 agent (Claude Code)                                                          ▼
   "codegraph": { type: http,        GET/POST /mcp/:cb  ──▶ CodeGraphMCP (DO, per cb)
     url://…/mcp/yuki }                                      L1 mem → L2 KV(cb:gen:…) → L3 D1
```

## Components / file layout (`cloudflare/`)

- `wrangler.toml` — bindings: `DB` (D1), `MCP` (DO namespace), `KV`, `STAGE` (R2); secret `INDEX_TOKEN`.
- `schema.sql` — `codebases` registry (+ `generation`), `nodes`, `edges`; `codebase`-leading indexes.
- `src/index.ts` — Worker router (`/mcp/:cb`, `/index/:cb`, `/codebases`) + `CodeGraphMCP` McpAgent (5 tools, D1-backed, codebase-scoped) + `cached()` wrapper + `ingest()`.
- `push.mjs` — off-CF: dump a `.codegraph/codegraph.db` → chunked NDJSON POSTs; bump generation; write registry meta.
- `README.md` — deploy + add-a-codebase runbook.

## Phased build order

### Phase 0 — Scaffold (½ day)
- `wrangler init`; `wrangler d1 create codegraph`; KV + R2 namespaces; DO migration.
- `schema.sql` applied; `wrangler dev` boots; `/codebases` returns `[]`.
- **Done when:** empty Worker deploys and responds.

### Phase 1 — Read path MVP, one small codebase (1–2 days)
- `CodeGraphMCP` McpAgent with `status/search/callers/node/explore`, async D1, scoped by `this.name`.
- Manually seed D1 from **`/tmp/yuki-vb`** (92 MB — fits a simple push) or a tiny repo.
- Drive it with a local MCP client (the handshake script we already used): `tools/list` → `tools/call`.
- **Done when:** a real MCP client gets correct VB results from `/mcp/yuki-vb`. No caching, no bodies.

### Phase 2 — Ingest pipeline + multi-codebase (1–2 days)
- `push.mjs`: dump nodes/edges (kinds: calls/extends/implements/instantiates), 4k-row chunks, `reset` on first chunk, registry meta + `generation++`.
- Push 2+ codebases; verify isolation (`/mcp/a` never sees `b`'s symbols).
- **Done when:** `push.mjs <cb> <db>` makes a codebase queryable end-to-end; re-push replaces cleanly.

### Phase 3 — Scale ingest to full Yuki (2–3 days)
- Stage the dump in **R2**, drain via a **Queue** consumer (same `ingest()` logic) to avoid ~250 chatty POSTs.
- **Incremental** mode: push only changed files (key off codegraph's per-file content hashes) to keep D1 writes down.
- **Done when:** full Yuki (~1M rows) ingests reliably; an incremental re-index touches only changed files.

### Phase 4 — Caching (1 day)
- `generation` in every key; **KV** L2; **DO-memory** L1 (LRU); ingest → `DO.__bump` (clear L1 + refresh `gen`).
- Cache results incl. negative results + source bodies + `tools/list`/instructions.
- **Done when:** repeated `node`/`explore` in a session hit L1/L2; measured D1 row-reads drop on warm queries.

### Phase 5 — Source bodies (½ day, gated on privacy decision)
- Add `body` to schema + pusher; `node`/`explore` return verbatim source.
- **Done when:** `node` returns code remotely. **Blocked on:** privacy sign-off (code leaves the machine).

### Phase 6 — Productionize (2–3 days)
- **Read auth** (per-codebase tokens) — the code is sensitive; `/mcp/:cb` must not be open.
- Smart Placement + D1 **read replication (Sessions API)** for cache misses.
- CI webhook → re-index on push; `managed-mcp.json` entries per codebase; observability (Workers logs/analytics).
- **Done when:** an agent uses the hosted endpoint day-to-day; re-index is automatic on push.

## Caching design (summary — see Phase 4)

```
node("Foo") → L1 DO Map (≈0ms) → L2 KV "cb:gen:node:Foo" (≈ms, global) → L3 D1 (origin)
```
Keys carry `generation`; a re-index bumps it → logical cache-wide invalidation with zero deletes.
TTL is only a janitor for abandoned generations. KV eventual-consistency is safe (a stale miss falls
through to D1). Pair with D1 read replication for the misses.

## Open decisions

1. **Read auth model.** Per-codebase bearer token? OAuth via the Agents SDK? Today only the *index*
   push is gated. **Must resolve before any real code is hosted.**
2. **Store source bodies on Cloudflare?** Enables `node`/`explore` source, +~72 MB (Yuki), but puts
   closed-source code in D1. Alternative: fetch snippets from the git host on demand (latency, needs a token).
3. **Full vs incremental re-index** as the default. Incremental needs the file-hash diff; full is simpler.
4. **Tool parity.** The live engine exposes an adaptive tool set (4–8 tools) + `server-instructions`.
   Decide whether the hosted server mirrors that exactly or pins a fixed set.
5. **Upstream or private.** The maintainer is building a hosted product (getcodegraph.com). Keep this as
   our fork's own thing, or design to converge?

## Risks

- **Privacy** — the headline. CodeGraph is "100% local" by design; hosting (esp. with bodies) sends a
  closed financial monorepo to Cloudflare. Needs an explicit decision, and likely read auth + a private
  Cloudflare account boundary.
- **Ingest cost** — a full Yuki reindex is ~1M D1 writes → paid plan; incremental pushes mitigate.
- **Tool/semantics drift** — the hosted query logic re-implements `QueryBuilder` in async D1; keep it in
  sync with the engine's edge kinds and `server-instructions` as codegraph evolves.
- **Single-DO session serialization** — fine for reads; revisit if many agents hammer one codebase.

## Validation

- Correctness: hosted `node`/`callers`/`explore` for known Yuki symbols (e.g. `BankTools.IsValidIBANNumber`,
  `EStatementCSVYuki.ProcessFields`) match the local CLI's answers.
- Scale: full Yuki ingest completes; warm-query latency and D1 row-reads recorded before/after caching.
- A/B-style: an agent answering a cross-file VB question via the hosted endpoint matches the local-MCP result.
