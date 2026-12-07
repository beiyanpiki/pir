# ADR 0026: Structural map of the change

## Status

Accepted (2026-12-07).

## Context

pir gives reviewer sessions a structural index through the `find_*` tools (`find_symbol`, `find_callers`, `find_callees`, `find_references`) and a prompt line steering who-calls questions at them (#68). The real sessions barely used it: about 15 `find_*` calls in roughly 3,100 tool calls across 45 reviewer sessions, with who-calls-this questions mostly answered by `search_text`. That matters because a change is most often broken where its edited symbols are used — a caller that no longer satisfies a tightened contract, a data shape that changed under a consumer — so a review that never walks from the edited symbols to their use sites misses the cross-file defects it exists to find. The maintainer's requirement is that reviews use codegraph to follow related symbol links.

Waiting for each model to reach for `find_*` on its own did not produce that. The alternative is for the supervisor to read the neighborhood out of the index once per run and put it in front of every reviewer session, so no session has to discover that the neighborhood exists, or spend its attention finding it. PR #182 landed the provider capabilities this builds on: `fileSymbols(path)` lists a file's definitions in source order, with no nesting information, and `callers(symbol, { file })` pins a common name to one definition and returns its callers with call-site lines.

## Decision

**1. The supervisor computes a bounded structural map of the change once per run.** `buildChangeStructure` (`src/core/change-structure.ts`) runs in `findIssues` before the first reviewer session, and only when the provider has structural queries. For each changed file it takes the definitions whose extent meets a hunk's new-side region; for each of those it takes the callers, with call-site lines. Extents are a heuristic over the flat symbol list: a symbol runs to the line before the next one, a container kind (class, interface, struct, enum, type alias, trait, record, component) runs past the members listed after it, and the last symbol runs to the last changed line. Kinds that carry no contract (`import`, `export`, `route`) are dropped; a property or variable is dropped when a container meets the same hunks, because the container already represents that change; methods and functions are always kept. Within a file, definitions rank first, then the symbols meeting more hunks, then source order.

**2. The map is bounded by internal defaults, with no user-facing knob.** At most 60 files, 6 changed symbols per file, 120 symbols overall, 10 callers per symbol, 8 call sites per file, 120 relation calls, 4 calls in flight and a 60 s budget. Any cut sets `truncated`, which the progress line reports.

**3. Every change-mode reviewer session receives the same map.** `reviewerPrompt` renders it as a `STRUCTURAL MAP` section after `CHANGED FILES` and before `PROCESS` — the map before the method — and the supervisor passes it to every `runReviewerRound` call, so later rounds and every angle session see it too. One line per changed file that kept at least one changed symbol: `<path>: <symbol> [kind] :start-end (hunks i,j) ← path:line name`, the call sites inside the change listed first. Every repository-controlled field passes through the same flattener as the changed-file list (ADR 0004 Part IV), so a hostile symbol name cannot add a prompt line any more than a hostile path can. The section is bounded at 6,000 characters: whole file lines are kept while they fit and one line then says how many files were left out.

**4. The map is unpinned navigation, never evidence.** The index describes the working tree, not necessarily the reviewed head. The section header states that before any line of the map is read, and the legend asks the reviewer to confirm every line with pinned `read_code` at head, to read the call sites inside the change first — they are the change's cross-file contract — and then the unchanged ones that could break, and to widen with `find_symbol`, `find_callers` and `find_references` when the map is silent for a symbol it cares about.

**5. Degraded runs are unchanged, and the map never fails a review.** With no structural index nothing happens: no provider call, no progress line, no section, a byte-identical prompt. With an index that knows none of the changed files, or a build that throws, the run reports `structural map unavailable (<reason>)` on its progress channel and goes on; the reviewer navigates with `find_*` alone. Inside the build, any failure — a provider error, a malformed row, a call that misses the deadline — leaves out its file or symbol and nothing else.

**6. The map is charged as prompt content.** The rendered section is shared by every session of the run, so a session without measured usage has it charged to its fallback estimate like the memory pack, the language guidance and the PROJECT RULES section are.

**Rejected alternative: steering harder in the prompt.** Another instruction to use `find_*` adds no information the session did not already have; the usage evidence above is what that produces. **Rejected alternative: a per-session map.** Computing the map inside each reviewer session would multiply the index calls by the number of sessions and reintroduce discovery, which is the behavior being replaced. **Explicit non-goals.** This decision adds no manifest field, no persisted record, no new tool, no change to the verifier or audit prompts, and no read requirement: the map is attention, not work.

## Consequences

- One bounded batch of codegraph calls per run, before the first session: at most 60 `fileSymbols` calls and 120 `callers` calls, about 0.4 s each since every call reopens the index database, at most 4 at a time, inside a 60 s budget. Measured on the PR #182 range (6 files, 34 changed symbols, 40 calls): 5.2 s, and the progress line appeared 7.9 s after process start, index synchronization included.
- The reviewer prompt grows by at most about 6 KB per session (4.3 KB on that range), and only on runs that have an index and a change with indexed files.
- The map is deterministic for a deterministic provider: results land in request order whatever the pool's timing, the caps are spent in file order, and sites sort by a plain code-unit order. The progress line `structural map: N/M changed file(s) indexed, K changed symbol(s), C caller site(s) inside the change` is its only trace.
- The extent heuristic can misattribute a hunk. The index lists symbols flat: a named function nested in another — an inner function, or an arrow function assigned to a constant — ends its enclosing function's extent at its own start line, so a hunk deeper inside the enclosing function is reported under the innermost named symbol started before it. The region is right; the name and the relations may not be, because the callers are then asked for the inner symbol (on this change's own diff, the supervisor wiring inside `findIssues` maps to the `onProgress` function nested in it). A member listed after a container of a non-member kind ends the container early for the same reason, and a file with more than 200 nodes lists only its first 200 symbols. The prompt's caution covers all of it — an absent entry proves nothing — but the map is a reading aid, not a precise range or relation source.
- The relations are the index's: codegraph counts imports and type references as call sites, so a caller row can be a file named by its basename (an interface's users are its importers). The legend says so, and those rows are still use sites.
- A change whose changed files are all unindexed (documentation, configuration) gets no map and a progress line saying so; a change with no changed symbol in any indexed file gets a map that renders nothing. Both are reported, neither is an error.
- No recall claim. Whether the map moves cross-file defect detection is not measured here; it is the first revisit condition below.

