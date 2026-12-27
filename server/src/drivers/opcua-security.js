// OPC UA SecureConversation cryptography (Part 6, 6.7) and Fieldscope's own
// application certificate. Used by the client, and by the simulator as a server.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export const POLICY = 'http://opcfoundation.org/UA/SecurityPolicy#';
const { RSA_PKCS1_OAEP_PADDING, RSA_PKCS1_PADDING, RSA_PKCS1_PSS_PADDING } = crypto.constants;

// Basic128Rsa15 and Basic256 are deprecated as insecure, so they are left out.
const OAEP_SHA1 = { oaep: 'sha1', overhead: 42, encryptionUri: 'http://www.w3.org/2001/04/xmlenc#rsa-oaep' };
const OAEP_SHA256 = { oaep: 'sha256', overhead: 66, encryptionUri: 'http://opcfoundation.org/UA/security/rsa-oaep-sha2-256' };
const PKCS1 = { sign: { padding: RSA_PKCS1_PADDING }, signatureUri: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256' };
const PSS = { sign: { padding: RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signatureUri: 'http://opcfoundation.org/UA/security/rsa-pss-sha2-256' };
export const POLICIES = {
  Aes128_Sha256_RsaOaep: { ...OAEP_SHA1, ...PKCS1, aes: 16 },
  Basic256Sha256: { ...OAEP_SHA1, ...PKCS1, aes: 32 },
  Aes256_Sha256_RsaPss: { ...OAEP_SHA256, ...PSS, aes: 32 },
};
export const policyName = (uri) => (uri?.startsWith(POLICY) ? uri.slice(POLICY.length) : uri ?? null);

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const field = (b) => (b ? Buffer.concat([u32(b.length), b]) : u32(-1));
const keyBytes = (key) => key.asymmetricKeyDetails.modulusLength / 8;
const sha1 = (b) => crypto.createHash('sha1').update(b).digest();
const broken = () => new Error('the encrypted message could not be verified');

export const thumbprint = (der) => sha1(der).toString('hex').toUpperCase();

// The certificate field may hold a chain. The first one is the application's.
export function leafCertificate(der) {
  if (der?.length > 4 && der[0] === 0x30 && der[1] === 0x82) return der.subarray(0, 4 + der.readUInt16BE(2));
  return der;
}
export function publicKeyOf(der) {
  const key = new crypto.X509Certificate(leafCertificate(der)).publicKey;
  if (key.asymmetricKeyType !== 'rsa') throw new Error('the certificate does not use an RSA key');
  return key;
}

export const sign = (policy, data, key) => crypto.sign('sha256', data, { key, ...policy.sign });
export const verify = (policy, data, key, signature) => crypto.verify('sha256', data, { key, ...policy.sign }, signature);

export function encrypt(policy, plain, key) {
  const step = keyBytes(key) - policy.overhead;
  const out = [];
  for (let i = 0; i < plain.length; i += step) {
    out.push(crypto.publicEncrypt({ key, padding: RSA_PKCS1_OAEP_PADDING, oaepHash: policy.oaep }, plain.subarray(i, i + step)));
  }
  return Buffer.concat(out);
}
export function decrypt(policy, data, key) {
  const step = keyBytes(key);
  const out = [];
  for (let i = 0; i < data.length; i += step) {
    out.push(crypto.privateDecrypt({ key, padding: RSA_PKCS1_OAEP_PADDING, oaepHash: policy.oaep }, data.subarray(i, i + step)));
  }
  return Buffer.concat(out);
}

// PaddingSize, the padding, and a high size byte when the block exceeds 256.
function padding(length, block, wide) {
  const pad = (block - ((length + (wide ? 2 : 1)) % block)) % block;
  return Buffer.concat([Buffer.alloc(pad + 1, pad & 0xff), wide ? Buffer.from([pad >> 8]) : Buffer.alloc(0)]);
}
function unpad(data, wide) {
  const end = data.length - (wide ? 2 : 1);
  if (end < 0) throw broken();
  const pad = wide ? (data[end + 1] << 8) | data[end] : data[end];
  if (pad > end) throw broken();
  return data.subarray(0, end - pad);
}

// An OpenSecureChannel message, which is always signed and encrypted with RSA.
export function sealOpen({ policyUri, channel = 0, plain, certificate, privateKey, peerCertificate }) {
  const policy = POLICIES[policyName(policyUri)];
  const peer = publicKeyOf(peerCertificate);
  const security = Buffer.concat([
    u32(channel), field(Buffer.from(policyUri)), field(certificate), field(sha1(leafCertificate(peerCertificate))),
  ]);
  const block = keyBytes(peer) - policy.overhead;
  const signature = keyBytes(privateKey);
  const padded = Buffer.concat([plain, padding(plain.length + signature, block, keyBytes(peer) > 256)]);
  const size = 8 + security.length + ((padded.length + signature) / block) * keyBytes(peer);
  const head = Buffer.concat([Buffer.from('OPNF'), u32(size), security]);
  return Buffer.concat([head, encrypt(policy, Buffer.concat([padded, sign(policy, Buffer.concat([head, padded]), privateKey)]), peer)]);
}

// `offset` is where the encrypted part starts. Returns the sequence header and body.
export function unsealOpen({ policyUri, message, offset, privateKey, peerCertificate }) {
  const policy = POLICIES[policyName(policyUri)];
  const peer = publicKeyOf(peerCertificate);
  let data;
  try { data = decrypt(policy, message.subarray(offset), privateKey); } catch { throw broken(); }
  const cut = data.length - keyBytes(peer);
  if (cut < 0 || !verify(policy, Buffer.concat([message.subarray(0, offset), data.subarray(0, cut)]), peer, data.subarray(cut))) throw broken();
  return unpad(data.subarray(0, cut), keyBytes(privateKey) > 256);
}

function pSha256(secret, seed, length) {
  const hmac = (d) => crypto.createHmac('sha256', secret).update(d).digest();
  const out = [];
  let a = seed;
  for (let n = 0; n < length; n += 32) {
    a = hmac(a);
    out.push(hmac(Buffer.concat([a, seed])));
  }
  return Buffer.concat(out).subarray(0, length);
}

// Keys that protect what the owner of `ownNonce` sends.
export function deriveKeys(policyUri, ownNonce, peerNonce) {
  const { aes } = POLICIES[policyName(policyUri)];
  const k = pSha256(peerNonce, ownNonce, 32 + aes + 16);
  return { sign: k.subarray(0, 32), encrypt: k.subarray(32, 32 + aes), iv: k.subarray(32 + aes) };
}

const hmac = (keys, data) => crypto.createHmac('sha256', keys.sign).update(data).digest();

// `head` is everything between the 8-byte message header and the sequence header.
export function seal({ type, head, plain, keys, encrypted }) {
  const body = encrypted ? Buffer.concat([plain, padding(plain.length + 32, 16, false)]) : plain;
  const start = Buffer.concat([Buffer.from(type), u32(8 + head.length + body.length + 32), head]);
  const data = Buffer.concat([body, hmac(keys, Buffer.concat([start, body]))]);
  if (!encrypted) return Buffer.concat([start, data]);
  const cipher = crypto.createCipheriv(`aes-${keys.encrypt.length * 8}-cbc`, keys.encrypt, keys.iv).setAutoPadding(false);
  return Buffer.concat([start, cipher.update(data), cipher.final()]);
}

export function unseal({ message, offset, keys, encrypted }) {
  let data = message.subarray(offset);
  if (encrypted) {
    if (data.length % 16) throw broken();
    const decipher = crypto.createDecipheriv(`aes-${keys.encrypt.length * 8}-cbc`, keys.encrypt, keys.iv).setAutoPadding(false);
    data = Buffer.concat([decipher.update(data), decipher.final()]);
  }
  const cut = data.length - 32;
  if (cut < 0 || !crypto.timingSafeEqual(hmac(keys, Buffer.concat([message.subarray(0, offset), data.subarray(0, cut)])), data.subarray(cut))) throw broken();
  return encrypted ? unpad(data.subarray(0, cut), false) : data.subarray(0, cut);
}

// ---- application certificate ---------------------------------------------------
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const seq = (...p) => der(0x30, ...p);
const set = (...p) => der(0x31, ...p);
const octets = (b) => der(0x04, b);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);
function oid(text) {
  const [a, b, ...rest] = text.split('.').map(Number);
  const out = [a * 40 + b];
  for (let n of rest) {
    const chunk = [n & 0x7f];
    while ((n = Math.floor(n / 128))) chunk.unshift((n & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return der(0x06, Buffer.from(out));
}
// RFC 5280: UTCTime until 2049, GeneralizedTime after.
function time(date) {
  const t = date.toISOString().replace(/[-:T]|\.\d+/g, '');
  return date.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(t.slice(2))) : der(0x18, Buffer.from(t));
}
const extension = (id, critical, value) => seq(oid(id), critical ? TRUE : Buffer.alloc(0), octets(value));

// A self-signed certificate with the fields Part 6, 6.2.2 requires.
export async function createCertificate({ name, uri, host, years = 10, bits = 2048, now = Date.now() }) {
  const { publicKey, privateKey } = await promisify(crypto.generateKeyPair)('rsa', { modulusLength: bits });
  const algorithm = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const attribute = (id, value) => set(seq(oid(id), der(0x0c, Buffer.from(value))));
  const subject = seq(attribute('2.5.4.10', 'Fieldscope'), attribute('2.5.4.3', name));
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = sha1(publicKey.export({ type: 'pkcs1', format: 'der' }));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, without a leading zero
  const end = new Date(now);
  end.setUTCFullYear(end.getUTCFullYear() + years);
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial), algorithm, subject,
    seq(time(new Date(now - 86400000)), time(end)), // a day of slack for clocks that differ
    subject, spki,
    der(0xa3, seq(
      extension('2.5.29.14', false, octets(keyId)),
      extension('2.5.29.35', false, seq(der(0x80, keyId))),
      extension('2.5.29.19', true, seq()),
      // digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment, keyCertSign
      extension('2.5.29.15', true, der(0x03, Buffer.from([2, 0xf4]))),
      extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'), oid('1.3.6.1.5.5.7.3.2'))),
      extension('2.5.29.17', false, seq(der(0x86, Buffer.from(uri)), der(0x82, Buffer.from(host)))),
    )),
  );
  const signature = crypto.sign('sha256', body, privateKey);
  return { certificate: seq(body, algorithm, der(0x03, Buffer.from([0]), signature)), privateKey };
}

const loading = new Map();

// Servers have to trust this certificate once, so it is created on first use
// and kept. The private key never leaves this computer.
export function clientIdentity(dir) {
  if (!loading.has(dir)) {
    const p = loadIdentity(dir);
    loading.set(dir, p);
    p.catch(() => loading.delete(dir));
  }
  return loading.get(dir);
}

async function loadIdentity(dir) {
  const file = path.join(dir, 'opcua-client.pem');
  if (!fs.existsSync(file)) {
    const host = os.hostname().replace(/[^\x21-\x7e]/g, '-').slice(0, 40) || 'localhost';
    const made = await createCertificate({ name: `Fieldscope@${host}`, uri: `urn:fieldscope:${crypto.randomUUID()}`, host });
    const pem = `-----BEGIN CERTIFICATE-----\n${made.certificate.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
    fs.mkdirSync(dir, { recursive: true });
    // Written in full before it gets its name, so a crash cannot leave half a file.
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, pem + made.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  try {
    const pem = fs.readFileSync(file, 'utf8');
    const cert = new crypto.X509Certificate(pem);
    return {
      certificate: cert.raw,
      privateKey: crypto.createPrivateKey(pem.slice(pem.indexOf('-----BEGIN PRIVATE KEY'))),
      uri: /URI:(urn:fieldscope:[0-9a-f-]+)/.exec(cert.subjectAltName)[1],
      name: /CN=(.+)/.exec(cert.subject)[1],
      thumbprint: thumbprint(cert.raw),
    };
  } catch (err) {
    throw new Error(`Fieldscope's OPC UA certificate in ${file} cannot be read (${err.message}). Restore it, or delete it to create a new one.`);
  }
}
