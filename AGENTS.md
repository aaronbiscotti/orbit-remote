# Engineering checklist

The implementing agent and a separate reviewing agent must each apply this checklist to the complete diff, independently record evidence and report findings before integration. The reviewer must trace callers and challenge the implementation, including its tests. The implementer must resolve blockers and request another review of material fixes. Record unavailable evidence. Mark inapplicable areas with a reason.

For every abstraction, limit, fallback, stored field, dependency and test, explain **what breaks if it is removed**. Delete what has no demonstrated purpose. A line count is not a quality target. Every increase needs a proportionate explanation.

## 1. Root cause and design

- [ ] Trace the symptom to the original decision or data. Separate user requirements, technical requirements and assumptions.
- [ ] Search the entire repository first. Consider deletion, correcting the upstream contract or changing one existing function. Explain why a simpler alternative would fail.
- [ ] Remove downstream workarounds made obsolete by the fix. Justify each shared file and every change beyond the immediate requirement.

## 2. Centralization and duplication

- [ ] Identify the owner of each decision. Trace all callers across UI, host, transport, storage, integrations and instructions. Reuse existing queries and implementations.
- [ ] Justify each duplicated representation or validation by its independent guarantee. If similar functions stay separate, explain precisely why combining them would be wrong.

## 3. Constraints and complexity

- [ ] Identify the source, failure boundary and change impact of each hardcoded value, maximum, minimum, timeout, batch size, retry and threshold. Remove arbitrary limits or replace them with a documented control.
- [ ] Explain which concrete complexity each abstraction removes, who changes each setting, why each fallback is correct for missing input and why existing libraries are insufficient for new dependencies.
- [ ] Identify deployed consumers of compatibility paths and their removal conditions. Document feature flag rollout, disabled behavior and retirement. Delete speculation.

## 4. Code quality and organization

- [ ] Use domain names, idiomatic language and repository conventions. Keep contracts explicit, functions focused and files with the domain that owns them.
- [ ] Simplify nested logic, repeated branches, argument chains and intermediate state. Justify loose types, casts, optional fields, ignored errors and broad catches.
- [ ] Remove dead paths, imports, abandoned implementations and comments that repeat the code. Explain unusual constraints and surface actionable failures.

## 5. Contracts and normalization

- [ ] Read the real source, API, schema or connector. Normalize once at the boundary, use stable identities and justify regexes, splitting and formatting assumptions.
- [ ] Distinguish missing, unknown, empty, zero, false and unavailable. Preserve historical meaning, units, currency and precision. Round at the specified boundary. Distinguish durations, instants, business dates and time zones.

## 6. Storage and performance

- [ ] Inspect existing tables, columns, views, migrations, queries and file formats. Check readers and writers, including scheduled, reporting and historical consumers, before removal.
- [ ] Justify denormalization, JSON, caches and duplicated fields. Avoid unchanged writes. Enforce invariants with transactions, constraints or appropriate file replacement.
- [ ] Check loops for repeated queries or service calls. Batch, filter, aggregate and paginate at the right boundary. Check expensive execution plans and weigh index benefits against writes.
- [ ] Review migration locks, rollout order, existing records, compatibility and rollback. For scaling claims report measured database queries, external requests and elapsed time at 10, 100 and 1,000 records. Explain growth and identify simulations.

## 7. Agent architecture

- [ ] Keep interpretation and explanations in instructions where tools supply evidence. Keep arithmetic, reconciliation, authorization, ownership and irreversible writes deterministic at execution boundaries.
- [ ] Challenge hardcoded heuristics, conflicting instructions, duplicated tools and unnecessary steps. Minimize tool inputs and context reloads. Report unavailable information accurately.

## 8. Permissions and ownership

- [ ] Identify the authoritative permission resolver and current membership, role, organization, workspace and resource scope. Check distinct read, edit, download, approval and administration rights.
- [ ] Check agent actions, secondary views, counts, exports, notifications, attachments, search and background jobs. Preserve ownership in storage. Review stale permissions, in-flight operations and repeated permission lookups.

## 9. Writes, retries and reliability

- [ ] Trace atomic operations, retries, simultaneous actors, double submission and stale responses. Distinguish failure from an unknown outcome and explain interruption recovery.
- [ ] Justify lock duration, scope and ordering. Keep external calls outside database locks where possible. Verify valid transitions and correct actor, original value, result and reason on every entry point.

