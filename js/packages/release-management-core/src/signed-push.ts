import { execFile } from "child_process";
import { promisify } from "util";
import type { GitHubClient } from "./github-client.js";

const execFileAsync = promisify(execFile);

const MAX_OBJECT_BYTES = 100 * 1024 * 1024;

export interface SignedPushGit {
  run(args: string[]): Promise<string>;
  runRaw(args: string[]): Promise<Buffer>;
}

export interface RewrittenCommit {
  local: string;
  published: string;
  verified: boolean;
  reason?: string;
}

export interface SignedPushResult {
  localHead: string;
  head: string;
  created: boolean;
  commits: RewrittenCommit[];
}

interface TreeEntry {
  path: string;
  mode: "100644" | "100755" | "040000" | "160000" | "120000";
  type: "blob" | "tree" | "commit";
  sha: string | null;
}

export class SignedPushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignedPushError";
  }
}

export function createSignedPushGit(workingDirectory: string): SignedPushGit {
  return {
    async run(args) {
      const { stdout } = await execFileAsync("git", args, {
        cwd: workingDirectory,
        maxBuffer: MAX_OBJECT_BYTES,
      });
      return stdout.trim();
    },
    async runRaw(args) {
      const { stdout } = await execFileAsync("git", args, {
        cwd: workingDirectory,
        encoding: "buffer",
        maxBuffer: MAX_OBJECT_BYTES,
      });
      return stdout;
    },
  };
}

export async function publishCommitsThroughApi(
  git: SignedPushGit,
  client: GitHubClient,
  branchName: string
): Promise<SignedPushResult> {
  const head = await git.run(["rev-parse", "--verify", `refs/heads/${branchName}^{commit}`]);
  const remoteHead = await remoteBranchHead(git, branchName);
  const pending = await commitsNotOnOrigin(git, head);

  await uploadMissingBlobs(git, client, head, new Set(pending));

  const rewritten = new Map<string, string>();
  const commits: RewrittenCommit[] = [];
  for (const local of pending) {
    const published = await republishCommit(git, client, local, rewritten);
    rewritten.set(local, published.published);
    commits.push(published);
  }

  const newHead = rewritten.get(head) ?? head;
  if (remoteHead === null) {
    await client.rest.git.createRef({
      owner: client.owner,
      repo: client.repo,
      ref: `refs/heads/${branchName}`,
      sha: newHead,
    });
  } else if (remoteHead !== newHead) {
    await client.rest.git.updateRef({
      owner: client.owner,
      repo: client.repo,
      ref: `heads/${branchName}`,
      sha: newHead,
      force: false,
    });
  }

  return { localHead: head, head: newHead, created: remoteHead === null, commits };
}

async function remoteBranchHead(
  git: SignedPushGit,
  branchName: string
): Promise<string | null> {
  try {
    return await git.run([
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${branchName}^{commit}`,
    ]);
  } catch {
    return null;
  }
}

async function commitsNotOnOrigin(
  git: SignedPushGit,
  head: string
): Promise<string[]> {
  const out = await git.run([
    "rev-list",
    "--reverse",
    "--topo-order",
    head,
    "--not",
    "--remotes=origin",
  ]);
  return out.split("\n").filter(Boolean);
}

async function uploadMissingBlobs(
  git: SignedPushGit,
  client: GitHubClient,
  head: string,
  commits: Set<string>
): Promise<void> {
  const blobs = await git.run([
    "rev-list",
    "--objects",
    "--no-object-names",
    "--filter=object:type=blob",
    head,
    "--not",
    "--remotes=origin",
  ]);

  for (const sha of blobs.split("\n")) {
    if (sha.length === 0 || commits.has(sha)) continue;
    const content = await git.runRaw(["cat-file", "blob", sha]);
    const { data } = await client.rest.git.createBlob({
      owner: client.owner,
      repo: client.repo,
      content: content.toString("base64"),
      encoding: "base64",
    });
    if (data.sha !== sha) {
      throw new SignedPushError(
        `GitHub stored blob ${sha} as ${data.sha}; nothing was moved on origin.`
      );
    }
  }
}

async function republishCommit(
  git: SignedPushGit,
  client: GitHubClient,
  local: string,
  rewritten: Map<string, string>
): Promise<RewrittenCommit> {
  const parentLine = await git.run(["rev-list", "--parents", "-n", "1", local]);
  const parents = parentLine.split(" ").slice(1);
  const firstParent = parents[0];
  if (firstParent === undefined) {
    throw new SignedPushError(
      `Commit ${local.slice(0, 11)} has no parent, so it cannot be published through the GitHub API.`
    );
  }

  const tree = await git.run(["rev-parse", `${local}^{tree}`]);
  const baseTree = await git.run(["rev-parse", `${firstParent}^{tree}`]);
  if (tree !== baseTree) {
    const entries = await changedEntries(git, firstParent, local);
    const { data } = await client.rest.git.createTree({
      owner: client.owner,
      repo: client.repo,
      base_tree: baseTree,
      tree: entries,
    });
    if (data.sha !== tree) {
      throw new SignedPushError(
        `GitHub built tree ${data.sha} for commit ${local.slice(0, 11)}, ` +
          `expected ${tree}; nothing was moved on origin.`
      );
    }
  }

  const { data } = await client.rest.git.createCommit({
    owner: client.owner,
    repo: client.repo,
    message: await commitMessage(git, local),
    tree,
    parents: parents.map((parent) => rewritten.get(parent) ?? parent),
  });

  const result: RewrittenCommit = {
    local,
    published: data.sha,
    verified: data.verification?.verified === true,
  };
  const reason = data.verification?.reason;
  if (reason) result.reason = reason;
  return result;
}

async function changedEntries(
  git: SignedPushGit,
  from: string,
  to: string
): Promise<TreeEntry[]> {
  const raw = (
    await git.runRaw(["diff-tree", "-r", "-z", "--no-renames", from, to])
  ).toString("utf8");
  const fields = raw.split("\0");
  const entries: TreeEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i]!;
    const path = fields[i + 1]!;
    if (!meta.startsWith(":")) continue;
    const [oldMode, newMode, , newSha, status] = meta.slice(1).split(" ");
    if (status === "D") {
      entries.push({
        path,
        mode: oldMode as TreeEntry["mode"],
        type: typeForMode(oldMode!),
        sha: null,
      });
    } else {
      entries.push({
        path,
        mode: newMode as TreeEntry["mode"],
        type: typeForMode(newMode!),
        sha: newSha!,
      });
    }
  }
  return entries;
}

function typeForMode(mode: string): TreeEntry["type"] {
  return mode === "160000" ? "commit" : "blob";
}

async function commitMessage(git: SignedPushGit, sha: string): Promise<string> {
  const raw = (await git.runRaw(["cat-file", "commit", sha])).toString("utf8");
  const split = raw.indexOf("\n\n");
  return split === -1 ? "" : raw.slice(split + 2);
}
