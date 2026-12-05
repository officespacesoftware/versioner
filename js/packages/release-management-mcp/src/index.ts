#!/usr/bin/env node

/**
 * Release Management MCP Server — Model Context Protocol server for Git Flow
 * release management.
 *
 * Mutating actions follow a plan/confirm protocol: called without a confirmation
 * digest they describe the git objects they would create and change nothing. The
 * downmerge is the exception: it opens its pull request straight away, because
 * the pull request is the review.
 */

import { createRequire } from "node:module";
import { BUILD_COMMIT, BUILD_TIME } from "./build-info.js";
import { writeStructuredOutput } from "./output-file.js";
import {
  renderIncrementResult,
  renderPipelineTrigger,
} from "./render.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  GitFlowManager,
  ManualDownmergeRequired,
  ReleaseAgent,
  StalePlanError,
  assertPlanIsCurrent,
  initializeVersioner,
  messageCode,
  parseDownmergeRoute,
  renderChangePlan,
  renderManualDownmerge,
  type ChangePlan,
  type DownmergeResult,
  type SupersededPullRequest,
} from "@officespacesoftware/release-management-core";
import {
  OUTPUT_SCHEMAS,
  createdOutput,
  downmergeNextSteps,
  downmergeOutput,
  failed,
  hotfixNextSteps,
  incrementOutput,
  refused,
  releaseCandidateNextSteps,
  releaseOutput,
  revertOutput,
  structuredHandoff,
  structuredPlan,
  versionsOutput,
  type PlanTool,
  type ToolName,
  type ToolOutput,
} from "./structured.js";

/** Reported over the MCP handshake and by health_check; taken from the package itself. */
const SERVER_VERSION: string = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

/**
 * Over stdio, stdout is the JSON-RPC channel: anything written to it that is not
 * a protocol message corrupts the stream. The core library logs workflow progress
 * with console.log because its other front-end is a CLI, where that is correct, so
 * this front-end sends those writes to stderr instead. Applied before the transport
 * connects, and kept as a standing guard rather than a fix for any one caller.
 */
function redirectConsoleToStderr(): void {
  for (const method of ["log", "info", "debug"] as const) {
    console[method] = (...args: unknown[]): void => {
      console.error(...args);
    };
  }
}

/**
 * Present a plan for a human to approve, making it unambiguous that nothing has
 * happened yet and stating exactly how to proceed.
 */
function renderPlanForApproval(plan: ChangePlan, toolName: string): string {
  return `📋 Plan — nothing has been changed yet

${renderChangePlan(plan)}

To apply, call ${toolName} again with:
  confirm: "${plan.digest}"`;
}

interface ToolResult {
  text: string;
  structured: ToolOutput;
}

const TOOL_NAMES: readonly string[] = Object.keys(OUTPUT_SCHEMAS);

function isToolName(name: string): name is ToolName {
  return TOOL_NAMES.includes(name);
}

function numbered(steps: string[]): string {
  return steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
}

function planResult(plan: ChangePlan, toolName: PlanTool): ToolResult {
  return {
    text: renderPlanForApproval(plan, toolName),
    structured: { kind: "plan", tool: toolName, plan: structuredPlan(plan) },
  };
}

function staleResult(error: StalePlanError, toolName: PlanTool): ToolResult {
  return {
    text: renderStalePlan(error, toolName),
    structured: {
      kind: "stale",
      tool: toolName,
      code: "D1",
      text: error.message,
      provided: error.provided,
      plan: structuredPlan(error.plan),
    },
  };
}

/** Format a rejected apply, showing what the repository looks like now. */
function renderStalePlan(error: StalePlanError, toolName: string): string {
  return `⚠️  Not applied — the repository changed since this plan was made

${error.message}

The current plan is:

${renderChangePlan(error.plan)}

To apply this one instead, call ${toolName} with:
  confirm: "${error.plan.digest}"`;
}

/** A titled bullet list followed by a blank line, or nothing when there are no items. */
function renderBullets(title: string, items: string[]): string {
  if (items.length === 0) {
    return "";
  }
  return `\n${title}\n${items.map((item) => `  - ${item}`).join("\n")}\n`;
}

/** What became of the pull request a downmerge superseded, or nothing. */
function renderSuperseded(superseded: SupersededPullRequest | undefined): string {
  if (!superseded) {
    return "";
  }
  const pr = superseded.number ? `PR #${superseded.number} ` : "PR ";
  const pair = `(${superseded.head} → ${superseded.base})`;
  return superseded.error
    ? `\n⚠️  Could not close the superseded ${pr}${pair}: ${superseded.error}. Close it by hand.`
    : `\n🗂️  Closed ${pr}${pair} as superseded: ${superseded.url}`;
}

/** A line saying the run finished an earlier one, or nothing. */
function renderResumed(result: {
  resumed?: boolean;
  currentBranch: string;
  targetVersion?: { version: string };
}): string {
  if (!result.resumed) {
    return "";
  }
  return `♻️  Resumed: ${result.currentBranch} was already on origin at ${result.targetVersion?.version}, so it was not created again\n`;
}

/**
 * A create action's pull-request failure, with how to recover: running the same
 * action again resumes from the push, since the branch is on origin at its RC.0.
 */
function renderCreationPullRequestError(
  result: {
    pullRequestError?: string;
    currentBranch: string;
    targetVersion?: { version: string };
  },
  toolName: string,
  base: string
): string {
  if (!result.pullRequestError) {
    return "";
  }
  const version = result.targetVersion?.version;
  return (
    `\n⚠️  PR step failed: ${result.pullRequestError}` +
    `\n   To recover, call ${toolName} again with the same inputs: it resumes from ` +
    `the push and opens the pull request. Or open ${result.currentBranch} → ${base} ` +
    `by hand, titled "RC ${version} to ${base}".`
  );
}

/**
 * Release Management MCP Server
 *
 * This server provides intelligent Git Flow release management workflows:
 * - Release candidate creation (major, minor, patch) following the 6-step process
 * - Branch validation and synchronization checks
 * - Integration with versioner-mcp for version management
 * - Automated PR creation and workflow orchestration
 */
class ReleaseManagementMCPServer {
  private server: Server;
  private releaseAgent?: ReleaseAgent;
  private gitFlowManager?: GitFlowManager;
  private boundWorkingDirectory?: string;

  /**
   * Ensure gitFlowManager and releaseAgent are bound to `workingDirectory`.
   *
   * The MCP server is a long-lived stdio process; without this, the very first
   * tool call would lock these to whatever cwd it used and every subsequent call
   * — even with a different `workingDirectory` arg — would silently operate on
   * the original repo. Re-instantiate whenever the directory changes.
   */
  private async bindWorkingDirectory(
    workingDirectory: string,
    options: { initializeReleaseAgent?: boolean } = {}
  ): Promise<void> {
    if (this.boundWorkingDirectory !== workingDirectory) {
      this.gitFlowManager = new GitFlowManager(workingDirectory);
      delete this.releaseAgent;
      this.boundWorkingDirectory = workingDirectory;
    } else if (!this.gitFlowManager) {
      this.gitFlowManager = new GitFlowManager(workingDirectory);
    }

    if (options.initializeReleaseAgent && !this.releaseAgent) {
      this.releaseAgent = new ReleaseAgent(
        this.gitFlowManager!,
        workingDirectory
      );
      await this.releaseAgent.initialize();
    }
  }

