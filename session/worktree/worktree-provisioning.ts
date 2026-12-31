import { errorMessage } from "../../shared/text.ts";
import fs from "node:fs";
import { isSameDirectoryPath } from "../../shared/canonical-paths.ts";
import { SPAWN_GAP_TRIGGER } from "../core/rebase-gate.ts";
import { describeDependencyCloneSkip, describeInstallNotice, describeInstallWarnings, describeInstalledDirs, installFailureReportsOf } from "../../server/git/core/dependency-clone-core.ts";
import { hydratedHeadConfigKey } from "../../server/core/integration-branch-core.ts";
import type { DependencySeedOutcome } from "../../server/git/dependency-clone.ts";
import type { AdoptWorktreeOptions, GitWorkspace, IntegrationSyncResult, Workspace, WorkspaceMembersSetup, WorktreeLifecycleContext, WorktreeSignature } from "./worktree-lifecycle-context.ts";
import { clock } from '../../shared/clock.ts';

const CREATION_ERROR_CHARS = 2000;

type WorktreeProvisioningDeps = {
  adoptWorktree(options: AdoptWorktreeOptions): void;
  resolveCommonGitDir(): string | null;
  runAutoRebase(trigger: string, signature: WorktreeSignature): Promise<void>;
  api: { computeWorktreeSignature(): Promise<WorktreeSignature | null> };
};

function forkSyncWarning(sync: IntegrationSyncResult | null, branch: string | null): string | null {
  if (!sync || !branch) return null;
  if (sync.outcome === "diverged") return `base ${branch} has diverged from origin/${branch}; forked from local`;
  if (sync.outcome === "fetch-failed") return `could not fetch origin/${branch}; forked from local`;
  if (sync.outcome === "checked-out") {
    return `${branch} is checked out with local changes and behind origin/${branch}; forked from local`;
  }
  if (sync.outcome === "update-failed") return `could not fast-forward ${branch} from origin/${branch}; forked from local`;
  return null;
}

function creationRefusalOf({ isGit, reason, error }: Workspace, integrationBranch: string | null): string | null {
  if (reason === "no-base-branch") {
    return integrationBranch
      ? `Integration branch "${integrationBranch}" not found. Create it, then start this session.`
      : "No default branch found. Configure integrationBranch or create main or master, then start this session.";
  }
  if (isGit || !error) return null;
  return reason === "disk-short" ? error : describeCreationError(error);
}

function describeCreationError(cause: string): string {
  return `Could not create a worktree for this session: ${cause.trim().slice(-CREATION_ERROR_CHARS)}`;
}

async function isHydratedWipWorktree(gitLookup: WorktreeLifecycleContext["gitLookup"], worktreeDir: string, branchHint: string | null): Promise<boolean> {
  const branch = branchHint || await gitLookup(["symbolic-ref", "--short", "HEAD"], { cwd: worktreeDir });
  if (!branch) return false;
  const marker = await gitLookup(["config", "--get", hydratedHeadConfigKey(branch)], { cwd: worktreeDir });
  return marker !== null && marker.length > 0;
}

function logCloneOutcome(id: string, clone: DependencySeedOutcome["clone"], worktreeDir: string): void {
  if (clone.action === "cloned") {
    console.log(`[session ${id}] cloned node_modules into ${worktreeDir} (${clone.dirs.join(", ")}) in ${clone.elapsedMs}ms`);
    return;
  }
  console.log(`[session ${id}] did not clone node_modules into ${worktreeDir}: ${describeDependencyCloneSkip(clone.reason)}`);
}

function logInstallOutcome(id: string, install: DependencySeedOutcome["install"], worktreeDir: string): void {
  const installedSummary = describeInstalledDirs(install);
  if (installedSummary) console.log(`[session ${id}] ${installedSummary} into ${worktreeDir}`);
  for (const warning of describeInstallWarnings(install)) console.log(`[session ${id}] ${warning}`);
}

