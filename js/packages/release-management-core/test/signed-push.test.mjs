import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitFlowManager } from "../lib/git-flow.js";
import {
  _setGitHubClientForTesting,
  clearGitHubClientCache,
} from "../lib/github-client.js";

let repo;
let origin;
let calls;
const created = [];

const git = (...args) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

const originGit = (args, options = {}) =>
  execFileSync("git", args, { cwd: origin, encoding: "utf8", ...options }).trim();

function commit(file, contents, message) {
  writeFileSync(join(repo, file), contents);
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

function refused(message) {
  return Object.assign(new Error(message), { status: 422 });
}

function originClient() {
  const record = (name, fn) => async (params) => {
    calls.push({ name, params });
    return fn(params);
  };
  return {
    owner: "octo",
    repo: "repo",
    rest: {
      git: {
        createBlob: record("createBlob", ({ content, encoding }) => ({
          data: {
            sha: originGit(["hash-object", "-w", "--stdin"], {
              input: Buffer.from(content, encoding),
            }),
          },
        })),
        createTree: record("createTree", ({ base_tree, tree }) => {
          const index = join(origin, "fake-api-index");
          const env = { ...process.env, GIT_INDEX_FILE: index };
          originGit(["read-tree", base_tree], { env });
          const lines = tree.map((entry) =>
            entry.sha === null
              ? `0 ${"0".repeat(40)}\t${entry.path}`
              : `${entry.mode} ${entry.sha}\t${entry.path}`
          );
          originGit(["update-index", "--index-info"], {
            env,
            input: `${lines.join("\n")}\n`,
          });
          const sha = originGit(["write-tree"], { env });
          unlinkSync(index);
          return { data: { sha } };
        }),
        createCommit: record("createCommit", ({ message, tree, parents }) => {
          const env = {
            ...process.env,
            GIT_AUTHOR_NAME: "release-bot[bot]",
            GIT_AUTHOR_EMAIL: "1+release-bot[bot]@users.noreply.github.com",
            GIT_COMMITTER_NAME: "GitHub",
            GIT_COMMITTER_EMAIL: "noreply@github.com",
          };
          const sha = originGit(
            ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p])],
            { env, input: message }
          );
          return {
            data: { sha, verification: { verified: true, reason: "valid" } },
          };
        }),
        createRef: record("createRef", ({ ref, sha }) => {
          originGit(["update-ref", ref, sha, ""]);
          return { data: { ref } };
        }),
        updateRef: record("updateRef", ({ ref, sha, force }) => {
          const full = `refs/${ref}`;
          const current = originGit(["rev-parse", full]);
          try {
            originGit(["merge-base", "--is-ancestor", current, sha]);
          } catch {
            if (!force) throw refused("Update is not a fast forward");
          }
          originGit(["update-ref", full, sha, current]);
          return { data: { ref: full } };
        }),
      },
    },
  };
}

function manager() {
  _setGitHubClientForTesting(repo, originClient());
  return new GitFlowManager(repo, { publishThroughApi: true });
}

