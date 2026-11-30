import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import { DeliverScheduledInstruction } from "./schedule.ts";
import { conversationSearchExtension, searchHistoryTool } from "./search.ts";
import { scheduleTool } from "./tools.ts";
import { createVmTools } from "./vm-tools.ts";
import type { LinuxVm } from "./vm.ts";

const models = createModels();
models.setProvider(anthropicProvider());

/** Application-owned, platform-independent agent composition. */
export function createChatHarnessOptions(vm: LinuxVm): HarnessOptions {
  const vmTools = createVmTools(vm);
  const chatExtension = defineExtension({
    name: "chat",
    tasks: [DeliverScheduledInstruction],
    tools: [...vmTools, scheduleTool, searchHistoryTool],
    sections: [
      section(
        "preamble",
        () =>
          "You are a concise coding agent with a small Linux VM. Use the bash, write_file and read_file tools to do the work " +
          "and verify it by running it. The VM is Linux aarch64 with BusyBox, jq, qjs (QuickJS, run scripts with `qjs --std file.js`) " +
          `and sqlite3; it has ${vm.memoryMiB} MiB of RAM, no network, no git, no Node and no Python, and its CPU is emulated and slow. ` +
          "Files live in /workspace. User messages may begin with a display name in brackets; treat it as speaker attribution.",
        { tag: false },
      ),
      section(
        "clock",
        // Minute precision: finer values would append a system-prompt delta on every request.
        () => `Current time: ${new Date().toISOString().slice(0, 16)}Z.`,
        { tag: false },
      ),
    ],
  });
  const registry = createRegistry();
  registry.install(chatExtension);
  registry.install(conversationSearchExtension);
  const defaultAgent = {
    model: { provider: "anthropic", modelId: "claude-opus-5-5" },
    thinkingLevel: "low" as const,
    tools: [...vmTools, scheduleTool, searchHistoryTool],
  };

  return {
    models,
    registry,
    settings: { extensions: [chatExtension] },
    conversationCreated: (tx, conversation) =>
      conversation.owner === undefined && conversation.parent === undefined
        ? configure(tx, conversation.id, defaultAgent)
        : undefined,
  };
}