interface NewWorktreeFinishDeps {
  id: string;
  baseBranch: string | null;
  initialSync: IntegrationSyncResult | null;
  workspace: Workspace;
  gitWorkspace: GitWorkspace;
  port: WorktreeLifecycleContext["port"];
  seedWorktreeDependencies: (mainCheckout: string, worktreeDir: string, branch: string | null, options?: { shouldAwaitCompletion?: boolean }) => Promise<void>;
  mainCheckout: string;
}

async function finishNewWorktreeProvision({ id, baseBranch, initialSync, workspace, gitWorkspace, port, seedWorktreeDependencies, mainCheckout }: NewWorktreeFinishDeps): Promise<boolean> {
  const baseWarning = forkSyncWarning(initialSync, workspace.base || baseBranch);
  if (typeof gitWorkspace.hydrateAfterSeed !== "function") {
    const syncWarning = [baseWarning, workspace.warning].filter(Boolean).join('; ');
    if (syncWarning) port.emit("worktree-warning", { id, branch: workspace.base || null, notice: syncWarning });
    port.emit("worktree-ready", { id, worktreeDir: workspace.cwd, branch: workspace.branch, base: workspace.base || null });
    await seedWorktreeDependencies(mainCheckout, workspace.cwd, workspace.base || null);
    return true;
  }
  await seedWorktreeDependencies(mainCheckout, workspace.cwd, workspace.base || null, { shouldAwaitCompletion: true });
  if (port.state().isDestroyed) return false;
  const hydrationWarning = await gitWorkspace.hydrateAfterSeed({ label: id, workspace });
  const syncWarning = [baseWarning, workspace.warning, hydrationWarning].filter(Boolean).join('; ');
  if (syncWarning) port.emit("worktree-warning", { id, branch: workspace.base || null, notice: syncWarning });
  port.emit("worktree-ready", { id, worktreeDir: workspace.cwd, branch: workspace.branch, base: workspace.base || null });
  return true;
}

async function notifySkippedHydration(gitWorkspace: GitWorkspace, port: WorktreeLifecycleContext["port"], id: string, branch: string | null, workspace: Workspace): Promise<void> {
  if (typeof gitWorkspace.hydrateAfterSeed !== "function") return;
  const skippedWarning = await gitWorkspace.hydrateAfterSeed({ label: id, workspace });
  if (skippedWarning) port.emit("worktree-warning", { id, branch, notice: skippedWarning });
}

