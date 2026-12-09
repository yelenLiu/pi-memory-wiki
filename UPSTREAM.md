# Upstream behavior and Pi adaptations

## Reference revisions

- Anthropic Knowledge Wiki Quickstart at `4a4224bdf0e9cfb3332167b69c90457403813625`. The README describes document extraction, gap resolution, evidence rechecking, consolidation, and read-only answers. The prompt directory supplies role behavior. [Pinned Quickstart](https://github.com/anthropics/claude-quickstarts/tree/4a4224bdf0e9cfb3332167b69c90457403813625/managed-agents/knowledge-wiki)
- Anthropic Dreaming notebook at `8ad5de647d4f0f50c95d74aabc8aa20a3f70cdd3`. It defines transcript ingestion, one logical Analyzer per input, the Organizer barrier, unattended updates, reports, and retry behavior. [Pinned Dreaming notebook](https://github.com/anthropics/claude-cookbooks/blob/8ad5de647d4f0f50c95d74aabc8aa20a3f70cdd3/managed_agents/CMA_dreaming_with_a_dynamic_workflow.ipynb)

The role prompts and implementation in this project were written for the Pi adapter.

## Behavior and evidence

| Upstream behavior | Pi implementation | Verification |
| --- | --- | --- |
| Document corpus → Extractors → Resolver → Analyzers → Organizer | `/dream build`, validated Lead plan, scoped reads, verified draft | Offline phase-order and skipped-read tests, live document build |
| Session export → Analyzers → Organizer | Pi completed-branch queue, complete authorized text paged per input, durable import fingerprints | Branch-edit and long-input tests, live unattended workflow |
| Whole-store cleanup with no concurrent writers | Independent Organizer over the staged scope, transfers, splits, link rewrites, conflict pairs, replacement chains | Whole-Wiki fixture with old pages, conflicting findings, and rollback |
| Evidence-preserving organization and navigable Markdown | Fact and citation preservation checks, frontmatter, grouped index, per-Wiki Skill, read-only recall | Scoped retrieval, rollback, and evidence checks |
| A recurring dream and a readable run record | macOS LaunchAgent with a local-time calendar entry, private logs, local run record and queue | Plist validation, headless Pi RPC acceptance |
| Published version available to the next reader | Atomic local Git commit; read tools pin one version per turn | Concurrent-snapshot, scoped rollback, and no-partial-publication checks |

## Approved adaptations

- A validated Lead result selects the runnable tasks. Pi uses a local TypeScript executor and limited tools for page reads and structured submissions.
- A bare local Git repository and staged Wiki replace the hosted store. Each completed run publishes one version. Pi provides scoped and per-run restoration.
- Project and global Wikis organize independently. The global Wiki receives only opted-in transferable claims and opaque citations.
- The macOS user launch agent starts the same RPC workflow available from Pi. A completed-turn queue records eligible Pi branches across failed runs and sleep.
- The Pi adapter projects the selected branch, applies omissions and replacements, redacts recognized sensitive patterns, and records full coverage of normalized pages.

The document workflow is validated with local corpora. The vendor's hosted runtime, service API, and recorded comparative benchmark are separate from the Pi runtime checks.
