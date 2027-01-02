# Mac mini release migration — staged implementation

## Status / scope

The first stage supplies an operator-only SSH signing/build primitive. It does
**not** switch production publishing yet: `release.yml` still builds all three
platforms on GitHub-hosted machines and `manifest` still requires the entire
matrix. Do not remove hosted macOS until the artifact handoff below is implemented
and verified. No version bump or re-publication is needed to validate this work.

Chosen transport: Hermes -> `ssh macmini` over the existing private LAN. A hosted
GitHub runner cannot reach this private address. Do not expose SSH publicly, add a
public tunnel, or register a repository-level persistent Actions runner as a
shortcut. Public PRs must continue running exclusively on hosted runners.

A public repository runner label, a workflow `if`, or an environment approval
alone is not sufficient isolation: another workflow in that repository could
select the same persistent runner. This implementation registers **no runner**,
changes no macOS service, and gives PR workflows no SSH or signing credentials.

## Operator commands (Hermes)

From a clean, committed, reviewed checkout with its Node dependencies installed:

```sh
node scripts/macos-release-ssh.mjs                         # host + signing/notary authentication checks only
node scripts/macos-release-ssh.mjs --build --verification-only  # real signed/notarized build; never upload or publish
node scripts/macos-release-ssh.mjs --build                 # future-release build, exact pushed main + new version required
```

Preflight / verification-only can inspect a reviewed topic commit. Never run
these commands on untrusted PR source: dependency lifecycle scripts and builds
execute on the signing Mac as the SSH user. Normal release builds require clean
`main`, exact remote main SHA, and a version not already published; they also run
existing `release:verify` before preparing the package. Verification-only omits
that *new version* check so an already-published source can be rebuilt without
creating a fake patch release. It is never a publishing command.

The transport uses `git archive HEAD`, not a pull/reset in either Mac checkout.
Both existing Mac repos (`~/gitroot/cheneyveron/pi-agent-desktop` and
`~/gitroot/worktrees-pi/pi-agent-desktop`) and their worktrees remain untouched.
A mode-0700 `mktemp` directory under `/tmp/pi-macos-release.*` holds a disposable
source tree. One common-git-dir lock serializes invocations across local worktrees;
its two-hour stale period exceeds the bounded remote build (do not manually
remove a lock without checking active processes). A host-wide `/tmp/pi-agent-desktop-signing.lock` also serializes all clones
while the temporary keychain is in the user search list. A stale host lock is
never stolen: inspect active processes and the search list before recovery.

Credentials come from the existing Hermes canonical records, never from the
Mac's currently invalid `gh` login:

- `github_cheneyveron.yaml`: `pi_agent_telepi_pat` (or existing `GH_TOKEN` / `GITHUB_TOKEN`);
- `pi-agent-desktop.yaml`: existing updater signing keys and Developer ID notary key id;
- `pi-agent-desktop/apple/AuthKey_<id>.p8`: existing notary private key;
- `nest-apple.yaml`: the same team's App Store Connect issuer id.

Only encrypted SSH stdin carries credential values. The updater key and token
remain in process environment/memory; notarytool requires the p8 as a temporary
0600 file, outside the source/payload tree. No token is persisted in `gh`, shell
history, command arguments or git config. The canonical `apple_developer_id.p12_file` and `p12_password_file` supply
the existing Solidtensor Inc. (4635NH2359) Developer ID certificate. Each run
imports it into a new disposable project keychain, grants only codesign / Apple
signing partition access to that imported copy, and restores the exact original
user keychain search list before deleting the temporary keychain. Passwords
reach `security -i` only through stdin; its output is captured and never logged.
No login/nest keychain unlock, default-keychain change, existing-key ACL change
or ad-hoc fallback is used. The Mac must have arm64 Node, Rust, Xcode SDK >=26, and at least 40 GiB available before building. No local app is
installed or stopped.

Build verification includes payload canary, packaged runtime checks, Rust shell
tests, Tauri signing/notarization of the app, app signature/team requirement,
app ticket and Gatekeeper, then a separate Accepted DMG notarization, stapling,
and Gatekeeper assessment. The signed updater archive is kept unchanged after
app notarization; only the DMG is stapled afterwards, as in existing CI.

Local results are under ignored `.macos-builds/<sha>-<mode>/` (override with
`MACOS_BUILD_OUTPUT`). `progress.json` is read-only monitoring; success writes
`macos-build-evidence.json` with source SHA, identity, SDK, submission id,
component versions and SHA-256 digests. Retrieved files are checked against
those digests. Preflight produces evidence but no installer. Outputs are local
only and **must not** be manually uploaded to a published version.

