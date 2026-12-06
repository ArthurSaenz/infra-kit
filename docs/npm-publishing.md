# Publishing the infra-kit packages

The five packages (`@slip-stream-kit/config`, `infra-kit`, `@slip-stream-kit/eslint-plugin`,
`@slip-stream-kit/vite`, `@slip-stream-kit/docs`) are released by CI from `main`, with no npm token anywhere, following
[The secure way to release an npm package in 2026](https://evilmartians.com/chronicles/the-secure-way-to-release-an-npm-package)
(Evil Martians). This page is the runbook: the release flow, and the one-time settings that live
on npmjs.com and github.com rather than in the repo.

## Release flow

```sh
node scripts/release-bump.mjs minor    # or patch|major|0.12.0 — moves the seven version fields, commits
git push origin main                   # .github/workflows/publish.yaml runs
```

1. **build job** installs with `--frozen-lockfile --ignore-scripts`, builds, packs the five
   tarballs into `release-artifacts/` (`scripts/pack-release.mjs`) and checks the packed manifests:
   the versions agree and no `workspace:`/`catalog:`/`link:`/`file:` range ships.
2. **publish job** installs nothing. It downloads the tarballs and runs `npm stage publish` for
   every version not yet on the registry (`scripts/publish-release.mjs`), config first. Only this
   job has `id-token: write`; npm signs the packages (provenance) through trusted publishing.
3. **You approve.** Open [Staged Packages](https://www.npmjs.com/) from the npm user menu and
   approve each package with 2FA, or from a terminal:

   ```sh
   npm stage list
   npm stage approve <stage-id>      # config first, then cli, eslint-plugin, vite, docs
   ```

   [drydock](https://drydock.org) can e-mail the diff of every staged package before you approve.

4. **Laptop half**, once all five are live:

   ```sh
   node scripts/release-install.mjs   # pnpm add -g infra-kit@<version>; claude plugin update in every consumer
   ```

A re-run of a failed job skips what is already published, so a half-done release is finished by
re-running it, not by bumping again. `workflow_dispatch` with `dry_run` builds, packs, verifies and
runs `npm publish --dry-run` without staging anything: use it after changing the workflow or the
scripts.

Why there is no tag: the release trigger is the bump commit on `main`, and `main` is protected by a
ruleset (no force push, no deletion). The `Tags only by admins` ruleset exists anyway, so a tag can
never become a second, unguarded trigger.

## One-time settings (outside the repo)

### npmjs.com, for each of the five packages

Open the package's access settings, logged in as a maintainer:

- <https://www.npmjs.com/package/@slip-stream-kit/config/access>
- <https://www.npmjs.com/package/infra-kit/access>
- <https://www.npmjs.com/package/@slip-stream-kit/eslint-plugin/access>
- <https://www.npmjs.com/package/@slip-stream-kit/vite/access>
- <https://www.npmjs.com/package/@slip-stream-kit/docs/access>

1. **Trusted Publisher** → GitHub Actions:
   - Organization or user: `ArthurSaenz`
   - Repository: `infra-kit`
   - Workflow filename: `publish.yaml`
   - Environment: empty
   - Enable only **Allow npm stage publish**. Plain `npm publish` stays denied, so a hijacked CI
     cannot release without your approval.
2. **Publishing access** → **Require two-factor authentication and disallow tokens**. This revokes
   every existing token, including the one in `~/.npmrc`; nothing else publishes these packages
   with a token, so nothing breaks.

Then revoke the laptop token itself at <https://www.npmjs.com/settings/~/tokens>. No `NPM_TOKEN`
secret was ever set on the repo.

### A new package name (first release of `@slip-stream-kit/docs`)

The trusted publisher is set per package, on the package's access page. As far as we know (not
verified), that page exists only once the name is on npm, so the first CI release of a new name has
no trusted publisher and `npm stage publish` is refused. Before the first push that releases the new
name:

1. Claim the name once, by hand: from a laptop, pack the package (`node scripts/pack-release.mjs`)
   and run `npm publish release-artifacts/<tarball> --access public` with your 2FA code. Or first
   confirm that npm lets you add a trusted publisher to an unclaimed name, and skip the hand publish.
2. On the new package's access page, set the **Trusted Publisher** (repository `infra-kit`, workflow
   `publish.yaml`, only **Allow npm stage publish**) and **Require two-factor authentication and
   disallow tokens**, as for the other packages above.
3. Only then push the bump commit. A version published by hand is already on the registry, so
   `scripts/publish-release.mjs` skips it and stages only the versions after it.

Merge order for `@slip-stream-kit/docs`: starter-workspace's `feature/docs-engine-split` merges
before any `ik vendor sync` reaches infra-kit. The engine left `vendor/` here when it became this
package; a sync from a starter `main` that still vendors `packages/docs-ui` restores
`vendor/packages/docs-ui` and its manifest entries.

### github.com

- **2FA** on the personal account: <https://github.com/settings/security>. A hardware key or a
  passkey is preferred.
- **Rulesets** (created through the API on 2026-09-26, listed at
  <https://github.com/ArthurSaenz/infra-kit/settings/rules>):
  - `main: no force push, no deletion` on the default branch;
  - `Tags only by admins`: restrict creations, bypass for repository admins.
- **Immutable releases**: <https://github.com/ArthurSaenz/infra-kit/settings>, section
  _Releases_. Not load-bearing while nothing creates GitHub Releases, but cheap to enable now.

## What the repo enforces

- `.github/workflows/publish.yaml`: build and publish as separate jobs, `id-token: write` on
  publish only, `persist-credentials: false`, no cache on the release path, every action pinned to
  a commit SHA.
- `.github/workflows/check-workflows.yaml`: zizmor lints every workflow on each push and PR.
- `.github/dependabot.yml`: keeps the pinned actions current, with a 7-day cooldown (zizmor's floor).
- Every package's `package.json` carries `repository` (`git+https://github.com/ArthurSaenz/infra-kit.git`
  plus `directory`): the registry refuses a provenance-signed tarball whose `repository.url` does not
  name the source repo (E422). A new package must copy the block before its first release.
- `pnpm-workspace.yaml`: `minimumReleaseAge: 4320` (3-day dependency cooldown, pnpm's default is
  1 day); dependency install scripts stay blocked by pnpm 12, `allowBuilds` lists the exceptions.
- `apps/infra-kit/{cli,vite}` depend on `@slip-stream-kit/config` as `workspace:^`, packed as
  `^<version>`, so one commit carries all five packages and no re-pin commit sits between two
  publishes.
