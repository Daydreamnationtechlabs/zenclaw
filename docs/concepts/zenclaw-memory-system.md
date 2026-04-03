---
title: "Zenclaw Memory System"
summary: "What we built, why it is different, and how Claude-inspired ideas were adapted cleanly inside OpenClaw"
read_when:
  - You want the high-level story behind Zenclaw memory
  - You need a shareable explanation for a PR, demo, or design review
  - You want to understand what makes the memory system special
---

# Zenclaw Memory System

**Zenclaw** is the codename for OpenClaw's new 3-layer memory architecture.
It is an OpenClaw-native, local-first memory system designed to keep long-running agents useful without turning every conversation into an expensive, bloated prompt.

It was inspired by strong ideas popularized by Claude-style agent workflows, especially that good memory should be layered, selective, durable, and permission-aware. The implementation, however, is written specifically for OpenClaw's plugin system, tool lifecycle, prompt model, and operator approval flow.

## What we built

Zenclaw uses a **3-layer memory system**:

1. **Layer 1: `MEMORY.md`**  
   Durable, always-relevant facts, decisions, preferences, and routing notes.

2. **Layer 2: Topic and daily memory files**  
   Richer notes loaded on demand (`memory/YYYY-MM-DD.md` and other topic files).

3. **Layer 3: Searchable transcripts**  
   Session history that stays searchable without being loaded wholesale into the prompt.

These are not just conceptual buckets: the hierarchy is enforced in indexing, retrieval, memory flush behavior, and status reporting.

```mermaid
flowchart TD
    A[User Query] --> B[Layer 1: MEMORY.md<br/>routing summary]
    B --> C{Specific Layer 2 files referenced?}
    C -->|Yes| D[Load targeted Layer 2 files]
    C -->|No| E[Search broader durable memory]
    D & E --> F{Sufficient context?}
    F -->|Yes| G[Return minimal relevant context]
    F -->|No| H[Optional: Layer 3 transcript search]
    H --> G
```

Examples:

- "User prefers dark mode and wants concise replies" belongs in Layer 1.
- "Details of the Q3 refactor discussion from last month" belongs in a Layer 2 topic or daily file.
- "What exactly did we say in yesterday's debugging session?" may require Layer 3 transcripts.

## Why it is special

Most agent memory systems do one of two things badly:

- They inject too much memory all the time and make the prompt noisy.
- They keep memory too shallow and lose important context after a few sessions.

Zenclaw aims for a better middle ground.

### 1. Layered recall instead of all-or-nothing recall

The system does not treat all memory as equally important.

- Layer 1 is for high-signal facts that should stay easy to find.
- Layer 2 is for richer context that should stay available but not always loaded.
- Layer 3 preserves recall depth without paying the cost on every turn.

This gives the agent both speed and depth.

### 2. Search-first memory instead of blind injection

The primary memory workflow is search, narrow, then read, not blind injection. That is why the main tools are `memory_search` and `memory_get`, not a giant "dump everything" tool.

This keeps context small, improves traceability, and reduces accidental over-reliance on stale or irrelevant notes.

#### Routed recall path

1. Search Layer 1 first.
2. Extract any referenced Layer 2 files from those routing snippets.
3. Search the targeted Layer 2 files.
4. Broaden to all durable memory if the routing step was too narrow.
5. Search Layer 3 transcripts only when explicitly requested or when durable memory did not answer the question.

That extra routing step is a big part of what makes the system feel more intentional than a generic memory search.

### 3. Hybrid retrieval with clean local ownership

Zenclaw memory can combine:

- Semantic retrieval via embeddings.
- Exact retrieval via keyword and FTS matching.
- Optional transcript recall when deeper history is actually needed.

At the same time, the system stays local-first and plugin-owned, which makes it fit naturally into OpenClaw's architecture rather than behaving like a bolted-on black box.

Transcript recall is disciplined by default:

- `scope: "auto"` keeps transcript search narrow.
- `scope: "transcripts"` searches only Layer 3.
- `scope: "all"` broadens across all layers.

### 4. Strict write discipline

A key implementation improvement is strict write discipline for memory flushes.

Zenclaw does not treat memory as successfully persisted just because the model claimed it wrote something. The flush plan defines canonical write targets, and the system verifies that at least one of those expected files was actually touched on disk before marking the flush successful.

This protects against an entire class of silent failures:

- The model says it stored memory but wrote nowhere.
- The model writes to the wrong file.
- The model produces a user-visible summary without creating durable state.