Every remote operation is bounded; a build process group is terminated after
80 minutes and the SSH client has an 85-minute limit. Normal completion/failure
removes this invocation's Mac temporary directory including key/source/cache.
If the SSH connection or Hermes process is lost, inspect the exact remote temp
path/process before cleaning; never launch duplicate notarizations blindly.
Unlike `desktop:release`, this primitive does not resume a build or publish:
a rerun is a new, disposable verification build.

## Production cutover still required

1. Add a durable operator checkpoint and host-lock recovery keyed by release
   SHA / workflow run, with read-only status and explicit recovery. Persist the
   fetched Mac evidence before any remote cleanup.
2. Add a trusted Hermes handoff to the **same draft/run/source SHA**: verify the
   existing published-version guard, component versions, signing key, downloaded
   artifact hashes and signatures. Never accept arbitrary artifact URLs or
   untrusted PR/workflow artifacts as notarized output.
3. Keep Windows/Linux in the existing hosted matrix. Add a hosted Mac-artifact
   verification job (not an SSH job). Have it consume the exact trusted Mac
   completion evidence and updater entry, and gate `manifest` on **both** hosted
   builds and this job; absence/failure must keep the release draft. Retain the
   existing updater URL rewrite, source check, all-platform assets and final
   release verification. Resolve retries/idempotent latest.json merging before
   removing the macOS matrix entry.
4. Integrate that handoff into `desktop:release` so default invocation builds on
   the Mac and waits/verifies all three platforms, with no background Hermes
   service or untrusted PR access. Review Actions token permissions and require
   `workflow_dispatch` on exact pushed `main` before any trusted handoff.
5. Exercise the handoff on a nonpublishing test run/draft at a genuinely new
   release version; test missing/failed Mac evidence, SHA mismatch, retries,
   cancellation and concurrent invocations. Only then switch production macOS.

Do not dispatch `release.yml` for v0.9.13: it is already published at
`d13a74d036b2530f341d47b0e8118b856377d08e`. Existing releases and local deployment
are outside this migration's mutations.

## Validation on 2027-01-02 (Hermes -> Mac mini)

- Both existing Mac checkouts were clean and left at their existing commits.
- arm64 Node 26.14.0, SDK 27.2, Rust stable, approximately 64 GiB available.
- `notarytool history` authenticated successfully with the canonical API key.
- Merely listing the expected Developer ID identity passed, but the stronger
  disposable `/usr/bin/true` copy signing probe failed over noninteractive SSH:
  `codesign: errSecInternalComponent`. This is a **real blocking preflight**;
  no npm install, full build or notarization submission was attempted on Mac.
- Follow-up authorization permits operator-managed signing access. A disposable
  isolated import of the canonical existing p12 now signs and strictly verifies
  the probe over SSH without unlocking or modifying login/nest private keys.
  This supersedes the earlier request for a manual login-keychain unlock.
- The weaker initial preflight succeeded before the signing probe was added;
  that evidence is **not** proof that a release can be signed.
- Hermes: after isolated-worktree `npm ci`, `npm test` passed (5,004 passed,
  13 skipped); `npm run test:release-tools` passed (190 passed, 3 skipped);
  `npm run lint`, `tsc --noEmit`, and `git diff --check` passed. The first
  release-tools attempt lacked worktree-local node_modules, was corrected by
  `npm ci`, and was rerun successfully without changing/removing tests.

Mac temporary directories from all attempts were removed. Only ignored Hermes
progress/evidence and this reviewed source worktree remain. Production publishing
is not migrated by this stage; the remaining cutover work above is still required.

## Isolated signing repair verification (2027-01-02)

- Implementation commit `dc519c6db1deb767f0e40e09e5622237386f05e8` passed
  the real `node scripts/macos-release-ssh.mjs` preflight: SDK 27.2,
  canonical notary authentication, timestamped hardened-runtime codesign probe
  and strict signature verification. Evidence records `isolated-keychain`.
- `--build --verification-only` then passed npm installation, Next production
  build, payload canary and credential scan, and Developer ID signing of six
  native modules plus the Node helper. No `errSecInternalComponent` recurred.
- The build stopped correctly at `desktop:verify`: the copied Homebrew Node
  executable depends on `@rpath/libnode.147.dylib`, which is not in the packaged
  helper. This is a separate runtime portability blocker, not a keychain failure.
  Rust/Tauri compilation, app/DMG notarization and installer verification were
  **not reached**. No installer or notarization submission was produced.
- Host user search list was verified restored exactly to nest-signing then
  login. Invocation temp directories, imported keychain and host lock were
  removed. No existing keychain ACL/default, Mac checkout, or installed app
  was changed. Dependencies/build output existed only in the removed temp tree.
- Focused tests: 13 passed. Release tooling: 193 passed, 3 platform skips.
  Lint, TypeScript no-emit and whitespace checks passed. Full application suite
  was not rerun for this follow-up signing-only patch.

Production remains on hosted macOS. Resolve portable Node staging and complete
all cutover requirements before claiming that Mac mini releases are ready.
