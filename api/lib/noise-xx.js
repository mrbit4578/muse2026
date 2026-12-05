// Noise_XX_25519_AESGCM_SHA256 for the Muse gateway tunnel (wss://hatch.metaaivm.com/v1/noise).
// Implemented on node:crypto so the router keeps zero runtime dependencies.
// Spec: https://noiseprotocol.org/noise.html — pattern XX, cipher AESGCM, hash SHA256, DH 25519.
'use strict';

const crypto = require('crypto');

const PROTOCOL_NAME = Buffer.from('Noise_XX_25519_AESGCM_SHA256', 'utf8');
const HASHLEN = 32;
const TAGLEN = 16;
const DHLEN = 32;

function sha256(...parts) {
  const h = crypto.createHash('sha256');
  for (const part of parts) h.update(part);
  return h.digest();
}

// HKDF as used by Noise: HMAC-SHA256 based, two 32-byte outputs.
function hkdf(chainingKey, inputKeyMaterial) {
  const tempKey = crypto.createHmac('sha256', chainingKey).update(inputKeyMaterial).digest();
  const first = crypto.createHmac('sha256', tempKey).update(Buffer.from([0x01])).digest();
  const second = crypto.createHmac('sha256', tempKey)
    .update(Buffer.concat([first, Buffer.from([0x02])]))
    .digest();
  return [first, second];
}

function generateKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { publicKey, privateKey, raw };
}

function publicKeyFromRaw(raw) {
  if (raw.length !== DHLEN) throw new Error(`X25519 public key must be ${DHLEN} bytes`);
  return crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'X25519', x: raw.toString('base64url') },
    format: 'jwk'
  });
}

function dh(privateKey, peerRaw) {
  return crypto.diffieHellman({ privateKey, publicKey: publicKeyFromRaw(peerRaw) });
}

// Noise §12.4: the AESGCM nonce is 4 zero bytes followed by a 64-bit BIG-endian counter.
function nonceBytes(counter) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(counter), 4);
  return nonce;
}

