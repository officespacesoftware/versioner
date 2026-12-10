import { Command } from "commander";
import {
  ensureGitRepository,
  type PublishedBranch,
} from "@officespacesoftware/release-management-core";
import { emit } from "../output.js";
import { createGitFlowManager, resolveBaseOptions, runCommand } from "../run.js";

export function registerPush(parent: Command): void {
  parent
    .command("push")
    .description(
      "Push a branch's new commits to origin. With a GitHub App, each commit " +
        "is created again through the GitHub API, so GitHub signs it as the " +
        "app's bot and shows it as Verified; tags on those commits move with " +
        "them. Never forced."
    )
    .argument("<branch>", "Local branch to push")
    .option("--working-directory <path>", "Repo root (defaults to cwd)")
    .action(async (branch: string, cmdOpts) => {
      const opts = resolveBaseOptions({ ...parent.opts(), ...cmdOpts });
      await runCommand(
        async () => {
          const gfm = createGitFlowManager(opts);
          await ensureGitRepository(gfm, opts.workingDirectory);
          return gfm.publishBranch(branch);
        },
        (result) => emit(result, opts, (r) => renderPush(branch, r))
      );
    });
}

export function renderPush(branch: string, result: PublishedBranch): string {
  const lines = [`Pushed ${branch} at ${result.head.slice(0, 11)}`];
  for (const commit of result.commits) {
    const status = commit.verified
      ? "verified"
      : `not verified${commit.reason ? ` (${commit.reason})` : ""}`;
    lines.push(
      `  ${commit.local.slice(0, 11)} → ${commit.published.slice(0, 11)} ${status}`
    );
  }
  return lines.join("\n");
}
