# Multi-repository runtime acceptance (v1)

Status: **acceptance run complete for DAT-297. It does not pass a controlled
opening: the execution and delivery planes still accept only the deployment's
own repository, so a run or delivery against a second repository cannot execute
in this build. The multi-repository gate must stay closed.**

This document records the DAT-297 acceptance run under ADR-0011 over the
implementation merged for DAT-291 … DAT-296. It lists the environment, the
baseline, the exact commands, every acceptance item with its evidence, what is
automated versus real-environment, and the blockers that remain. It does not
enable any rollout switch and it does not implement removal or rollback.

Baseline: `main` at `365fcb2` (DAT-296). The acceptance change adds only
`node/test/multi-repository-runtime-acceptance.test.ts` and this document.

## 1. Environment

| Fact                     | Value                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| Date                     | 2026-11-30                                                                                |
| OS / architecture        | macOS 27.2.0 (Darwin arm64)                                                               |
| Node                     | v22.20.0                                                                                  |
| Go (real dsh server)     | go1.25.6 darwin/arm64                                                                     |
| Test runner              | vitest 3.2.7                                                                              |
| Control plane            | real SQLite file per app (`openControlPlaneDb`)                                           |
| Execution control plane  | real Go `dsh serve` over a private Unix socket, built from this checkout                  |
| Provider HTTP            | local fake HTTP server **only** because no real OAuth app/installation is available       |
| Deployment configuration | tests pass `multiRepositoryEnforcement: "complete"` and append an `enabled` gate row       |
| Shipped default          | no enforcement option; gate stays `disabled`; asserted closed by the acceptance suite      |

The gate row is appended exactly as the forward migration in
`docs/contracts/workspace-repository-scope-v1.md` §4 prescribes. No environment
variable or UI toggle is used, and no production switch is enabled by this
document or by the suite.

## 2. Commands and results

All commands ran from `node/` on the acceptance branch; every result below is
the observed output of an actual run, not a projection.

| Command                                                                                        | Result                          |
| ---------------------------------------------------------------------------------------------- | ------------------------------- |
| `npm run lint`                                                                                 | pass, no findings               |
| `npm run typecheck`                                                                            | pass, no diagnostics            |
| `npm run format:check`                                                                         | pass (see §7 for the final run) |
| `npx vitest run test/multi-repository-runtime-acceptance.test.ts`                               | 10/10 pass                      |
| `npx vitest run test/multi-repository-runtime-acceptance.test.ts test/repository-set-change-http.test.ts test/repository-set-change.test.ts test/authorization-context.test.ts test/protected-path-authority.test.ts test/protected-path-collab-authority.test.ts test/run-target-dispatch.test.ts test/run-targets.test.ts test/authorization-observability.test.ts test/authorization-status-http.test.ts test/task-target-http.test.ts` | 11 files, 150/150 pass |

The acceptance suite is the DAT-297 evidence for the runtime chain. The other
suites are re-run unchanged as regression evidence for the decision boundaries
they own; each is named in the matrix below.

## 3. Acceptance matrix

### 3.1 New end-to-end acceptance suite

`node/test/multi-repository-runtime-acceptance.test.ts` runs a real
orchestrator in complete-set enforcement mode over a workspace with two
repositories on two providers: the deployment's GitHub repository A
(`github:FoMo-Exp/AutoFixer`) and GitLab repository B (`gitlab:acme/service-b`,
provider instance `https://gitlab.com`). Both are backed by verified roster
evidence for the same human identity.