function aeadEncrypt(key, counter, associatedData, plaintext) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonceBytes(counter));
  cipher.setAAD(associatedData);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function aeadDecrypt(key, counter, associatedData, ciphertext) {
  if (ciphertext.length < TAGLEN) throw new Error('Noise ciphertext is shorter than the tag');
  const body = ciphertext.subarray(0, ciphertext.length - TAGLEN);
  const tag = ciphertext.subarray(ciphertext.length - TAGLEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonceBytes(counter));
  decipher.setAAD(associatedData);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

class NoiseXX {
  constructor({ initiator, keypair } = {}) {
    this.initiator = initiator !== false;
    this.s = keypair || generateKeypair();
    this.e = null;
    this.rs = null;
    this.re = null;
    this.h = PROTOCOL_NAME.length <= HASHLEN
      ? Buffer.concat([PROTOCOL_NAME, Buffer.alloc(HASHLEN - PROTOCOL_NAME.length)])
      : sha256(PROTOCOL_NAME);
    this.ck = Buffer.from(this.h);
    // HandshakeState.Initialize mixes the prologue (empty here) into h.
    this.mixHash(Buffer.alloc(0));
    this.k = null;
    this.n = 0;
    this.complete = false;
    this.sendKey = null;
    this.receiveKey = null;
    this.sendCounter = 0;
    this.receiveCounter = 0;
  }

  mixHash(data) {
    this.h = sha256(this.h, data);
  }

  mixKey(ikm) {
    const [chainingKey, key] = hkdf(this.ck, ikm);
    this.ck = chainingKey;
    this.k = key;
    this.n = 0;
  }

  encryptAndHash(plaintext) {
    if (this.k) {
      const ciphertext = aeadEncrypt(this.k, this.n, this.h, plaintext);
      this.n += 1;
      this.mixHash(ciphertext);
      return ciphertext;
    }
    this.mixHash(plaintext);
    return plaintext;
  }

  decryptAndHash(ciphertext) {
    if (this.k) {
      const plaintext = aeadDecrypt(this.k, this.n, this.h, ciphertext);
      this.n += 1;
      this.mixHash(ciphertext);
      return plaintext;
    }
    this.mixHash(ciphertext);
    return ciphertext;
  }

  split() {
    const [first, second] = hkdf(this.ck, Buffer.alloc(0));
    const initiatorSends = first;
    this.sendKey = this.initiator ? initiatorSends : second;
    this.receiveKey = this.initiator ? second : initiatorSends;
    this.sendCounter = 0;
    this.receiveCounter = 0;
    this.complete = true;
  }

  // Initiator: -> e
  writeFirst() {
    if (!this.initiator) throw new Error('writeFirst is initiator-only');
    this.e = generateKeypair();
    this.mixHash(this.e.raw);
    return Buffer.concat([this.e.raw, this.encryptAndHash(Buffer.alloc(0))]);
  }

  // Responder: <- e
  readFirst(message) {
    if (this.initiator) throw new Error('readFirst is responder-only');
    if (message.length < DHLEN) throw new Error('Noise message 1 is too short');
    this.re = message.subarray(0, DHLEN);
    this.mixHash(this.re);
    this.decryptAndHash(message.subarray(DHLEN));
  }

  // Responder: -> e, ee, s, es
  writeSecond() {
    if (this.initiator) throw new Error('writeSecond is responder-only');
    this.e = generateKeypair();
    this.mixHash(this.e.raw);
    this.mixKey(dh(this.e.privateKey, this.re));
    const encryptedStatic = this.encryptAndHash(this.s.raw);
    this.mixKey(dh(this.s.privateKey, this.re));
    const payload = this.encryptAndHash(Buffer.alloc(0));
    return Buffer.concat([this.e.raw, encryptedStatic, payload]);
  }

  // Initiator: <- e, ee, s, es
  readSecond(message) {
    if (!this.initiator) throw new Error('readSecond is initiator-only');
    if (message.length < DHLEN + DHLEN + TAGLEN + TAGLEN) throw new Error('Noise message 2 is too short');
    this.re = message.subarray(0, DHLEN);
    this.mixHash(this.re);
    this.mixKey(dh(this.e.privateKey, this.re));
    this.rs = this.decryptAndHash(message.subarray(DHLEN, DHLEN + DHLEN + TAGLEN));
    this.mixKey(dh(this.e.privateKey, this.rs));
    this.decryptAndHash(message.subarray(DHLEN + DHLEN + TAGLEN));
  }

  // Initiator: -> s, se
  writeThird() {
    if (!this.initiator) throw new Error('writeThird is initiator-only');
    const encryptedStatic = this.encryptAndHash(this.s.raw);
    this.mixKey(dh(this.s.privateKey, this.re));
    const payload = this.encryptAndHash(Buffer.alloc(0));
    return Buffer.concat([encryptedStatic, payload]);
  }

  // Responder: -> s, se
  readThird(message) {
    if (this.initiator) throw new Error('readThird is responder-only');
    if (message.length < DHLEN + TAGLEN + TAGLEN) throw new Error('Noise message 3 is too short');
    this.rs = this.decryptAndHash(message.subarray(0, DHLEN + TAGLEN));
    this.mixKey(dh(this.e.privateKey, this.rs));
    this.decryptAndHash(message.subarray(DHLEN + TAGLEN));
  }

  encrypt(plaintext) {
    if (!this.complete) throw new Error('Noise handshake is not finished');
    const ciphertext = aeadEncrypt(this.sendKey, this.sendCounter, Buffer.alloc(0), plaintext);
    this.sendCounter += 1;
    return ciphertext;
  }

  decrypt(ciphertext) {
    if (!this.complete) throw new Error('Noise handshake is not finished');
    const plaintext = aeadDecrypt(this.receiveKey, this.receiveCounter, Buffer.alloc(0), ciphertext);
    this.receiveCounter += 1;
    return plaintext;
  }
}

module.exports = {
  NoiseXX,
  PROTOCOL_NAME: PROTOCOL_NAME.toString('utf8'),
  generateKeypair,
  sha256,
  hkdf
};
