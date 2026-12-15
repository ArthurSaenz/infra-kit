---
name: update-toolchain
description: Bump pnpm, Node.js, Turbo, the @slip-stream-kit packages, and the infra-kit version the CI deploy workflows run to their latest stable versions on the integration branch (dev, or main under gitFlow main), refresh the infra-kit generated files, bump the GitHub Actions pins in the workflows, then commit and push
disable-model-invocation: true
---

# Update toolchain: pnpm, Node.js, Turbo, @slip-stream-kit, CI infra-kit, the generated files, and the GitHub Actions pins

Run every phase in order. Skip a phase when its component is already up-to-date. The run commits and
pushes to the integration branch on its own in Finalize — do not ask for confirmation. The human
typing `/infra-kit:update-toolchain` is the approval, which is why the skill is human-invoked only.

## Phase 0: Preflight

1. Resolve the integration branch — every later step calls it `<branch>`. Run
   `infra-kit config-get gitFlow --json` and read `value`: `"main"` means `<branch>` is `main`;
   `"dev"` or `null` (the key is absent) means `dev`. If the command fails, stop and report — never
   guess the branch.
2. `git branch --show-current` must print `<branch>`. On any other branch, stop and report — never
   switch branches yourself.
3. `git status --porcelain` must be empty. If it is not, stop and report the dirty paths: the
   Finalize commit must hold only this run's changes.
4. Run `git pull --ff-only` so the bump lands on top of the latest `<branch>`. If it fails, stop and
   report.

## Phase 1: Update pnpm

> `pnpm/action-setup` reads the pnpm version from the `packageManager` field in `package.json`, so
> the workflows need no pnpm version edit. Phase 7 bumps the action itself.

1. Read the current pnpm version from `packageManager` in `package.json` (this is the OLD version).
2. Run `pnpm run upgrade-pnpm` — this updates the `packageManager` field in root `package.json`
   automatically.
3. Read the new version from `packageManager` in `package.json`. If it matches the OLD version, pnpm
   is already up-to-date — skip to Phase 2.
4. Run `pnpm install` to regenerate the lockfile.
5. Verify: grep the entire repo for the OLD pnpm version (excluding `pnpm-lock.yaml` and
   `node_modules/`) — expect zero hits.

## Phase 2: Update Node.js

> `actions/setup-node` reads the Node.js version from the `.node-version` file, so the workflows
> need no Node.js version edit. Phase 7 bumps the action itself.

1. Read the current Node.js version from the `.node-version` file (this is the OLD version).
2. Run `pnpm runtime set node 24 --global`. A bare major resolves to the exact latest release in that
   line and prints it (`+ node 24.21.0`) — that resolved version is the NEW version.
3. If the resolved version matches the OLD version, Node.js is already up-to-date — skip to Phase 3.
4. Update the `.node-version` file with the new version.
5. Update the `runtime-set-node` script in `package.json` to reference the new version.
6. Run the updated `pnpm run runtime-set-node` to pin the exact version globally.
7. Run `pnpm install` to recompile any native addons for the new Node.js version.
8. Verify: grep the entire repo for the OLD Node.js version (excluding `pnpm-lock.yaml` and
   `node_modules/`) — expect zero hits.

## Phase 3: Update Turbo

1. Read the current Turbo version from `devDependencies.turbo` in `package.json` (this is the OLD
   version).
2. Run `pnpm view turbo version` to find the latest stable version. (Use `pnpm view`, not
   `npm view`, so the version lookup uses the same resolver that `pnpm install` uses.)
3. If the latest version matches the OLD version, Turbo is already up-to-date — skip to Phase 4.
4. Update `devDependencies.turbo` in `package.json` to `<new version>` (pin exactly — no `^` prefix).
5. Run `pnpm install` to update the lockfile.
6. Verify: grep the entire repo for the OLD Turbo version (excluding `pnpm-lock.yaml` and
   `node_modules/`) — expect zero hits.

## Phase 4: Update @slip-stream-kit packages