function createWorktreeProvisioning(context: WorktreeLifecycleContext, deps: WorktreeProvisioningDeps) {
  const { id, integrationBranch, gitWorkspace, worktreeRoot, worktreeShare, seedDependencies, port, workspaceMembers, lifecycleState, currentProjectPath, effectiveIntegrationBranch, gitLookup, setMergeStatus } = context;
  const { adoptWorktree, resolveCommonGitDir, runAutoRebase, api } = deps;

  function syncableGitWorkspace(): (GitWorkspace & Required<Pick<GitWorkspace, "syncIntegrationBranch">>) | null {
    if (!gitWorkspace || typeof gitWorkspace.syncIntegrationBranch !== "function") return null;
    return gitWorkspace as GitWorkspace & Required<Pick<GitWorkspace, "syncIntegrationBranch">>;
  }

  async function resolveBaseForStart(): Promise<string | null> {
    const resolvedBase = effectiveIntegrationBranch();
    if (resolvedBase) return resolvedBase;
    if (!gitWorkspace || typeof gitWorkspace.detectDefaultBranch !== "function") return null;
    const detectedBase = await gitWorkspace.detectDefaultBranch({ projectPath: currentProjectPath() });
    lifecycleState.effectiveBase = detectedBase;
    return detectedBase;
  }

  async function syncIntegrationBranchForStart(
    trigger: string,
    branch: string | null,
  ): Promise<IntegrationSyncResult | null> {
    const syncGitWorkspace = syncableGitWorkspace();
    if (!syncGitWorkspace || !branch) return null;
    try {
      const sync = await syncGitWorkspace.syncIntegrationBranch({
        projectPath: currentProjectPath(),
        branch,
      });
      port.recordDecision({
        kind: "integration-sync",
        ts: clock.nowMs(),
        decision: trigger,
        outcome: sync.outcome,
        from: sync.from,
        to: sync.to,
      });
      if (sync.outcome === "fetch-failed" || sync.outcome === "update-failed") {
        const detail = sync.error ? `${sync.outcome}: ${sync.error}` : sync.outcome;
        console.warn(`[session ${id}] integration sync failed during ${trigger}: ${detail}`);
      }
      return sync;
    } catch (error) {
      console.warn(`[session ${id}] integration sync failed during ${trigger}: ${errorMessage(error)}`);
      return null;
    }
  }

  async function syncFreshWorktree(): Promise<void> {

    if (!syncableGitWorkspace()) return;
    const branch = await resolveBaseForStart();
    await syncIntegrationBranchForStart(SPAWN_GAP_TRIGGER, branch);
    if (port.state().isDestroyed) return;
    if (!lifecycleState.workspace) return;
    const signature = await api.computeWorktreeSignature();
    if (!signature) return;
    await runAutoRebase(SPAWN_GAP_TRIGGER, signature);
  }

  async function provisionWorkspaceMembers(setup: WorkspaceMembersSetup): Promise<boolean> {
    if (!setup.ok) {
      port.emit("worktree-blocked", { id, branch: null, notice: setup.error });
      return false;
    }
    const provisioned = await setup.members.provision();
    if (provisioned.ok) {
      lifecycleState.provisionedMembers = provisioned.members;
      for (const member of provisioned.members) await seedWorktreeDependencies(member.repoPath, member.dir, member.base ?? null);
      return true;
    }
    port.emit("worktree-blocked", { id, branch: setup.members.branch, notice: provisioned.error });
    return false;
  }

  function provision({ fresh = false, timing = "at-start" }: { fresh?: boolean; timing?: "at-start" | "ahead-of-start" } = {}): Promise<boolean> {
    const provisioned = provisionedAhead ?? provisionAnew({ fresh });
    provisionedAhead = timing === "ahead-of-start" ? provisioned : null;
    return provisioned;
  }

  function provisionAnew(options: Parameters<typeof provisionWorktree>[0]): Promise<boolean> {
    provisionAbort.abort();
    provisionAbort = new AbortController();
    return provisionWorktree(options);
  }

  function blockStart(notice: string): boolean {
    console.warn(`[session ${id}] start blocked: ${notice}`);
    lifecycleState.worktreeNotice = notice;
    port.emit("worktree-blocked", { id, branch: integrationBranch, notice });
    return false;
  }

  async function provisionWorktree({ fresh = false }: { fresh?: boolean }): Promise<boolean> {
    if (workspaceMembers) return provisionWorkspaceMembers(workspaceMembers);
    if (!gitWorkspace) return true;
    if (lifecycleState.worktreeDir && fs.existsSync(lifecycleState.worktreeDir)) {
      await Promise.resolve(gitWorkspace.populate({
        projectPath: currentProjectPath(),
        wtDir: lifecycleState.worktreeDir,
        shareList: worktreeShare,
      })).catch(() => {});
      if (fresh) await syncFreshWorktree();
      await seedExistingWorktree(lifecycleState.worktreeDir, lifecycleState.workspace);
      return true;
    }
    const baseBranch = await resolveBaseForStart();
    const initialSync = await syncIntegrationBranchForStart("initial-create", baseBranch);
    if (port.state().isDestroyed) return false;
    let workspace: Workspace;
    try {
      workspace = await gitWorkspace.create({
        projectPath: currentProjectPath(),
        owner: `session:${id}`,
        teamId: "session",
        label: id,
        baseBranch,
        configuredIntegrationBranch: integrationBranch,
        worktreeBase: worktreeRoot,
        shareList: worktreeShare,
      });
    } catch (error) {
      return blockStart(describeCreationError(errorMessage(error)));
    }
    const refusal = creationRefusalOf(workspace, integrationBranch);
    if (refusal !== null) return blockStart(refusal);
    if (workspace?.reason === "branch-in-use") {
      let adopted = false;
      if (workspace.branch && workspace.conflictPath && fs.existsSync(workspace.conflictPath)
          && !isSameDirectoryPath(workspace.conflictPath, currentProjectPath())) {
        try {
          adoptWorktree({ worktreeDir: workspace.conflictPath, branch: workspace.branch, base: workspace.base || integrationBranch });
          adopted = true;
        } catch (error) {
          console.warn(`[session ${id}] survivor adopt failed: ${errorMessage(error)} - running in place`);
        }
      }
      if (adopted && lifecycleState.worktreeDir) {
        lifecycleState.worktreeNotice = null;
        await Promise.resolve(gitWorkspace.populate({
          projectPath: currentProjectPath(),
          wtDir: lifecycleState.worktreeDir,
          shareList: worktreeShare,
        })).catch(() => {});
        port.emit("worktree-ready", {
          id,
          worktreeDir: lifecycleState.worktreeDir,
          branch: workspace.branch,
          base: effectiveIntegrationBranch(),
        });
        await seedExistingWorktree(lifecycleState.worktreeDir, workspace);
        return true;
      }
      lifecycleState.worktreeNotice = `session branch already checked out at ${workspace.conflictPath}; running in place`;
      port.emit("worktree-blocked", { id, branch: effectiveIntegrationBranch(), notice: lifecycleState.worktreeNotice });
    }
    if (!workspace?.isGit) {
      await notifySkippedHydration(gitWorkspace, port, id, effectiveIntegrationBranch(), workspace);
      lifecycleState.worktreeDir = null;
      lifecycleState.isWorktree = false;
      return true;
    }
    lifecycleState.workspace = workspace;
    lifecycleState.effectiveBase = workspace.base || null;
    lifecycleState.worktreeDir = workspace.cwd;
    lifecycleState.commonGitDir = resolveCommonGitDir();
    lifecycleState.baseSha = workspace.baseSha || null;
    lifecycleState.worktreeNotice = null;
    setMergeStatus("none", {}, { emit: false });
    lifecycleState.isWorktree = true;
    return finishNewWorktreeProvision({ id, baseBranch, initialSync, workspace, gitWorkspace, port, seedWorktreeDependencies, mainCheckout: currentProjectPath() });
  }

  let provisionAbort = new AbortController();
  let provisionedAhead: Promise<boolean> | null = null;
  const seedsInFlight = new Set<Promise<unknown>>();

  async function stopSeeding(): Promise<void> {
    provisionAbort.abort();
    await Promise.all(seedsInFlight);
  }

  async function seedExistingWorktree(worktreeDir: string, workspace: Workspace | null): Promise<void> {
    if (await isHydratedWipWorktree(gitLookup, worktreeDir, workspace?.branch ?? null)) return;
    await seedWorktreeDependencies(currentProjectPath(), worktreeDir, effectiveIntegrationBranch());
  }

  async function seedWorktreeDependencies(mainCheckout: string, worktreeDir: string, branch: string | null, { shouldAwaitCompletion = false }: { shouldAwaitCompletion?: boolean } = {}): Promise<void> {
    if (!seedDependencies) return;
    const { signal } = provisionAbort;
    if (signal.aborted) return;
    const seedRun = seedDependencies({ mainCheckout, worktreeDir, signal });
    const reported = seedRun.completion.then((outcome) => reportSeedOutcome(outcome, worktreeDir, branch));
    seedsInFlight.add(reported);
    void reported.finally(() => seedsInFlight.delete(reported));
    if (shouldAwaitCompletion || await seedRun.blocksSpawn) await reported;
  }

  function reportSeedOutcome(outcome: DependencySeedOutcome | null, worktreeDir: string, branch: string | null): void {
    if (!outcome) return;
    const { clone, install } = outcome;
    logCloneOutcome(id, clone, worktreeDir);
    logInstallOutcome(id, install, worktreeDir);
    for (const report of installFailureReportsOf(install)) port.emit("dependency-install-failed", { id, ...report });
    const { notice, failureKind, installDetails } = describeInstallNotice(install);
    if (!notice) return;
    port.emit("worktree-warning", { id, branch, notice, ...(failureKind ? { failureKind } : {}), ...(installDetails.length ? { installDetails } : {}) });
  }

  return { provision, stopSeeding };
}

export { createWorktreeProvisioning };
