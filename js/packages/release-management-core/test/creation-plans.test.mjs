// Node built-in test runner. Run from the package root with:
//   node --test test/creation-plans.test.mjs
//
// planCreateReleaseCandidate and planCreateHotfix describe cutting a new branch.
// The version they promise comes from the base branch's VERSION file read at the
// exact commit the plan is anchored to, and every condition that would change the
// outcome — an existing branch, an existing tag, main not merged into develop —
// has to reach the operator as a warning.
//
// GitFlowManager is faked wholesale — ReleaseAgent already takes it by constructor.

import { test } from "node:test";
import assert from "node:assert/strict";

import { ReleaseAgent, BranchSelectionError } from "../lib/release-agent.js";

const WD = "/tmp/creation-plans-test";
const DEVELOP_HEAD = "f5e771b41ba0000000000000000000000000000a";
const MAIN_HEAD = "0c9d8e7f6a50000000000000000000000000000b";

function branchInfo(name) {
  const [type, version] = name.split("/");
  const [major, minor, patch] = version.split(".").map(Number);
  return {
    name,
    type,
    version: { major, minor, patch, full: version },
    baseBranch: type === "release" ? "develop" : "main",
    targetBranch: type === "release" ? "develop" : "main",
  };
}

/**
 * @param versions map of ref (branch name or sha) -> VERSION first line
 * @param overrides read-only primitives whose defaults a test wants to change
 */
function makeAgent(versions, overrides = {}) {
  const fakeGfm = {
    fetchOrigin: async () => {},
    // A branch that exists exists on origin unless a test says otherwise.
    remoteBranchExists: async () => true,
    unpushedCommits: async () => [],
    getBranchHead: async (branch) =>
      branch === "develop" ? DEVELOP_HEAD : MAIN_HEAD,
    readBranchVersion: async (ref) => versions[ref] ?? null,
    readFileAtRef: async () => null,
    findBranchesOfType: async () => [],
    tagExistsLocally: async () => false,
    tagExistsRemotely: async () => false,
    findOpenPullRequest: async () => null,
    // Synchronised: main is already an ancestor of develop.
    checkIsAncestor: async () => true,
    compareBranches: async () => ({
      ahead: 0,
      behind: 0,
      synchronized: true,
      divergent: false,
    }),
    checkContentDiff: async () => false,
    ...overrides,
  };

  return new ReleaseAgent(fakeGfm, WD);
}

const summaries = (plan) => plan.mutations.map((m) => `${m.kind}: ${m.summary}`);

test("a minor release candidate is cut off develop at develop's head", async () => {
  const agent = makeAgent({ [DEVELOP_HEAD]: "4.124.0" });

  const plan = await agent.planCreateReleaseCandidate("minor");

  assert.equal(plan.targetBranch, "develop");
  assert.equal(plan.targetBranchHead, DEVELOP_HEAD);
  assert.equal(plan.currentVersion, "4.124.0");
  assert.equal(plan.resultingVersion, "4.125.0-RC.0");
  assert.deepEqual(summaries(plan), [
    "branch: release/4.125.0 off develop",
    'commit: "To version 4.125.0-RC.0" on release/4.125.0',
    "tag: annotated tag 4.125.0-RC.0",
    "push: release/4.125.0 and tag 4.125.0-RC.0 to origin",
    "pull-request: open release/4.125.0 → develop",
  ]);
  assert.deepEqual(plan.warnings, []);
});

test("major and patch follow the same arithmetic as the workflow", async () => {
  const agent = makeAgent({ [DEVELOP_HEAD]: "4.124.3" });

  assert.equal(
    (await agent.planCreateReleaseCandidate("major")).resultingVersion,
    "5.0.0-RC.0"
  );
  assert.equal(
    (await agent.planCreateReleaseCandidate("patch")).resultingVersion,
    "4.124.4-RC.0"
  );
});