> The `@slip-stream-kit/*` packages (`config`, `vite`, `eslint-plugin`, …) are released in lockstep
> with the infra-kit CLI. They are in `minimumReleaseAgeExclude`, so a version published minutes ago
> is installable.

1. Find every declaration: grep `@slip-stream-kit/` in all `package.json` files and in
   `pnpm-workspace.yaml` (`catalog:` and every named `catalogs:` entry), excluding `node_modules/`.
   Skip a `workspace:` specifier — that package lives in this repo. Skip `catalog:` specifiers in a
   `package.json` — their version lives in the catalog entry you already found.
2. Skip every hit under `vendor/` unless the root `infra-kit.json` has a `vendorSource` key. A
   consumer's `vendor/` is a mirror checksummed by `infra-kit vendor check` against
   `vendor/.sync-manifest.json`; editing it reds `qa`, and only a human, running the vendor refresh
   from the source repo, updates it. List the skipped vendor ranges in the summary instead.
3. For each distinct package name, run `pnpm view @slip-stream-kit/<name> version` to get the
   latest version. Record each declaration's current range (the OLD version).
4. If every declaration already names the latest version, skip to Phase 5.
5. Rewrite each declaration's version to the latest, keeping its prefix (`^0.17.0` →
   `^0.17.3`). Edit the files directly — do NOT use `pnpm update -r`: it rewrites the guarded
   `vendor/` ranges too.
6. Run `pnpm install` to update the lockfile.
7. Verify: grep the entire repo for each OLD `@slip-stream-kit/<name>` range (excluding
   `pnpm-lock.yaml`, `node_modules/`, and the skipped `vendor/` hits) — expect zero hits.

## Phase 5: Update the CI infra-kit

> The deploy workflows (`.github/workflows/deploy-*.yml`) are generated by `infra-kit deploy-workflows-generate`
> from `infra-kit.deploy.ts`. The generator stamps its own version into every
> `infra-kit-version:` input and pins the shared `ArthurSaenz/infra-kit/.github/workflows/*.yml@<sha>`
> jobs to the commit that release ships — so CI runs the infra-kit that last generated the files.
> Bumping it means re-generating with the latest CLI, never hand-editing the YAML (the file header
> says a hand edit is overwritten).

1. If the repo root has no `infra-kit.deploy.ts`, there is no generated CI — skip to Phase 6.
2. Read the OLD version from any `infra-kit-version:` line under `.github/workflows/`.
3. Run `pnpm view infra-kit version` for the latest (the NEW version). If it matches the OLD
   version, skip to Phase 6.
4. Run `infra-kit version`. If the global CLI is not on the NEW version, run
   `pnpm add -g infra-kit@<new version>` — the exact version, not `@latest`: pnpm resolves the tag
   from a stale metadata cache and can report success while staying on the old version. Re-run
   `infra-kit version` and stop if it still does not print the NEW version.
5. Run `infra-kit deploy-workflows-generate` at the repo root. It refuses (and writes nothing) on a broken
   manifest — stop and report its error.
6. Verify: `infra-kit deploy-workflows-generate --check` exits 0, and grep `.github/workflows/` for
   `infra-kit-version: <old version>` — expect zero hits.

## Phase 6: Refresh the infra-kit generated files

> `infra-kit audit --fix --root` rewrites the generated block in the root `CLAUDE.md` and stamps
> `$schema` and `configVersion` into the root `infra-kit.json`; `--all` rewrites the block in every
> workspace package's `CLAUDE.md`. The CLI that runs them renders the text, and nothing else writes
> these files — a CLI update alone leaves them stale. So this phase runs on the latest CLI.

1. If the repo root has no `infra-kit.json`, skip to Phase 7.
2. Run `pnpm view infra-kit version` for the latest, then `infra-kit version`. If the global CLI is
   not on the latest, install it exactly as Phase 5 step 4 does, and stop if it still is not.
3. Run `infra-kit audit --fix --root`. If it reports a `failed` entry, stop and report it — a human
   has to decide.
