// Run: node --test "tests/*.test.js"
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const M = require("../mapcrypt.js");

const CLI = path.join(__dirname, "..", "mapcrypt-cli.js");
const ROUNDS = 2000;                                   // fast for tests; real files use the default
const text = bytes => new TextDecoder().decode(bytes);
const bytesOf = s => new TextEncoder().encode(s);

function cli(args, { key = "correct horse battery staple", cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8",
    env: { ...process.env, MAPS_KEY: key, MAPS_KDF_ITERATIONS: String(ROUNDS), MAPS_SALT_ID: "", GITHUB_REPOSITORY: "", ...env },
  });
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mapcrypt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a file locks and opens again with the same key", async () => {
  const salt = await M.saltFor("someone/maps");
  const key = await M.deriveKey("correct horse battery staple", salt, ROUNDS);
  const plain = bytesOf('{"type":"FeatureCollection","features":[{"name":"Café ☕"}]}');
  const locked = await M.encrypt(plain, key, salt, ROUNDS);
  assert.equal(M.isEncrypted(locked), true);
  assert.equal(M.isEncrypted(plain), false);
  assert.equal(Buffer.from(locked).includes(Buffer.from("FeatureCollection")), false, "nothing readable is left");
  assert.equal(text(await M.decrypt(locked, key)), text(plain));
  // The same key, derived again from the header alone, opens it: that is all the viewer has.
  const header = M.readHeader(locked);
  assert.equal(header.iterations, ROUNDS);
  assert.deepEqual([...header.salt], [...salt]);
  const again = await M.deriveKey("correct horse battery staple", header.salt, header.iterations);
  assert.equal(text(await M.decrypt(locked, again)), text(plain));
});

test("a wrong key, or any change to the file, is refused", async () => {
  const salt = await M.saltFor("x");
  const key = await M.deriveKey("the right key", salt, ROUNDS);
  const locked = await M.encrypt(bytesOf("secret places"), key, salt, ROUNDS);
  await assert.rejects(M.decrypt(locked, await M.deriveKey("the wrong key", salt, ROUNDS)), M.WrongKey);
  await assert.rejects(M.decrypt(locked, await M.deriveKey("the right key", await M.saltFor("y"), ROUNDS)), M.WrongKey);
  for (const position of [12, 30, 45, locked.length - 1]) {       // salt, nonce, ciphertext, tag
    const altered = locked.slice();
    altered[position] ^= 1;
    await assert.rejects(M.decrypt(altered, key), M.WrongKey, `byte ${position}`);
  }
  await assert.rejects(M.decrypt(locked.slice(0, locked.length - 3), key), M.WrongKey);
});

test("every lock uses a new nonce, so equal files do not look equal", async () => {
  const salt = await M.saltFor("x");
  const key = await M.deriveKey("some key here", salt, ROUNDS);
  const a = await M.encrypt(bytesOf("same"), key, salt, ROUNDS);
  const b = await M.encrypt(bytesOf("same"), key, salt, ROUNDS);
  assert.notDeepEqual([...a], [...b]);
  assert.equal(a.length, 8 + 4 + 16 + 12 + 4 + 16);
});

test("the salt is stable for a site and different between sites", async () => {
  assert.deepEqual([...(await M.saltFor("a/b"))], [...(await M.saltFor("a/b"))]);
  assert.notDeepEqual([...(await M.saltFor("a/b"))], [...(await M.saltFor("a/c"))]);
  assert.equal((await M.saltFor("a/b")).length, 16);
});

test("keys that look alike but are typed differently still match", async () => {
  const salt = await M.saltFor("x");
  const locked = await M.encrypt(bytesOf("ok"), await M.deriveKey("caf\u00e9 au lait", salt, ROUNDS), salt, ROUNDS);
  assert.equal(text(await M.decrypt(locked, await M.deriveKey("cafe\u0301 au lait", salt, ROUNDS))), "ok");
});

test("things that are not locked files are rejected clearly", () => {
  assert.throws(() => M.readHeader(bytesOf('{"type":"FeatureCollection"}')), /not a locked map file/);
  assert.throws(() => M.readHeader(new Uint8Array(0)), /not a locked map file/);
  const absurd = new Uint8Array(80);
  absurd.set(bytesOf("MYMAPS1\n"));
  new DataView(absurd.buffer).setUint32(8, 4000000000);          // would stall a browser if believed
  assert.throws(() => M.readHeader(absurd), /damaged/);
});

