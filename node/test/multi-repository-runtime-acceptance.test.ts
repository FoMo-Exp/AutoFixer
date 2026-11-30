/**
 * Multi-repository runtime acceptance (DAT-297, ADR-0011).
 *
 * The T1–T6 implementation is merged; this suite is the acceptance run over a
 * workspace that binds **two repositories across two providers** (the
 * deployment's GitHub repository A and a GitLab repository B), configured for
 * complete-set enforcement. The immutable gate row is appended exactly as a
 * forward migration would; the shipped deployment still passes no enforcement
 * option, keeps the gate `disabled`, and refuses the same workspace.
 *
 * What this file proves over the real HTTP boundary, the real control-plane
 * database and the real Go dsh server:
 *
 * - target selection lists both providers; A keeps the deployment pin and B's
 *   baseline is the commit its **checkout** capability resolves (no guess, no
 *   fallback);
 * - a create on the deployment's repository is authorized by the whole-set
 *   intersection, records A's immutable target and dispatches a real dsh run;
 *   detail, runs, stream and the legacy seam all serve that target;
 * - a create on B resolves the same target, but the execution plane refuses
 *   the repository identity. That refusal is the acceptance *blocker* found
 *   by DAT-297: `dsh` accepts only `github:FoMo-Exp/AutoFixer` and the
 *   delivery scope allow-lists only that URL, so no run or delivery can be
 *   executed against a second repository in this build. This suite pins the
 *   refusal so a later change cannot silently widen it, and the acceptance
 *   report records it as a blocker rather than a pass;
 * - a confirmed loss on B, unknown evidence on B, the workspace's own
 *   repository leaving the set, and a stale create are four distinct
 *   refusals; none is repaired by a restart;
 * - another tenant cannot enumerate the target list or create a task.
 *
 * Real OAuth browsers, a real deployment and a rolling upgrade are out of
 * reach for an automated run and are reported as blockers in
 * `docs/multi-repository-runtime-acceptance-v1.md`, not simulated.
 */

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
  CURRENT_SCHEMA_VERSION,
  MULTI_REPOSITORY_GATE_KEY,
  createIdentityRepositories,
  createProviderAccessRepositories,
  createRepositories,
  createWorkspaceRepositorySetRepository,
  seedProviderInstance,
} from "../src/control-plane/index.js";
import type {
  ControlPlaneDb,
  EnterpriseScope,
  ProviderAccessRepositories,
  WorkspaceScope,
} from "../src/control-plane/index.js";
import { WorkspaceRepositorySetError } from "../src/control-plane/errors.js";
import { bumpRepositorySetVersion } from "../src/control-plane/workspace-repository-repositories.js";
import { createStaticServiceCredentialStore } from "../src/provider-access/credentials.js";
import type { TaskResource } from "../src/api/task-store.js";
import type { TaskTargetList } from "../src/api/task-targets.js";
import {
  REPOSITORY_ID,
  SERVICE_CREDENTIAL,
  SERVICE_CREDENTIAL_REF,
  cookieSessionHeaders,
  startAuthApp,
  webLogin,
} from "./helpers/auth-app.js";
import type { AuthApp, LoggedInSession } from "./helpers/auth-app.js";
import type { DshServerHandle } from "./helpers/dsh-server.js";
import { startDshServer } from "./helpers/dsh-server.js";
import { exactRoutes, startFakeProvider } from "./helpers/fake-provider.js";
import type { FakeProvider } from "./helpers/fake-provider.js";
import { getJson, postJson } from "./helpers/http.js";

/** The second provider's repository and the commit its checkout credential proves. */
const REPO_B = "gitlab:acme/service-b";
const REPO_B_SHA = "b".repeat(40);
const REPO_B_NAME = "acme/service-b";
/** The deployment's configured pin for repository A. */
const REPO_A_SHA = "52081eaddca099967fd8be13b3060337fde50d3f";
const GITHUB_SUBJECT = "1001";
const GITLAB_SUBJECT = "9501";
const CHECKOUT_B_SECRET = "gitlab-checkout-token-dat297";
const DELIVERY_B_SECRET = "gitlab-delivery-token-dat297";

let dsh: DshServerHandle;
const apps: AuthApp[] = [];
const providers: FakeProvider[] = [];

beforeAll(async () => {
  dsh = await startDshServer({ approver: "github:local-operator" });
}, 180_000);

afterAll(async () => {
  await dsh.stop();
  while (apps.length > 0) {
    await apps.pop()?.stop();
  }
  while (providers.length > 0) {
    await providers.pop()?.close();
  }
});