beforeEach(() => {
  calls = [];
  clearGitHubClientCache();
  origin = mkdtempSync(join(tmpdir(), "signed-push-origin-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);

  repo = mkdtempSync(join(tmpdir(), "signed-push-"));
  created.push(repo, origin);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  git("remote", "add", "origin", origin);

  commit("VERSION", "1.0.0\nabc1234\n", "To version 1.0.0");
  git("checkout", "-q", "-b", "develop");
  git("push", "-q", "origin", "main", "develop");
  git("fetch", "-q", "origin");
});

after(() => {
  clearGitHubClientCache();
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

const originHead = (branch) => originGit(["rev-parse", `refs/heads/${branch}`]);
const author = (sha) => originGit(["log", "-1", "--format=%an", sha]);

test("creates a new branch from commits rebuilt through the API", async () => {
  git("checkout", "-q", "-b", "release/1.1.0");
  commit("VERSION", "1.1.0-RC.0\nabc1234\n", "To version 1.1.0-RC.0");
  const local = git("rev-parse", "HEAD");

  const published = await manager().publishBranch("release/1.1.0");

  assert.notEqual(published.head, local);
  assert.equal(originHead("release/1.1.0"), published.head);
  assert.equal(author(published.head), "release-bot[bot]");
  assert.equal(
    originGit(["rev-parse", `${published.head}^{tree}`]),
    git("rev-parse", `${local}^{tree}`)
  );
  assert.equal(
    originGit(["log", "-1", "--format=%B", published.head]),
    "To version 1.1.0-RC.0"
  );
  assert.deepEqual(published.commits, [
    { local, published: published.head, verified: true, reason: "valid" },
  ]);
  assert.deepEqual(
    calls.map((c) => c.name),
    ["createBlob", "createTree", "createCommit", "createRef"]
  );
  assert.equal(calls[3].params.ref, "refs/heads/release/1.1.0");
});

test("leaves the checkout on the published commit with nothing left to push", async () => {
  git("checkout", "-q", "-b", "release/1.1.0");
  commit("VERSION", "1.1.0-RC.0\nabc1234\n", "To version 1.1.0-RC.0");

  const published = await manager().publishBranch("release/1.1.0");

  assert.equal(git("rev-parse", "HEAD"), published.head);
  assert.equal(git("rev-parse", "origin/release/1.1.0"), published.head);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(
    git("rev-parse", "--abbrev-ref", "release/1.1.0@{upstream}"),
    "origin/release/1.1.0"
  );
});

test("keeps a local commit made while the push ran", async () => {
  git("checkout", "-q", "-b", "release/1.1.0");
  commit("VERSION", "1.1.0-RC.0\nabc1234\n", "To version 1.1.0-RC.0");
  const client = originClient();
  const createRef = client.rest.git.createRef;
  client.rest.git.createRef = async (params) => {
    commit("late.txt", "late\n", "made during the push");
    return createRef(params);
  };
  _setGitHubClientForTesting(repo, client);
  const late = () => git("rev-parse", "HEAD");

  await assert.rejects(
    new GitFlowManager(repo, { publishThroughApi: true }).publishBranch(
      "release/1.1.0"
    ),
    /update-ref/
  );
  assert.equal(git("log", "-1", "--format=%s", late()), "made during the push");
});

test("moves an annotated tag to the published commit and pushes it", async () => {
  git("checkout", "-q", "-b", "release/1.1.0");
  commit("VERSION", "1.1.0-RC.0\nabc1234\n", "To version 1.1.0-RC.0");
  git("tag", "-a", "1.1.0-RC.0", "-m", "Release version 1.1.0-RC.0");

  const gfm = manager();
  await gfm.pushBranchAndTag("release/1.1.0", "1.1.0-RC.0");

  const head = originHead("release/1.1.0");
  assert.equal(git("cat-file", "-t", "1.1.0-RC.0"), "tag");
  assert.equal(git("rev-parse", "1.1.0-RC.0^{commit}"), head);
  assert.equal(originGit(["rev-parse", "refs/tags/1.1.0-RC.0^{commit}"]), head);
  assert.equal(
    git("for-each-ref", "--format=%(contents)", "refs/tags/1.1.0-RC.0"),
    "Release version 1.1.0-RC.0"
  );
});

test("fast-forwards an existing branch and chains several new commits", async () => {
  commit("a.txt", "a\n", "first");
  commit("b.txt", "b\n", "second");
  const second = git("rev-parse", "HEAD");

  const published = await manager().publishBranch("develop");

  assert.equal(originHead("develop"), published.head);
  assert.equal(published.commits.length, 2);
  assert.equal(
    originGit(["rev-parse", `${published.head}^`]),
    published.commits[0].published
  );
  assert.equal(
    originGit(["rev-parse", `${published.head}^{tree}`]),
    git("rev-parse", `${second}^{tree}`)
  );
  const update = calls.find((c) => c.name === "updateRef");
  assert.deepEqual(update.params, {
    owner: "octo",
    repo: "repo",
    ref: "heads/develop",
    sha: published.head,
    force: false,
  });
});

test("keeps both parents of a resolved merge and uploads only the resolution", async () => {
  git("checkout", "-q", "main");
  commit("VERSION", "1.0.1\nabc1234\n", "To version 1.0.1");
  commit("shared.txt", "from main\n", "main change");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "develop");
  commit("shared.txt", "from develop\n", "develop change");
  git("push", "-q", "origin", "develop");
  git("fetch", "-q", "origin");

  git("checkout", "-q", "-b", "main-into-develop-1");
  try {
    git("merge", "--no-ff", "-m", "Merge main into develop", "origin/main");
  } catch {}
  writeFileSync(join(repo, "shared.txt"), "resolved\n");
  writeFileSync(join(repo, "VERSION"), "1.0.1\nabc1234\n");
  git("add", "-A");
  git("commit", "-q", "--no-edit");
  const merge = git("rev-parse", "HEAD");

  const published = await manager().publishBranch("main-into-develop-1");

  assert.deepEqual(
    originGit(["rev-list", "--parents", "-n", "1", published.head])
      .split(" ")
      .slice(1),
    [originHead("develop"), originHead("main")]
  );
  assert.equal(
    originGit(["rev-parse", `${published.head}^{tree}`]),
    git("rev-parse", `${merge}^{tree}`)
  );
  assert.equal(
    originGit(["show", `${published.head}:shared.txt`]),
    "resolved"
  );
  assert.equal(calls.filter((c) => c.name === "createBlob").length, 1);
});

test("publishes deletions and binary files", async () => {
  writeFileSync(join(repo, "gone.txt"), "bye\n");
  git("add", "-A");
  git("commit", "-q", "-m", "add gone");
  git("push", "-q", "origin", "develop");
  git("fetch", "-q", "origin");

  git("rm", "-q", "gone.txt");
  writeFileSync(join(repo, "image.bin"), Buffer.from([0, 255, 1, 254, 10, 13]));
  git("add", "-A");
  git("commit", "-q", "-m", "binary and deletion");
  const local = git("rev-parse", "HEAD");

  const published = await manager().publishBranch("develop");

  assert.equal(
    originGit(["rev-parse", `${published.head}^{tree}`]),
    git("rev-parse", `${local}^{tree}`)
  );
});

test("refuses without moving origin when the branch has diverged there", async () => {
  git("checkout", "-q", "-b", "elsewhere");
  commit("other.txt", "other\n", "someone else");
  git("push", "-q", "origin", "elsewhere:develop", "--force");
  git("checkout", "-q", "develop");
  commit("mine.txt", "mine\n", "mine");
  const before = originHead("develop");

  await assert.rejects(
    manager().publishBranch("develop"),
    /Update is not a fast forward/
  );
  assert.equal(originHead("develop"), before);
});

test("pushes with git when not publishing through the API", async () => {
  commit("a.txt", "a\n", "first");
  const local = git("rev-parse", "HEAD");

  const published = await new GitFlowManager(repo, {
    publishThroughApi: false,
  }).publishBranch("develop");

  assert.equal(published.head, local);
  assert.equal(originHead("develop"), local);
  assert.deepEqual(calls, []);
});
