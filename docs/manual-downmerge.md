# Manual downmerge

The `downmerge` tool and the CLI's `downmerge` commands only push merges that apply
cleanly. When the merge conflicts they create nothing and return a handoff: the
conflicted files, the branch to resolve them on, the pull request title, and numbered
steps. This document is the procedure behind those steps. Into `develop` the handoff is
work to carry out; into `main` it is a decision for a human. It is written for an agent
carrying out the handoff, and works the same for a person.

`increment_release_candidate` returns the same "Manual downmerge needed" handoff for a
release branch whose pushed candidate conflicts with `develop`, when the repository
configures a pipeline trigger ([actions.md](actions.md#conflicts-into-develop)). By then it
has pushed and tagged the new version, and either opened no pull request into `develop` or
updated the one already open; nothing else. Carry it out exactly as a downmerge's.

Follow the handoff's names exactly. They match the ones the tools use for a clean merge,
so a reviewer sees the same branch and title either way. Over MCP the handoff also comes
as data, in the tool result's `structuredContent` (`handoff` from a downmerge,
`result.manualDownmerge` from an increment): `conflictedFiles`, `resolutionBranch`,
`resolutionBase`, `title`, `steps`, and for a decision `options`. Read the names from
there rather than from the text when you can; see
[Structured tool output](actions.md#structured-tool-output).

## Rules for every route

- Never push to `main`, `develop`, `release/*` or `hotfix/*` directly. Every change lands
  through a pull request from a branch you create.
- Never force-push.
- When the tools authenticate as a GitHub App, run `git` and `gh` through
  `release-management with-github-auth -- <command>`, so the merge commit and the pull
  request are the app's, as a clean downmerge's are, and push with
  `release-management push <resolution-branch>`, so GitHub signs the merge commit as the
  app's. See
  [Running your own git and gh as the app](configuration.md#running-your-own-git-and-gh-as-the-app).
- Start from the remote state: `git fetch origin` first, and cut branches from
  `origin/<branch>`, not from a local branch that may be stale.
- Resolve only the files the handoff lists. If the merge reports conflicts in other files,
  the repository moved since the handoff: stop and run the downmerge again for a fresh one.
- Keep the merge commit: use `git merge --no-ff`, resolve, then `git commit` with git's
  default merge message, with `--cleanup=strip` so the `# Conflicts:` lines git adds to it
  are dropped. Do not squash or rebase.
- In the pull request body, list every resolved file with a one-line reason for the
  resolution, so the reviewer can check each decision.
- Resolve every conflict, including ones that look like a product decision, such as one
  side refactoring code the other side changed. Re-express the source's change on the
  target's version of the code: keep the target's structure and carry the source's
  behaviour over to it. The pull request is the review, and an engineer reads it before it
  merges, so an attempt is always more useful than a hand-back.
- Never commit conflict markers, and never open the pull request as a draft.
- In the pull request body, list the hunks you were least sure of first, under
  "Check these", with what you chose and what the alternative was, so the reviewer starts
  there.
- Report what is true when you report it. Before you mention any other pull request (an
  earlier attempt, a superseded draft, the source's own pull request), read its current
  state with `gh pr view <number> --json state,isDraft` and describe it from that: open,
  closed or merged. Never ask someone to close a pull request you have not just seen open;
  people act on the thread while you work.

## Into `develop`

Routes: `main` → `develop`, `release` → `develop`, `hotfix` → `develop`.

```sh
git fetch origin
git switch -c <resolution-branch> origin/develop
git merge --no-ff origin/<source-branch>
# resolve the listed files
git add <files>
git commit --no-edit --cleanup=strip
release-management push <resolution-branch>
```

Then open a pull request from `<resolution-branch>` into `develop` with the handoff's
title. `<resolution-branch>` comes from the handoff with `<unix-timestamp>` replaced by
`date +%s`.

**`VERSION`.** Keep the higher of the two versions, comparing them as semver, where a
release candidate (`X.Y.Z-RC.n`) is lower than its final (`X.Y.Z`). Usually that is
develop's side (`git checkout --ours VERSION`): once a newer release candidate has been
cut, `develop` is on a later version line than the source. Between a release and the
next candidate it is not: `develop` holds `4.133.0` while the hotfix holds `4.133.1`, so
take the source's (`git checkout --theirs VERSION`). `create_release_candidate` computes
the next version from `develop`'s `VERSION`, so leaving `develop` on the lower one makes
a patch candidate reuse a version that has already shipped. Either way this conflict is
expected after every hotfix and never means the merge is wrong.

**Hotfix source.** `create_hotfix` opened a draft `hotfix/X.Y.Z` → `develop` pull
request as a reminder, and `release_version` kept it a draft (or opened a new draft if
it had been closed). Close it with a comment linking the new pull request, so `develop`
has one open pull request for the hotfix.

**Release source.** A `release/X.Y.Z` → `develop` pull request that is open, the one
`release_version` opened or, for a handoff from an increment, the candidate's
`RC X.Y.Z-RC.n to develop`, stays open. GitHub marks it merged once your pull request
lands, because its head is then contained in `develop`. A handoff from an increment with no
such pull request open leaves none to deal with: yours is the one that brings the release
into `develop`.

## Into `main`: a decision, not a resolution

Routes: `release` → `main`, `hotfix` → `main`.

`main` mirrors production. If the source conflicts with it, `main` holds changes the
source never received, almost always a hotfix that shipped while the release was being
prepared and was never downmerged into it. Do not resolve this, and do not merge `main`
into the source branch: any change to a release branch goes out as a new release
candidate, and a merge would deploy to the release servers without one.

The handoff starts with "Decision needed". Post it and stop. A human picks one option:

1. **Take `main`'s changes into a new candidate.** Usually the right answer.
   - For a release: `create_release_candidate` with `releaseType: patch`, merge
     `origin/main` into the new release branch, promote it with `release_version`, have
     Ops deploy it to every production host, then downmerge that release into `main`.
   - For a hotfix: `create_hotfix` cuts a new hotfix off `main`, which already holds
     `main`'s changes. Bring the fix over, promote, deploy, then downmerge.
   - The downmerge into `main` is clean by then, and `main` matches production again.
2. **Leave them out of the source.** For when the source fixed the same problem a
   different way. Cut the handoff's branch off `origin/main`, merge the source into it,
   resolve the listed files, and open a pull request into `main` with the handoff's
   title. Say in the pull request that `main` will then differ from what production
   runs. This is drift, and only a human accepts it.

The way to never reach this point is to downmerge every hotfix into the release in
flight. There is no downmerge route into a release branch: open a pull request from the
hotfix branch into the release branch by hand, then cut a new release candidate.
`create_release_candidate` warns when a hotfix that is already in `main` is missing from
`develop`, and `increment_release_candidate` and `release_version` warn when one is missing
from the release branch they act on (W1 in [messages.md](messages.md#plan-warnings)).

## Reporting back

Post the pull request link and the list of resolved files with their reasons. If you
stopped instead of resolving, say which files and why.
