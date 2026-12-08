# Pi Memory Wiki

A local memory plugin for Pi. Dreaming turns verified troubleshooting outcomes into Markdown. Project findings stay scoped to the project, and transferable experience can be shared across projects. Pi searches both layers when a question needs prior knowledge.

The design draws on Anthropic's [Knowledge Wiki quickstart](https://github.com/anthropics/claude-quickstarts/tree/main/managed-agents/knowledge-wiki), [Dreaming cookbook](https://platform.claude.com/cookbook/managed-agents-cma-dreaming-with-a-dynamic-workflow), and [agent memory research](https://www.anthropic.com/research/components-of-agent-memory). It follows their pattern of distilling source material, retaining provenance and superseded findings, and consulting a compact Wiki when needed. The Pi plugin implements its own session capture, project isolation, global contribution policy, scheduling, and Git publication. Its prompts and code are original.

## Install and configure

Requires Pi 1.2.0, Node.js 22.19+, Git, and ripgrep on your PATH. The session reader accepts Pi v3 JSONL.

```sh
pi install git:github.com/yelenLiu/pi-memory-wiki@v0.2.0
```

For a local checkout, run `pi install .` from the source root.

Open Pi in a project, trust it, select a provider model, and run `/dream setup`. Setup records the global Wiki path in the Pi user-level `AGENTS.md` and the project path in the project's `AGENTS.md`. It enables automatic project Dreaming for the selected provider. You can separately allow the project to contribute verified, sanitized experience to the global Wiki. Global search works in projects where you have never run setup. Run `/dream auto off` to pause a project's automatic maintenance.

An existing v0.1 project keeps its chosen maintenance mode. Run `/dream setup` in that project to enable verified automatic publication and choose its global contribution policy.

The data directory defaults to `~/.local/share/pi-memory-wiki`. Set `PI_MEMORY_WIKI_HOME` to override it. A path saved through setup is shared by projects using the same Pi config directory. Keep the data directory outside a published source checkout. Git worktree roots and standalone working directories define independent project IDs. To share project memory between explicitly related roots, set the same ID in `config.json` in the data directory. The closest mapped ancestor takes precedence.

```json
{
  "projects": {
    "/path/to/project": "my-project",
    "/path/to/another-checkout": "my-project"
  }
}
```

## How it works

| Layer | Contents | Retrieval |
| --- | --- | --- |
| Project | Findings, decisions, and limits specific to the current project, with Pi entry citations | The current trusted project |
| Global | Transferable mechanisms or methods with verified applicability and opaque Wiki citations | Any project with the extension loaded |

### Automatic Dreaming

After a completed turn, Pi records the persisted branch in a local queue. A pending branch can resume in the next interactive Pi session. A project runs at most once in a rolling 24-hour period, when an interactive Pi session is idle and the queued branch has new verification signals. Each attempt processes up to three sessions. Dreaming uses the configured provider for an isolated conversation with no tools. It receives selected transcript excerpts and the related Wiki pages.

Verified project claims publish to the local Git Wiki automatically. Corrections can supersede old claims with new evidence while preserving their history. New unverified suggestions stay local for inspection. Projects with global contribution enabled can also publish transferable findings supported by an independent reproduction or a verified public contract. The shared page carries a sanitized summary and an opaque citation. The mapping to the original evidence stays in the contributing project's Git tree. The program checks for common private identifiers and relies on the model to assess transferability.

For an explicit historical import, `/dream prepare` lets you choose sessions, preview their excerpts, and stage a draft. You can inspect drafts with `/dream review <draft-id>` and publish an explicitly staged import with `/dream apply <draft-id>`.

### Retrieval

The bundled Skill and tool descriptions guide Pi to look up memory when prior troubleshooting, decisions, or limits matter. `memory_search` defaults to both scopes and puts matching verified project topics first while reserving room for global matches. `memory_read` accepts the returned scope and slug, then shows the claims, applicability, status, and evidence. Each conversational run reads one published Git commit. The next question can see newly published memory in the same Pi session.

The bare Git repository at `<data-directory>/wiki` holds `global/_index.md`, `global/topics/`, and `projects/<project-id>/` on its `published` branch. Pending diffs are under `<data-directory>/drafts/`. Run `/dream status` to see the published revision and current project settings.

## Development and verification

```sh
npm ci
npm run typecheck
npm test
PI_MEMORY_TEST_MODEL=provider/model node test/pi-acceptance.mjs
```

The optional live acceptance test uses the selected configured Pi provider, a temporary wiki, and synthetic data. It checks project recall, project isolation, automatic publication, and global recall across projects. Normal provider usage charges can apply.

[MIT License](LICENSE)