## 10. Frontend lifecycle

- [ ] Assign one owner per state value. Derive values when practical. Trace render dependencies, object identity, subscriptions, effects and cleanup. Justify memoization with evidence.
- [ ] Avoid duplicate requests and unrelated refreshes. Invalidate affected views, reject stale results, reset on context changes and verify optional features settle when disabled. Exercise important interactions in the running browser or Electron app.

## 11. Production and deployment safety

- [ ] Check mixed versions, older UI assets, deployment order, syncs, migrations, integrations and rollback of new records. Replay historical workflows when applicable.
- [ ] Check initialization, worker registration, cancellation and graceful shutdown. Account for memory, connections, threads, external requests and blocking work on each event loop.
- [ ] Test unavailable dependencies, trace settings through all consumers and make failures diagnosable without logging private data. For Orbit, distinguish app startup, stream startup, network round trip, decoding and actual input latency.

## 12. Test necessity

For each new or materially changed test, answer these questions in the report. Group cases only when they share the same answers.

- [ ] Which real regression does it detect? What already covers it? Why extend an existing test or why is that insufficient?
- [ ] Does it exercise the behavior claimed? Are expectations independent and do they check the resulting state, identities, values and statuses? Which broken results could still pass?
- [ ] Can mocks, fixtures, helpers, duplicate scenarios or implementation-specific assertions go? Do parameterized cases cover distinct guarantees? Is this the cheapest suitable level?
- [ ] Is it deterministic when repeated and reordered, collected and executed in CI? For important regressions, demonstrate failure with the old or deliberately broken behavior, then restore and rerun.

## 13. Growth accounting

Each agent includes this table. Identify the comparison base and counting method. Report actual additions and removals, including zeros. Separate tests, production, documentation and tooling.

| Item | Added | Removed | Justification |
| --- | --- | --- | --- |
| Production lines | | | |
| Test lines | | | |
| Files | | | |
| Functions and classes | | | |
| Database tables | | | |
| Database columns | | | |
| API endpoints | | | |
| Agent tools | | | |
| Configuration settings | | | |
| Hardcoded constraints | | | |
| Dependencies | | | |
| Independent implementations of existing logic | | | |

## 14. Final simplification pass

Read the finished diff as if another engineer wrote it. Explicitly answer all ten questions.

1. What else can be deleted without changing required behavior?
2. Which changes duplicate an existing implementation?
3. Which workaround did correcting the upstream decision make unnecessary?
4. Which decisions are still made in multiple places?
5. Which judgment belongs in agent instructions?
6. Which abstractions lack a demonstrated benefit?
7. Which tests would still pass with incorrect behavior?
8. Which assumptions lack evidence?
9. Which shared files changed unnecessarily?
10. Would you choose this design from scratch? Why?

## 15. Completion report and release decisions

Use only **Verified**, **Partially verified**, **Failed** or **Not applicable**. Give evidence for every status. Distinguish inspection, isolated tests, integration tests, packaged builds and deployed-system evidence.

| Review area | Status | Evidence | Remaining risk |
| --- | --- | --- | --- |
| Root cause | | | |
| Centralization | | | |
| Simplicity | | | |
| Data contracts | | | |
| Database and performance | | | |
| Agent architecture | | | |
| Permissions | | | |
| Write guarantees | | | |
| Frontend lifecycle | | | |
| Deployment safety | | | |
| Test quality | | | |
| CI and production build | | | |

- **Critical** blocks integration for lost writes, incorrect ownership or payments, unauthorized operations or unrecoverable data loss.
- **High** blocks until resolved or explicitly accepted for incorrect outcomes, unreliable retries, deployment incompatibility or meaningful gaps in regression coverage.
- **Medium** requires fixing relevant duplication, avoidable load, arbitrary limits and fragile behavior.
- **Low** covers cosmetic, naming, organization and minor test refinements. Avoid delaying an otherwise reliable release.

Give separate decisions and reasons for integration into another development branch, merge into staging and production deployment. Passing tests alone cannot establish production readiness. A push to Orbit's main branch triggers packaging and publication. Report the exact commit, actual workflow result and outstanding device checks.