test("the default is strong enough to be slow to guess", () => {
  assert.ok(M.DEFAULT_ITERATIONS >= 600000);
});

test("command line: encrypt then decrypt gives the file back", t => {
  const dir = tempDir(t);
  const file = path.join(dir, "overlay.geojson");
  const original = '{"type":"FeatureCollection","features":[]}\n';
  fs.writeFileSync(file, original);
  let run = cli(["encrypt", file]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readdirSync(dir), ["overlay.geojson.enc"], "the unlocked original is removed");
  assert.equal(M.isEncrypted(new Uint8Array(fs.readFileSync(`${file}.enc`))), true);

  run = cli(["decrypt", `${file}.enc`], { key: "not the key at all" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /does not open/);
  assert.deepEqual(fs.readdirSync(dir), ["overlay.geojson.enc"]);

  run = cli(["decrypt", `${file}.enc`]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("command line: --keep, refusals and a short key", t => {
  const dir = tempDir(t);
  const file = path.join(dir, "a.geojson");
  fs.writeFileSync(file, "{}");
  assert.equal(cli(["encrypt", "--keep", file]).status, 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["a.geojson", "a.geojson.enc"]);
  assert.match(cli(["encrypt", `${file}.enc`]).stderr, /already a locked file/);
  assert.match(cli(["encrypt", path.join(dir, "missing.geojson")]).stderr, /No such file/);
  assert.match(cli(["encrypt", file], { key: "short" }).stderr, /at least 8 characters/);
  assert.match(cli(["decrypt", file]).stderr, /does not end in \.enc/);
  const none = spawnSync(process.execPath, [CLI, "encrypt", file], { encoding: "utf8", input: "", env: { ...process.env, MAPS_KEY: "" } });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /set the MAPS_KEY environment variable/);
  assert.match(cli([]).stderr, /Lock and unlock map data files/);
  assert.equal(cli(["nonsense"]).status, 1);
});

test("command line: site locks every data file and marks the page", t => {
  const dir = tempDir(t);
  const site = path.join(dir, "_site");
  fs.mkdirSync(path.join(site, "data", "more"), { recursive: true });
  fs.writeFileSync(path.join(site, "index.html"), '<html><script src="mapcrypt.js"></script><script src="routing.js"></script></html>');
  fs.writeFileSync(path.join(site, "data", "map.geojson"), '{"features":[1]}');
  fs.writeFileSync(path.join(site, "data", "sources.json"), '{"sources":[]}');
  fs.writeFileSync(path.join(site, "data", "more", "x.geojson"), '{"features":[2]}');
  // An overlay that was already locked elsewhere, with another site's salt, is left exactly as it is.
  execFileSync(process.execPath, [CLI, "encrypt", "--keep", path.join(site, "data", "map.geojson")],
    { env: { ...process.env, MAPS_KEY: "an older key entirely", MAPS_KDF_ITERATIONS: String(ROUNDS), MAPS_SALT_ID: "elsewhere" } });
  fs.renameSync(path.join(site, "data", "map.geojson.enc"), path.join(site, "data", "overlay.geojson.enc"));
  const untouched = fs.readFileSync(path.join(site, "data", "overlay.geojson.enc"));

  const run = cli(["site", site], { env: { GITHUB_REPOSITORY: "someone/maps" } });
  assert.equal(run.status, 0, run.stderr);
  const files = fs.readdirSync(path.join(site, "data"), { recursive: true }).filter(f => f.includes(".")).sort();
  assert.deepEqual(files, ["map.geojson.enc", "more/x.geojson.enc", "overlay.geojson.enc", "sources.json.enc"]);
  assert.deepEqual([...fs.readFileSync(path.join(site, "data", "overlay.geojson.enc"))], [...untouched]);
  const html = fs.readFileSync(path.join(site, "index.html"), "utf8");
  assert.match(html, /encrypted: true \}\);<\/script>\n<script src="mapcrypt\.js">/);

  // The salt came from the repository name, as it will on GitHub.
  const header = M.readHeader(new Uint8Array(fs.readFileSync(path.join(site, "data", "map.geojson.enc"))));
  return M.saltFor("someone/maps").then(salt => {
    assert.deepEqual([...header.salt], [...salt]);
    // Running it again changes nothing that matters and does not double-mark the page.
    assert.equal(cli(["site", site], { env: { GITHUB_REPOSITORY: "someone/maps" } }).status, 0);
    assert.equal(fs.readFileSync(path.join(site, "index.html"), "utf8").split("encrypted: true").length, 2);
    assert.equal(cli(["decrypt", path.join(site, "data", "map.geojson.enc")]).status, 0);
    assert.equal(fs.readFileSync(path.join(site, "data", "map.geojson"), "utf8"), '{"features":[1]}');
  });
});

test("command line: site refuses the repository itself and pages that cannot ask for the key", t => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, "data"));
  fs.writeFileSync(path.join(dir, "data", "map.geojson"), "{}");
  fs.writeFileSync(path.join(dir, "index.html"), "<html>no crypto script</html>");
  assert.match(cli(["site", dir]).stderr, /does not load mapcrypt\.js/);
  assert.equal(fs.readFileSync(path.join(dir, "data", "map.geojson"), "utf8"), "{}", "nothing was locked");
  fs.writeFileSync(path.join(dir, "viewer.html"), "");
  assert.match(cli(["site", dir]).stderr, /looks like the repository itself/);
  assert.match(cli(["site", path.join(dir, "nowhere")]).stderr, /not an assembled site/);
});