function nowIso(): string {
  return new Date().toISOString();
}

function enableGate(db: ControlPlaneDb): void {
  db.prepare(
    `INSERT INTO deployment_feature_gate
       (key, min_schema_version, state, reason, created_at, created_by)
     VALUES (?, ?, 'enabled', ?, ?, ?)`,
  ).run(
    MULTI_REPOSITORY_GATE_KEY,
    CURRENT_SCHEMA_VERSION,
    "DAT-297 acceptance: the gate row a forward migration appends",
    nowIso(),
    "usr_auth_system",
  );
}

function insertSecondBinding(
  db: ControlPlaneDb,
  scope: WorkspaceScope,
  providerInstanceId: string,
  installationRef: string,
): void {
  const at = nowIso();
  db.prepare(
    `INSERT INTO workspace_repository_binding
       (id, enterprise_id, workspace_id, provider_instance_id, installation_ref,
        repository_id, repository_url, repository_name, position, status,
        created_at, updated_at, created_by, updated_by, version)
     VALUES ('wrb_acceptance_b', ?, ?, ?, ?, ?, 'https://gitlab.com/acme/service-b.git',
             ?, 2, 'active', ?, ?, ?, ?, 1)`,
  ).run(
    scope.enterprise_id,
    scope.workspace_id,
    providerInstanceId,
    installationRef,
    REPO_B,
    REPO_B_NAME,
    at,
    at,
    scope.actor_id,
    scope.actor_id,
  );
}

interface Acceptance {
  app: AuthApp;
  db: ControlPlaneDb;
  session: LoggedInSession;
  scope: WorkspaceScope;
  adminScope: EnterpriseScope;
  access: ProviderAccessRepositories;
  integrationA: string;
  integrationB: string;
  gitlabInstanceId: string;
  provider: FakeProvider;
}

/**
 * A real orchestrator over two providers. Provider HTTP is a local fake only
 * because a real OAuth application and installation are not available to this
 * run; every other component is the production one.
 */
async function startAcceptance(
  options: {
    enforcement?: "complete";
    githubRole?: string;
    gitlabRole?: string;
    viewer?: boolean;
  } = {},
): Promise<Acceptance> {
  const provider = await startFakeProvider(
    exactRoutes({
      "/projects/acme%2Fservice-b/repository/commits/main": {
        status: 200,
        body: { id: REPO_B_SHA },
      },
    }),
  );
  providers.push(provider);

  const app = await startAuthApp({
    dsh,
    repositoryIntegration: true,
    providerApiBaseUrl: provider.base_url,
    providerServiceCredentials: createStaticServiceCredentialStore({
      [SERVICE_CREDENTIAL_REF]: SERVICE_CREDENTIAL,
      "svc-checkout-a": "github-checkout-token-dat297",
      "svc-delivery-a": "github-delivery-token-dat297",
      "svc-checkout-b": CHECKOUT_B_SECRET,
      "svc-delivery-b": DELIVERY_B_SECRET,
    }),
    ...(options.enforcement !== undefined
      ? { multiRepositoryEnforcement: options.enforcement }
      : {}),
  });
  apps.push(app);
  const db = app.orchestrator.controlPlane as ControlPlaneDb;
  const session = await webLogin(app);
  const repos = createRepositories(db);
  const access = createProviderAccessRepositories(db);
  const scope: WorkspaceScope = {
    enterprise_id: app.enterpriseId,
    workspace_id: app.workspaceId,
    actor_id: "usr_test_operator",
  };
  const adminScope: EnterpriseScope = {
    enterprise_id: app.enterpriseId,
    actor_id: "usr_test_operator",
  };
  const integrationA = app.integration;
  if (integrationA === undefined) {
    throw new Error("fixture requires the seeded GitHub integration");
  }
  // A run that selects A from a set of several must still hold A's own
  // checkout/delivery capabilities (DAT-293).
  db.prepare(
    `UPDATE service_integration SET checkout_credential_ref = ?, delivery_credential_ref = ?
      WHERE id = ?`,
  ).run("svc-checkout-a", "svc-delivery-a", integrationA.id);
  repos.memberships.create(scope, {
    user_id: session.userId,
    role: options.viewer === true ? "viewer" : "owner",
  });
  access.roster.applySnapshot(scope, integrationA.id, {
    roles: [
      {
        subject: GITHUB_SUBJECT,
        login: "octo",
        source_kind: "direct_collaborator",
        provider_role: options.githubRole ?? "admin",
        authority_ref: REPOSITORY_ID,
        inherited_from: null,
      },
    ],
    verified_at: nowIso(),
  });

  const gitlab = seedProviderInstance(db, adminScope, {
    provider_type: "gitlab",
    origin_url: "https://gitlab.com",
  });
  const integrationB = access.integrations.create(scope, {
    provider_instance_id: gitlab.id,
    repository_id: REPO_B,
    repository_name: REPO_B_NAME,
    source_credential_ref: "svc-source-b",
    checkout_credential_ref: "svc-checkout-b",
    delivery_credential_ref: "svc-delivery-b",
    permission_visibility: "full",
    actor_id: "usr_test_operator",
  });
  createIdentityRepositories(db).identities.create({
    user_id: session.userId,
    provider_instance_id: gitlab.id,
    subject: GITLAB_SUBJECT,
    login: "gitlab-user",
    actor_id: "usr_test_operator",
  });
  access.roster.applySnapshot(scope, integrationB.id, {
    roles: [
      {
        subject: GITLAB_SUBJECT,
        login: "gitlab-user",
        source_kind: "direct_collaborator",
        provider_role: options.gitlabRole ?? "developer",
        authority_ref: REPO_B,
        inherited_from: null,
      },
    ],
    verified_at: nowIso(),
  });

  insertSecondBinding(db, scope, gitlab.id, integrationB.id);
  bumpRepositorySetVersion(db, adminScope, app.workspaceId);
  enableGate(db);

  return {
    app,
    db,
    session,
    scope,
    adminScope,
    access,
    integrationA: integrationA.id,
    integrationB: integrationB.id,
    gitlabInstanceId: gitlab.id,
    provider,
  };
}

