// @ts-nocheck -- the vendored unkernel bundle ships no types for these import paths.
import kernelMod from "../vendor/unkernel.wasm";
import jqBin from "../vendor/bin/jq.bin";
import qjsBin from "../vendor/bin/qjs.bin";
import sqlite3Bin from "../vendor/bin/sqlite3.bin";
import { createKernel, decodeSnapshot, encodeSnapshot, MemoryFs } from "../vendor/web.mjs";

const DEFAULT_PATH = "/opt/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export type ExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  ms: number;
  coldBoot: boolean;
};

/**
 * One Linux guest (unkernel: Linux compiled to wasm) living in the same isolate as the agent harness.
 * `/workspace` is an in-memory filesystem shared with the host, mirrored file by file into the Durable Object's SQLite.
 * `pause()` additionally saves the whole machine (guest RAM, running processes) so the next `exec` resumes it.
 */
export class LinuxVm {
  readonly workspace = new MemoryFs();
  #vm: any = null;
  #booting: Promise<void> | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  bootMs: number | null = null;
  /** How the current guest came up: a fresh boot, or a restore of a paused machine. */
  origin: "cold" | "restored" | null = null;
  #hydrating = false;
  /** Changes whenever the Durable Object (and so this object) is constructed again. */
  readonly instance = crypto.randomUUID().slice(0, 8);
  /** Why the previous guest ended, if it ended on its own. */
  lastExit: string | null = null;

  constructor(
    readonly memoryMiB: number,
    readonly sql: any,
  ) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS vm_files (path TEXT PRIMARY KEY, kind TEXT NOT NULL, mode INTEGER NOT NULL, data BLOB, target TEXT)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS vm_snapshot (seq INTEGER PRIMARY KEY, chunk BLOB NOT NULL)");
    this.#hydrate();
    this.workspace.onChange((change: any) => {
      if (this.#hydrating || !change?.path) return;
      try {
        if (change.type === "remove") this.#forget(change.path);
        else if (change.type === "rename") {
          this.#forget(change.path);
          if (change.to) this.#syncTree(change.to);
        } else this.#syncEntry(change.path);
      } catch (error) {
        console.error("workspace sync failed", String(error));
      }
    });
  }