test("command line: unseal and seal keep a folder locked, and leave unchanged files byte for byte", t => {
  const dir = tempDir(t);
  const data = path.join(dir, "data");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, ".gitkeep"), "");
  fs.writeFileSync(path.join(data, "cafes.geojson"), '{"v":1}');
  fs.writeFileSync(path.join(data, "sources.json"), '{"sources":[]}');
  fs.writeFileSync(path.join(data, "overlay.geojson"), '{"mine":1}');
  const names = () => fs.readdirSync(data).sort();
  const locked = name => [...fs.readFileSync(path.join(data, name))];

  let run = cli(["seal", data]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /3 file\(s\) locked, 3 of them new or changed/);
  assert.deepEqual(names(), [".gitkeep", "cafes.geojson.enc", "overlay.geojson.enc", "sources.json.enc"]);
  const before = { cafes: locked("cafes.geojson.enc"), overlay: locked("overlay.geojson.enc"), sources: locked("sources.json.enc") };

  // The next pull: open, change one file, lock again.
  run = cli(["unseal", data]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(path.join(data, "overlay.geojson"), "utf8"), '{"mine":1}');
  fs.writeFileSync(path.join(data, "cafes.geojson"), '{"v":2}');
  fs.writeFileSync(path.join(data, "rides.geojson"), '{"new":true}');
  run = cli(["seal", data]);
  assert.match(run.stdout, /4 file\(s\) locked, 2 of them new or changed/);
  assert.deepEqual(names(), [".gitkeep", "cafes.geojson.enc", "overlay.geojson.enc", "rides.geojson.enc", "sources.json.enc"]);
  assert.deepEqual(locked("overlay.geojson.enc"), before.overlay, "unchanged file: locked copy untouched");
  assert.deepEqual(locked("sources.json.enc"), before.sources);
  assert.notDeepEqual(locked("cafes.geojson.enc"), before.cafes, "changed file: new locked copy");

  // A wrong key opens nothing and writes nothing, so a pull cannot go on to re-lock under it.
  run = cli(["unseal", data], { key: "a different key entirely" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /does not open.*Nothing was changed/);
  assert.deepEqual(names(), [".gitkeep", "cafes.geojson.enc", "overlay.geojson.enc", "rides.geojson.enc", "sources.json.enc"]);

  assert.match(cli(["seal", data]).stdout, /nothing unlocked to lock/);
  assert.match(cli(["unseal", path.join(dir, "missing")]).stderr, /No such folder/);
  fs.mkdirSync(path.join(dir, ".git"));
  assert.match(cli(["seal", dir]).stderr, /whole repository/);
});