function cookie(fx: Acceptance): Record<string, string> {
  return cookieSessionHeaders(fx.session);
}

function workspaceUrl(fx: Acceptance, workspaceId = fx.app.workspaceId): string {
  return `${fx.app.base}/api/v1/workspaces/${workspaceId}`;
}

interface ErrorBody {
  error: { code: string; details?: Record<string, unknown> };
}

function errorOf(response: { body: unknown }): ErrorBody["error"] {
  return (response.body as ErrorBody).error;
}

interface CreatedTask {
  id: string;
  current_run_id: string | null;
  repository_set_version: number | null;
  target: TaskResource["target"];
}

function selection(
  fx: Acceptance,
  repository: "a" | "b",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return repository === "a"
    ? {
        repository_id: REPOSITORY_ID,
        provider_instance_id: fx.app.providerInstanceId,
        installation_ref: fx.integrationA,
        base_ref: "main",
        expected_set_version: 2,
        expected_base_sha: REPO_A_SHA,
        ...overrides,
      }
    : {
        repository_id: REPO_B,
        provider_instance_id: fx.gitlabInstanceId,
        installation_ref: fx.integrationB,
        base_ref: "main",
        expected_set_version: 2,
        expected_base_sha: REPO_B_SHA,
        ...overrides,
      };
}

function createTaskOn(
  fx: Acceptance,
  repository: "a" | "b",
  overrides: Record<string, unknown> = {},
): Promise<{ status: number; body: unknown }> {
  return postJson<CreatedTask>(
    `${workspaceUrl(fx)}/tasks`,
    {
      target: selection(fx, repository, overrides),
      summary: `DAT-297 acceptance: run against repository ${repository.toUpperCase()}`,
      acceptance_criteria: ["the acceptance chain executed against the selected target"],
    },
    cookie(fx),
  );
}

async function taskCount(fx: Acceptance): Promise<number> {
  const list = await getJson<{ items: unknown[] }>(`${workspaceUrl(fx)}/tasks`, cookie(fx));
  expect(list.status).toBe(200);
  return list.body.items.length;
}

