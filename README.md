# do-linux-agent

A coding agent and its own Linux machine, both inside one Cloudflare Durable Object.

- **Agent:** [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) running Claude (`claude-opus-5-5`). It checkpoints every step in the Durable Object's SQLite and resumes after a restart.
- **Machine:** [unkernel](https://github.com/pithings/unkernel), the Linux kernel compiled to WebAssembly, running unmodified aarch64 binaries (BusyBox, `jq`, `qjs`, `sqlite3`).
- **Bridge:** the agent's `bash`, `write_file` and `read_file` tools run on the JavaScript host and act on the guest. The model API key never enters the VM.

This is an experiment, not a product. Its only access control is one shared token.

To run the same thing on your own Kubernetes cluster instead of Cloudflare, see [kagent-linux-agent](https://github.com/ChakshuGautam/kagent-linux-agent).

## What it looks like

The agent writes a QuickJS script into its machine, runs it and stores the result in SQLite:

![The web UI after one task](docs/web-ui.png)

## Run it locally

Needs Node.js 22.19+ and pnpm 11.

```sh
pnpm install          # also stages vendor/ (unkernel + tools); run `pnpm prepare:vendor` if it did not
cp .dev.vars.example .dev.vars   # then add ANTHROPIC_API_KEY
pnpm dev
```

Open the printed URL, create a session and give the agent a task, for example:

> Write a QuickJS script that counts words in a file, test it, and store the counts in SQLite.

## What persists

| | Clean pause | Unclean crash |
| --- | --- | --- |
| Conversation and agent state | yes | yes |
| Files in `/workspace` | yes | yes |
| Guest RAM, `/tmp`, running processes | yes | no |

- **Files:** every change under `/workspace` is mirrored into the Durable Object's SQLite (`vm_files`) and loaded back on start.
- **Whole machine:** `pause()` takes an unkernel snapshot (guest memory and parked tasks), stores it in SQLite (`vm_snapshot`) and stops the guest. The next command restores it; a background process started before the pause keeps running after it. A snapshot of an idle guest is about 15 MB.

Pause is explicit. Cloudflare gives no warning before evicting a Durable Object, so a real deployment would snapshot after each agent turn or on an idle alarm.

## Deploy

```sh
pnpm exec wrangler login
pnpm build && pnpm exec wrangler deploy
pnpm exec wrangler secret put ANTHROPIC_API_KEY
pnpm exec wrangler secret put ACCESS_TOKEN     # any long random string
```

Pushes to `main` also deploy through `.github/workflows/deploy.yml`, which needs a `CLOUDFLARE_API_TOKEN` secret and a `CLOUDFLARE_ACCOUNT_ID` variable on the repository. That is the route to use when the 19 MB bundle will not upload from your own connection.

With `ACCESS_TOKEN` set, every `/api` route needs it, as `Authorization: Bearer <token>` or as the cookie set by opening `/api/login?key=<token>` once in the browser. Without it, the API only answers on localhost.

It runs on the Workers Free plan. Measured on the edge: about 4 s for a cold boot plus first command, under 1 s for later commands, a 15 MB snapshot stored in under 1 s on pause, and a restore in about 1 s. A restored 48 MiB machine stayed up, on the same Durable Object instance, for the 30 seconds it was watched.

## Debug routes

For poking at a session's VM without the model:

```sh
curl -X POST localhost:5173/api/vm/<session>/exec -H 'content-type: application/json' -d '{"cmd":"uname -a"}'
curl -X POST localhost:5173/api/vm/<session>/pause
```

These run arbitrary commands, so they sit behind the same `ACCESS_TOKEN` gate as the rest of the API when deployed.

## Memory

`MEMORY_MIB` sets the guest's RAM. The default is 48 and the kernel needs at least 46.

Production Durable Objects cap the whole isolate at 128 MB, and a restore needs the guest's memory twice at its peak: unkernel's `decodeSnapshot()` fills a full-size buffer, and the kernel then copies it into a new `WebAssembly.Memory` of the same size. Everything else in the isolate (kernel code, the agent harness, the JavaScript heap) has to fit in what is left.

| Guest size on the edge | Boots | Restored machine still up 6 s later |
| --- | --- | --- |
| 32 MiB | no (kernel needs 46) | n/a |
| 48 MiB | yes | 6 of 6 trials |
| 56 MiB | yes | 0 of 6 |
| 64 MiB | yes | 0 of 8 |

When it fails, the restore itself works and the first command answers; Cloudflare then replaces the Durable Object instance within seconds, with no exception or log line. The cause is inferred from the outcome depending only on guest size. Releasing both buffers right after the restore (the code does this) is not enough, which suggests the momentary peak is what counts. Getting 64 MiB to resume would need a restore that writes snapshot pages straight into the new memory, which is a change in unkernel.

Locally any size up to 2048 works, because local `workerd` does not enforce the limit.

A pause also ends the Durable Object instance on purpose (after flushing storage), so the stopped guest's memory is gone before anything is restored.

## Design decisions

**The agent runs on the host, not in the guest.** The harness and the model API key live in the Durable Object's JavaScript; the guest only ever sees the commands and files the tools send it. Nothing the agent runs inside Linux can read the key, and the conversation survives even when the guest does not.

**Two layers of persistence.** Files under `/workspace` are mirrored to SQLite on every change, so they survive an unclean crash. The whole-machine snapshot is only taken on a clean pause, because it costs about 15 MB of writes each time.

**Pause is explicit.** Cloudflare evicts a Durable Object without warning, so there is no moment to snapshot automatically. A route does it on request.

**A pause ends the Durable Object instance.** After storage is flushed the instance is aborted, so the stopped guest's memory is released before a restore needs room for two copies of it.

**48 MiB by default.** It is the largest guest that resumed reliably under the 128 MB cap; see Memory.

**Deploys go through GitHub Actions.** The bundle is 19 MB, and uploads of that size failed from a home connection.

## Known limits

- Pause and resume on the edge need a guest of 48 MiB; see Memory.
- The agent itself (model calls) has only been exercised locally; on the edge only the VM, persistence and pause/resume were tested.
- The guest CPU is an interpreter. In an earlier edge test of the same kernel, CPU-bound commands ran several times slower than locally and anything past about 30 seconds was killed.
- No network, `git`, Node or Python in the guest.
- Resuming an agent task that was interrupted mid tool call has not been tested.

## Layout

- `src/vm.ts`: the Linux guest, file persistence, pause and resume.
- `src/vm-tools.ts`: the agent's tools.
- `src/chat.ts`: model, system prompt and tool registration.
- `src/session.ts`: the Durable Object hosting the harness and the VM.
- `scripts/prepare.mjs`: stages `vendor/` from the `unkernel` package and downloads the static tools, checked by SHA-256.

## Credits

- Built on Earendil's [pi-durable-cloudflare](https://github.com/earendil-works/pi-durable-cloudflare) example (MIT); the web client and session plumbing are theirs.
- VM wiring and the vendor script are adapted from [spore](https://github.com/acoyfellow/spore) (MIT).
- [unkernel](https://github.com/pithings/unkernel) by Pooya Parsa (MIT and GPL-2.0-only); it is installed from npm and not committed here.
- The idea of a host-side agent exposed to a Linux guest in a Durable Object follows [computerplease.dev](https://computerplease.dev).
