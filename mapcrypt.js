/*
 * Encryption for map data files, shared by the viewer (in the browser) and
 * mapcrypt-cli.js (in Node), so both sides agree byte for byte.
 *
 * A locked file is:
 *     "MYMAPS1\n"  8 bytes    marks the format
 *     iterations   4 bytes    PBKDF2 rounds, big-endian
 *     salt         16 bytes
 *     nonce        12 bytes   random, new for every file
 *     ciphertext              AES-256-GCM, with the first 28 bytes authenticated
 *
 * The key is derived from what you type with PBKDF2-HMAC-SHA-256. Anyone can
 * download a locked file and try keys against it for as long as they like, so
 * its safety rests entirely on the key being long and hard to guess.
 *
 * Uses only the platform's WebCrypto, which browsers offer on https pages and
 * on localhost.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MapCrypt = api;
})(typeof self !== "undefined" ? self : globalThis, function (root) {
  "use strict";

  const MAGIC = new TextEncoder().encode("MYMAPS1\n");
  const HEADER = MAGIC.length + 4 + 16;      // authenticated but not secret
  const NONCE = 12;
  const DEFAULT_ITERATIONS = 600000;
  const MIN_ITERATIONS = 1000;
  const MAX_ITERATIONS = 10000000;           // a hostile file must not be able to stall the page

  class WrongKey extends Error {
    constructor() {
      super("That key does not open this file.");
      this.name = "WrongKey";
    }
  }

  function platform() {
    const c = root.crypto && root.crypto.subtle ? root.crypto
      : typeof require === "function" ? require("node:crypto").webcrypto : null;
    if (!c || !c.subtle) throw new Error("Encryption is not available here: the page must be opened over https (or on localhost).");
    return c;
  }

  const utf8 = text => new TextEncoder().encode(text);
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

  // The salt for a site, from any stable name for it. It is not secret; it only
  // has to stay the same between builds so a remembered key keeps working.
  async function saltFor(id) {
    const digest = await platform().subtle.digest("SHA-256", utf8(`mymaps-mirror salt: ${id}`));
    return new Uint8Array(digest).slice(0, 16);
  }

  // The key cannot be read back out, only used.
  async function deriveKey(passphrase, salt, iterations = DEFAULT_ITERATIONS) {
    const c = platform();
    const material = await c.subtle.importKey("raw", utf8(String(passphrase).normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
    return c.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material,
      { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }

  function isEncrypted(bytes) {
    return bytes.length >= HEADER + NONCE + 16 && MAGIC.every((b, i) => bytes[i] === b);
  }

  // -> { iterations, salt, id }: id names the key this file needs (same salt and rounds, same key).
  function readHeader(bytes) {
    if (!isEncrypted(bytes)) throw new Error("This is not a locked map file.");
    const iterations = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(MAGIC.length);
    if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) throw new Error("This locked map file is damaged.");
    const salt = bytes.slice(MAGIC.length + 4, HEADER);
    return { iterations, salt, id: `${hex(salt)}:${iterations}` };
  }

  async function encrypt(plain, key, salt, iterations = DEFAULT_ITERATIONS) {
    const c = platform();
    if (salt.length !== 16) throw new Error("The salt must be 16 bytes.");
    const out = new Uint8Array(HEADER + NONCE + plain.length + 16);
    out.set(MAGIC);
    new DataView(out.buffer).setUint32(MAGIC.length, iterations);
    out.set(salt, MAGIC.length + 4);
    const nonce = c.getRandomValues(new Uint8Array(NONCE));
    out.set(nonce, HEADER);
    const sealed = await c.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: out.slice(0, HEADER) }, key, plain);
    out.set(new Uint8Array(sealed), HEADER + NONCE);
    return out;
  }

  // Throws WrongKey if the key is wrong or the file was altered: the two cannot be told apart.
  async function decrypt(bytes, key) {
    readHeader(bytes);
    try {
      const plain = await platform().subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(HEADER, HEADER + NONCE), additionalData: bytes.slice(0, HEADER) },
        key, bytes.slice(HEADER + NONCE));
      return new Uint8Array(plain);
    } catch (err) {
      throw new WrongKey();
    }
  }

  return { DEFAULT_ITERATIONS, WrongKey, saltFor, deriveKey, isEncrypted, readHeader, encrypt, decrypt };
});
