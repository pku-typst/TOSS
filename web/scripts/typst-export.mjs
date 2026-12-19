// Local, explicit export from an authorized clone. No Core job, package proxy or network fallback.
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { TypstSnippet } from "@myriaddreamin/typst.ts/contrib/snippet";
import { MemoryAccessModel } from "@myriaddreamin/typst.ts/fs/memory";
import { loadFonts, withAccessModel, withPackageRegistry } from "@myriaddreamin/typst.ts/options.init";
import {
  CheckedPackageRegistry, loadCheckedFile, loadRuntimeArtifact, packageKey, readRuntime, safeArchivePath, sha256
} from "./lib/typst-runtime.mjs";

const MiB = 1024 * 1024;
const maxSources = 4096;
const maxSourceBytes = 32 * MiB;
const maxPackageBytes = 64 * MiB;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function checkPath(name) {
  if (typeof name !== "string" || safeArchivePath(name) !== name ||
      /[:\x00-\x1f]/.test(name) || name.split("/").some(part => part.toLowerCase() === ".git")) {
    throw new Error("Invalid export path: " + JSON.stringify(name));
  }
  return name;
}

function snapshot(repo, ref, explicitEntry) {
  const git = (args, input) => execFileSync("git", ["--no-replace-objects", "--no-lazy-fetch", ...args], {
    cwd: repo, input, maxBuffer: maxSourceBytes + 2 * MiB, timeout: 30000
  });
  const revision = git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]).toString().trim();
  const [time, ...trailers] = utf8.decode(git([
    "show", "-s", "--no-notes", "--no-show-signature", "--format=%ct%n%(trailers:key=TOSS-Entry-File,valueonly)", revision
  ])).trimEnd().split("\n");
  const entry = explicitEntry ?? (trailers.length ? JSON.parse(trailers.at(-1)) : null);
  if (!entry) throw new Error("No recorded entry file. Specify --entry PATH for this revision.");
  const records = utf8.decode(git(["ls-tree", "-rlz", "--full-tree", revision])).split("\0").slice(0, -1);
  if (records.length > maxSources) throw new Error("Too many project files");
  let total = 0;
  const files = records.map(record => {
    const match = /^100(?:644|755) blob ([0-9a-f]+) +([0-9]+)\t(.+)$/u.exec(record);
    if (!match) throw new Error("Expected regular project files only");
    const [, oid, size, name] = match;
    total += Number(size);
    if (total > maxSourceBytes) throw new Error("Project exceeds export limit");
    return { oid, size: Number(size), name: checkPath(name) };
  });
  const blobs = git(["cat-file", "--batch"], files.map(file => file.oid + "\n").join(""));
  const sources = new Map();
  let offset = 0;
  for (const { oid, size, name } of files) {
    const header = Buffer.from(oid + " blob " + size + "\n");
    if (!blobs.subarray(offset, offset + header.length).equals(header)) throw new Error("Unexpected Git object");
    offset += header.length;
    if (blobs[offset + size] !== 10) throw new Error("Incomplete Git object");
    sources.set(name, blobs.subarray(offset, offset + size));
    offset += size + 1;
  }
  return { revision, timestamp: Number(time), entry, sources };
}

function checkPackage(key) {
  if (!/^(preview|local)\/[a-zA-Z0-9_-]+\/\d+\.\d+\.\d+$/.test(key)) {
    throw new Error("Invalid package identifier: " + key);
  }
  return key;
}

async function runtime(catalogRoot, preparing) {
  const { runtimeConfig, runtimeManifest } = await readRuntime();
  if (runtimeManifest.compiler.url.includes(":")) throw new Error("Sync the local Core runtime first");
  const wasm = await loadRuntimeArtifact(runtimeManifest, runtimeConfig.runtime_version, "compiler");
  const packages = new Map();
  const fonts = new Map();
  if (catalogRoot) {
    const catalog = JSON.parse(await fs.readFile(path.join(catalogRoot, "catalog.json"), "utf8"));
    if (catalog.schema !== 2) throw new Error("Expected a schema 2 Typst catalog");
    const asset = async item => {
      checkPath(item.artifact_path);
      return loadCheckedFile(catalogRoot, item);
    };
    if (preparing) {
      let total = 0;
      for (const item of [...catalog.local_packages, ...catalog.universe_seeds]) {
        const key = checkPackage(packageKey(item));
        if (packages.has(key)) throw new Error("Duplicate package: " + key);
        if (!Number.isSafeInteger(item.size_bytes) || item.size_bytes < 1) throw new Error("Invalid archive size");
        total += item.size_bytes;
        if (total > maxPackageBytes) throw new Error("Package catalog exceeds export limit");
        packages.set(key, await asset(item));
      }
    }
    for (const bundle of catalog.font_bundles) {
      for (const font of bundle.fonts) fonts.set("catalog/" + font.artifact_path, await asset(font));
    }
  }
  const root = path.resolve(import.meta.dirname, "../public/vendor/typst-assets/fonts");
  for (const name of (await fs.readdir(root)).sort()) {
    if (/\.(otf|ttf)$/i.test(name)) fonts.set("typst-assets/" + name, await fs.readFile(path.join(root, name)));
  }
  const identity = {
    typst: runtimeConfig.typst_language_version,
    compiler_revision: runtimeConfig.compiler.source_revision,
    compiler_sha256: sha256(wasm),
    fonts: [...fonts].map(([name, bytes]) => ({ name, sha256: sha256(bytes) }))
  };
  return { wasm, packages, fonts: [...fonts.values()], identity };
}