When consolidation is enabled, the system can promote evergreen summaries into Layer 1. When disabled, the flush stays strictly append-only to the Layer 2 daily note target.

### 5. Migration-safe hierarchy

Another key property is that the hierarchy was implemented in a migration-safe way.

Zenclaw does not force users to abandon the old layout:

- Existing `MEMORY.md` continues to work.
- Existing `memory/YYYY-MM-DD.md` files remain readable.
- Custom Layer 1 and Layer 2 paths can be introduced gradually.
- Legacy daily memory remains Layer 2 during migration.

### 6. Permission-aware memory access

Memory access is now permission-aware.

Normal narrow recall stays frictionless, while unusually broad recall can require operator approval with clear explanations of what is being requested.

For example, transcript-only or explicit cross-layer searches can be gated through OpenClaw's existing plugin approval flow.

### 7. Stronger tool contracts and better tool UX

The memory tools (`memory_search`, `memory_get`, and related surfaces) were upgraded from a minimal contract to a richer internal descriptor. This directly improves the tool UX both for the model and for the operator.

Key improvements include:

- Clearer model-facing guidance: natural-language descriptions that help the agent understand when and why to use each tool, including recommendations for scope and when to prefer narrow recall.
- Stricter, more expressive parameter schemas: better defaults (for example `scope: "auto"`), enums for scope modes, and clearer required and optional fields.
- Improved user-facing labels and summaries: what appears in approval prompts and tool lists is more readable and informative.
- Centralized approval policy for broad searches: transcript-only `scope: "transcripts"` and cross-layer `scope: "all"` can trigger the existing `before_tool_call` approval path with clear titles and descriptions.
- Consistent, helpful error payloads: centralized "tool unavailable" or "no results" responses that guide the agent instead of leaving it guessing.

Better tool contracts lead to more reliable agent behavior: the model makes smarter decisions about search strategy, avoids unnecessary broad recalls, and the operator gets clearer explanations during approval flows.

This change complements the permission-aware access and makes the entire memory system feel more polished and predictable in practice.

### 8. Inspectable and operable, not just smart

The hierarchy is visible in the system's own reporting.

Status surfaces now expose:

- Per-layer file and chunk counts.
- Configured hierarchy paths.
- Whether transcript recall is fallback-only.

That makes the system easier to debug, safer to operate, and easier to explain.

## Trade-offs and current limitations

Like any real memory system, this architecture has trade-offs:

- Broad cross-layer or transcript-heavy searches increase disk I/O and retrieval cost (narrow defaults mitigate this).
- The layered model is slightly more complex for new contributors than a single flat memory folder.
- Layer 1 promotion and consolidation are configurable, so teams must decide how aggressive they want evergreen summarization to be.
- Transcript recall is intentionally disciplined, which improves reliability but may require explicit scope changes for exhaustive history.

## Claude-inspired architecture, OpenClaw-native implementation

It is fair to say the design is Claude-inspired in the architectural sense.

The ideas that influenced this work include:

- Layered memory instead of one giant memory store.
- Tool guidance that helps the model choose the right action.
- Permission-aware operations for sensitive actions.
- Strict write discipline and verified memory persistence.
- Consolidation and promotion instead of raw note dumping.
- Disciplined recall paths that keep the working context lean.

But the actual Zenclaw implementation is different in important ways:

- It is built around OpenClaw plugins, not Claude's internal tool runtime.
- It uses OpenClaw's existing `before_tool_call` hooks and plugin approvals.
- It uses OpenClaw's memory and prompt surfaces instead of Claude's UI or runtime.
- It is tailored for local-first OpenClaw agents, messaging channels, and operator workflows.

In other words: the inspiration is architectural, not copy-paste.

## Why this is a better fit for OpenClaw

Zenclaw memory is not trying to imitate another agent. It is trying to make OpenClaw better at what OpenClaw is already good at:

- Long-running agents.
- Messaging-first workflows.
- Local-first operation.
- Plugin-based extensibility.
- Explicit operator control when actions become sensitive.

## Short version

> Zenclaw memory is a Claude-inspired 3-layer architecture for OpenClaw that uses search-first recall, permission-aware access, strict verified writes, and richer tool contracts to keep agents both smarter and safer over long-running sessions.

## Related docs

- [Memory](/concepts/memory)
- [Memory Search](/concepts/memory-search)
- [Compaction](/concepts/compaction)
- [Memory configuration reference](/reference/memory-config)
