#!/usr/bin/env node
/*
 * Lock and unlock map data files with a key.
 *
 *   node mapcrypt-cli.js encrypt FILE...       FILE -> FILE.enc, then FILE is removed (--keep leaves it)
 *   node mapcrypt-cli.js decrypt FILE.enc...   FILE.enc -> FILE (the locked file stays)
 *   node mapcrypt-cli.js site FOLDER           lock everything in FOLDER/data and make
 *                                              FOLDER/index.html ask for the key
 *
 * For a repository that must only ever hold locked data:
 *   node mapcrypt-cli.js unseal FOLDER         open every FILE.enc in FOLDER into FILE, to work on
 *   node mapcrypt-cli.js seal FOLDER           lock every unlocked file in FOLDER again and remove
 *                                              it; a file that has not changed keeps its old
 *                                              locked copy, byte for byte, so git sees no change
 *
 * The key is read from the MAPS_KEY environment variable, or asked for.
 * Use a long one: locked files can be downloaded and guessed at offline.
 *
 * The salt comes from MAPS_SALT_ID, else GITHUB_REPOSITORY, else the fixed
 * name "mymaps-mirror". It is not secret. Keeping it the same between builds
 * lets a phone that remembered the key go on opening the site.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const MapCrypt = require("./mapcrypt.js");

const MIN_KEY_LENGTH = 8;
const FLAG = '<script>window.MYMAPS_CONFIG = Object.assign({}, window.MYMAPS_CONFIG, { encrypted: true });</script>';
const ANCHOR = '<script src="mapcrypt.js"></script>';

class Problem extends Error {}

function ask(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    process.stderr.write(question);
    rl._writeToOutput = () => {};                 // do not echo the key
    rl.question("", answer => {
      rl.close();
      process.stderr.write("\n");
      resolve(answer);
    });
  });
}

async function readKey(confirm) {
  let key = process.env.MAPS_KEY;
  if (key !== undefined && key !== "") {
    key = key.replace(/\r?\n$/, "");
  } else {
    if (!process.stdin.isTTY) throw new Problem("No key: set the MAPS_KEY environment variable.");
    key = await ask("Key: ");
    if (confirm && key !== await ask("Key again: ")) throw new Problem("The two keys were different.");
  }
  if (key.length < MIN_KEY_LENGTH) throw new Problem(`The key must be at least ${MIN_KEY_LENGTH} characters; a long phrase is much safer.`);
  return key;
}

function iterations() {
  const n = Number(process.env.MAPS_KDF_ITERATIONS || MapCrypt.DEFAULT_ITERATIONS);
  if (!Number.isInteger(n) || n < 1000) throw new Problem("MAPS_KDF_ITERATIONS must be a whole number of at least 1000.");
  return n;
}

async function siteKey(confirm, passphrase) {
  const rounds = iterations();
  const salt = await MapCrypt.saltFor(process.env.MAPS_SALT_ID || process.env.GITHUB_REPOSITORY || "mymaps-mirror");
  return { key: await MapCrypt.deriveKey(passphrase ?? await readKey(confirm), salt, rounds), salt, rounds };
}

function sameBytes(a, b) {
  return a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

// Keys for locked files that may have been made with different salts: one derivation per distinct salt.
function keyRing(passphrase) {
  const keys = new Map();
  return async header => {
    if (!keys.has(header.id)) keys.set(header.id, await MapCrypt.deriveKey(passphrase, header.salt, header.iterations));
    return keys.get(header.id);
  };
}

function writeAtomically(file, bytes) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, file);
}

async function lockFile(file, { key, salt, rounds }, keep) {
  const plain = fs.readFileSync(file);
  if (MapCrypt.isEncrypted(plain)) throw new Problem(`${file} is already locked.`);
  writeAtomically(`${file}.enc`, await MapCrypt.encrypt(plain, key, salt, rounds));
  if (!keep) fs.unlinkSync(file);
}

async function encryptCommand(files, keep) {
  for (const file of files) {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Problem(`No such file: ${file}`);
    if (file.endsWith(".enc")) throw new Problem(`${file} is already a locked file.`);
  }
  const secret = await siteKey(true);
  for (const file of files) {
    await lockFile(file, secret, keep);
    console.log(`${file} -> ${file}.enc${keep ? "" : " (original removed)"}`);
  }
}

async function decryptCommand(files) {
  for (const file of files) {
    if (!file.endsWith(".enc")) throw new Problem(`${file} does not end in .enc`);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Problem(`No such file: ${file}`);
  }
  const keyFor = keyRing(await readKey(false));
  for (const file of files) {
    const bytes = new Uint8Array(fs.readFileSync(file));
    let plain;
    try {
      plain = await MapCrypt.decrypt(bytes, await keyFor(MapCrypt.readHeader(bytes)));
    } catch (err) {
      throw new Problem(`${file}: ${err.message}`);
    }
    const target = file.slice(0, -4);
    writeAtomically(target, plain);
    console.log(`${file} -> ${target}`);
  }
}

function filesUnder(folder) {
  const found = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;     // .gitkeep and the like are not data
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(full));
    else if (entry.isFile()) found.push(full);
  }
  return found.sort();
}

async function siteCommand(folder) {
  const index = path.join(folder, "index.html");
  const data = path.join(folder, "data");
  if (!fs.existsSync(index) || !fs.existsSync(data)) throw new Problem(`${folder} is not an assembled site (no index.html and data folder).`);
  if (fs.existsSync(path.join(folder, ".git")) || fs.existsSync(path.join(folder, "viewer.html"))) {
    throw new Problem(`${folder} looks like the repository itself. Lock an assembled copy, such as _site.`);
  }
  let html = fs.readFileSync(index, "utf8");
  if (!html.includes(FLAG)) {
    if (html.split(ANCHOR).length !== 2) throw new Problem(`${index} does not load mapcrypt.js, so it could not ask for the key.`);
    html = html.replace(ANCHOR, `${FLAG}\n${ANCHOR}`);
  }

  const secret = await siteKey(true);
  const plain = filesUnder(data).filter(file => !file.endsWith(".enc"));
  for (const file of plain) await lockFile(file, secret, false);
  writeAtomically(index, html);
  const left = filesUnder(data).filter(file => !file.endsWith(".enc"));
  if (left.length) throw new Problem(`These files are still unlocked: ${left.join(", ")}`);
  console.log(`${folder}: locked ${plain.length} file(s) in data/; index.html now asks for the key.`);
}

function dataFolder(folder) {
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Problem(`No such folder: ${folder}`);
  if (fs.existsSync(path.join(folder, ".git"))) throw new Problem(`${folder} is a whole repository; name its data folder.`);
  return folder;
}

async function unsealCommand(folder) {
  const locked = filesUnder(dataFolder(folder)).filter(file => file.endsWith(".enc"));
  if (!locked.length) return console.log(`${folder}: nothing locked to open.`);
  const keyFor = keyRing(await readKey(false));
  const opened = [];
  for (const file of locked) {                     // open everything before writing anything
    const bytes = new Uint8Array(fs.readFileSync(file));
    try {
      opened.push([file.slice(0, -4), await MapCrypt.decrypt(bytes, await keyFor(MapCrypt.readHeader(bytes)))]);
    } catch (err) {
      throw new Problem(`${file}: ${err.message} Nothing was changed.`);
    }
  }
  for (const [target, plain] of opened) {
    const existing = fs.existsSync(target) ? fs.readFileSync(target) : null;
    if (!existing || !sameBytes(existing, plain)) writeAtomically(target, plain);
  }
  console.log(`${folder}: opened ${opened.length} locked file(s).`);
}

async function sealCommand(folder) {
  const plain = filesUnder(dataFolder(folder)).filter(file => !file.endsWith(".enc"));
  if (!plain.length) return console.log(`${folder}: nothing unlocked to lock.`);
  const passphrase = await readKey(true);
  const keyFor = keyRing(passphrase);
  const secret = await siteKey(false, passphrase);
  let changed = 0;
  for (const file of plain) {
    const bytes = fs.readFileSync(file);
    let current = false;
    if (fs.existsSync(`${file}.enc`)) {
      const locked = new Uint8Array(fs.readFileSync(`${file}.enc`));
      try {
        current = sameBytes(await MapCrypt.decrypt(locked, await keyFor(MapCrypt.readHeader(locked))), bytes);
      } catch (err) { /* locked with another key, or damaged: replace it */ }
    }
    if (!current) {
      writeAtomically(`${file}.enc`, await MapCrypt.encrypt(bytes, secret.key, secret.salt, secret.rounds));
      changed++;
    }
    fs.unlinkSync(file);
  }
  console.log(`${folder}: ${plain.length} file(s) locked, ${changed} of them new or changed.`);
}

async function main(args) {
  const keep = args.includes("--keep");
  const [command, ...rest] = args.filter(a => a !== "--keep");
  if (command === "encrypt" && rest.length) return encryptCommand(rest, keep);
  if (command === "decrypt" && rest.length) return decryptCommand(rest);
  if (command === "site" && rest.length === 1) return siteCommand(rest[0]);
  if (command === "unseal" && rest.length === 1) return unsealCommand(rest[0]);
  if (command === "seal" && rest.length === 1) return sealCommand(rest[0]);
  throw new Problem(fs.readFileSync(__filename, "utf8").split("*/")[0].split("\n").slice(2).map(l => l.replace(/^ \* ?/, "")).join("\n").trim());
}

main(process.argv.slice(2)).catch(err => {
  console.error(err instanceof Problem ? `error: ${err.message}` : err);
  process.exitCode = 1;
});