async function render({ entry, timestamp, sources }, { wasm, packages, fonts }) {
  if (!sources.has(checkPath(entry)) || !/\.typ$/i.test(entry)) throw new Error("Missing Typst entry: " + entry);
  const time = timestamp * 1000;
  if (!Number.isSafeInteger(time) || !Number.isFinite(new Date(time).valueOf())) throw new Error("Bad commit time");
  const access = new MemoryAccessModel();
  const registry = new CheckedPackageRegistry(access, packages);
  const typst = new TypstSnippet();
  typst.setCompilerInitOptions({
    beforeBuild: [withAccessModel(access), withPackageRegistry(registry), loadFonts(fonts, { assets: false })],
    getWrapper: () => import("@pku-typst/typst-ts-web-compiler"),
    getModule: () => ({ module_or_path: wasm })
  });
  const compiler = await typst.getCompiler();
  for (const [name, bytes] of sources) compiler.mapShadow("/project/" + name, bytes);
  // Limit the Wasm clock override to this single-use CLI process and compilation.
  const Clock = globalThis.Date;
  globalThis.Date = class extends Clock {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  };
  try {
    const result = await compiler.runWithWorld(
      { root: "/project", mainFilePath: "/project/" + entry },
      world => world.pdf({ diagnostics: "unix" })
    );
    for (const spec of registry.missing) console.error("Missing from the export catalog: " + spec);
    for (const diagnostic of result.diagnostics ?? []) console.error(String(diagnostic));
    if (result.hasError || !result.result || registry.missing.size) throw new Error("Could not compile " + entry);
    if (result.result.length > 32 * MiB) throw new Error("PDF exceeds export limit");
    return { pdf: result.result, used: [...registry.resolved.keys()].sort() };
  } finally {
    globalThis.Date = Clock;
  }
}

async function build(input, engine) {
  const { pdf, used } = await render(input, engine);
  const files = new Map([["edition.pdf", pdf]]);
  for (const name of [...input.sources.keys()].sort()) files.set("project/" + name, input.sources.get(name));
  for (const key of used) files.set("packages/" + key + ".tar.gz", engine.packages.get(key));
  const manifest = {
    schema: "toss-typst-export/v1", revision: input.revision, timestamp: input.timestamp,
    entry: input.entry, runtime: engine.identity, packages: used,
    files: [...files].map(([name, bytes]) => ({ name, size: bytes.length, sha256: sha256(bytes) }))
  };
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  if (bytes.length > 4 * MiB || files.size >= maxSources + 4096) throw new Error("Inventory exceeds export limit");
  files.set("manifest.json", bytes);
  return { files, digest: sha256(bytes) };
}

async function verify(root, engine, expected) {
  const files = new Map();
  let remaining = maxSourceBytes + maxPackageBytes + 36 * MiB;
  async function visit(directory, prefix) {
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const name = checkPath(prefix + item.name);
      const file = path.join(directory, item.name);
      if (item.isDirectory()) {
        await visit(file, name + "/");
        continue;
      }
      if (!item.isFile() || files.size >= maxSources + 4096) throw new Error("Invalid export file: " + name);
      remaining -= (await fs.stat(file)).size;
      if (remaining < 0) throw new Error("Export exceeds size limit");
      files.set(name, await fs.readFile(file));
    }
  }
  await visit(root, "");
  const raw = files.get("manifest.json");
  if (!raw || raw.length > 4 * MiB) throw new Error("Missing or oversized manifest");
  if (expected !== undefined && sha256(raw) !== expected) throw new Error("Reviewed manifest digest mismatch");
  const manifest = JSON.parse(utf8.decode(raw));
  if (manifest.schema !== "toss-typst-export/v1" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(manifest.revision)) {
    throw new Error("Invalid export manifest");
  }
  if (JSON.stringify(manifest.runtime) !== JSON.stringify(engine.identity)) throw new Error("Compiler or fonts differ");
  const sources = new Map();
  const checked = new Set(["manifest.json"]);
  for (const { name, size, sha256: hash } of manifest.files) {
    const bytes = files.get(name);
    if (checked.has(name) || !bytes || bytes.length !== size || sha256(bytes) !== hash) {
      throw new Error("Export file mismatch: " + name);
    }
    checked.add(name);
    if (name.startsWith("project/")) sources.set(name.slice(8), bytes);
  }
  if (files.size !== checked.size) throw new Error("Unlisted files in export");
  for (const key of manifest.packages) {
    const bytes = files.get("packages/" + checkPackage(key) + ".tar.gz");
    if (!bytes) throw new Error("Missing package: " + key);
    engine.packages.set(key, bytes);
  }
  const rebuilt = await build({ ...manifest, sources }, engine);
  if (rebuilt.digest !== sha256(raw)) throw new Error("Rebuilt PDF or inventory differs from reviewed manifest");
  return rebuilt;
}

async function writeNew(root, files) {
  await fs.mkdir(root, { mode: 0o700 });
  try {
    for (const [name, bytes] of files) {
      const file = path.join(root, checkPath(name));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  process.env.TZ = "UTC";
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { entry: { type: "string" }, catalog: { type: "string" } }
  });
  const [action, source, revisionOrDigest, destination] = positionals;
  let result;
  if (action === "prepare" && positionals.length === 4) {
    const input = snapshot(source, revisionOrDigest, values.entry);
    result = await build(input, await runtime(values.catalog, true));
  } else if (!values.entry && ((action === "verify" && positionals.length === 2) ||
                              (action === "approve" && positionals.length === 4))) {
    result = await verify(source, await runtime(values.catalog, false), revisionOrDigest);
  } else {
    throw new Error("Use prepare REPO REV NEW_DIR [--entry PATH], verify DIR or approve DIR SHA256 NEW_DIR [--catalog DIR]");
  }
  if (destination) await writeNew(destination, result.files);
  console.log(action + " OK. Manifest SHA-256 " + result.digest);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
