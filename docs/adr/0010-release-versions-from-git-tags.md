# 0010 — Release Versions From Git Tags

**Status:** Proposed
**Date:** 2026-11-28

## Context

Every release needed a commit that bumped the `version` in 23 `package.json` files by hand, and two packages had drifted onto their own version line. The release workflow ran on an `npm-v*` tag push, separately from GitHub releases.

## Decision

- **One version for every npm package**, set by the release. Nx release runs with `projectsRelationship: "fixed"` over `packages/*`.
- **The git tag is the version.** Publishing a GitHub release tagged `v<semver>` runs `release-npm.yml`. That workflow:
  - validates the tag;
  - stamps every manifest with `nx release version <version>`;
  - packs and publishes.
  Nx resolves current versions from `v{version}` tags (`currentVersionResolver: "git-tag"`).
- **Committed manifests stay at `0.0.0`.** Internal dependencies stay `workspace:*`; `pnpm pack` rewrites them to the stamped version.
- **Prereleases publish under the `next` dist-tag.** A release counts as a prerelease if GitHub's prerelease flag is set or the version has a semver prerelease suffix. Everything else publishes under `latest`.
- **`workflow_dispatch` takes an existing tag** and re-runs that release. Already-published versions are skipped.

## Consequences

- Releasing is one action (create a GitHub release), and no version commits are made.
- A source checkout reports `0.0.0`; only published tarballs carry real versions.
- `@anvil-di/anvil` and `@anvil-di/anvil-codegen-wasm` join the shared line at the next release.
- A tag below a package's published `latest` still publishes and moves `latest` backwards; the release has to be above the highest published version.
- Nx (`nx`, `@nx/js`) is a root dev dependency used only for versioning. Build and test stay on `pnpm -r`.
- Cargo crate versions are out of scope; the Rust crates aren't published.

## Alternatives considered

- **A script that writes the tag into each manifest.** That's what `nx release version` does; Nx also handles fixed groups, prerelease specifiers and tag resolution.
- **`nx release publish`.** The existing `pnpm pack` + `npm publish --provenance` path already orders platform packages before their launchers and skips versions that are already published.
- **Independent versions per package.** One GitHub release would then need per-package tags, and consumers would have to match launcher and platform versions themselves.