  #hydrate(): void {
    this.#hydrating = true;
    try {
      const rows = [...this.sql.exec("SELECT path, kind, mode, data, target FROM vm_files ORDER BY LENGTH(path), path")];
      for (const row of rows) {
        const path = String(row.path);
        if (row.kind === "dir") this.workspace.mkdirp(path, { mode: Number(row.mode) });
        else if (row.kind === "symlink") this.workspace.writeLink(path, String(row.target ?? ""));
        else this.workspace.writeFile(path, new Uint8Array(row.data ?? new ArrayBuffer(0)), { mode: Number(row.mode) });
      }
    } finally {
      this.#hydrating = false;
    }
  }

  #forget(path: string): void {
    this.sql.exec("DELETE FROM vm_files WHERE path = ? OR path LIKE ?", path, `${path}/%`);
  }

  #syncEntry(path: string): void {
    const attr = this.workspace.stat(path);
    if (!attr) return this.#forget(path);
    const mode = Number(attr.mode ?? (attr.type === "dir" ? 0o755 : 0o644));
    const put = (kind: string, data: Uint8Array | null, target: string | null) =>
      this.sql.exec(
        "INSERT OR REPLACE INTO vm_files (path, kind, mode, data, target) VALUES (?, ?, ?, ?, ?)",
        path,
        kind,
        mode,
        data,
        target,
      );
    if (attr.type === "dir") put("dir", null, null);
    else if (attr.type === "symlink") put("symlink", null, this.workspace.readlink(path));
    else put("file", this.workspace.readFile(path), null);
  }

  #syncTree(path: string): void {
    this.#syncEntry(path);
    if (this.workspace.stat(path)?.type === "dir") {
      for (const name of this.workspace.list(path)) this.#syncTree(`${path}/${name}`);
    }
  }

  #loadSnapshot(): Uint8Array | null {
    // Copy chunk by chunk into one buffer, so the snapshot is never held twice: the isolate has 128 MB in all.
    const total = Number([...this.sql.exec("SELECT COALESCE(SUM(LENGTH(chunk)), 0) AS n FROM vm_snapshot")][0]?.n ?? 0);
    if (!total) return null;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const row of this.sql.exec("SELECT chunk FROM vm_snapshot ORDER BY seq")) {
      const part = new Uint8Array(row.chunk);
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }

  /**
   * Save the whole machine and stop it. The guest is only stopped once the snapshot is stored, so a failed save
   * leaves it running. The next `exec` restores it: processes, RAM and tmpfs contents continue where they were.
   */
  async pause(): Promise<{ paused: boolean; snapshotBytes: number; ms: number }> {
    const run = async () => {
      if (!this.#vm) return { paused: false, snapshotBytes: 0, ms: 0 };
      const t0 = Date.now();
      let snapshotBytes = 0;
      const vm = this.#vm;
      await vm.snapshot({
        commit: (snap: any) => {
          const bytes: Uint8Array = encodeSnapshot(snap);
          snapshotBytes = bytes.byteLength;
          this.sql.exec("DELETE FROM vm_snapshot");
          const CHUNK = 1024 * 1024;
          for (let seq = 0, at = 0; at < bytes.byteLength; seq++, at += CHUNK) {
            this.sql.exec("INSERT INTO vm_snapshot (seq, chunk) VALUES (?, ?)", seq, bytes.slice(at, at + CHUNK));
          }
        },
      });
      if (this.#vm === vm) this.#vm = null;
      return { paused: true, snapshotBytes, ms: Date.now() - t0 };
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => {});
    return next as Promise<{ paused: boolean; snapshotBytes: number; ms: number }>;
  }

  async #ensure(): Promise<boolean> {
    if (this.#vm) return false;
    if (!this.#booting) {
      const t0 = Date.now();
      this.#booting = (async () => {
        const tools = new MemoryFs();
        tools.writeFile("/jq", new Uint8Array(jqBin), { mode: 0o755 });
        tools.writeFile("/qjs", new Uint8Array(qjsBin), { mode: 0o755 });
        tools.writeFile("/sqlite3", new Uint8Array(sqlite3Bin), { mode: 0o755 });
        const options = {
          kernel: kernelMod,
          memoryMiB: this.memoryMiB,
          jit: false,
          vsock: true,
          mounts: { "/workspace": this.workspace, "/opt/bin": { fs: tools, readOnly: true } },
          log: () => {},
        };
        let vm: any = null;
        let saved = this.#loadSnapshot();
        if (saved) {
          // A snapshot is single-use: once the machine runs on, it is stale.
          this.sql.exec("DELETE FROM vm_snapshot");
          try {
            // A restore needs the guest's memory twice: decodeSnapshot() fills a full-size buffer, and the kernel then
            // copies it into a new WebAssembly.Memory of the same size. Release each buffer the moment it is no longer
            // needed rather than waiting for the garbage collector, because the isolate has 128 MB in all.
            const snapshot = decodeSnapshot(saved);
            release(saved);
            saved = null;
            vm = await createKernel({ ...options, restore: snapshot });
            release(snapshot.memory);
            this.origin = "restored";
          } catch (error) {
            console.error("VM restore failed; booting fresh", String(error));
          }
        }
        if (!vm) {
          vm = await createKernel(options);
          this.origin = "cold";
        }
        this.#vm = vm;
        this.bootMs = Date.now() - t0;
        vm.exited.then(
          (exit: unknown) => {
            if (this.#vm === vm) {
              this.#vm = null;
              this.lastExit = safeString(exit);
            }
          },
          (error: unknown) => {
            if (this.#vm === vm) {
              this.#vm = null;
              this.lastExit = `rejected: ${String(error)}`;
            }
          },
        );
      })().finally(() => {
        this.#booting = null;
      });
    }
    await this.#booting;
    return true;
  }

  /** Commands run one at a time; a timeout stops the guest so the next call boots a fresh one. */
  exec(cmd: string, timeoutMs = 20_000): Promise<ExecResult> {
    const run = async (): Promise<ExecResult> => {
      const coldBoot = await this.#ensure();
      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.#vm.exec("/bin/sh", ["-c", cmd], {
          cwd: "/workspace",
          env: { PATH: DEFAULT_PATH, HOME: "/workspace" },
          signal: controller.signal,
          timeout: timeoutMs,
        });
        return {
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? "",
          exitCode: res.exitCode ?? 0,
          ms: Date.now() - t0,
          coldBoot,
        };
      } catch (error) {
        if (controller.signal.aborted) {
          const vm = this.#vm;
          this.#vm = null;
          try {
            await vm?.stop();
          } catch {}
          throw new Error(`Command timed out after ${timeoutMs}ms; the VM was reset (files in /workspace are kept).`);
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => {});
    return next;
  }

  writeFile(path: string, content: string): number {
    const clean = normalize(path);
    const parts = clean.split("/").filter(Boolean);
    let prefix = "";
    for (const part of parts.slice(0, -1)) {
      prefix += `/${part}`;
      if (!this.workspace.exists(prefix)) this.workspace.mkdirp(prefix, { mode: 0o755 });
    }
    const bytes = new TextEncoder().encode(content);
    this.workspace.writeFile(clean, bytes, { mode: 0o644 });
    return bytes.byteLength;
  }

  readFile(path: string): string | null {
    const clean = normalize(path);
    const attr = this.workspace.stat(clean);
    if (!attr || attr.type !== "file") return null;
    return new TextDecoder().decode(this.workspace.readFile(clean));
  }
}

/** Free a buffer's memory now by detaching it. The view is unusable afterwards. */
function release(view: Uint8Array): void {
  try {
    const buffer = view.buffer as ArrayBuffer & { transfer?: (length: number) => ArrayBuffer };
    if (buffer instanceof ArrayBuffer && typeof buffer.transfer === "function") buffer.transfer(0);
  } catch {
    // Not detachable here; the garbage collector will get to it.
  }
}

function safeString(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Paths are relative to /workspace; a leading /workspace is accepted and stripped. */
function normalize(raw: string): string {
  const segments: string[] = [];
  for (const part of raw.replace(/^\/workspace(\/|$)/, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error("Path traversal is not allowed");
    segments.push(part);
  }
  if (!segments.length) throw new Error("A file path inside /workspace is required");
  return `/${segments.join("/")}`;
}
