# Pi Memory Wiki

A local project memory plugin for Pi. Turn selected troubleshooting sessions into an evidence-backed Markdown wiki, review the changes, and let new Pi sessions look up verified findings.

The workflow draws on Anthropic's [Knowledge Wiki quickstart](https://github.com/anthropics/claude-quickstarts/tree/main/managed-agents/knowledge-wiki) and [Dreaming cookbook](https://platform.claude.com/cookbook/managed-agents-cma-dreaming-with-a-dynamic-workflow). This implementation uses Pi's configured provider, explicit transcript selection, and local Git publication. The prompts and implementation are original.

## Install and configure

Verified with Pi 1.2.0 on macOS. Requires Node.js 22.19+, Git, and ripgrep (`rg`) on your PATH. The current reader accepts Pi v3 JSONL sessions.

Install the GitHub package with Pi.

```sh
pi install git:github.com/yelenLiu/pi-memory-wiki@v0.1.0
```

For a local checkout, run this from the source root.

```sh
pi install .
```

Restart Pi in the project you want to use, trust the project when Pi asks, and run `/dream setup`. Choose a local data directory and an automatic maintenance mode. Setup writes or updates one managed block at the project root in `AGENTS.md`, preserving the surrounding text. The block points to the local Wiki repository and project. New Pi sessions load the updated instructions.

The default data directory is `~/.local/share/pi-memory-wiki`. Set `PI_MEMORY_WIKI_HOME` to override it for a run. A custom path saved through setup applies to all projects using the same Pi config directory. Keep your data directory outside a published source checkout. Review the absolute path that setup writes into `AGENTS.md` before committing that file.

Git worktree roots and standalone working directories define independent projects. To share memory across explicitly related roots or to retain the same ID after moving a checkout, create `config.json` in the data directory. The closest mapped ancestor takes precedence.

```json
{
  "projects": {
    "/path/to/project": "my-project",
    "/path/to/another-checkout": "my-project"
  }
}
```

## Review and publish

1. After troubleshooting, run `/dream prepare`. Choose the current persisted branch or up to three sessions from the current project. For each historical session, select its exact leaf. You can also use `/dream prepare current` or `/dream prepare history` for a single source.
2. Read the preview. Save and exit the preview editor and confirm the request to the displayed provider. Pi may ask for a second confirmation before sending existing topic pages selected for comparison.
3. Review the generated diff in Pi or run `/dream review <draft-id>` again. Leaving a draft unapplied keeps the current published version. Apply an approved draft with `/dream apply <draft-id>`.
4. Start a new Pi session and ask a project-specific question. The `memory` Skill and `memory_search` / `memory_read` tools guide recall. Tools read a fixed published commit per Pi session. `/dream status` shows the project's published commit and the session's pinned commit.

The local Git repository lives at `<data-directory>/wiki`. The `published` branch contains `projects/<project-id>/_index.md`, topic Markdown, and the import ledger. It is a bare repository. For local browsing, use Git, for example `git --git-dir "$WIKI_HOME/wiki" show published:projects/<project-id>/_index.md`. The path in the ledger points to the original Pi transcript. The read tool can still show a Wiki claim if that transcript was removed and marks unreachable evidence IDs. Pending diffs live in `<data-directory>/drafts/<draft-id>/review.diff`.

## Automatic Dreaming

Setup starts with auto maintenance off. Choose **自动生成草稿** for automatic drafts or **自动生成并发布** for automatic publication. Run `/dream auto off` to disable it for the current project.

When enabled, completed branches from trusted interactive Pi sessions are queued locally. While Pi is active, the first eligible completed turn of each UTC day triggers an attempt on up to three queued sessions. Pending branches survive a restart. Automatic mode runs only when the current Pi provider matches the provider approved during setup. It uses the current model on that provider and requires a concrete model. A concurrent publication can make an automatic draft stale. That draft is retained for inspection, and subsequent maintenance can regenerate it against the current commit.

Automatic maintenance sends selected transcript excerpts and relevant Wiki text to the approved provider. The manual mode previews this material before transmission. All maintenance calls use a separate Pi model conversation with no tools, no project instructions, and no inherited coding chat. The collector excludes media, system messages, unrelated branches, removed context, original content superseded by a context edit, and large tool results. It masks common credential patterns. Read manual previews before sending confidential material. Enable automatic maintenance only for projects whose excerpts can be sent to your provider.

## Development and verification

```sh
npm ci
npm run typecheck
npm test
PI_MEMORY_TEST_MODEL=provider/model node test/pi-acceptance.mjs
```

The optional live acceptance run uses the selected configured Pi provider and synthetic fixtures. It creates an isolated data directory, imports two related sessions, and compares fresh chats with and without the Wiki. It can incur the selected provider's normal usage costs.

[MIT License](LICENSE)
