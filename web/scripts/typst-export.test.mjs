import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createTar } from "nanotar";

const script = path.join(import.meta.dirname, "typst-export.mjs");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

test("review a committed Typst project and reproduce it using only the captured packages", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "toss-export-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "clone");
  const catalog = path.join(root, "catalog");
  await fs.mkdir(repo);
  await fs.mkdir(catalog);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Tester", "-c", "user.email=test@example.org",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  const run = (args, failure) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", timeout: 30000 });
    if (failure) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, failure);
    } else {
      assert.equal(result.status, 0, result.stderr);
    }
    return result.stdout;
  };
  const entry = "Résumé 1.typ";
  const source = '#import "@preview/frame:1.0.0": label-text\n#label-text #datetime.today().display()';
  const binary = Buffer.from([0, 128, 255]);
  await fs.writeFile(path.join(repo, entry), source);
  await fs.writeFile(path.join(repo, "main.typ"), "Other document");
  await fs.writeFile(path.join(repo, "asset.bin"), binary);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "Before entry metadata");
  run(["prepare", repo, "HEAD", "old"], /--entry/);
  run(["prepare", repo, "HEAD", "old", "--entry", "main.typ"]);
  git("commit", "--allow-empty", "-qm", "Snapshot", "-m", "TOSS-Entry-File: " + JSON.stringify(entry));
  const revision = git("rev-parse", "HEAD");
  await fs.writeFile(path.join(repo, entry), "Newer text");
  git("commit", "-qam", "Later change");
  await fs.writeFile(path.join(repo, entry), "Uncommitted text");
  const prepare = ["prepare", repo, revision, "candidate"];
  run(prepare, /@preview\/frame:1\.0\.0/);

  const seeds = [];
  for (const [name, code] of [
    ["frame", '#import "@preview/words:1.0.0": greeting\n#let label-text = greeting'],
    ["words", '#let greeting = "From the archived package"'],
    ["unused", "#let extra = 1"]
  ]) {
    const bytes = gzipSync(createTar([
      { name: "typst.toml", data: '[package]\nname = "' + name + '"\nversion = "1.0.0"\nentrypoint = "lib.typ"\n' },
      { name: "lib.typ", data: code }
    ]));
    const artifact_path = name + ".tar.gz";
    await fs.writeFile(path.join(catalog, artifact_path), bytes);
    seeds.push({ namespace: "preview", name, version: "1.0.0", artifact_path, size_bytes: bytes.length, sha256: hash(bytes) });
  }
  await fs.writeFile(path.join(catalog, "catalog.json"), JSON.stringify({
    schema: 2, local_packages: [], universe_seeds: seeds, font_bundles: []
  }));
  const output = run([...prepare, "--catalog", catalog]);
  const candidate = path.join(root, "candidate");
  const raw = await fs.readFile(path.join(candidate, "manifest.json"));
  const digest = hash(raw);
  assert.ok(output.includes(digest));
  const manifest = JSON.parse(raw);
  assert.equal(manifest.revision, revision);
  assert.equal(manifest.entry, entry);
  assert.deepEqual(manifest.packages, ["preview/frame/1.0.0", "preview/words/1.0.0"]);
  assert.equal(await fs.readFile(path.join(candidate, "project", entry), "utf8"), source);
  assert.deepEqual(await fs.readFile(path.join(candidate, "project/asset.bin")), binary);
  await fs.rm(repo, { recursive: true });
  await fs.rm(catalog, { recursive: true });
  run(["verify", candidate]);
  run(["approve", candidate, "0".repeat(64), "approved"], /digest mismatch/);
  run(["approve", candidate, digest, "approved"]);
  const pdf = await fs.readFile(path.join(candidate, "edition.pdf"));
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.deepEqual(await fs.readFile(path.join(root, "approved/edition.pdf")), pdf);
  await fs.writeFile(path.join(candidate, "extra.txt"), "Unreviewed");
  run(["verify", candidate], /Unlisted/);
  await fs.unlink(path.join(candidate, "extra.txt"));
  await fs.symlink("edition.pdf", path.join(candidate, "linked.pdf"));
  run(["verify", candidate], /Invalid export file/);
  await fs.unlink(path.join(candidate, "linked.pdf"));
  const changed = Buffer.from(pdf);
  changed[0] ^= 1;
  await fs.writeFile(path.join(candidate, "edition.pdf"), changed);
  manifest.files.find(file => file.name === "edition.pdf").sha256 = hash(changed);
  await fs.writeFile(path.join(candidate, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  run(["verify", candidate], /Rebuilt PDF/);
  await fs.writeFile(path.join(candidate, "edition.pdf"), pdf);
  await fs.writeFile(path.join(candidate, "manifest.json"), raw);
  await fs.writeFile(path.join(candidate, "project", entry), "Modified");
  run(["approve", candidate, digest, "altered"], /file mismatch/);
  await assert.rejects(fs.stat(path.join(root, "altered")), { code: "ENOENT" });
});
