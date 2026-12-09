# Pi Memory Wiki

Build an evidence-backed Markdown Wiki from documents and keep it current with Pi session transcripts. Pi reads the published Wiki to recall project decisions and reusable global experience. Dreaming can run on a schedule while Pi is closed.

## Install

Pi 1.2.0 or a compatible version, Node.js 22.19+, Git, and ripgrep are required.

```sh
pi install git:github.com/yelenLiu/pi-memory-wiki@v0.3.0
```

Use the same command to upgrade an older GitHub installation. Pi updates the configured tag for the same repository. For local development, run `pi install .` from the checkout. Keep one installation source enabled so the extension registers each tool once.

Open a trusted project, choose a concrete provider model, then run `/dream setup`. Setup records the global and project Wiki locations in their respective `AGENTS.md` files. It asks separately whether the project may contribute sanitized findings to global memory and whether to install a macOS user launch agent. The default schedule is local time 01:00. A background provider must be available to Pi in a noninteractive login session, such as a configured Pi OAuth provider. Providers registered only by other extensions are available to interactive workflows. An existing v0.2 project adopts the new workflow when you run setup again.

The data directory defaults to `~/.local/share/pi-memory-wiki`. Set `PI_MEMORY_WIKI_HOME` to override it. The bare local repository lives at `<data-directory>/wiki`. Keep it outside a public source checkout.

## Use

| Pi command | Behavior |
| --- | --- |
| `/dream build <file-or-directory>` | Build or extend the project Wiki from a document corpus after confirming the provider. |
| `/dream run` | Process queued, completed branches now with the authorized provider. |
| `/dream organize [project\|global]` | Reorganize an entire Wiki even when there are no new materials. Defaults to the project. |
| `/dream history [project\|global]` | Select a published revision and view its scoped diff inside Pi. |
| `/dream rollback [project\|global]` | Restore the selected memory layer to a saved revision through a new commit. |
| `/dream rollback run` | Reverse the files changed by a specific completed run in both layers, if later versions still match those files. |
| `/dream runs` | Inspect inputs, read coverage, stage attempts, open gaps, failures, and the published revision. |
| `/dream schedule [hour]` | Install or update the macOS schedule for this Wiki. |
| `/dream status` / `/dream auto off` | Inspect settings or stop queueing and automatically processing this project. |

`/dream prepare`, `/dream review`, and `/dream apply` still provide the earlier manual draft workflow for explicitly selected Pi branches. Global memory can be read from projects with no setup. Project recall is limited to the current trusted project. Use the same explicit project ID in `<data-directory>/config.json` to share project memory between selected worktrees:

```json
{
  "projects": {
    "/path/to/project": "my-project",
    "/path/to/another-checkout": "my-project"
  }
}
```

## How it works

**Document build.** Lead plans the run. Extractors file facts and gaps from their assigned documents. The Resolver reopens original pages to investigate gaps. Analyzers reread their assigned pages, check the draft findings, and verify their part of any Resolver finding with multiple sources. Organizer consolidates the staged Wiki.

Text, Markdown, CSV, TSV, JSON, JSONL, logs, Word OOXML, Excel OOXML, PowerPoint OOXML, and email can be imported. Office OOXML and email use Python 3.8+ with the standard library. On macOS, legacy Word and RTF use `textutil`. PDF import uses `pdftotext` when it can read the document, with macOS PDFKit and Vision as the fallback for scanned pages. The run fails with the filename when source conversion cannot extract text.

**Dreaming.** An enabled project queues its persisted branch after Pi reports a completed turn. Changes outside the chosen branch, context omissions, media payloads, and recognized secrets are excluded. A nightly run analyzes the complete eligible text in pages, including long results. The queue retains unprocessed inputs through restarts and failed runs. After a successful commit, the run records its imported input fingerprints and drains the processed queue. Separate provider conversations carry only the pages allocated to their roles and use limited Wiki tools.

**Organizer.** An independent job reads every page of the staged scope. It can merge, rename, and split pages, repair incoming links, group the index, and mark open conflicts or proven corrections. Each original fact and citation is checked after the proposed edit. The Markdown frontmatter, grouped `_index.md`, and per-Wiki `SKILL.md` publish together. An existing v0.2 page is read in place and can be upgraded by first running the Organizer.

**Publication and retrieval.** Verified claims publish automatically. The run report holds unverified candidates and open gaps. The per-project and global trees share an atomic Git publication. Global pages carry sanitized descriptions and opaque evidence IDs, with the private source mapping in the contributing project's tree. `memory_search` searches both layers, and `memory_read` returns applicability, dates when supported, evidence, and opposing claims. Pi reads one published revision per conversational run.

## Upstream references

The implementation uses original TypeScript code and prompts. The behavior and local adaptations are tracked in [UPSTREAM.md](UPSTREAM.md).

## Verification

```sh
npm ci
npm run typecheck
npm test
PI_MEMORY_TEST_MODEL=provider/model node test/pi-acceptance.mjs --workflow-only
```

The optional live test uses a temporary project and Wiki, the configured Pi provider, and synthetic inputs. It aims to verify document build, standalone organization, unattended Dreaming, and global readback. It uses the same RPC entry as the launch agent, with no persistent changes to the user's Pi settings. Normal provider usage can apply.

[MIT License](LICENSE)
