import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const webRoot = path.resolve(import.meta.dirname, "../..");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function packageKey(spec) {
  return `${spec.namespace}/${spec.name}/${spec.version}`;
}

function safeArchivePath(value) {
  const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/")) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

class CheckedPackageRegistry {
  constructor(accessModel, packages) {
    this.accessModel = accessModel;
    this.packages = packages;
    this.resolved = new Map();
    this.missing = new Set();
  }

  resolve(spec, context) {
    const key = packageKey(spec);
    if (this.resolved.has(key)) return this.resolved.get(key)();
    const bytes = this.packages.get(key);
    if (!bytes) {
      this.missing.add(`@${spec.namespace}/${spec.name}:${spec.version}`);
      return undefined;
    }
    const base = `/@memory/check/packages/${key}`;
    const files = [];
    context.untar(bytes, (archivePath, data, mtime) => {
      const safePath = safeArchivePath(archivePath);
      if (!safePath) throw new Error(`Unsafe archive path in ${key}: ${archivePath}`);
      files.push([`${base}/${safePath}`, data, new Date(mtime)]);
    });
    const materialize = () => {
      for (const [filePath, data, mtime] of files) this.accessModel.insertFile(filePath, data, mtime);
      return base;
    };
    this.resolved.set(key, materialize);
    return materialize();
  }
}

async function loadCheckedFile(root, entry) {
  const filePath = path.join(root, entry.artifact_path);
  const bytes = new Uint8Array(await fs.readFile(filePath));
  if (bytes.byteLength !== entry.size_bytes) {
    throw new Error(`${entry.artifact_path} size mismatch`);
  }
  if (sha256(bytes) !== entry.sha256) {
    throw new Error(`${entry.artifact_path} checksum mismatch`);
  }
  return bytes;
}

async function loadRuntimeArtifact(manifest, runtimeVersion, name) {
  const entry = manifest[name];
  const manifestRoot = path.resolve(webRoot, "public", "typst-runtime");
  const fileName =
    name === "compiler"
      ? "typst_ts_web_compiler_bg.wasm"
      : "typst_ts_renderer_bg.wasm";
  if (
    !entry ||
    typeof entry.url !== "string" ||
    typeof entry.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
    !Number.isSafeInteger(entry.size_bytes) ||
    entry.size_bytes <= 0
  ) {
    throw new Error(`Typst runtime ${name} manifest entry is invalid`);
  }

  let bytes;
  if (entry.url.includes(":")) {
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      throw new Error(`Typst runtime ${name} URL is invalid`);
    }
    if (
      name !== "compiler" ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error(`Typst runtime ${name} external URL is invalid`);
    }
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) {
      throw new Error(`Typst runtime ${name} fetch failed: ${response.status}`);
    }
    if (new URL(response.url).protocol !== "https:") {
      throw new Error(`Typst runtime ${name} redirected outside HTTPS`);
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    const expectedUrl = `${runtimeVersion}/${entry.sha256}/${fileName}`;
    if (entry.url !== expectedUrl) {
      throw new Error(`Typst runtime ${name} URL is not content-addressed`);
    }
    const artifactPath = path.resolve(manifestRoot, entry.url);
    bytes = new Uint8Array(await fs.readFile(artifactPath));
  }

  if (bytes.byteLength !== entry.size_bytes || sha256(bytes) !== entry.sha256) {
    throw new Error(`Typst runtime ${name} artifact does not match its manifest`);
  }
  return bytes;
}

async function readRuntime() {
  const runtimeConfig = JSON.parse(
    await fs.readFile(path.join(webRoot, "typst-runtime.config.json"), "utf8")
  );
  const runtimeManifest = JSON.parse(
    await fs.readFile(path.join(webRoot, "public", "typst-runtime", "manifest.json"), "utf8")
  );
  if (
    runtimeManifest.schema !== 2 ||
    runtimeManifest.typst_ts_version !== runtimeConfig.runtime_version ||
    runtimeManifest.compiler_source_revision !== runtimeConfig.compiler.source_revision ||
    runtimeManifest.compiler_package_version !== runtimeConfig.compiler.package_version ||
    runtimeManifest.compiler_upstream_package_version !==
      runtimeConfig.compiler.upstream_package_version ||
    runtimeManifest.renderer_package_version !== runtimeConfig.renderer.package_version
  ) {
    throw new Error("Typst runtime manifest provenance does not match typst-runtime.config.json");
  }
  return { runtimeConfig, runtimeManifest };
}

export { CheckedPackageRegistry, loadCheckedFile, loadRuntimeArtifact, packageKey, readRuntime, safeArchivePath, sha256 };
