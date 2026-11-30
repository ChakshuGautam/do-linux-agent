import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { LinuxVm } from "./vm.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];

/** Tools that give the agent the Linux guest. They run on the host; only their effects reach the VM. */
export function createVmTools(vm: LinuxVm) {
  const bashTool = {
    name: "bash",
    description:
      "Run a shell command (BusyBox sh) in the Linux VM, in /workspace. Returns stdout, stderr and the exit code. " +
      "The VM has no network and a slow emulated CPU; keep commands short.",
    parameters: obj({
      command: str({ description: "The shell command to run" }),
      timeoutSeconds: opt(int({ description: "Timeout in seconds (default 20, max 60)" })),
    }),
    replay: "unsafe",
    executionMode: "sequential",
    execute: async ({ command, timeoutSeconds }: { command: string; timeoutSeconds?: number }) => {
      const timeoutMs = Math.min(Math.max(timeoutSeconds ?? 20, 1), 60) * 1000;
      try {
        const res = await vm.exec(command, timeoutMs);
        const body =
          `exit code: ${res.exitCode}\n` +
          (res.stdout ? `--- stdout ---\n${res.stdout}` : "") +
          (res.stderr ? `--- stderr ---\n${res.stderr}` : "");
        return {
          output: text(body),
          details: { exitCode: res.exitCode, ms: res.ms, coldBoot: res.coldBoot, bootMs: vm.bootMs },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { output: text(`error: ${message}`), details: { error: message } };
      }
    },
  } satisfies ToolRegistration;

  const writeFileTool = {
    name: "write_file",
    description: "Create or overwrite a text file in /workspace. Prefer this over shell heredocs.",
    parameters: obj({
      path: str({ description: "Path relative to /workspace, e.g. src/main.js" }),
      content: str({ description: "Full file content" }),
    }),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ path, content }: { path: string; content: string }) => {
      try {
        const bytes = vm.writeFile(path, content);
        return { output: text(`wrote ${bytes} bytes to ${path}`), details: { path, bytes } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { output: text(`error: ${message}`), details: { error: message } };
      }
    },
  } satisfies ToolRegistration;

  const readFileTool = {
    name: "read_file",
    description: "Read a text file from /workspace.",
    parameters: obj({ path: str({ description: "Path relative to /workspace" }) }),
    replay: "safe",
    execute: async ({ path }: { path: string }) => {
      try {
        const content = vm.readFile(path);
        if (content === null) return { output: text(`error: ${path} not found`), details: { found: false } };
        return { output: text(content), details: { found: true, bytes: content.length } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { output: text(`error: ${message}`), details: { error: message } };
      }
    },
  } satisfies ToolRegistration;

  return [bashTool, writeFileTool, readFileTool];
}