## Revisit conditions

- Transcripts still show who-calls questions answered by `search_text`, or sessions ignore the section: revisit the placement and the legend before raising any bound.
- An end-to-end benchmark round can attribute cross-file findings to the map, or their absence to its bounds: re-tune the defaults with the token cost stated, as ADR 0004 Part IV requires for its own cap.
- ADR 0011 Part I's slicing of large changesets is reopened: `buildChangeStructure` already returns the per-file symbols and sites that clustering files into slices needs, and should be that fan-out's input rather than a second index pass.
- Codegraph reports symbol nesting or a definition's end line (its `query` already returns `endLine`; the file symbol map does not), or offers an index pinned to a revision: replace the extent heuristic with real extents, which also restores the relations of a hunk inside a large function, and retire the unpinned caution.
- Index calls get cheaper (a persistent server instead of one process per call) or the measured build routinely approaches its 60 s budget: revisit the call budget and the concurrency.

## References

- Implementation: `src/core/change-structure.ts` (the map), `src/agents/prompts.ts` (`structureLines`, the `structure` input of `reviewerPrompt`), `src/agents/reviewer.ts` (`structure` on `ReviewerDeps`), `src/core/supervisor.ts` (`findIssues`: the one build, its progress line, the fallback-estimate charge).
- Tests: `tests/unit/change-structure.test.js` (extents, hunk selection, ranking and caps, relations, degradation, determinism, concurrency, the time budget), `tests/unit/prompts.test.js` (line shapes, `maxChars`, hostile fields, placement, the byte-identical absent path), `tests/integration/supervisor.test.js` (computed once per run, angle sessions, degraded and failing builds, the fallback estimate).
- Behavior docs: the "Reading the reviewed code" section of `docs/review-loop.md`, `docs/design.md`, `docs/for-llm.md`, `README.md` and `docs/README.zh-CN.md`.
- Related decisions: [ADR 0004](0004-change-mode-review-pipeline.md), whose Part IV per-file attention prompt this follows up with cross-file attention; [ADR 0011](0011-deferred-and-rejected-directions.md), whose deferred slice fan-out is the next consumer of the map; [ADR 0001](0001-shared-review-executor.md) for the shared review executor.