4. If the repo root has a `pnpm-workspace.yaml`, run `infra-kit audit --fix --all`. Stop and report
   on a `failed` entry.
5. Verify: re-run the commands from steps 3 and 4 — each must report `0 created, 0 updated`.

## Phase 7: Update the GitHub Actions pins

> Every third-party action is pinned to a full commit SHA with the release tag in a trailing comment
> (`uses: actions/checkout@<40-hex sha> # v7.0.1`): a tag can be moved to other code, a SHA cannot.
> A release must be at least 7 days old before it is pinned — a compromised release is usually
> pulled within days, and 7 is the cooldown the Dependabot config and zizmor's `dependabot-cooldown`
> audit use. Never pin a younger release, even when it is the only newer one.

1. If the repo has no `.github/workflows/` directory, skip to Finalize.
2. Run `gh auth status`. If it fails, stop and report — the lookups below need the GitHub API.
3. List every `uses:` line in `.github/workflows/*.yml`, `.github/workflows/*.yaml` and
   `.github/actions/**/action.yml`. Leave these out:
   - a file whose first line starts with ``# Generated by `infra-kit deploy-workflows-generate` `` (or
     the older ``# Generated by `infra-kit deploy-sync` ``) — Phase 5 owns it, and a hand edit is
     overwritten;
   - a local reference (`uses: ./…`) and a `docker://` reference;
   - an `ArthurSaenz/infra-kit/.github/workflows/…` reference — Phase 5 pins it.
4. For each distinct `<owner>/<repo>` (drop any `/<path>` after the repo name), find the NEW release:
   run `gh api repos/<owner>/<repo>/releases --jq '.[] | select(.draft or .prerelease | not) | [.tag_name, .published_at] | @tsv'`
   and take the highest version whose `published_at` is at least 7 days before today. A repo with no
   such release keeps its pin — list it in the summary.
5. The OLD version is the tag in the line's trailing comment, or the ref itself when the line is
   pinned to a tag (`@v6`). If the NEW tag is not higher than the OLD version, the action is
   up-to-date. If every action is up-to-date and every line already holds a SHA, skip to Finalize.
6. Resolve the NEW tag to its commit: `gh api repos/<owner>/<repo>/commits/<new tag> --jq .sha`. It
   must print 40 hex characters; otherwise leave the action alone and list it in the summary.
7. Rewrite every line of that action to `uses: <owner>/<repo>[/<path>]@<sha> # <new tag>`, keeping
   the indentation and any `- ` prefix. A line pinned to a tag becomes a SHA pin in the same edit.
   Change nothing else in the file.
8. For each action whose major version changed, read the release notes
   (`gh release view <new tag> --repo <owner>/<repo>`) and compare the removed or renamed inputs with
   the `with:` keys the workflows pass. Fix a renamed input; if a breaking change needs a decision,
   put that action back on its OLD pin and list it in the summary.
9. Verify: `git diff -- .github/` changes only `uses:` lines (and the `with:` keys step 8 fixed), and
   a grep of `.github/` for each replaced OLD SHA — outside the files step 3 left out — has zero hits.

## Finalize

1. If no phase made changes, report that everything is already up-to-date and stop.
2. Commit every changed file with the message
   `Update pnpm <old> → <new>, Node.js <old> → <new>, Turbo <old> → <new>, @slip-stream-kit <old> → <new>, CI infra-kit <old> → <new>, infra-kit generated files, GitHub Actions pins`
   (omit whichever components were already up-to-date). If a commit hook rejects it, stop and report
   the hook's output — never bypass it with `--no-verify`.
3. Push to `origin <branch>`. If the push is rejected because `<branch>` moved, run
   `git pull --rebase`, re-run `pnpm install`, and push once more; if that also fails, stop and
   report.
4. Report the components that changed (old → new), the commit hash, any skipped `vendor/` ranges
   from Phase 4, the regenerated workflow files from Phase 5, the files Phase 6 rewrote, the actions Phase 7 bumped
   (old → new tag, major bumps marked) with the ones it kept and why, and the push result.