| Test                                                                                                                    | Proves                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `the shipped build refuses the two-repository set everywhere`                                                           | Without the enforcement option (the shipped deployment) the target list and a create on B both refuse `AUTHORITY_RECHECK_REQUIRED`; the data layer reports the set as `MULTI_REPOSITORY_SCOPE_UNSUPPORTED`.                       |
| `target selection lists both providers with provider-verified baselines`                                                | `GET /task-targets` returns both active bindings at set version 2, `selection_required: true`; A keeps the deployment pin; B's baseline is the full commit its **checkout** credential resolves from the exact GitLab endpoint.   |
| `a task on the deployment repository executes inside the two-repository set`                                            | The legacy shape is refused `TARGET_REPOSITORY_REQUIRED`; an explicit A target creates a task, dispatches a real dsh run, and serves the same immutable target on detail, runs, timeline, SSE open and the legacy `/api/v1/tasks` seam. |
| `a create on the second provider resolves its target but the execution plane refuses it`                                | A stale observed set version is refused `REPOSITORY_SET_VERSION_CONFLICT` before any call; the current selection resolves B's baseline, is dispatched, and is refused by dsh with `INVALID_REPOSITORY_IDENTITY`. No task is materialized. **This is blocker 1.** |
| `the intersection over both providers bounds the create`                                                                | Write on A and read on B yields read only: creating on either repository is `FORBIDDEN` for `write`; a `viewer` membership is refused even with provider write on both.                                                          |
| `a confirmed loss on the second provider denies the task and survives a restart`                                        | A confirmed GitLab removal denies the A-target task `FORBIDDEN / capability_loss` and the workspace task list; the restarted process re-reads the same loss.                                                                  |
| `unknown evidence blocks without becoming a removal, and recovers`                                                      | Unknown GitLab evidence blocks `AUTHORITY_RECHECK_REQUIRED / capability_unverified`; re-verification restores access and no downgrade was recorded.                                                                            |
| `the workspace's own repository leaving the set refuses closed after a restart`                                         | Removing A's binding and moving the set version makes every decision unverifiable (`capability_unverified`), including the legacy seam and artifacts; a restart changes nothing.                                                |
| `another tenant cannot enumerate targets or create on the set`                                                          | Another tenant's workspace target list and create are `NOT_FOUND`; the data layer does not expose this tenant's set.                                                                                                            |
| `an older build or a newer rollout decision refuses to establish authority`                                             | A gate row decided by a newer schema makes `gate()` fail `FEATURE_GATE_UNREADABLE`; authority is never established from a future rollout decision.                                                                              |

### 3.2 Merged-suite evidence per acceptance item

| Acceptance item                                                                                                               | Evidence (all passing)                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cross-provider capability intersection                                                                                        | New suite `the intersection over both providers bounds the create`; `authorization-context.test.ts` `GitHub and GitLab evidence intersect across providers`, `write on A and read on B yields read only`; `protected-path-authority.test.ts` `the intersection over every repository bounds each action` |
| Target selection and immutable binding                                                                                        | New suite `target selection lists both providers with provider-verified baselines`; `task-target-http.test.ts` all 6 tests; `run-targets.test.ts` `runtime target resolution` and `provider ref resolution`                                        |
| Role policy (assigned role + provider role)                                                                                   | New suite intersection/viewer test; `authorization-context.test.ts` `the assigned role and action policy still bound the verified ceiling`, `GitLab roles map through the same explicit capability policy`                                         |
| Cross-tenant isolation                                                                                                        | New suite tenant test; `authorization-context.test.ts` `another tenant's member cannot obtain a context for this workspace`; `protected-path-authority.test.ts` mixed-tenant refusals; `repository-set-change-http.test.ts` `does not enumerate workspaces the caller is not a member of` |
| Downgrade (`降权`)                                                                                                            | New suite confirmed loss; `authorization-context.test.ts` `a confirmed downgrade persists and provider recovery still needs reapproval`; `repository-set-change-http.test.ts` `confirms the exact reduction and commits the bindings atomically`    |
| Unknown evidence                                                                                                              | New suite unknown-evidence test; `authorization-context.test.ts` `an unverified repository denies without being recorded as a confirmed loss`; `repository-set-change-http.test.ts` `refuses the whole addition when a member's evidence is unknown` |
| Set change / stale consumers                                                                                                  | New suite workspace-repository-leaves test; `protected-path-authority.test.ts` `a set change invalidates a subscription bound to the old version`, `SSE replay with Last-Event-ID is refused once the set moved`, `a live stream closes when the set changes while it is open`, `a change persisted by another process applies without a local signal` |
| Legacy task seam (`旧任务/接口`)                                                                                               | New suite legacy seam served on A and refused after the set change; `protected-path-authority.test.ts` legacy seam probes under complete-set enforcement                                                                                          |
| SSE (open, replay, live close)                                                                                                 | `protected-path-authority.test.ts` three stream tests above; new suite opens an SSE stream against the targeted task                                                                                                                             |
| Worker step                                                                                                                   | `run-target-dispatch.test.ts` 9 tests: whole-set intersection, terminal old set version, target no longer a binding, withdrawn checkout/delivery capability, unverifiable authority, and the task-service start gate                        |
| Delivery                                                                                                                      | `protected-path-collab-authority.test.ts` `delivery authority is re-observed against the delivery's target before the write`: requester capability against the delivery's repository, a reduction on another repository, a delivery whose repository left the set; `authorization-status-http.test.ts` audits a refused second delivery decision |
| Restart                                                                                                                       | New suite confirmed-loss, unknown-evidence and set-change tests restart the process; `protected-path-authority.test.ts` `the same decisions hold after a process restart`; `repository-set-change-http.test.ts` `the committed set denies every protected path before and after a restart` |
| Mixed version                                                                                                                 | New suite future-gate-row test; `authorization-observability.test.ts` 9 tests (running process refuses a newer database, unknown binding state refuses the whole set); `authorization-status-http.test.ts` versions and denial trend |
| Addition regression: loss refuses the whole addition                                                                          | `repository-set-change-http.test.ts` `refuses the whole addition when a member would lose verified code read`, `refuses the whole addition when a member's evidence has expired`                                                                   |
| Addition regression: exact downgrade confirmation                                                                             | `repository-set-change-http.test.ts` `refuses a confirmation that does not acknowledge the exact reductions`, `confirms the exact reduction and commits the bindings atomically`                                                                  |
| Addition regression: last effective owner                                                                                     | `repository-set-change-http.test.ts` `protects the last effective owner even when everyone still reads`; `repository-set-change.test.ts` last-owner domain tests                                                                                 |

