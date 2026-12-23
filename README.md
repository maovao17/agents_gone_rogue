# NightCourt (with the original generated scaffold retained below)

NightCourt is an Omega-orchestrated local-model software testing tribunal. It currently supports only the bundled `fixtures/nightcourt-sample` policy fixture and its approved age-18 mutation. It does not inspect or modify arbitrary repositories. The older generated scaffold instructions below describe a separate project entrypoint, not NightCourt.

## NightCourt quick start and six-hour operations

**Prerequisites:** Node.js 22.18 or later, npm, and a separately installed local Ollama service. Install Ollama from the official [macOS](https://ollama.com/download/mac), [Linux](https://ollama.com/download/linux), or [Windows](https://ollama.com/download/windows) download page. Local inference speed and resource use depend on the machine; see [Ollama GPU guidance](https://docs.ollama.com/gpu.md). The required model is `gpt-oss:latest`; the tribunal does not use a hosted or paid model.

Install dependencies and check the local Ollama model:

```bash
npm ci
ollama list
ollama show gpt-oss:latest
curl --fail http://127.0.0.1:11434/api/tags
```

If necessary, start Ollama separately with `ollama serve` and install the required model with `ollama pull gpt-oss:latest`. NightCourt defaults to `OMEGA_MODEL=gpt-oss:latest` and `OMEGA_MODEL_BASE_URL=http://127.0.0.1:11434/v1`; it rejects Echo and non-loopback endpoints. These values are read from the process environment; NightCourt does not automatically load `.env`. The local Ollama setup needs no API key. Live startup checks the repository root, required fixture files, Ollama API, and model availability before a run. To override the defaults for a local loopback Ollama instance, export `OMEGA_MODEL` and/or `OMEGA_MODEL_BASE_URL` in the same shell before invoking NightCourt.

Run one live tribunal:

```bash
node --import tsx src/nightcourt/cli.ts --help
node --import tsx src/nightcourt/cli.ts run
```

The command prints the run ID, live-model call count, report path, and shared Omega journal path. Inspect a run with `cat .omega/nightcourt/runs/<run-id>/report.json` and the shared `.omega/nightcourt/journal.jsonl` (filter records by the run's `epochId`). Open `.omega/nightcourt/runs/<run-id>/report.html` for the standalone handover. A one-shot run has no separate graceful-stop command: Ctrl+C terminates that process and may leave an uncertain active journal step. After confirming the old process is stopped, resume the same run ID with `node --import tsx src/nightcourt/cli.ts resume <run-id> --retry-uncertain-steps`; the flag explicitly authorizes takeover and may repeat the unfinished call. Completed steps replay from Omega rather than being rerun.

The fixture-only deterministic command is for tests/diagnosis, not a live AI demonstration:

```bash
node --import tsx src/nightcourt/cli.ts run --deterministic
```

Start the six-hour supervisor only when deliberately ready:

```bash
node --import tsx src/nightcourt/cli.ts six-hour start
```

The supervisor stays in the foreground and requires the local Ollama service and host to remain available. On macOS, keep the machine powered, awake, and the lid open; `caffeinate -i node --import tsx src/nightcourt/cli.ts six-hour start` prevents idle sleep while the process runs. Copy its immediately printed run ID. Inspect status/logs, gracefully stop after the active tribunal, and resume the same ID:

```bash
node --import tsx src/nightcourt/cli.ts six-hour status <run-id>
node --import tsx src/nightcourt/cli.ts six-hour logs <run-id>
node --import tsx src/nightcourt/cli.ts six-hour stop <run-id>
node --import tsx src/nightcourt/cli.ts six-hour resume <run-id>
```

Ctrl+C also requests graceful stop. The checkpoint is `.omega/nightcourt/six-hour/<run-id>/state.json`; the event log is next to it. Complete, verified tribunals alone accrue measured work toward six hours; there is no idle loop or automatic retry loop. A failed attempt pauses for review; an interrupted cycle resumes under its existing ID and Omega journal, replaying completed activities. A call interrupted before its successful journal result may be retried.

Reproduce the deterministic, real-child-process pull-the-plug proof:

```bash
node --import tsx --test tests/pull-the-plug.test.js
```

It writes `pull-the-plug-proof.json` and `.md`, the journal, child call log, and a tribunal report under `.omega/nightcourt/recovery-proofs/<proof-id>/`. This is deterministic fixture recovery, not a live Ollama interruption test or six-hour supervisor proof.

Open a per-cycle report with `open .omega/nightcourt/runs/<run-id>/report.html`; the six-hour dashboard is `open .omega/nightcourt/six-hour/<run-id>/morning-report.html`. Each report is also written in Markdown and JSON. The six-hour report is not evidence of completion until its persisted measured-work value reaches six hours.

NightCourt was developed with Tirion and runs its agents through Omega Core. It does not call the Tirion CLI or SonarQube Cloud at runtime; a SonarQube Cloud project and passing main-branch quality gate are separate hackathon submission requirements and are not configured in this repository. The generated `omega.agent.json` and workflows below belong to the retained scaffold, not the NightCourt runtime. NightCourt calls Omega Core's `OmegaRuntime` with the local Ollama provider. The generated scaffold spec still names Echo; NightCourt does not use that spec for live runs and rejects Echo as a configured model.

## Generated scaffold artifacts (not the NightCourt runtime)

- `omega.agent.json`: portable agent spec for `my-night-shift`.
- `omega.capabilities.json`: declares the tools and skills the spec references, so `omega run` can execute this project. The tools are stubs; they return a receipt marked `stubbed` and never do real work.
- `omega.workflow.json`: executable workflow graph.
- `omega.blueprint.json`: visual Builder graph.
- `omega.eval.json`: first deterministic eval suite.
- `omega.simulation.json`: first operator rehearsal.
- `.omega/first-run.json`: generated first-run proof posture for the model credential and the sandbox.
- `.omega/first-run-evidence.json`: local evidence packet for credential availability and trace/eval/simulation/release receipt refs.
- `.omega/framework/my-night-shift/omega.framework.json`: portable framework bundle with release command plan.
- `quickstart.ts`: runnable local app entrypoint.
- `tools.ts`: generated tool stubs with evidence and approval annotations.
- `skills.ts`: generated skill manifests for every skill the spec declares.
- `scripts/check-scaffold.ts`: release guard that fails while generated tool stubs remain.

NightCourt intentionally does not use Omega Memory for authoritative execution evidence. Its durable Omega journal and checkpoint files are the source of truth; the generated scaffold's memory policy is separate.

## Runtime architecture and role handoffs

A live tribunal is an ordered Omega durable-task epoch over an isolated copy of `fixtures/nightcourt-sample`. `src/nightcourt/agents.ts` builds an Omega Core `OmegaRuntime` with the loopback Ollama provider. The controller in `runner.ts` stores each completed activity and passes its persisted result to the next activity; role calls are sequential, not concurrent.

- **Planner:** receives the fixture-only mission and safety boundary; it cannot execute commands.
- **Investigator:** compares the baseline and mutant test receipts and identifies the uncovered age-18 boundary.
- **Repairer:** returns one constrained JSON regression case; deterministic code validates it and writes the fixed test template.
- **Verifier:** receives all test receipts and source hashes. Its note is advisory; deterministic exit-code and hash checks decide the verdict.
- **Chronicler:** deterministically summarizes persisted evidence and is not a model call. A live tribunal therefore makes four local model calls, not five.

The ordered role handoffs are coordinated by NightCourt's `runOmegaDurableTaskEpoch`, and outputs are stored in Omega's file journal. The generated scaffold workflow and its stub tools below are separate and are not the NightCourt execution path.

## Release

Needed only before you deploy, not to try the agent. Check what is still missing:

```bash
omega first-run status --json
omega framework check .omega/framework/my-night-shift/omega.framework.json --json
omega framework commands .omega/framework/my-night-shift/omega.framework.json --script
```

After a workflow run, an eval and a simulation, record their ids. Replace `trace_id`, `eval_id`, `simulation_id` and `release_id` with yours; never pass a credential as an id:

```bash
omega first-run evidence --workflow-run trace_id --eval-result eval_id --simulation-result simulation_id --release release_id --json
```

`omega first-run status` lists each deploy check and what is still missing.

## First Run Posture

Score: 91%

- Model Credential: ready. Set the model secret before switching from the echo model to a hosted one.
- Sandbox Posture: ready. Review network, command allowlist, and secret refs before enabling external tools. A local sandbox's shell commands can read files outside the workspace: only macOS shell confinement denies the home directory's credential stores (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gcloud, ~/.kube, ~/.docker/config.json, ~/.netrc, ~/.git-credentials, ~/.config/gh, ~/.npmrc, ~/.pypirc, ~/.cargo/credentials, ~/.cargo/credentials.toml, ~/.azure, ~/.terraform.d, ~/.config/op, ~/Library/Keychains, ~/.omega, ~/.config/omega, ~/.codex/auth.json, ~/.claude/.credentials.json, ~/.config/anthropic, ~/.config/openai, ~/.vault-token, ~/.pgpass, ~/.config/configstore).
- Trace Path: ready. Run the workflow with streaming enabled and keep the emitted run id for review.
- Proof Gates: ready. Run eval, simulation, and workflow checks before release promotion.
- Release Packet: needs_review. Create a development release only after first-run evidence is captured and .omega/framework/my-night-shift/omega.framework.json passes.

## Lifecycle Workplan

- Create: ready. Spec and workflow validate without blocking first-run issues
- Connect: ready. Credentials, sandbox, and capability authority are reviewable
- Prove: ready. Proof receipts exist or carry reviewed disposition
- Operate: ready. Workflow/run trace receipt exists
- Learn: ready. Learning signals remain supervised or explicitly disabled
- Ship: needs_review. Development release record exists and production promotion remains gated