  /**
   * A ReleaseAgent for running a downmerge. Not initialized, because a downmerge
   * reads git and GitHub and never rewrites VERSION; requiring the versioner
   * library to have loaded would refuse a downmerge that does not need it.
   */
  private downmergeAgent(): ReleaseAgent {
    return new ReleaseAgent(this.gitFlowManager!, this.boundWorkingDirectory!);
  }

  constructor() {
    this.server = new Server(
      {
        name: "release-management-mcp",
        version: SERVER_VERSION,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupToolHandlers();
    this.setupErrorHandling();
  }

  private setupErrorHandling(): void {
    this.server.onerror = (error) =>
      console.error("[Release Management MCP Error]", error);

    process.on("SIGINT", async () => {
      await this.cleanup();
      await this.server.close();
      process.exit(0);
    });
  }

  private setupToolHandlers(): void {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: "health_check",
            outputSchema: OUTPUT_SCHEMAS.health_check,
            title: "Health Check",
            description: `🩺  Health Check (read-only)

Reports whether the Release Management MCP server process is responsive, and
which GitHub credential the tools would use.

Creates nothing. The auth field names the credential source: "app <slug>" for a
GitHub App, "GH_TOKEN", "GITHUB_TOKEN", "gh", "gh hosts.yml", or "none". It never
shows a secret. Only with a GitHub App configured does it read the origin remote
of workingDirectory and contact GitHub, to mint an installation token for that
repository and report the permissions the installation granted, or the error.

Returns the server name, its package version, the commit and time it was built
from, the status, an ISO timestamp, the auth field, and a list of capability
descriptions.

The build fields identify which copy is answering, which the package version alone
cannot do when a local build and a published release share a version number. A
commit suffixed "-dirty" was built from an uncommitted working tree.`,
            inputSchema: {
              type: "object",
              properties: {
                workingDirectory: {
                  type: "string",
                  description:
                    "The repository whose GitHub App installation to check (optional, defaults to current directory). Used only when a GitHub App is configured",
                },
              },
            },
          },
          {
            name: "create_release_candidate",
            outputSchema: OUTPUT_SCHEMAS.create_release_candidate,
            title: "Create Release Candidate",
            description: `🎯  Create Release Candidate (RC)

Cuts a new release branch off develop and sets it to an RC.0 version.

- Input: releaseType — major (X+1.0.0), minor (X.Y+1.0) or patch (X.Y.Z+1),
  applied to develop's own VERSION. Defaults to minor.
- Aborts unless main is already merged into develop: a release must not be cut
  from a develop that is missing production changes.

Called WITHOUT 'confirm', this changes nothing except refreshing the
remote-tracking refs (it fetches origin's main, develop, release/* and hotfix/*
first, so the plan reflects origin): it returns a plan listing the
branch, commit, tag, pushes and pull request it would create, plus a digest. Pass
that digest back as 'confirm' to apply. If the repository changed in between, the
digest no longer matches and it refuses, returning a fresh plan.

Applying creates: the branch release/X.Y.Z off develop, a commit
"To version X.Y.Z-RC.0" touching only VERSION, an annotated tag X.Y.Z-RC.0, a push
of the branch and a push of the tag, and a pull request release/X.Y.Z → develop
titled "RC X.Y.Z-RC.0 to develop" (opened, or updated if one is already open).

If the pull request cannot be opened, that is reported with the result rather than
failing the action: the branch and tag are already on origin. Calling the tool
again then resumes: when origin already holds release/X.Y.Z at exactly
X.Y.Z-RC.0, the plan says so and only the missing steps run (the tag push if it
was missed, the pull request). A branch at any other version is refused.`,
            inputSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "string",
                  description:
                    "Digest of the plan you are approving, taken from a previous call made without this parameter. " +
                    "Omit to receive a plan without changing anything. " +
                    "This value must be entered by a human user. An agent must not carry a digest straight from a " +
                    "plan call into an apply call: present the plan, end the turn, and let a human send the digest " +
                    "back. The round trip is the approval — it is what makes the digest a gate and not just a " +
                    "staleness check.",
                },
                releaseType: {
                  type: "string",
                  enum: ["major", "minor", "patch"],
                  description:
                    "The type of release candidate to create: major (X.0.0-RC.0), minor (x.X.0-RC.0), or patch (x.x.X-RC.0). Defaults to minor if not specified.",
                },
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
                dryRun: {
                  type: "boolean",
                  description:
                    "Optional: if true, performs validation checks without making any changes (default: false)",
                },
              },
            },
          },
          {
            name: "create_hotfix",
            outputSchema: OUTPUT_SCHEMAS.create_hotfix,
            title: "Create Hotfix",
            description: `🚑  Create Hotfix (Patch RC)

Cuts a hotfix branch off main and sets it to the next patch RC.0 version.

- Version: main's own VERSION with the patch number incremented
- Opens the pull request to **main**, the one head/base pair that every later
  increment_release_candidate and release_version updates rather than duplicates
- Also opens a **draft** pull request to develop, so the fix's second destination
  is visible from the start. It is a placeholder: the branch holds only a version
  bump and conflicts with develop on VERSION by construction. It does not merge
  the hotfix into develop — the hotfix → develop downmerge still does that, from a
  merge branch, once the fix is written and deployed

Called WITHOUT 'confirm', this changes nothing except refreshing the
remote-tracking refs (it fetches origin's main, develop, release/* and hotfix/*
first, so the plan reflects origin): it returns a plan listing the
branch, commit, tag, pushes and pull request it would create, plus a digest. Pass
that digest back as 'confirm' to apply. If the repository changed in between, the
digest no longer matches and it refuses, returning a fresh plan.

Applying creates: the branch hotfix/X.Y.Z off main, a commit
"To version X.Y.Z-RC.0" touching only VERSION, an annotated tag X.Y.Z-RC.0, a push
of the branch and a push of the tag, a pull request hotfix/X.Y.Z → main titled
"RC X.Y.Z-RC.0 to main", carrying a warning not to merge before the hotfix has
been deployed, and a draft pull request hotfix/X.Y.Z → develop titled
"Hotfix X.Y.Z to develop". If a pull request for either head/base pair is already
open, its title and the watermarked region of its body are updated instead.

If the pull request into main cannot be opened, that is reported with the result
rather than failing the action, and the draft is still attempted. Calling the
tool again resumes, as for create_release_candidate, when origin already holds
hotfix/X.Y.Z at exactly X.Y.Z-RC.0.`,
            inputSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "string",
                  description:
                    "Digest of the plan you are approving, taken from a previous call made without this parameter. " +
                    "Omit to receive a plan without changing anything. " +
                    "This value must be entered by a human user. An agent must not carry a digest straight from a " +
                    "plan call into an apply call: present the plan, end the turn, and let a human send the digest " +
                    "back. The round trip is the approval — it is what makes the digest a gate and not just a " +
                    "staleness check.",
                },
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
                dryRun: {
                  type: "boolean",
                  description:
                    "Optional: if true, performs validation checks without making any changes (default: false)",
                },
              },
            },
          },
          {
            name: "increment_release_candidate",
            outputSchema: OUTPUT_SCHEMAS.increment_release_candidate,
            title: "Increment Release Candidate",
            description: `🔼  Increment Release Candidate

Bumps the RC number for an existing release or hotfix branch (e.g. RC.1 → RC.2).

- Input: optional base version (e.g., 1.2.0), or the full branch name
  (release/1.2.0 or hotfix/1.2.0) when both exist
- Target selection, in order:
  1. the version you pass explicitly;
  2. the currently checked-out release/hotfix branch, if it holds an RC;
  3. otherwise the newest RC across all branches.
- If a release/hotfix branch IS checked out but does not hold an RC, this ABORTS
  rather than silently acting on a different release train. Use list_versions to
  see every candidate, then pass the version you want.
- Refuses a branch whose version is behind its base's (develop for release/*,
  main for hotfix/*): the branch is stale. Promote or abandon it, or cut a new
  release candidate or hotfix instead.
- Works with both release/X.Y.0 and hotfix/X.Y.Z

Called WITHOUT 'confirm', this changes nothing except refreshing the
remote-tracking refs (it fetches origin's main, develop, release/* and hotfix/*
first, so the plan reflects origin): it returns a plan listing the
commit, tag, pushes and pull request it would create, plus a digest. Pass that
digest back as 'confirm' to apply. If the repository changed in between, the
digest no longer matches and it refuses, returning a fresh plan.

Applying creates: a commit "To version X.Y.Z-RC.<n+1>" touching only VERSION, an
annotated tag of the same name, a push of both to origin, and a pull request to the
branch's own base — develop for release/X.Y.Z, main for hotfix/X.Y.Z — opened, or
updated if one is already open.

When .release-management.json configures a pipeline trigger and the pushed
release branch conflicts with develop (previewed with git merge-tree), the result
also carries a "Manual downmerge needed: release/X.Y.Z → develop" handoff, the same
one the release → develop downmerge returns: carry it out as for a downmerge. No
pull request into develop is opened while it conflicts (one already open is still
updated), so the pipeline trigger starts the build. The plan says so in a note.
A hotfix whose pull request into main would conflict gets a plan warning instead:
that is a human decision, and the pull request is still opened.`,
            inputSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "string",
                  description:
                    "Digest of the plan you are approving, taken from a previous call made without this parameter. " +
                    "Omit to receive a plan without changing anything. " +
                    "This value must be entered by a human user. An agent must not carry a digest straight from a " +
                    "plan call into an apply call: present the plan, end the turn, and let a human send the digest " +
                    "back. The round trip is the approval — it is what makes the digest a gate and not just a " +
                    "staleness check.",
                },
                version: {
                  type: "string",
                  description:
                    "Optional target version to increment (e.g., '1.2.0'), or the full branch name " +
                    "('release/1.2.0' or 'hotfix/1.2.0') when both branches exist. " +
                    "When not provided, automatically finds the most recent version available on the upstream Git repository. " +
                    "If provided, this parameter must be entered by a human user.",
                },
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
                dryRun: {
                  type: "boolean",
                  description:
                    "Optional: if true, performs validation checks without making any changes (default: false)",
                },
              },
            },
          },
          {
            name: "release_version",
            outputSchema: OUTPUT_SCHEMAS.release_version,
            title: "Release Version",
            description: `🏁  Release Version (RC → Final)

Promotes a release candidate to a final version (e.g. 1.2.0-RC.3 → 1.2.0).

- Input: optional base version (e.g., 1.2.0), or the full branch name
  (release/1.2.0 or hotfix/1.2.0) when both exist
- Target selection, in order:
  1. the version you pass explicitly;
  2. the currently checked-out release/hotfix branch, if it holds an RC;
  3. otherwise the newest RC across all branches.
- If a release/hotfix branch IS checked out but does not hold an RC, this ABORTS
  rather than promoting a different release train. Use list_versions first.

Called WITHOUT 'confirm', this changes nothing except refreshing the
remote-tracking refs (it fetches origin's main, develop, release/* and hotfix/*
first, so the plan reflects origin): it returns a plan listing the
commit, tag, pushes, pull request and GitHub release it would create, plus a
digest. Pass that digest back as 'confirm' to apply. If the repository changed in
between, the digest no longer matches and it refuses, returning a fresh plan.

Applying creates: a commit "To version X.Y.Z" touching only VERSION, an annotated
tag of the same name, pushes of the branch and the tag, a pull request to main
carrying a warning not to merge before the deployment, a GitHub release whose
target is the release branch, and the pull request back to develop. For a hotfix
that develop pull request stays a draft placeholder (it conflicts on VERSION until
the hotfix → develop downmerge supersedes it).`,
            inputSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "string",
                  description:
                    "Digest of the plan you are approving, taken from a previous call made without this parameter. " +
                    "Omit to receive a plan without changing anything. " +
                    "This value must be entered by a human user. An agent must not carry a digest straight from a " +
                    "plan call into an apply call: present the plan, end the turn, and let a human send the digest " +
                    "back. The round trip is the approval — it is what makes the digest a gate and not just a " +
                    "staleness check.",
                },
                version: {
                  type: "string",
                  description:
                    "Optional specific version to release (e.g., '1.2.0'), or the full branch name " +
                    "('release/1.2.0' or 'hotfix/1.2.0') when both branches exist. " +
                    "When not provided, automatically finds the most recent version available on the upstream Git repository. " +
                    "If provided, this parameter must be entered by a human user.",
                },
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
                dryRun: {
                  type: "boolean",
                  description:
                    "Optional: if true, performs validation checks without making any changes (default: false)",
                },
              },
            },
          },
          {
            name: "initialize_versioner",
            outputSchema: OUTPUT_SCHEMAS.initialize_versioner,
            title: "Initialize Versioner",
            description: `📦  Initialize Versioner

Bootstraps version management in a repository that has none.

- Input: optional initial version; defaults to 0.1.0-RC.0
- Requires at least one commit, and nothing staged
- Refuses if a VERSION file already exists

Creates, all locally: the VERSION file, holding two lines — the version, then the
short HEAD hash; a commit "To version <version>" on the current branch staging only
VERSION; and an annotated tag <version> with the message "Release version
<version>".

Nothing is pushed and no pull request is opened, so there is no plan to confirm.`,
            inputSchema: {
              type: "object",
              properties: {
                version: {
                  type: "string",
                  description:
                    "Initial version (optional, defaults to 0.1.0-RC.0)",
                },
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
              },
            },
          },
          {
            name: "downmerge",
            outputSchema: OUTPUT_SCHEMAS.downmerge,
            title: "Downmerge",
            description: `⬇️  Downmerge one branch into another through a pull request

Routes (source → target):
- main → develop: merges main into a fresh branch cut off develop. Use after a
  release or hotfix reaches main.
- release → develop: one pull request straight from release/X.Y.Z.
- release → main: merges the release into a fresh branch cut off main. The pull
  request head is never release/*, which would re-trigger CI workflows that build
  a fresh artifact for an already-cut release. Closes the release/X.Y.Z → main
  pull request release_version opened, as superseded, so main has one.
- hotfix → develop: merges the hotfix into a fresh branch cut off develop, and
  closes the draft hotfix/* → develop pull request create_hotfix opened. Run it
  after the fix is written and deployed.
- hotfix → main: one pull request straight from hotfix/X.Y.Z.

Pull requests into main carry a warning to merge them only after the deploy.

This applies immediately, with no plan to confirm: the pull request it opens is
the review, and closing it unmerged rejects the downmerge. Before creating
anything it previews the merge with git merge-tree, which touches neither the
index nor the working tree.
- Clean merge: creates the merge branch where the route uses one, opens or
  updates the pull request, and returns its URL with any warnings and notes.
- Source already merged into the target: refuses and creates nothing.
- A merge-branch route whose earlier pull request is still open: when that pull
  request already holds the source, nothing new is created and it is returned
  (with a note); when the source has moved on since, it refuses and asks for
  that pull request to be merged or closed first.
- Conflicting merge: returns a handoff instead, and creates nothing. The tools
  never push a conflicted merge.
  - Into develop, "Manual downmerge needed": the conflicted files and the steps
    to resolve them on a branch off develop and open the pull request, following
    docs/manual-downmerge.md in the versioner repository.
  - Into main, "Decision needed": main mirrors production, so the drift is not
    resolved. The handoff gives two options for a human to choose from; carry
    out neither until one is chosen.`,
            inputSchema: {
              type: "object",
              properties: {
                source: {
                  type: "string",
                  enum: ["main", "release", "hotfix"],
                  description: "The branch type being merged.",
                },
                target: {
                  type: "string",
                  enum: ["develop", "main"],
                  description: "The branch it is merged into.",
                },
                version: {
                  type: "string",
                  description:
                    "Optional release or hotfix version to merge (e.g., '1.2.0', or the full branch name " +
                    "'release/1.2.0'). Ignored for source main. " +
                    "When not provided, automatically finds the most recent branch of the source type on the upstream Git repository. " +
                    "If provided, this parameter must be entered by a human user.",
                },
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
              },
            },
          },
          {
            name: "list_versions",
            outputSchema: OUTPUT_SCHEMAS.list_versions,
            title: "List Versions",
            description: `🔎  List Versions (read-only)

Lists every release and hotfix branch with the facts needed to pick one deliberately.

For each branch: its VERSION, whether that version is an RC or final, whether the
matching tag exists locally and on the remote, whether the branch is already merged
into the production branch, and which branch is currently checked out.

Creates nothing: no branch, commit, tag, push, pull request, checkout or fetch. It
reads local refs and queries origin with git ls-remote, which creates no local refs.

Use this BEFORE increment_release_candidate or release_version when you are not
certain which branch should be acted on, then pass that version explicitly.`,
            inputSchema: {
              type: "object",
              properties: {
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
                productionBranch: {
                  type: "string",
                  description:
                    "Branch treated as production when reporting merge status (optional, defaults to 'main')",
                },
              },
            },
          },
          {
            name: "revert_version",
            outputSchema: OUTPUT_SCHEMAS.revert_version,
            title: "Revert Version",
            description: `⏪  Revert Version

Undoes the most recent version bump on a release or hotfix branch.

- Input: optional version (e.g., 1.2.0) identifying the branch, or the full
  branch name (release/1.2.0 or hotfix/1.2.0) when both exist
- Target selection, in order:
  1. the version you pass explicitly;
  2. the currently checked-out release/hotfix branch.
  There is deliberately NO automatic fallback: this deletes tags and can delete a
  branch, so it will not guess. Use list_versions, then check out the branch or
  pass its version.

Takes one of two shapes, decided by whether the version has a predecessor:

- REVERT — the branch's VERSION goes back one step (RC.2 → RC.1, or a final back
  to the RC it was promoted from). The branch survives. A revert commit is used,
  never a reset, because protected branches commonly forbid force-push. The commit
  reverted is the last one to change VERSION, so commits added after the bump (a
  fix merged into the branch) stay, and the plan warns about them.
- ABANDON — when the version is the branch's FIRST (an RC.0 cut straight off
  develop) there is no earlier version to return to, so the branch itself is
  deleted along with its tag, and its pull request is closed with a comment saying
  why. Refused if the branch holds any commit that is not already in its base,
  since deleting it would destroy work.

Refuses outright when: the version is already merged into the production branch
(it shipped, so it can only be superseded); the last commit to change VERSION is
not the "To version <v>" bump; or the branch has no readable VERSION.

Called WITHOUT 'confirm', this changes nothing except refreshing the
remote-tracking refs (it fetches origin first, so the plan reflects origin): it
returns a plan listing what it
would revert and delete, plus a digest. Pass that digest back as 'confirm' to
apply. If the repository changed in between, the digest no longer matches and it
refuses, returning a fresh plan.

Applying deletes the tag locally and on origin, and for a final version deletes
its GitHub Release, which moves the Latest marker back to the previous release and
destroys that release's notes. Reverting a release branch's final version also
closes the release/X.Y.Z → main pull request its promotion opened, and puts the
develop pull request back to the candidate's title. Deleting a tag does NOT undo a build or deployment
the tag already triggered.`,
            inputSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "string",
                  description:
                    "Digest of the plan you are approving, taken from a previous call made without this parameter. " +
                    "Omit to receive a plan without changing anything. " +
                    "This value must be entered by a human user. An agent must not carry a digest straight from a " +
                    "plan call into an apply call: present the plan, end the turn, and let a human send the digest " +
                    "back. The round trip is the approval — it is what makes the digest a gate and not just a " +
                    "staleness check.",
                },
                version: {
                  type: "string",
                  description:
                    "Optional version identifying the branch to revert (e.g., '1.2.0'), or the full " +
                    "branch name ('release/1.2.0' or 'hotfix/1.2.0') when both branches exist. " +
                    "When not provided, the currently checked-out release or hotfix branch is used. " +
                    "If provided, this parameter must be entered by a human user.",
                },
                workingDirectory: {
                  type: "string",
                  description:
                    "The working directory path for the project (optional, defaults to current directory)",
                },
                dryRun: {
                  type: "boolean",
                  description:
                    "Optional: if true, performs validation checks without making any changes (default: false)",
                },
              },
            },
          },
        ],
      };
    });

    // Handle tool execution
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        let result: ToolResult;

        switch (name) {
          case "health_check":
            result = await this.handleHealthCheck(args);
            break;

          case "create_release_candidate":
            result = await this.handleCreateRC(args);
            break;

          case "create_hotfix":
            result = await this.handleCreateHotfix(args);
            break;

          case "increment_release_candidate":
            result = await this.handleIncrementRC(args);
            break;

          case "release_version":
            result = await this.handleReleaseVersion(args);
            break;

          case "initialize_versioner":
            result = await this.handleInitializeVersioner(args);
            break;

          case "downmerge":
            result = await this.handleDownmerge(args);
            break;

          case "list_versions":
            result = await this.handleListVersions(args);
            break;

          case "revert_version":
            result = await this.handleRevertVersion(args);
            break;

          default:
            throw new Error(`Unknown tool: ${name}`);
        }

        const note = await writeStructuredOutput(name, result.structured);
        return {
          content: [
            {
              type: "text",
              text: result.text + note,
            },
          ],
          structuredContent: result.structured as unknown as Record<
            string,
            unknown
          >,
        };
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        console.error(`Error executing tool ${name}:`, error);

        const structured = isToolName(name)
          ? refused(name, errorMessage)
          : undefined;
        const note = structured
          ? await writeStructuredOutput(name, structured)
          : "";
        return {
          content: [
            {
              type: "text",
              text: `Error: ${errorMessage}${note}`,
            },
          ],
          ...(structured
            ? {
                structuredContent: structured as unknown as Record<
                  string,
                  unknown
                >,
              }
            : {}),
          isError: true,
        };
      }
    });
  }

  private async handleInitializeVersioner(args: any): Promise<ToolResult> {
    const version = args?.version;
    const workingDirectory = args?.workingDirectory || process.cwd();

    try {
      await this.bindWorkingDirectory(workingDirectory);

      // Check if we're in a git repository
      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(
          `Directory '${workingDirectory}' is not a Git repository`
        );
      }

      // Check for staged changes (prevents committing unrelated changes)
      await this.gitFlowManager!.validateNoStagedChanges();

      // A versioner bound to this call's directory, not one kept from an earlier
      // call: the server outlives any one repository.
      const versionInfo = await initializeVersioner(workingDirectory, version);

      return {
        text: `✅ Versioner Initialized Successfully!

📁 Working Directory: ${workingDirectory}
🏷️  Created Version: ${versionInfo.version}
📊 Release Type: ${
          versionInfo.isReleaseCandidate ? "Release Candidate" : "Final Release"
        }

📋 Next Steps:
1. VERSION file has been created in your project
2. Initial git commit and tag have been created
3. You can now use other versioning tools to manage releases`,
        structured: {
          kind: "initialized",
          tool: "initialize_versioner",
          workingDirectory,
          version: versionInfo.version,
          isReleaseCandidate: versionInfo.isReleaseCandidate,
        },
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        text: `❌ Failed to initialize versioner

📁 Working Directory: ${workingDirectory}
${
  version
    ? `🔍 Requested Version: ${version}`
    : "🔍 Default Version: 0.1.0-RC.0"
}
💥 Error: ${errorMessage}`,
        structured:
          messageCode(errorMessage) === "A40"
            ? failed("initialize_versioner", errorMessage, [])
            : refused("initialize_versioner", errorMessage),
      };
    }
  }

  private async handleListVersions(args: any): Promise<ToolResult> {
    const workingDirectory = args?.workingDirectory || process.cwd();
    const productionBranch = args?.productionBranch || "main";

    try {
      await this.bindWorkingDirectory(workingDirectory);

      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(
          `Directory '${workingDirectory}' is not a Git repository`
        );
      }

      const listing = await this.gitFlowManager!.listVersions(productionBranch);
      const structured = versionsOutput(listing, workingDirectory);

      if (listing.entries.length === 0) {
        return {
          text: `🔎 No release or hotfix branches found

📁 Working Directory: ${workingDirectory}
🌿 Current Branch: ${listing.currentBranch}`,
          structured,
        };
      }

      const rows = listing.entries.map((e) => {
        const marker = e.isCurrentBranch ? "👉" : "  ";
        const kind = e.kind === "rc" ? "RC" : e.kind;
        const flags = [
          e.tagExistsRemotely
            ? "tag:remote"
            : e.tagExistsLocally
            ? "tag:local-only"
            : "tag:none",
          e.mergedIntoProduction ? `merged→${productionBranch}` : "unmerged",
          ...(e.staleLocal ? ["local-stale"] : []),
        ].join(", ");
        return `${marker} ${e.branch}  ${e.version ?? "no VERSION"}  [${kind}]  (${flags})`;
      });

      const candidates = listing.entries.filter((e) => e.kind === "rc");

      return {
        structured,
        text: `🔎 Release & Hotfix Branches

📁 Working Directory: ${workingDirectory}
🌿 Current Branch: ${listing.currentBranch}
🏁 Production Branch: ${productionBranch}

${rows.join("\n")}

${candidates.length} release candidate(s) available.

📋 Notes:
- 👉 marks the branch currently checked out
- Pass the version explicitly to increment_release_candidate or release_version
  to act on a specific branch
- "merged→${productionBranch}" means that branch is already in production history
- Versions come from what origin holds. "local-stale" means your local branch of
  that name holds a different version
- "[unknown]" means no VERSION could be read on either side, so the branch makes
  no claim either way — it is not the same as [final]
- Tag columns are live (ls-remote), but merge status compares local remote-tracking
  refs and is only as fresh as your last fetch`,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        text: `❌ List Versions Failed

📁 Working Directory: ${workingDirectory}
💥 Error: ${errorMessage}`,
        structured: refused("list_versions", errorMessage),
      };
    }
  }

  private async handleDownmerge(args: any): Promise<ToolResult> {
    const version: string | undefined = args?.version;
    const workingDirectory = args?.workingDirectory || process.cwd();

    try {
      const route = parseDownmergeRoute(args?.source, args?.target);

      await this.bindWorkingDirectory(workingDirectory);

      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(`Directory '${workingDirectory}' is not a Git repository`);
      }

      await this.gitFlowManager!.validateNoStagedChanges();

      const { result, warnings, notices, plan } =
        await this.downmergeAgent().applyDownmerge(route, version);

      const nextSteps = downmergeNextSteps(route);

      return {
        text: `🚀 Downmerge ${route.source} → ${route.target} completed

📁 Working Directory: ${workingDirectory}

${this.formatDownmergeResult(result)}
${renderBullets("⚠️  Warnings:", warnings)}${renderBullets("📝 Notes:", notices)}
📋 Next Steps:
${numbered(nextSteps)}`,
        structured: downmergeOutput({
          route,
          result,
          warnings,
          notices,
          plan,
        }),
      };
    } catch (error) {
      if (error instanceof ManualDownmergeRequired) {
        return {
          text: `⚠️  ${renderManualDownmerge(error.handoff)}`,
          structured: {
            kind: "handoff",
            tool: "downmerge",
            handoff: structuredHandoff(error.handoff),
          },
        };
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        text: `❌ Downmerge Failed

📁 Working Directory: ${workingDirectory}
💥 Error: ${errorMessage}

Common issues:
- No release or hotfix branch found matching the criteria
- Network issues with git operations
- Permission issues with git push or PR creation
- Tracked local changes in the working tree (commit or stash first)`,
        structured: errorMessage.startsWith("Failed to downmerge ")
          ? failed("downmerge", errorMessage, [])
          : refused("downmerge", errorMessage),
      };
    }
  }

  private formatDownmergeResult(result: DownmergeResult): string {
    switch (result.kind) {
      case "direct":
        return `🔗 Pull Request: ${result.pullRequestUrl}`;
      case "merge-branch":
        return `🌿 Merge branch: \`${result.mergeBranchName}\`
🔗 Pull Request: ${result.pullRequestUrl}${
          result.alreadyOpen
            ? " (already open from an earlier run; nothing new was created)"
            : ""
        }${renderSuperseded(result.superseded)}`;
    }
  }

  private async handleHealthCheck(args: any): Promise<ToolResult> {
    const workingDirectory: string = args?.workingDirectory || process.cwd();
    const auth = await new GitFlowManager(workingDirectory).describeGitHubAuth();
    const status = {
      server: "Release Management MCP Server",
      version: SERVER_VERSION,
      build: { commit: BUILD_COMMIT, time: BUILD_TIME },
      status: "healthy",
      timestamp: new Date().toISOString(),
      auth,
      capabilities: [
        "Plan/confirm protocol: mutating tools describe their git objects and " +
          "change nothing until a plan digest is confirmed; downmerges apply " +
          "immediately, because the pull request is the review",
        "Release candidate creation off develop (major, minor or patch)",
        "Hotfix creation off the production branch",
        "Release candidate increment and promotion to a final version",
        "Five downmerges between release, hotfix, production and integration " +
          "branches, with conflict resolution branches where merging cannot be clean",
        "Read-only enumeration of release and hotfix branches (list_versions)",
        "Version management via the versioner library, in-process",
        "Pull request management through the GitHub API, opening or updating in place",
      ],
    };

    return {
      text: JSON.stringify(status, null, 2),
      structured: { kind: "health", tool: "health_check", ...status },
    };
  }

  private async handleCreateRC(args: any): Promise<ToolResult> {
    const releaseType = args?.releaseType || "minor"; // Default to minor
    const workingDirectory = args?.workingDirectory || process.cwd();
    const dryRun = args?.dryRun || false;
    const confirm: string | undefined = args?.confirm;

    // Validate release type
    if (!["major", "minor", "patch"].includes(releaseType)) {
      throw new Error(
        "releaseType must be one of: major, minor, patch (defaults to minor if not specified)"
      );
    }

    let applying = false;
    try {
      await this.bindWorkingDirectory(workingDirectory, {
        initializeReleaseAgent: true,
      });

      // Check if we're in a git repository
      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(
          `Directory '${workingDirectory}' is not a Git repository`
        );
      }

      // Check for staged changes (prevents committing unrelated changes)
      await this.gitFlowManager!.validateNoStagedChanges();

      // Check if versioner is available
      if (!this.releaseAgent!.isVersionerAvailable()) {
        throw new Error(
          "Versioner MCP is not available. Please ensure versioner-mcp is running."
        );
      }

      // Without a confirmation digest, describe the change and stop.
      const plan = await this.releaseAgent!.planCreateReleaseCandidate(
        releaseType
      );
      if (!confirm) {
        return planResult(plan, "create_release_candidate");
      }
      assertPlanIsCurrent(plan, confirm);
      applying = true;

      // Execute the RC workflow with the specified release type
      const workflowResult = await this.releaseAgent!.executeRCWorkflow(
        releaseType,
        workingDirectory,
        dryRun
      );

      // Generate workflow summary
      const progressSummary = this.releaseAgent!.getProgressSummary();
      const nextSteps = releaseCandidateNextSteps(workflowResult);

      const text = `🚀 ${
        releaseType.charAt(0).toUpperCase() + releaseType.slice(1)
      } Release Candidate Workflow ${
        dryRun ? "(Dry Run) " : ""
      }Completed Successfully!

📁 Working Directory: ${workingDirectory}
📋 Release Type: ${releaseType.toUpperCase()}

📋 Workflow Progress:
${progressSummary}

${
  workflowResult.targetVersion
    ? `🎯 Target Version: ${workflowResult.targetVersion.version}`
    : ""
}
${renderResumed(workflowResult)}${
  workflowResult.pullRequestUrl
    ? `🔗 ${
        workflowResult.pullRequestAction === "updated"
          ? "Updated PR"
          : "Pull Request"
      }: ${workflowResult.pullRequestUrl}`
    : ""
}${renderCreationPullRequestError(
        workflowResult,
        "create_release_candidate",
        "develop"
      )}${renderPipelineTrigger(workflowResult.pipelineTrigger)}

${
  workflowResult.pullRequestError
    ? "⚠️  The release candidate is on origin, but its pull request was not opened."
    : `✅ All steps completed successfully. The ${releaseType} release candidate has been created and is ready for testing.`
}


📋 Next steps:
${numbered(nextSteps)}`;

      return {
        text,
        structured: createdOutput({
          tool: "create_release_candidate",
          result: workflowResult,
          plan,
          dryRun,
          steps: this.releaseAgent!.getWorkflowSteps(),
        }),
      };
    } catch (error) {
      if (error instanceof StalePlanError) {
        return staleResult(error, "create_release_candidate");
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error(`${releaseType} RC workflow failed:`, error);

      // Include progress summary even on failure
      const progressSummary =
        this.releaseAgent?.getProgressSummary() || "Workflow not started";

      const text = `❌ ${
        releaseType.charAt(0).toUpperCase() + releaseType.slice(1)
      } Release Candidate Workflow Failed

📁 Working Directory: ${workingDirectory}
📋 Release Type: ${releaseType.toUpperCase()}
🔧 Dry Run: ${dryRun ? "Yes" : "No"}

📋 Workflow Progress:
${progressSummary}

💥 Error: ${errorMessage}

Please review the error and fix any issues before retrying the workflow.`;
      return {
        text,
        structured: this.errorOutput(
          "create_release_candidate",
          errorMessage,
          applying
        ),
      };
    }
  }

  private errorOutput(
    tool: PlanTool,
    errorMessage: string,
    applying: boolean
  ): ToolOutput {
    return applying
      ? failed(tool, errorMessage, this.releaseAgent?.getWorkflowSteps() ?? [])
      : refused(tool, errorMessage);
  }

  private async handleCreateHotfix(args: any): Promise<ToolResult> {
    const workingDirectory = args?.workingDirectory || process.cwd();
    const dryRun = args?.dryRun || false;
    const confirm: string | undefined = args?.confirm;
    let applying = false;

    try {
      await this.bindWorkingDirectory(workingDirectory, {
        initializeReleaseAgent: true,
      });

      // Check if we're in a git repository
      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(
          `Directory '${workingDirectory}' is not a Git repository`
        );
      }

      // Check for staged changes (prevents committing unrelated changes)
      await this.gitFlowManager!.validateNoStagedChanges();

      // Check if versioner is available
      if (!this.releaseAgent!.isVersionerAvailable()) {
        throw new Error(
          "Versioner MCP is not available. Please ensure versioner-mcp is running."
        );
      }

      // Without a confirmation digest, describe the change and stop.
      const plan = await this.releaseAgent!.planCreateHotfix();
      if (!confirm) {
        return planResult(plan, "create_hotfix");
      }
      assertPlanIsCurrent(plan, confirm);
      applying = true;

      // Execute the hotfix workflow
      const workflowResult = await this.releaseAgent!.executeHotfixWorkflow(
        workingDirectory,
        dryRun
      );

      // Generate workflow summary
      const progressSummary = this.releaseAgent!.getProgressSummary();
      const nextSteps = hotfixNextSteps(workflowResult);

      const text = `🚀 Hotfix Workflow ${
        dryRun ? "(Dry Run) " : ""
      }Completed Successfully!

📁 Working Directory: ${workingDirectory}
🔧 Workflow Type: HOTFIX (Patch Release)

📋 Workflow Progress:
${progressSummary}

${
  workflowResult.targetVersion
    ? `🎯 Target Version: ${workflowResult.targetVersion.version}`
    : ""
}
${renderResumed(workflowResult)}${
  workflowResult.pullRequestUrl
    ? `🔗 ${
        workflowResult.pullRequestAction === "updated"
          ? "Updated PR"
          : "Pull Request"
      }: ${workflowResult.pullRequestUrl}`
    : ""
}${renderCreationPullRequestError(
        workflowResult,
        "create_hotfix",
        "main"
      )}${
        workflowResult.trackingPullRequestUrl
          ? `\n📝 Draft PR to develop: ${workflowResult.trackingPullRequestUrl}`
          : ""
      }${
        workflowResult.trackingPullRequestError
          ? `\n⚠️  Could not open the develop PR: ${workflowResult.trackingPullRequestError}`
          : ""
      }${renderPipelineTrigger(workflowResult.pipelineTrigger)}

${
  workflowResult.pullRequestError
    ? "⚠️  The hotfix is on origin, but its pull request into main was not opened."
    : "✅ All steps completed successfully."
}


📋 Next steps:
${numbered(nextSteps)}`;

      return {
        text,
        structured: createdOutput({
          tool: "create_hotfix",
          result: workflowResult,
          plan,
          dryRun,
          steps: this.releaseAgent!.getWorkflowSteps(),
        }),
      };
    } catch (error) {
      if (error instanceof StalePlanError) {
        return staleResult(error, "create_hotfix");
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error("Hotfix workflow failed:", error);

      // Include progress summary even on failure
      const progressSummary =
        this.releaseAgent?.getProgressSummary() || "Workflow not started";

      const text = `❌ Hotfix Workflow Failed

📁 Working Directory: ${workingDirectory}
🔧 Workflow Type: HOTFIX (Patch Release)
🔧 Dry Run: ${dryRun ? "Yes" : "No"}

📋 Workflow Progress:
${progressSummary}

💥 Error: ${errorMessage}

Please review the error and fix any issues before retrying the workflow.`;
      return {
        text,
        structured: this.errorOutput("create_hotfix", errorMessage, applying),
      };
    }
  }

  private async handleIncrementRC(args: any): Promise<ToolResult> {
    const version = args?.version;
    const workingDirectory = args?.workingDirectory || process.cwd();
    const dryRun = args?.dryRun || false;
    const confirm: string | undefined = args?.confirm;
    let applying = false;

    try {
      await this.bindWorkingDirectory(workingDirectory, {
        initializeReleaseAgent: true,
      });

      // Check if we're in a git repository
      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(
          `Directory '${workingDirectory}' is not a Git repository`
        );
      }

      // Check for staged changes (prevents committing unrelated changes)
      await this.gitFlowManager!.validateNoStagedChanges();

      // Check if versioner is available
      if (!this.releaseAgent!.isVersionerAvailable()) {
        throw new Error(
          "Versioner is not available; the version management library failed to load."
        );
      }

      // Without a confirmation digest, describe the change and stop.
      const plan = await this.releaseAgent!.planIncrementRC(version);
      if (!confirm) {
        return planResult(plan, "increment_release_candidate");
      }
      assertPlanIsCurrent(plan, confirm);
      applying = true;

      // Execute the increment RC workflow
      const workflowResult = await this.releaseAgent!.executeIncrementRCWorkflow(
        workingDirectory,
        version,
        dryRun
      );

      // Generate workflow summary
      const progressSummary = this.releaseAgent!.getProgressSummary();

      return {
        text: renderIncrementResult({
          result: workflowResult,
          workingDirectory,
          dryRun,
          progressSummary,
        }),
        structured: incrementOutput({
          result: workflowResult,
          plan,
          dryRun,
          steps: this.releaseAgent!.getWorkflowSteps(),
        }),
      };
    } catch (error) {
      if (error instanceof StalePlanError) {
        return staleResult(error, "increment_release_candidate");
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error("Increment RC workflow failed:", error);

      // Include progress summary even on failure
      const progressSummary =
        this.releaseAgent?.getProgressSummary() || "Workflow not started";

      const text = `❌ Increment Release Candidate Workflow Failed

📁 Working Directory: ${workingDirectory}
${
  version
    ? `📋 Target Version: ${version}`
    : "📋 Version Selection: Auto-detect"
}
🔧 Dry Run: ${dryRun ? "Yes" : "No"}

📋 Workflow Progress:
${progressSummary}

💥 Error: ${errorMessage}

Please review the error and fix any issues before retrying the workflow.`;
      return {
        text,
        structured: this.errorOutput(
          "increment_release_candidate",
          errorMessage,
          applying
        ),
      };
    }
  }

  private async handleRevertVersion(args: any): Promise<ToolResult> {
    const version = args?.version;
    const workingDirectory = args?.workingDirectory || process.cwd();
    const dryRun = args?.dryRun || false;
    const confirm: string | undefined = args?.confirm;
    let applying = false;

    try {
      await this.bindWorkingDirectory(workingDirectory, {
        initializeReleaseAgent: true,
      });

      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(
          `Directory '${workingDirectory}' is not a Git repository`
        );
      }

      await this.gitFlowManager!.validateNoStagedChanges();

      const plan = await this.releaseAgent!.planRevertVersion(version);
      if (!confirm) {
        return planResult(plan, "revert_version");
      }
      assertPlanIsCurrent(plan, confirm);
      applying = true;

      const result = await this.releaseAgent!.executeRevertVersionWorkflow(
        workingDirectory,
        version,
        dryRun
      );

      const lines = [
        `⏪ Revert Version Workflow ${dryRun ? "(Dry Run) " : ""}Completed Successfully!`,
        ``,
        `📁 Working Directory: ${workingDirectory}`,
        `🎯 Branch: ${result.currentBranch}`,
        result.shape === "abandon"
          ? `🗑️  Abandoned the branch: ${result.revertedVersion} was its first version`
          : `📊 Version: ${result.revertedVersion} → ${result.resultingVersion}`,
        ``,
        `📋 Workflow Progress:`,
        this.releaseAgent!.getProgressSummary(),
        ``,
        `🏷️  Tag ${result.revertedVersion}: ` +
          `${result.tagDeletedRemotely ? "deleted on origin" : "not on origin"}, ` +
          `${result.tagDeletedLocally ? "deleted locally" : "not local"}`,
      ];

      if (result.releaseDeletedUrl) {
        lines.push(
          `📦 Deleted the GitHub release; Latest now points at the previous release`
        );
      }
      if (result.branchDeleted) {
        lines.push(`🌿 Deleted ${result.currentBranch} on origin and locally`);
      }
      if (result.pullRequestUrl) {
        lines.push(
          `🔗 ${result.pullRequestAction === "closed" ? "Closed" : "Updated"} PR: ${result.pullRequestUrl}`
        );
      }
      if (result.pullRequestError) {
        lines.push(`⚠️  Pull request step failed: ${result.pullRequestError}`);
      }
      if (result.promotionPullRequestUrl) {
        lines.push(
          `🔗 Closed the promotion's PR into main: ${result.promotionPullRequestUrl}`
        );
      }
      if (result.promotionPullRequestError) {
        lines.push(
          `⚠️  Could not close the promotion's PR into main: ${result.promotionPullRequestError}. Close it by hand.`
        );
      }
      const pipeline = renderPipelineTrigger(result.pipelineTrigger);
      if (pipeline !== "") {
        lines.push(pipeline.trim());
      }

      lines.push(
        ``,
        `Deleting a tag does not undo a build or deployment it already triggered.`,
        ``,
        `✅ All steps completed successfully.`
      );


      return {
        text: lines.join("\n"),
        structured: revertOutput({
          result,
          plan,
          dryRun,
          steps: this.releaseAgent!.getWorkflowSteps(),
        }),
      };
    } catch (error) {
      if (error instanceof StalePlanError) {
        return staleResult(error, "revert_version");
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error("Revert version workflow failed:", error);

      const progressSummary =
        this.releaseAgent?.getProgressSummary() || "Workflow not started";

      return {
        text: `❌ Revert Version Workflow Failed

📁 Working Directory: ${workingDirectory}
${version ? `📋 Target Version: ${version}` : "📋 Version Selection: checked-out branch"}

📋 Workflow Progress:
${progressSummary}

💥 Error: ${errorMessage}`,
        structured: this.errorOutput("revert_version", errorMessage, applying),
      };
    }
  }

  private async handleReleaseVersion(args: any): Promise<ToolResult> {
    const version = args?.version;
    const workingDirectory = args?.workingDirectory || process.cwd();
    const dryRun = args?.dryRun || false;
    const confirm: string | undefined = args?.confirm;
    let applying = false;

    try {
      await this.bindWorkingDirectory(workingDirectory, {
        initializeReleaseAgent: true,
      });

      // Check if we're in a git repository
      const isGitRepo = await this.gitFlowManager!.isGitRepository();
      if (!isGitRepo) {
        throw new Error(
          `Directory '${workingDirectory}' is not a Git repository`
        );
      }

      // Check for staged changes (prevents committing unrelated changes)
      await this.gitFlowManager!.validateNoStagedChanges();

      // Check if versioner is available
      if (!this.releaseAgent!.isVersionerAvailable()) {
        throw new Error(
          "Versioner is not available; the version management library failed to load."
        );
      }

      // Without a confirmation digest, describe the change and stop.
      const plan = await this.releaseAgent!.planReleaseVersion(version);
      if (!confirm) {
        return planResult(plan, "release_version");
      }
      assertPlanIsCurrent(plan, confirm);
      applying = true;

      // Execute the release workflow
      const workflowResult = await this.releaseAgent!.executeReleaseWorkflow(
        workingDirectory,
        version,
        dryRun
      );

      // Generate workflow summary
      const progressSummary = this.releaseAgent!.getProgressSummary();

      const text = `🚀 Release Version Workflow ${
        dryRun ? "(Dry Run) " : ""
      }Completed Successfully!

📁 Working Directory: ${workingDirectory}
📋 Branch Type: ${workflowResult.branchType.toUpperCase()}
🎯 Selected Branch: ${workflowResult.branchInfo.name}
${version ? `🔍 Requested Version: ${version}` : "🔍 Auto-detected RC Branch"}

📋 Workflow Progress:
${progressSummary}

${
  workflowResult.targetVersion
    ? `🎯 Final Version: ${workflowResult.targetVersion.version} (Released from RC)`
    : ""
}
${
  workflowResult.pullRequestUrl
    ? `🔗 ${
        workflowResult.pullRequestAction === "updated"
          ? "Updated PR"
          : "Pull Request"
      }: ${workflowResult.pullRequestUrl}`
    : ""
}
${
  workflowResult.pullRequestError
    ? `⚠️  PR step failed: ${workflowResult.pullRequestError}`
    : ""
}
${
  workflowResult.releaseUrl
    ? `📦 GitHub Release: ${workflowResult.releaseUrl}`
    : ""
}
${
  workflowResult.releaseNotesWarning
    ? `⚠️  Release notes: ${workflowResult.releaseNotesWarning}`
    : ""
}
${
  workflowResult.ownBasePullRequestUrl
    ? `🔗 ${
        workflowResult.ownBasePullRequestAction === "updated"
          ? "Updated"
          : "Opened"
      } ${workflowResult.ownBaseBranch ?? "develop"} PR: ${
        workflowResult.ownBasePullRequestUrl
      }`
    : ""
}
${
  workflowResult.ownBasePullRequestError
    ? `⚠️  ${workflowResult.ownBaseBranch ?? "develop"} PR refresh failed: ${workflowResult.ownBasePullRequestError}`
    : ""
}${renderPipelineTrigger(workflowResult.pipelineTrigger)}

✅ All steps completed successfully. The release candidate has been converted to final version and is ready for ${
        workflowResult.branchType === "release"
          ? "production deployment"
          : "production hotfix deployment"
      }.`;

      return {
        text,
        structured: releaseOutput({
          result: workflowResult,
          plan,
          dryRun,
          steps: this.releaseAgent!.getWorkflowSteps(),
        }),
      };
    } catch (error) {
      if (error instanceof StalePlanError) {
        return staleResult(error, "release_version");
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error("Release version workflow failed:", error);

      // Include progress summary even on failure
      const progressSummary =
        this.releaseAgent?.getProgressSummary() || "Workflow not started";

      const text = `❌ Release Version Workflow Failed

📁 Working Directory: ${workingDirectory}
${version ? `🔍 Requested Version: ${version}` : "🔍 Auto-detect RC Branch"}
🔧 Dry Run: ${dryRun ? "Yes" : "No"}

📋 Workflow Progress:
${progressSummary}

💥 Error: ${errorMessage}

Please review the error and fix any issues before retrying the workflow.

Common issues:
- Ensure you're on a release candidate branch (contains '-RC.')
- Verify the VERSION file exists and is properly formatted
- Check that versioner-mcp is running and accessible
- Ensure you have proper git permissions for pushing and PR creation`;
      return {
        text,
        structured: this.errorOutput("release_version", errorMessage, applying),
      };
    }
  }

  async run(): Promise<void> {
    redirectConsoleToStderr();
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error("Release Management MCP server running on stdio");
  }

  private async cleanup(): Promise<void> {
    try {
      if (this.releaseAgent) {
        await this.releaseAgent.cleanup();
      }
      console.error("Release Management MCP: Cleanup completed");
    } catch (error) {
      console.error("Release Management MCP: Cleanup error:", error);
    }
  }
}

// Start the server
async function main() {
  const server = new ReleaseManagementMCPServer();
  await server.run();
}

main().catch((error) => {
  console.error("Failed to start Release Management MCP server:", error);
  process.exit(1);
});