test("planning refuses while the base branch still holds an active candidate", async () => {
  // The versioner refuses to open a candidate while one is active, so a plan that
  // described the transition would promise a change the apply cannot make.
  const agent = makeAgent({ [DEVELOP_HEAD]: "4.124.0-RC.7" });

  await assert.rejects(
    () => agent.planCreateReleaseCandidate("minor"),
    (error) => {
      assert.ok(error instanceof BranchSelectionError);
      assert.match(error.message, /still an active release candidate/);
      assert.match(error.message, /4\.124\.0-RC\.7/);
      return true;
    }
  );

  const hotfixAgent = makeAgent({ [MAIN_HEAD]: "4.124.0-RC.7" });
  await assert.rejects(
    () => hotfixAgent.planCreateHotfix(),
    /still an active release candidate/
  );
});

test("a hotfix is cut off main at the next patch", async () => {
  const agent = makeAgent({ [MAIN_HEAD]: "4.124.0" });

  const plan = await agent.planCreateHotfix();

  assert.equal(plan.targetBranch, "main");
  assert.equal(plan.targetBranchHead, MAIN_HEAD);
  assert.equal(plan.resultingVersion, "4.124.1-RC.0");
  assert.deepEqual(summaries(plan), [
    "branch: hotfix/4.124.1 off main",
    'commit: "To version 4.124.1-RC.0" on hotfix/4.124.1',
    "tag: annotated tag 4.124.1-RC.0",
    "push: hotfix/4.124.1 and tag 4.124.1-RC.0 to origin",
    "pull-request: open hotfix/4.124.1 → main",
    "pull-request: open draft hotfix/4.124.1 → develop",
  ]);
  assert.equal(
    plan.mutations.at(-2).detail.title,
    "RC 4.124.1-RC.0 to main"
  );
  // The title the apply uses, capitalised as GitHub will show it.
  assert.equal(
    plan.mutations.at(-1).detail.title,
    "Hotfix 4.124.1 to develop"
  );
  // The draft is unmergeable on arrival and the plan has to say so, or it reads as
  // a second route to production rather than a placeholder. It is expected, so it
  // is a note: a warning would stop every hotfix.
  assert.match(plan.notices[0], /opens as a draft holding only a version bump/);
  assert.deepEqual(plan.warnings, []);
});

