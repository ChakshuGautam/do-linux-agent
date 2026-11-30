// Stages the unkernel Linux-in-wasm bundle and three static aarch64 tools into vendor/ (git-ignored).
// Adapted from acoyfellow/spore's scripts/prepare.mjs (MIT).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "node_modules", "unkernel", "dist");
const dst = join(root, "vendor");
const binDst = join(dst, "bin");

const STATIC_TOOLS = [
  {
    name: "jq",
    url: "https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-linux-arm64",
    sha256: "8b85c817833814ddca00a144c33705546355afccf0cf39b188f3cdb48b852309",
  },
  {
    name: "qjs",
    url: "https://github.com/quickjs-ng/quickjs/releases/download/v0.18.0/qjs-linux-aarch64",
    sha256: "2c005c7171424a598d31c53c8dc4a0ae2e4958eb6fbb37908c885a307c78187c",
  },
  {
    name: "sqlite3",
    url: "https://github.com/acoyfellow/spore/releases/download/tools-sqlite-3.54.1/sqlite3-3.54.1-linux-aarch64",
    sha256: "5ead45cc16821d60b85c1ac1375a67b5ff1f87b10a45365f1417fb261ac2d87a",
  },
];

const sha256Of = (buf) => createHash("sha256").update(buf).digest("hex");

async function ensureStaticTool(tool) {
  const target = join(binDst, `${tool.name}.bin`);
  if (existsSync(target) && sha256Of(readFileSync(target)) === tool.sha256) return;
  const res = await fetch(tool.url, { redirect: "follow" });
  if (!res.ok) throw new Error(`Failed to download ${tool.name} (${res.status} ${res.statusText})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const actual = sha256Of(bytes);
  if (actual !== tool.sha256) {
    throw new Error(`SHA-256 mismatch for ${tool.name}: expected ${tool.sha256}, got ${actual}`);
  }
  writeFileSync(target, bytes, { mode: 0o755 });
  console.log(`staged vendor/bin/${tool.name}.bin (${bytes.length} bytes)`);
}

if (!existsSync(join(src, "unkernel.wasm"))) {
  // pnpm runs postinstall before dependencies are linked on some paths; `pnpm prepare:vendor` finishes the job.
  console.warn("unkernel is not installed yet; run `pnpm prepare:vendor` after install.");
  process.exit(0);
}

mkdirSync(join(dst, "_chunks"), { recursive: true });
mkdirSync(binDst, { recursive: true });
copyFileSync(join(src, "unkernel.wasm"), join(dst, "unkernel.wasm"));
for (const chunk of ["core.mjs", "vk-host.mjs", "vk-shader.mjs"]) {
  copyFileSync(join(src, "_chunks", chunk), join(dst, "_chunks", chunk));
}
// Workers have no usable import.meta.url for the bundle's asset lookups; the kernel is passed in explicitly.
const web = readFileSync(join(src, "web.mjs"), "utf8").replaceAll("import.meta.url", '"https://vm.local/"');
writeFileSync(join(dst, "web.mjs"), web);

await Promise.all(STATIC_TOOLS.map(ensureStaticTool));
console.log("prepared vendor/ (unkernel + jq, qjs, sqlite3)");