describe("multi-repository runtime acceptance (DAT-297)", () => {
  test("the shipped build refuses the two-repository set everywhere", async () => {
    // No enforcement option: the exact build the deployment ships. The gate
    // row being enabled is not enough — this build cannot execute the set.
    const fx = await startAcceptance();
    const ws = workspaceUrl(fx);

    const targets = await getJson<ErrorBody>(`${ws}/task-targets`, cookie(fx));
    expect(targets.status).toBe(403);
    expect(errorOf(targets)).toMatchObject({
      code: "AUTHORITY_RECHECK_REQUIRED",
      details: { reason: "capability_unverified" },
    });

    const created = await createTaskOn(fx, "b");
    expect(created.status).toBe(403);
    expect(errorOf(created).code).toBe("AUTHORITY_RECHECK_REQUIRED");

    // The same workspace and facts, read through the data layer: the set is
    // real, versioned and unsupported by this build — not missing.
    const set = createWorkspaceRepositorySetRepository(fx.db).getSet(fx.scope);
    expect(set).toMatchObject({
      multi_repository: true,
      set_version: 2,
      usable: false,
      blocked_reason: "MULTI_REPOSITORY_SCOPE_UNSUPPORTED",
    });
    expect(set.bindings).toHaveLength(2);
  });

  test("target selection lists both providers with provider-verified baselines", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });
    const ws = workspaceUrl(fx);

    const targets = await getJson<TaskTargetList>(`${ws}/task-targets`, cookie(fx));
    expect(targets.status).toBe(200);
    expect(targets.body).toMatchObject({
      repository_set_version: 2,
      multi_repository: true,
      selection_required: true,
      usable: true,
      blocked_reason: null,
    });
    expect(targets.body.targets).toHaveLength(2);

    const a = targets.body.targets.find((target) => target.repository_id === REPOSITORY_ID);
    expect(a).toMatchObject({
      installation_ref: fx.integrationA,
      baseline: { state: "trusted", base_ref: "main", base_sha: REPO_A_SHA },
    });
    const b = targets.body.targets.find((target) => target.repository_id === REPO_B);
    expect(b).toMatchObject({
      provider_instance_id: fx.gitlabInstanceId,
      installation_ref: fx.integrationB,
      baseline: { state: "trusted", base_ref: "main", base_sha: REPO_B_SHA },
    });

    // B's baseline came from its checkout capability, on the exact GitLab
    // endpoint — A kept its pin and made no provider call.
    expect(fx.provider.urls()).toEqual(["/projects/acme%2Fservice-b/repository/commits/main"]);
    expect(fx.provider.requests[0]?.headers["private-token"]).toBe(CHECKOUT_B_SECRET);
  });

  test("a task on the deployment repository executes inside the two-repository set", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });
    const ws = workspaceUrl(fx);

    // A multi-repository workspace refuses to infer A from the legacy shape;
    // the caller must select an explicit target.
    const withoutTarget = await postJson<ErrorBody>(
      `${ws}/tasks`,
      { repository_id: REPOSITORY_ID, base_ref: "main", summary: "no selection" },
      cookie(fx),
    );
    expect(withoutTarget.status).toBe(400);
    expect(errorOf(withoutTarget).code).toBe("TARGET_REPOSITORY_REQUIRED");

    const created = await createTaskOn(fx, "a");
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const task = created.body as CreatedTask;
    expect(task.target).toMatchObject({
      repository_id: REPOSITORY_ID,
      provider_instance_id: fx.app.providerInstanceId,
      installation_ref: fx.integrationA,
      base_ref: "main",
      base_sha: REPO_A_SHA,
      set_version: 2,
    });
    expect(task.repository_set_version).toBe(2);
    expect(task.current_run_id).toMatch(/^run_/);

    // The run exists in the real dsh control plane: creation dispatched it.
    const dshRun = await fx.app.orchestrator.dsh.getRun(task.current_run_id!);
    expect(dshRun.run_id).toBe(task.current_run_id);
    expect(dshRun.task_id).toBe(task.id);

    // Detail, runs and timeline all name the same immutable target.
    const detail = await getJson<CreatedTask>(`${ws}/tasks/${task.id}`, cookie(fx));
    expect(detail.status).toBe(200);
    expect(detail.body.target).toEqual(task.target);
    const runs = await getJson<{
      items: Array<{ target: unknown; repository_set_version: unknown }>;
    }>(`${ws}/tasks/${task.id}/runs`, cookie(fx));
    expect(runs.status).toBe(200);
    expect(runs.body.items[0]?.target).toEqual(task.target);
    expect(runs.body.items[0]?.repository_set_version).toBe(2);
    expect((await getJson(`${ws}/tasks/${task.id}/timeline`, cookie(fx))).status).toBe(200);

    // The stream is opened against the task's target and set version.
    const stream = await fetch(`${ws}/tasks/${task.id}/stream`, {
      headers: cookie(fx),
      signal: AbortSignal.timeout(10_000),
    });
    expect(stream.status).toBe(200);
    await stream.body?.cancel();

    // The legacy task seam is the same protected path, and it serves the task.
    expect((await getJson(`${fx.app.base}/api/v1/tasks/${task.id}`, cookie(fx))).status).toBe(200);
  }, 60_000);

  test("a create on the second provider resolves its target but the execution plane refuses it", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });
    const countBefore = await taskCount(fx);

    // A stale observation is refused by the node before any provider or dsh
    // call: the target cannot be re-resolved from a newer set.
    const stale = await createTaskOn(fx, "b", { expected_set_version: 1 });
    expect(stale.status).toBe(409);
    expect(errorOf(stale).code).toBe("REPOSITORY_SET_VERSION_CONFLICT");

    // The node accepts the selection, proves B's baseline through GitLab and
    // dispatches. dsh then refuses: its create contract accepts only
    // `github:FoMo-Exp/AutoFixer`, and delivery is allow-listed to the same
    // URL. Nothing is materialized, so no task exists under a target the
    // execution plane cannot run.
    const refused = await createTaskOn(fx, "b");
    expect(refused.status).toBe(400);
    expect(errorOf(refused)).toMatchObject({
      code: "INVALID_REQUEST",
      details: { dsh_code: "INVALID_REPOSITORY_IDENTITY" },
    });
    expect(await taskCount(fx)).toBe(countBefore);
  }, 60_000);

  test("the intersection over both providers bounds the create", async () => {
    // Write on GitHub, read on GitLab: the whole-set intersection is read, so
    // no repository may be selected for a run.
    const mixed = await startAcceptance({
      enforcement: "complete",
      githubRole: "admin",
      gitlabRole: "reporter",
    });
    const onA = await createTaskOn(mixed, "a");
    expect(onA.status).toBe(403);
    expect(errorOf(onA)).toMatchObject({
      code: "FORBIDDEN",
      details: { action: "write" },
    });
    // An authorized read still answers, but grants nothing.
    expect((await getJson(`${workspaceUrl(mixed)}/tasks`, cookie(mixed))).status).toBe(200);

    // A viewer membership is refused even with provider write on both.
    const viewer = await startAcceptance({ enforcement: "complete", viewer: true });
    const viewerCreate = await createTaskOn(viewer, "a");
    expect(viewerCreate.status).toBe(403);
    expect(errorOf(viewerCreate).code).toBe("FORBIDDEN");
  }, 60_000);

  test("a confirmed loss on the second provider denies the task and survives a restart", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });
    const ws = workspaceUrl(fx);
    const created = await createTaskOn(fx, "a");
    expect(created.status).toBe(201);
    const taskId = (created.body as CreatedTask).id;
    expect((await getJson(`${ws}/tasks/${taskId}`, cookie(fx))).status).toBe(200);

    // The person is removed from GitLab: a confirmed loss, not "unknown".
    fx.access.roster.setAuthorityState(
      fx.scope,
      fx.integrationB,
      GITLAB_SUBJECT,
      "removed",
      nowIso(),
    );
    const denied = await getJson<ErrorBody>(`${ws}/tasks/${taskId}`, cookie(fx));
    expect(denied.status).toBe(403);
    expect(errorOf(denied)).toMatchObject({
      code: "FORBIDDEN",
      details: { reason: "capability_loss" },
    });
    expect((await getJson(`${ws}/tasks`, cookie(fx))).status).toBe(403);

    // Nothing was cached: the restarted process re-reads the loss.
    await fx.app.restart();
    const restarted = workspaceUrl(fx);
    const afterRestart = await getJson<ErrorBody>(`${restarted}/tasks/${taskId}`, cookie(fx));
    expect(afterRestart.status).toBe(403);
    expect(errorOf(afterRestart)).toMatchObject({
      code: "FORBIDDEN",
      details: { reason: "capability_loss" },
    });
  }, 90_000);

  test("unknown evidence blocks without becoming a removal, and recovers", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });
    const ws = workspaceUrl(fx);
    const created = await createTaskOn(fx, "a");
    expect(created.status).toBe(201);
    const taskId = (created.body as CreatedTask).id;

    fx.access.roster.setAuthorityState(
      fx.scope,
      fx.integrationB,
      GITLAB_SUBJECT,
      "unknown",
      nowIso(),
    );
    const blocked = await getJson<ErrorBody>(`${ws}/tasks/${taskId}`, cookie(fx));
    expect(blocked.status).toBe(403);
    expect(errorOf(blocked)).toMatchObject({
      code: "AUTHORITY_RECHECK_REQUIRED",
      details: { reason: "capability_unverified" },
    });

    // The same facts verify again; nothing was recorded as a downgrade.
    fx.access.roster.applySnapshot(fx.scope, fx.integrationB, {
      roles: [
        {
          subject: GITLAB_SUBJECT,
          login: "gitlab-user",
          source_kind: "direct_collaborator",
          provider_role: "developer",
          authority_ref: REPO_B,
          inherited_from: null,
        },
      ],
      verified_at: nowIso(),
    });
    expect((await getJson(`${ws}/tasks/${taskId}`, cookie(fx))).status).toBe(200);
  }, 60_000);

  test("the workspace's own repository leaving the set refuses closed after a restart", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });
    const ws = workspaceUrl(fx);
    const created = await createTaskOn(fx, "a");
    expect(created.status).toBe(201);
    const taskId = (created.body as CreatedTask).id;

    // The task's target leaves the set and the version moves. This build has
    // no removal API, so the storage-level change is the shape a future
    // audited removal path produces; the runtime must survive it.
    fx.db
      .prepare(
        `DELETE FROM workspace_repository_binding WHERE workspace_id = ? AND repository_id = ?`,
      )
      .run(fx.app.workspaceId, REPOSITORY_ID);
    bumpRepositorySetVersion(fx.db, fx.adminScope, fx.app.workspaceId);

    const denied = await getJson<ErrorBody>(`${ws}/tasks/${taskId}`, cookie(fx));
    expect(denied.status).toBe(403);
    expect(errorOf(denied)).toMatchObject({
      code: "AUTHORITY_RECHECK_REQUIRED",
      details: { action: "read", reason: "capability_unverified" },
    });
    // The legacy seam and artifacts refuse with the same decision.
    expect((await getJson(`${fx.app.base}/api/v1/tasks/${taskId}`, cookie(fx))).status).toBe(403);
    expect(
      (await getJson(`${ws}/tasks/${taskId}/artifacts/art_acceptance`, cookie(fx))).status,
    ).toBe(403);

    await fx.app.restart();
    const afterRestart = await getJson<ErrorBody>(
      `${workspaceUrl(fx)}/tasks/${taskId}`,
      cookie(fx),
    );
    expect(afterRestart.status).toBe(403);
    expect(errorOf(afterRestart)).toMatchObject({
      code: "AUTHORITY_RECHECK_REQUIRED",
      details: { reason: "capability_unverified" },
    });
  }, 90_000);

  test("another tenant cannot enumerate targets or create on the set", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });

    const foreignTargets = await getJson<ErrorBody>(
      `${workspaceUrl(fx, "wsp_other")}/task-targets`,
      cookie(fx),
    );
    expect(foreignTargets.status).toBe(404);
    expect(errorOf(foreignTargets).code).toBe("NOT_FOUND");

    const foreignCreate = await postJson<ErrorBody>(
      `${workspaceUrl(fx, "wsp_other")}/tasks`,
      { target: selection(fx, "b"), summary: "another tenant's workspace" },
      cookie(fx),
    );
    expect(foreignCreate.status).toBe(404);
    expect(errorOf(foreignCreate).code).toBe("NOT_FOUND");

    // Another tenant's set is not readable through the data layer either.
    expect(() =>
      createWorkspaceRepositorySetRepository(fx.db).getSet({
        enterprise_id: "ent_other",
        workspace_id: fx.app.workspaceId,
        actor_id: "usr_other",
      }),
    ).toThrow(/not found/i);
  }, 60_000);

  test("an older build or a newer rollout decision refuses to establish authority", async () => {
    const fx = await startAcceptance({ enforcement: "complete" });

    // A gate row decided by a newer schema is unreadable, not "enabled".
    fx.db
      .prepare(
        `INSERT INTO deployment_feature_gate
           (key, min_schema_version, state, reason, created_at, created_by)
         VALUES (?, ?, 'enabled', ?, ?, ?)`,
      )
      .run(
        MULTI_REPOSITORY_GATE_KEY,
        CURRENT_SCHEMA_VERSION + 1,
        "future rollout this build does not understand",
        nowIso(),
        "usr_auth_system",
      );

    let refused: unknown;
    try {
      createWorkspaceRepositorySetRepository(fx.db, {
        multiRepositoryRuntime: "complete",
      }).gate();
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(WorkspaceRepositorySetError);
    expect((refused as WorkspaceRepositorySetError).code).toBe("FEATURE_GATE_UNREADABLE");
  });
});