test("an open hotfix pull request into main is reconciled, not duplicated", async () => {
  // The same head/base pair increment_release_candidate and release_version use,
  // so a hotfix carries one pull request for its whole life.
  const agent = makeAgent(
    { [MAIN_HEAD]: "4.124.0" },
    {
      findOpenPullRequest: async (head, base) =>
        head === "hotfix/4.124.1" && base === "main"
          ? { number: 31, url: "u", title: "t", body: "" }
          : null,
    }
  );

  const plan = await agent.planCreateHotfix();

  assert.equal(
    plan.mutations.at(-2).summary,
    "update PR #31 (hotfix/4.124.1 → main)"
  );
  assert.match(plan.notices[0], /#31 is already open/);
  assert.ok(!plan.warnings.some((w) => /#31/.test(w)));
});

test("an existing branch of the same name is refused", async () => {
  const agent = makeAgent(
    { [DEVELOP_HEAD]: "4.124.0" },
    {
      findBranchesOfType: async () => [
        branchInfo("release/4.125.0"),
        branchInfo("release/4.124.0"),
      ],
    }
  );

  await assert.rejects(agent.planCreateReleaseCandidate("minor"), {
    name: "BranchSelectionError",
    message: /Branch release\/4\.125\.0 already exists/,
  });
});

test("a branch only this clone has is recreated, naming the commits it drops", async () => {
  const agent = makeAgent(
    { [DEVELOP_HEAD]: "4.124.0" },
    {
      findBranchesOfType: async () => [branchInfo("release/4.125.0")],
      remoteBranchExists: async () => false,
      unpushedCommits: async (branch, against) =>
        branch === "release/4.125.0" && against === "refs/remotes/origin/develop"
          ? ["0123456789a To version 4.125.0-RC.0"]
          : [],
    }
  );

  const plan = await agent.planCreateReleaseCandidate("minor");

  assert.equal(plan.resultingVersion, "4.125.0-RC.0");
  assert.deepEqual(plan.warnings, [
    "Local release/4.125.0 exists but origin has no release/4.125.0, and it has " +
      "1 commit(s) that origin/develop does not: 0123456789a To version " +
      "4.125.0-RC.0. The apply recreates release/4.125.0 from origin/develop and " +
      "drops them from it. To keep them, run git branch unpushed/release/4.125.0 " +
      "0123456789a before confirming.",
  ]);
});

test("a remote-only branch of the same name is still recognised", async () => {
  const agent = makeAgent(
    { [MAIN_HEAD]: "4.124.0" },
    {
      findBranchesOfType: async () => [
        { ...branchInfo("hotfix/4.124.1"), name: "remotes/origin/hotfix/4.124.1" },
      ],
    }
  );

  await assert.rejects(agent.planCreateHotfix(), {
    message: /hotfix\/4\.124\.1 already exists/,
  });
});

test("a tag already on origin is refused", async () => {
  const agent = makeAgent(
    { [DEVELOP_HEAD]: "4.124.0" },
    { tagExistsRemotely: async () => true, tagExistsLocally: async () => true }
  );

  await assert.rejects(agent.planCreateReleaseCandidate("minor"), {
    message: /Tag 4\.125\.0-RC\.0 already exists on origin/,
  });
});

test("a tag held only locally is left for the apply to drop", async () => {
  const agent = makeAgent(
    { [DEVELOP_HEAD]: "4.124.0" },
    { tagExistsRemotely: async () => false, tagExistsLocally: async () => true }
  );

  const plan = await agent.planCreateReleaseCandidate("minor");

  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.notices, []);
});

test("main holding content that develop does not refuses the release plan", async () => {
  const agent = makeAgent(
    { [DEVELOP_HEAD]: "4.124.0" },
    {
      checkIsAncestor: async () => false,
      compareBranches: async () => ({
        ahead: 3,
        behind: 0,
        synchronized: false,
        divergent: false,
      }),
      checkContentDiff: async () => true,
    }
  );

  await assert.rejects(agent.planCreateReleaseCandidate("minor"), {
    message: /3 commit\(s\).*Downmerge main into develop first/s,
  });
});

test("commits on main whose content is already in develop are not a warning", async () => {
  const agent = makeAgent(
    { [DEVELOP_HEAD]: "4.124.0" },
    {
      checkIsAncestor: async () => false,
      compareBranches: async () => ({
        ahead: 2,
        behind: 0,
        synchronized: false,
        divergent: false,
      }),
      checkContentDiff: async () => false,
    }
  );

  assert.deepEqual(
    (await agent.planCreateReleaseCandidate("minor")).warnings,
    []
  );
});

test("the hotfix plan does not consult main/develop synchronization", async () => {
  // A hotfix is cut off main to reach production; whether develop has caught up
  // is irrelevant and must not block it.
  const agent = makeAgent(
    { [MAIN_HEAD]: "4.124.0" },
    {
      checkIsAncestor: async () => {
        throw new Error("synchronization must not be consulted for a hotfix");
      },
    }
  );

  // The throwing stub is what proves the point: reaching it fails the test. A
  // clean hotfix plan warns about nothing; the draft placeholder is a note.
  const { warnings, notices } = await agent.planCreateHotfix();
  assert.deepEqual(warnings, []);
  assert.match(notices[0], /opens as a draft holding only a version bump/);
});

test("planning refuses when the base branch has no readable VERSION", async () => {
  const agent = makeAgent({});

  await assert.rejects(
    () => agent.planCreateHotfix(),
    (error) => {
      assert.ok(error instanceof BranchSelectionError);
      assert.match(error.message, /main has no readable VERSION file/);
      return true;
    }
  );
});

test("planning refuses when the base version is not semantic", async () => {
  const agent = makeAgent({ [DEVELOP_HEAD]: "not-a-version" });

  await assert.rejects(
    () => agent.planCreateReleaseCandidate("minor"),
    (error) => {
      assert.ok(error instanceof BranchSelectionError);
      assert.match(error.message, /not a semantic version/);
      return true;
    }
  );
});

test("cutting a release warns about a shipped hotfix develop never received", async () => {
  const HOTFIX_HEAD = "h".repeat(40);
  const agent = makeAgent(
    { [DEVELOP_HEAD]: "4.124.0" },
    {
      getBranchHead: async (branch) =>
        branch === "develop"
          ? DEVELOP_HEAD
          : branch === "hotfix/4.123.1"
          ? HOTFIX_HEAD
          : MAIN_HEAD,
      findBranchesOfType: async (type) =>
        type === "hotfix"
          ? [{ name: "remotes/origin/hotfix/4.123.1", type: "hotfix" }]
          : [],
      // main and develop are in sync; the hotfix is in main only.
      checkIsAncestor: async (head, base) =>
        head === HOTFIX_HEAD ? base === MAIN_HEAD : true,
    }
  );

  const plan = await agent.planCreateReleaseCandidate("minor");

  assert.ok(
    plan.warnings.includes(
      "hotfix/4.123.1 reached main but not develop, so develop is missing a fix " +
        "already in production. Downmerge it into develop first."
    ),
    String(plan.warnings)
  );
});

const RELEASE_HEAD = "r".repeat(40);

function promotedReleaseAgent(releaseVersion, { inMain = false } = {}) {
  return makeAgent(
    { [MAIN_HEAD]: "4.124.0", [RELEASE_HEAD]: releaseVersion },
    {
      getBranchHead: async (branch) =>
        branch === "release/4.125.0" ? RELEASE_HEAD : MAIN_HEAD,
      findBranchesOfType: async (type) =>
        type === "release"
          ? [{ name: "remotes/origin/release/4.125.0", type: "release" }]
          : [],
      checkIsAncestor: async (head, base) =>
        head === RELEASE_HEAD && base === MAIN_HEAD ? inMain : true,
    }
  );
}

test("a hotfix warns while a promoted release has not reached main", async () => {
  const plan = await promotedReleaseAgent("4.125.0").planCreateHotfix();

  assert.deepEqual(plan.warnings, [
    "release/4.125.0 was promoted to 4.125.0 but has not been downmerged into " +
      "main, so a hotfix cut from main now would not contain 4.125.0, and " +
      "deploying it would roll 4.125.0 back out of production. Run the " +
      "release → main downmerge for 4.125.0 and cut the hotfix once it " +
      "merges; approve only to hotfix main as it stands.",
  ]);
  assert.equal(plan.resultingVersion, "4.124.1-RC.0");
});

test("a release still at a candidate does not hold up a hotfix", async () => {
  const plan = await promotedReleaseAgent("4.125.0-RC.3").planCreateHotfix();

  assert.deepEqual(plan.warnings, []);
});

test("a promoted release already in main does not hold up a hotfix", async () => {
  const plan = await promotedReleaseAgent("4.125.0", {
    inMain: true,
  }).planCreateHotfix();

  assert.deepEqual(plan.warnings, []);
});

test("a failed promoted-release check is a warning, not a refusal", async () => {
  const agent = makeAgent(
    { [MAIN_HEAD]: "4.124.0" },
    {
      findBranchesOfType: async (type) => {
        if (type === "release") {
          throw new Error("boom");
        }
        return [];
      },
    }
  );

  const plan = await agent.planCreateHotfix();

  assert.deepEqual(plan.warnings, [
    "Could not check for promoted releases missing from main: boom",
  ]);
});

test("a resumed hotfix still warns about a promoted release missing from main", async () => {
  const agent = makeAgent(
    {
      [MAIN_HEAD]: "4.124.0",
      [RELEASE_HEAD]: "4.125.0",
      "hotfix/4.124.1": "4.124.1-RC.0",
    },
    {
      getBranchHead: async (branch) =>
        branch === "release/4.125.0" ? RELEASE_HEAD : MAIN_HEAD,
      findBranchesOfType: async (type) =>
        type === "release"
          ? [{ name: "remotes/origin/release/4.125.0", type: "release" }]
          : [],
      tagExistsRemotely: async () => true,
      checkIsAncestor: async (head, base) =>
        !(head === RELEASE_HEAD && base === MAIN_HEAD),
    }
  );

  const plan = await agent.planCreateHotfix();

  assert.match(plan.notices[0], /so an earlier run got as far as the push/);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /^release\/4\.125\.0 was promoted to 4\.125\.0/);
});