## 4. Blockers

### 4.1 Execution plane is still pinned to the deployment repository (blocking)

`dsh/handlers_create.go:238-250` accepts only a repository id matching
`github:<owner>/<repo>` whose URL is `https://github.com/<owner>/<repo>`, then
calls `delivery.ValidateRepositoryURL`. `delivery/scope.go:34-45` allows only
`https://github.com/FoMo-Exp/AutoFixer` and its `.git` form. Consequence: the
node layer can select, authorize and record a task target on a second
repository (proved above), but dsh refuses the create with
`INVALID_REPOSITORY_IDENTITY`, so the run never executes. The acceptance suite
pins that refusal
(`a create on the second provider resolves its target but the execution plane
refuses it`) so it cannot be silently widened.

This is not a test-environment limitation: the allow-list is a compile-time
constant in the shipped server. Opening multi-repository execution requires an
execution-plane change (a deployment-configured repository scope with its own
security review), which is outside DAT-297.

### 4.2 Delivery write path is GitHub-only and allow-listed to the same repository (blocking for a real delivery)

`node/src/index.ts:962-990` wires exactly one shipped delivery provider
(GitHub) and resolves its credential from the integration; no GitLab delivery
provider is constructed. `delivery/scope.go` restricts the provider write to
the same `FoMo-Exp/AutoFixer` URL. The broker's **authorization** decision is
verified by `protected-path-collab-authority.test.ts` (requester capability is
re-asked against the delivery's own repository before every write), but an
actual provider write against a second repository cannot be executed in this
build.

### 4.3 No removal or rollback API

`addBinding` / `removeBinding` refuse unconditionally
(`node/src/control-plane/workspace-repository-repositories.ts`). The set-change
tests simulate the storage-level removal a future audited path would produce;
this is labelled as simulation, not as delivered removal. Per the issue, removal
and safe rollback remain a separate opening precondition and are **not**
claimed complete.

### 4.4 Real deployment, OAuth browsers and rolling upgrade not executable

No real enterprise OAuth application, enterprise directory, two-provider
installation or deployment environment was available to this run. The in-repo
OAuth provider is scripted and a local fake serves provider HTTP; neither is
real-environment evidence. A release owner must perform and attach:

1. browser login on a real deployment with two providers;
2. preview, confirmation and commit of a second repository, then every surface
   on the new set;
3. process restart;
4. a rolling upgrade with an older build refusing the newer schema/gate row.

The production rolling-upgrade sequence (old build, new build, forward
migration, rollback) has not been rehearsed. The in-process guards from DAT-296
are verified; a rehearsal against a real deployment is not.

## 5. What the gate decision may rely on

- The decision and authorization paths are implemented and verified for the
  shipped repository set and for a two-repository set at the HTTP, SSE,
  artifact, approval, message, memory, issue, worker-step and delivery-
  permission boundaries.
- The shipped build fails closed for a multi-repository set when enforcement is
  absent, when the gate is absent/disabled, and when the gate row was decided
  by a newer schema.
- The additions regression (loss refusal, unknown evidence, exact reduction
  confirmation, last effective owner, atomic audited commit) is intact.

It may **not** rely on multi-repository execution or delivery being available:
neither can run against a second repository until blockers 4.1 and 4.2 are
resolved by an execution-plane change, and a workspace with two bindings still
cannot be reduced through the API (4.3).

## 6. Remaining conditions for a controlled opening

1. Execution plane: parameterized repository scope for the selected target,
   with the same fail-closed rules and its own security review.
2. Delivery: a provider write path for every supported provider, authorized by
   the delivery broker and not by a hard-coded URL.
3. Audited removal and rollback, with the same preview/confirmation/last-owner
   rules as addition.
4. Real-deployment evidence in §4.4 and a rolling-upgrade rehearsal.
5. Alert thresholds and the release decision remain deployment-owned.

The rollout, rollback and audit plan in
`docs/multi-repository-rollout-gate-v1.md` §7–§9 is unchanged and still
requires
the above before any tenant is onboarded. The gate stays closed until then.
