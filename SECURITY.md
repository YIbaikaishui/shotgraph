# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | ✅ |

## Reporting a vulnerability

Please report security issues **privately** — do not open a public GitHub issue, discussion or pull request.

Use GitHub's private vulnerability reporting on this repository: **Security → Report a vulnerability** (GitHub Security Advisories). If that is unavailable, contact the maintainers through the repository's listed maintainer channel and ask for a private disclosure route before sharing details.

Helpful reports include:

- affected version / commit,
- a minimal reproduction or proof of concept,
- impact assessment (what an attacker could read, change or trigger),
- any suggested fix or mitigation.

We aim to acknowledge reports within a few business days and to keep you updated until a fix is released. Credit is given in the release notes unless you prefer to stay anonymous. Please allow reasonable time for a fix before public disclosure.

## Scope and design notes

Shotgraph is a **library**. It performs no network calls, opens no sockets, spawns no processes and reads no environment variables. Everything external is supplied by the host through the four ports (`LlmPort`, `ModelSelectionPort`, `MediaPort`, `WorkflowStorePort`). Only `JsonFileExporter` (shipped in `shotgraph/testing`) touches the filesystem: it writes JSON into a caller-provided `outputDir` and reduces every file name to a safe basename inside that directory.

Areas worth scrutiny in this repository:

- **Prompt injection through model output / user content.** Model responses and user stories flow into prompts, node configs and titles. Treat them as untrusted data: Shotgraph parses model JSON defensively and never evaluates generated text.
- **Artifact URLs.** `verifyStoryboardWorkflow` checks output URLs structurally only (non-empty, no unresolved `{{…}}` placeholders, valid scheme). It never fetches them. Hosts that expose QA results to end users should pass a stricter `validateOutputUrl` allow-list.
- **Template placeholders in node graphs.** `config.image_url`, `config.image_urls`, `config.audio_url` and `config.sourceVideoUrl` may contain `{{nodeId.output_url}}` references resolved by your executor. Resolve them against the workflow's own node ids only; never interpolate arbitrary user input into them.
- **Workflow store ownership.** The built-in `InMemoryWorkflowStore` enforces `userId` ownership on `start` / `delete`. Real store adapters must do the same; the graphs pass the caller's `userId` through to every store call.
- **Prompt configuration.** `brandName` is sanitized to a single line before being injected into prompts and titles. Prompt templates themselves contain no secrets and no vendor credentials.
- **Dependencies.** Runtime dependencies are limited to `@langchain/core`, `@langchain/langgraph`, `@langchain/langgraph-checkpoint` and `zod`. Run `npm audit` in your own environment according to your policy.

## Handling secrets in host applications

- Keep API keys for your LLM / media providers in environment variables or a local secrets manager; never pass them into prompts, workflow payloads, `StoredWorkflow`, QA reports or logs.
- The offline demo (`npm run demo`) and all tests run with **zero** environment variables and zero network access — if you add an adapter example, keep credentials out of it.
- Redact provider error strings before storing them in `runtime[nodeId].error`; QA copies that field into issue messages.
