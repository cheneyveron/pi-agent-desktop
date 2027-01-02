# Desktop 0.9.13

- Upgrade all pi SDK packages to 1.12.0, including bash timeout accounting and the semver security fix (GHSA-rfgr-cjwv-66j6).
- Reject same-site cross-origin browser API requests, preserving the fork’s remote access and intentional export navigation.
- Upgrade HTML parser dependencies to parse5 8.1.1 (GHSA-wp8c-jm64-5g84); preserve leading code-fence blank lines in chat and document previews.
- Keep the fork UI and existing CSS baseline; refresh the measured ownership inventory without weakening review thresholds.

Components: pi-agent-desktop 0.9.13; pi SDK 1.12.0; pi-web baseline 0.15.0 plus selective ports (see merge-history.md).

Validation: drift passed; 187 focused checks passed; TypeScript passed; full suite 4997 passed, 13 skipped, zero failed; lint zero errors (one existing unused-variable warning); desktop staging and packaged sandbox/MCP/terminal/document/read-only payload checks passed. Staged browser e2e and remote release checks are recorded by the release run.
