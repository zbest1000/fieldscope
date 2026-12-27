// Read-only OPC UA binary client: UACP + SecureConversation (with or
// without encryption) + the Session, View and Attribute services needed to list and read
// variables. It has no Write or Call service.

import crypto from 'node:crypto';
import { tcpConnect, tcpRequest } from '../transport/transport.js';
import {
  POLICY, POLICIES, policyName, publicKeyOf, leafCertificate, thumbprint,
  encrypt, sign, verify, sealOpen, unsealOpen, deriveKeys, seal, unseal,
} from './opcua-security.js';

const MAX_MESSAGE = 16 * 1024 * 1024;

const STATUS = {
  0x80010000: 'Bad_UnexpectedError',
  0x80020000: 'Bad_InternalError',
  0x80030000: 'Bad_OutOfMemory',
  0x80040000: 'Bad_ResourceUnavailable',
  0x80050000: 'Bad_CommunicationError',
  0x80080000: 'Bad_EncodingLimitsExceeded',
  0x800a0000: 'Bad_Timeout',
  0x800b0000: 'Bad_ServiceUnsupported',
  0x800d0000: 'Bad_ServerNotConnected',
  0x800e0000: 'Bad_ServerHalted',
  0x80100000: 'Bad_TooManyOperations',
  0x80120000: 'Bad_CertificateInvalid',
  0x80130000: 'Bad_SecurityChecksFailed',
  0x80140000: 'Bad_CertificateTimeInvalid',
  0x80160000: 'Bad_CertificateHostNameInvalid',
  0x80170000: 'Bad_CertificateUriInvalid',
  0x80180000: 'Bad_CertificateUseNotAllowed',
  0x801a0000: 'Bad_CertificateUntrusted',
  0x801f0000: 'Bad_UserAccessDenied',
  0x80200000: 'Bad_IdentityTokenInvalid',
  0x80210000: 'Bad_IdentityTokenRejected',
  0x80310000: 'Bad_NoCommunication',
  0x80320000: 'Bad_WaitingForInitialData',
  0x80330000: 'Bad_NodeIdInvalid',
  0x80340000: 'Bad_NodeIdUnknown',
  0x80350000: 'Bad_AttributeIdInvalid',
  0x803a0000: 'Bad_NotReadable',
  0x80540000: 'Bad_SecurityModeRejected',
  0x80550000: 'Bad_SecurityPolicyRejected',
  0x80560000: 'Bad_TooManySessions',
  0x807d0000: 'Bad_TcpServerTooBusy',
  0x807e0000: 'Bad_TcpMessageTypeInvalid',
  0x807f0000: 'Bad_TcpSecureChannelUnknown',
  0x80800000: 'Bad_TcpMessageTooLarge',
  0x80810000: 'Bad_TcpNotEnoughResources',
  0x80820000: 'Bad_TcpInternalError',
  0x80830000: 'Bad_TcpEndpointUrlInvalid — the server rejected the endpoint URL',
  0x80890000: 'Bad_ConfigurationError',
  0x808a0000: 'Bad_NotConnected',
  0x808b0000: 'Bad_DeviceFailure',
  0x808c0000: 'Bad_SensorFailure',
  0x808d0000: 'Bad_OutOfService',
  0x80b90000: 'Bad_ResponseTooLarge',
  0x810d0000: 'Bad_CertificateChainIncomplete',
  0x80be0000: 'Bad_ProtocolVersionUnsupported',
};

export function statusText(code) {
  return STATUS[code >>> 0] || `0x${(code >>> 0).toString(16).padStart(8, '0')}`;
}
const isBad = (code) => code >>> 30 === 2;

export class UaError extends Error {
  constructor(message, { status = 0, reason = null, kind = 'protocol' } = {}) {
    super(message);
    Object.assign(this, { status: status >>> 0, reason, kind });
  }
}

// ---- writing ----------------------------------------------------------------
export const u8 = (n) => Buffer.from([n & 0xff]);
export const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
export const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
export const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
export const f64 = (n) => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
export const bytes = (b) => (b == null ? i32(-1) : Buffer.concat([i32(b.length), b]));
export const str = (s) => bytes(s == null ? null : Buffer.from(s, 'utf8'));
export const array = (items) => Buffer.concat([i32(items.length), ...items]);
export const typeId = (id) => Buffer.concat([u8(1), u8(0), u16(id)]);
const NULL_NODE = Buffer.from([0, 0]);
const NULL_EXTENSION = Buffer.from([0, 0, 0]);
const NO_SIGNATURE = Buffer.concat([str(null), bytes(null)]);

// GUID text → the mixed-endian layout OPC UA uses.
function guidBytes(text) {
  const h = Buffer.from(text.replace(/-/g, ''), 'hex');
  return Buffer.concat([h.subarray(0, 4).reverse(), h.subarray(4, 6).reverse(), h.subarray(6, 8).reverse(), h.subarray(8)]);
}

// "ns=2;s=Boiler.Temp" → binary NodeId.
export function encodeNodeId(text) {
  const m = /^(?:ns=(\d+);)?([isgb])=(.+)$/s.exec(text.trim());
  const ns = Number(m?.[1] ?? 0);
  const bad = () => new UaError(`"${text}" is not a node ID. Use a form like ns=2;s=Boiler.Temperature or i=2258`, { kind: 'input' });
  if (!m || ns > 0xffff) throw bad();
  const [, , kind, id] = m;
  if (kind === 'i') {
    if (!/^\d+$/.test(id) || Number(id) > 0xffffffff) throw bad();
    return Buffer.concat([u8(2), u16(ns), u32(Number(id))]);
  }
  if (kind === 's') return Buffer.concat([u8(3), u16(ns), str(id)]);
  if (kind === 'g') {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw bad();
    return Buffer.concat([u8(4), u16(ns), guidBytes(id)]);
  }
  return Buffer.concat([u8(5), u16(ns), bytes(Buffer.from(id, 'base64'))]);
}

// ---- reading ----------------------------------------------------------------
const TYPE_NAMES = [null, 'Boolean', 'SByte', 'Byte', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64', 'Float', 'Double', 'String', 'DateTime', 'Guid', 'ByteString', 'XmlElement', 'NodeId', 'ExpandedNodeId', 'StatusCode', 'QualifiedName', 'LocalizedText', 'ExtensionObject', 'DataValue', 'Variant', 'DiagnosticInfo'];

export class Reader {
  constructor(buf, offset = 0) { this.buf = buf; this.o = offset; }

  take(n) {
    if (n < 0 || this.o + n > this.buf.length) throw new UaError('the server sent a malformed message');
    const part = this.buf.subarray(this.o, this.o + n);
    this.o += n;
    return part;
  }
  u8() { return this.take(1)[0]; }
  u16() { return this.take(2).readUInt16LE(); }
  u32() { return this.take(4).readUInt32LE(); }
  i32() { return this.take(4).readInt32LE(); }
  f64() { return this.take(8).readDoubleLE(); }
  bytes() { const n = this.i32(); return n < 0 ? null : this.take(n); }
  str() { return this.bytes()?.toString('utf8') ?? null; }
  array(read) {
    const n = this.i32();
    // Every element takes at least one byte, so a larger count is corrupt.
    if (n > this.buf.length - this.o) throw new UaError('the server sent a malformed message');
    const out = [];
    for (let i = 0; i < n; i++) out.push(read(this));
    return out;
  }

  dateTime() {
    const ticks = this.take(8).readBigInt64LE(); // 100 ns since 1601
    if (ticks <= 0n) return null;
    const date = new Date(Number(ticks / 10000n - 11644473600000n));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  guid() {
    const b = this.take(16);
    const h = Buffer.concat([Buffer.from(b.subarray(0, 4)).reverse(), Buffer.from(b.subarray(4, 6)).reverse(), Buffer.from(b.subarray(6, 8)).reverse(), b.subarray(8)]).toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  // Also reads ExpandedNodeId, whose extra fields are flagged in the first byte.
  nodeId() {
    const enc = this.u8();
    const kind = enc & 0x3f;
    let ns = 0;
    let id;
    if (kind === 0) id = `i=${this.u8()}`;
    else if (kind === 1) { ns = this.u8(); id = `i=${this.u16()}`; }
    else if (kind > 5) throw new UaError('the server sent a malformed message');
    else {
      ns = this.u16();
      id = kind === 2 ? `i=${this.u32()}` : kind === 3 ? `s=${this.str() ?? ''}` : kind === 4 ? `g=${this.guid()}` : `b=${this.bytes()?.toString('base64') ?? ''}`;
    }
    const uri = enc & 0x80 ? this.str() : null;
    const server = enc & 0x40 ? this.u32() : 0;
    const text = `${uri ? `nsu=${uri};` : ns ? `ns=${ns};` : ''}${id}`;
    return server ? `svr=${server};${text}` : text;
  }

  qualifiedName() { this.u16(); return this.str(); }
  localizedText() {
    const enc = this.u8();
    if (enc & 1) this.str();
    return enc & 2 ? this.str() : null;
  }

  extensionObject() {
    const type = this.nodeId();
    if (this.u8()) this.bytes();
    return `<structure ${type}>`;
  }

  diagnosticInfo(depth = 0) {
    if (depth > 20) throw new UaError('the server sent a malformed message');
    const enc = this.u8();
    for (const bit of [1, 2, 8, 4]) if (enc & bit) this.i32();
    if (enc & 16) this.str();
    if (enc & 32) this.u32();
    if (enc & 64) this.diagnosticInfo(depth + 1);
    return '<diagnostics>';
  }

  dataValue(depth = 0) {
    const enc = this.u8();
    const v = enc & 1 ? this.variant(depth + 1) : { type: null, value: null };
    const status = enc & 2 ? this.u32() : 0;
    const time = enc & 4 ? this.dateTime() : null;
    if (enc & 16) this.u16();
    if (enc & 8) this.dateTime();
    if (enc & 32) this.u16();
    return { ...v, status, time };
  }

  scalar(type, depth) {
    switch (type) {
      case 1: return this.u8() !== 0;
      case 2: return this.take(1).readInt8();
      case 3: return this.u8();
      case 4: return this.take(2).readInt16LE();
      case 5: return this.u16();
      case 6: return this.i32();
      case 7: return this.u32();
      case 8: return bigNumber(this.take(8).readBigInt64LE());
      case 9: return bigNumber(this.take(8).readBigUInt64LE());
      case 10: return finite(Number(this.take(4).readFloatLE().toPrecision(7)));
      case 11: return finite(this.f64());
      case 12: case 16: return this.str();
      case 13: return this.dateTime();
      case 14: return this.guid();
      case 15: { const b = this.bytes(); return b && `0x${b.toString('hex')}`; }
      case 17: case 18: return this.nodeId();
      case 19: { const c = this.u32(); return c ? statusText(c) : 'Good'; }
      case 20: return this.qualifiedName();
      case 21: return this.localizedText();
      case 22: return this.extensionObject();
      case 23: return this.dataValue(depth).value;
      case 24: return this.variant(depth + 1).value;
      case 25: return this.diagnosticInfo();
      default: throw new UaError(`the server sent an unknown data type (${type})`);
    }
  }

  variant(depth = 0) {
    if (depth > 20) throw new UaError('the server sent a malformed message');
    const enc = this.u8();
    const id = enc & 0x3f;
    if (id === 0) return { type: null, value: null };
    if (!(enc & 0x80)) return { type: TYPE_NAMES[id] || `type ${id}`, value: this.scalar(id, depth) };
    const value = this.array(() => this.scalar(id, depth));
    const dims = enc & 0x40 ? this.array((r) => r.i32()) : [value.length];
    return { type: `${TYPE_NAMES[id]}[${dims.join('×')}]`, value };
  }
}

// JSON cannot carry these, so keep them as text.
const finite = (n) => (Number.isFinite(n) ? n : String(n));
const bigNumber = (n) => (Number.isSafeInteger(Number(n)) ? Number(n) : String(n));

// ---- messages ---------------------------------------------------------------
const frame = (type, body) => Buffer.concat([Buffer.from(`${type}F`, 'latin1'), u32(8 + body.length), body]);

export function buildHello(endpointUrl) {
  return frame('HEL', Buffer.concat([u32(0), u32(65536), u32(65536), u32(0), u32(0), str(endpointUrl)]));
}

// True once the last chunk has arrived. A nonsensical size also ends the wait;
// the parser then reports it.
export function messageComplete(buf) {
  let o = 0;
  while (buf.length - o >= 8) {
    const size = buf.readUInt32LE(o + 4);
    if (size < 8 || size > MAX_MESSAGE || o > MAX_MESSAGE) return true;
    if (buf.length - o < size) return false;
    if (buf[o + 3] !== 0x43 /* C: more chunks follow */) return true;
    o += size;
  }
  return false;
}

function errorFrom(buf) {
  const r = new Reader(buf, 8);
  const status = r.u32();
  const reason = r.str();
  return new UaError(`${statusText(status)}${reason ? ` — ${reason}` : ''}`, { status, reason });
}

// Joins the chunks of a MSG response, without their headers.
function messageBody(buf, keys) {
  const parts = [];
  for (let o = 0; o < buf.length;) {
    const r = new Reader(buf, o);
    const type = r.take(3).toString('latin1');
    const chunk = r.u8();
    const size = r.u32();
    if (type === 'ERR') throw errorFrom(buf.subarray(o));
    if (type !== 'MSG' || size < 24) throw new UaError('the server sent an unexpected message');
    const message = new Reader(buf, o).take(size);
    const plain = keys ? unseal({ message, offset: 16, keys: keys.receive, encrypted: keys.encrypted }) : message.subarray(16);
    if (chunk === 0x41) throw errorFrom(plain); // A: aborted
    parts.push(plain.subarray(8)); // after the sequence number and request ID
    o += size;
  }
  return Buffer.concat(parts);
}

function readResponseHeader(r) {
  r.dateTime();
  r.u32(); // request handle
  const status = r.u32();
  r.diagnosticInfo();
  r.array((x) => x.str());
  r.extensionObject();
  return status;
}

const TOKEN_KINDS = ['anonymous', 'user name', 'certificate', 'issued token'];
const SECURITY_MODES = ['Invalid', 'None', 'Sign', 'SignAndEncrypt'];

function readEndpoint(r) {
  const ep = { endpoint_url: r.str(), server_uri: r.str() };
  r.str(); // product URI
  ep.server_name = r.localizedText();
  r.u32(); r.str(); r.str(); // application type, gateway, discovery profile
  r.array((x) => x.str()); // discovery URLs
  ep.certificate = r.bytes();
  ep.security_mode = SECURITY_MODES[r.u32()] || 'Invalid';
  ep.security_policy = r.str();
  ep.user_tokens = r.array((x) => {
    const t = { policy_id: x.str(), kind: TOKEN_KINDS[x.u32()] || 'unknown' };
    x.str(); x.str(); // issued token type, issuer URL
    return { ...t, security_policy: x.str() };
  });
  ep.transport_profile = r.str();
  ep.security_level = r.u8();
  return ep;
}

// ---- passwords (Part 4, 7.36.2) -------------------------------------------------
function encryptPassword(password, policyUri, certificate, nonce) {
  const policy = POLICIES[policyName(policyUri)];
  if (!policy || !certificate) {
    throw new UaError('this server only accepts the password in a form Fieldscope will not send, because others on the network could read it', { kind: 'login' });
  }
  const secret = Buffer.concat([Buffer.from(password, 'utf8'), nonce || Buffer.alloc(0)]);
  return { data: encrypt(policy, Buffer.concat([u32(secret.length), secret]), publicKeyOf(certificate)), algorithm: policy.encryptionUri };
}

// ---- choosing an endpoint -----------------------------------------------------
const MODES = { None: 1, Sign: 2, SignAndEncrypt: 3 };

function chooseEndpoint(endpoints, security, username) {
  const open = endpoints.find((e) => e.security_mode === 'None');
  // Without encryption, a password is only safe if its token has a policy.
  const exposed = username && !open?.user_tokens.some((t) => t.kind === 'user name' && POLICIES[policyName(t.security_policy)]);
  const secured = endpoints
    .filter((e) => MODES[e.security_mode] > 1 && POLICIES[policyName(e.security_policy)] && e.certificate)
    .sort((a, b) => MODES[b.security_mode] - MODES[a.security_mode] || b.security_level - a.security_level);
  const choice = security === 'none' ? open : security === 'encrypted' ? secured[0] : exposed ? secured[0] || open : open || secured[0];
  if (choice) return choice;
  const offered = [...new Set(endpoints.map((e) => `${policyName(e.security_policy)} (${e.security_mode})`))].join(', ') || 'nothing';
  const wanted = security === 'none' ? 'an unencrypted connection' : security === 'encrypted' ? 'an encryption method Fieldscope supports' : 'a connection type Fieldscope supports';
  throw new UaError(`this server does not offer ${wanted}. It offers: ${offered}`, { kind: 'security' });
}

// Ways a server says that it does not accept the client's certificate.
const DISTRUST = new Set([0x80120000, 0x80130000, 0x80140000, 0x80160000, 0x80170000, 0x80180000, 0x801a0000, 0x810d0000]);

// ---- client -------------------------------------------------------------------
export class UaClient {
  // `identity` returns Fieldscope's certificate; it is only called for an
  // encrypted connection. `known` remembers server certificates. A fixed URL is
  // used exactly as given.
  constructor({ host, port, endpointUrl, timeout = 5000, security = 'automatic', identity, known }) {
    Object.assign(this, { host, port, timeout, security, identity, known });
    this.address = `${host}:${port}`.toLowerCase();
    this.fixedUrl = !!endpointUrl;
    this.endpointUrl = endpointUrl || `opc.tcp://${host}:${port}`;
    this.last = null; // the latest exchange, for the Raw tab
  }

  async exchange(request) {
    let onClose;
    const closed = new Promise((_, reject) => {
      onClose = () => reject(new UaError('the server closed the connection', { kind: 'closed' }));
      this.socket.once('close', onClose);
    });
    try {
      const { data, rttMs } = await Promise.race([
        tcpRequest(this.socket, request, { timeout: this.timeout, isComplete: messageComplete }), closed,
      ]);
      this.last = { tx: request.toString('hex'), rx: data.toString('hex') };
      this.rttMs = rttMs;
      return data;
    } finally {
      this.socket.off('close', onClose);
    }
  }

  // Hello + OpenSecureChannel, encrypted when `endpoint` asks for it.
  async open(endpoint = null) {
    Object.assign(this, { seq: 0, authToken: NULL_NODE, keys: null, endpoint });
    const secure = endpoint && endpoint.security_mode !== 'None';
    if (secure) this.own = await this.identity();
    ({ socket: this.socket } = await tcpConnect(this.host, this.port, this.timeout));
    this.socket.on('error', () => {}); // a late reset must not crash the process
    const ack = await this.exchange(buildHello(this.endpointUrl));
    const kind = ack.toString('latin1', 0, 3);
    if (kind === 'ERR') throw Object.assign(errorFrom(ack), { stage: 'hello' });
    if (kind !== 'ACK') throw new UaError('the port did not answer as an OPC UA server', { kind: 'not-opcua' });

    const seq = ++this.seq;
    const nonce = secure ? crypto.randomBytes(32) : null;
    const plain = Buffer.concat([
      u32(seq), u32(seq), typeId(446), this.requestHeader(seq),
      u32(0), u32(0), u32(secure ? MODES[endpoint.security_mode] : 1), bytes(nonce), u32(600000),
    ]);
    const policyUri = secure ? endpoint.security_policy : `${POLICY}None`;
    const request = secure
      ? sealOpen({ policyUri, plain, certificate: this.own.certificate, privateKey: this.own.privateKey, peerCertificate: endpoint.certificate })
      : frame('OPN', Buffer.concat([u32(0), str(policyUri), bytes(null), bytes(null), plain]));
    let opn;
    try {
      opn = await this.exchange(request);
      if (opn.toString('latin1', 0, 3) === 'ERR') throw errorFrom(opn);
    } catch (err) {
      throw secure ? this.explainDistrust(err, true) : Object.assign(err, { stage: 'channel' });
    }

    let r = new Reader(opn, 12);
    if (r.str() !== policyUri) throw new UaError('the server answered with a different encryption method');
    const peer = r.bytes();
    r.bytes();
    if (secure) {
      if (!peer || !leafCertificate(peer).equals(leafCertificate(endpoint.certificate))) {
        throw new UaError('the server answered with a different certificate than it announced');
      }
      r = new Reader(this.secured(() => unsealOpen({ policyUri, message: opn, offset: r.o, privateKey: this.own.privateKey, peerCertificate: peer })));
    }
    r.take(8);
    r.nodeId();
    const status = readResponseHeader(r);
    if (status) {
      const err = new UaError(statusText(status), { status });
      throw secure ? this.explainDistrust(err) : Object.assign(err, { stage: 'channel' });
    }
    r.u32();
    this.channel = r.u32();
    this.token = r.u32();
    r.dateTime(); r.u32();
    const serverNonce = r.bytes();
    if (secure) {
      if (serverNonce?.length !== 32) throw new UaError('the server sent an invalid key');
      this.keys = {
        send: deriveKeys(policyUri, nonce, serverNonce),
        receive: deriveKeys(policyUri, serverNonce, nonce),
        encrypted: endpoint.security_mode === 'SignAndEncrypt',
      };
    }
    return this;
  }

  secured(work) {
    try { return work(); } catch (err) { throw err instanceof UaError ? err : new UaError(err.message); }
  }

  // Servers often just hang up on a certificate they do not know.
  explainDistrust(err, opening = false) {
    if (!DISTRUST.has(err.status) && !(opening && err.kind === 'closed')) return err;
    const why = err.kind === 'closed' ? 'it closed the connection' : err.message;
    return new UaError(`the server does not trust Fieldscope's certificate yet (${why}). On the server, trust "${this.own.name}" with thumbprint ${this.own.thumbprint}, then try again`, { status: err.status, kind: 'trust' });
  }

  requestHeader(handle) {
    const now = BigInt(Date.now() + 11644473600000) * 10000n;
    const time = Buffer.alloc(8);
    time.writeBigInt64LE(now);
    return Buffer.concat([this.authToken, time, u32(handle), u32(0), str(null), u32(this.timeout), NULL_EXTENSION]);
  }

  async call(service, body) {
    const seq = ++this.seq;
    const head = Buffer.concat([u32(this.channel), u32(this.token)]);
    const plain = Buffer.concat([u32(seq), u32(seq), typeId(service), this.requestHeader(seq), body]);
    const message = this.keys
      ? seal({ type: 'MSGF', head, plain, keys: this.keys.send, encrypted: this.keys.encrypted })
      : frame('MSG', Buffer.concat([head, plain]));
    const answer = await this.exchange(message);
    const r = new Reader(this.secured(() => messageBody(answer, this.keys)));
    const type = r.nodeId();
    const status = readResponseHeader(r);
    // 397 is ServiceFault, which has no body to read.
    if (isBad(status) || type === 'i=397') throw new UaError(statusText(status), { status });
    return r;
  }

  async getEndpoints() {
    const r = await this.call(428, Buffer.concat([str(this.endpointUrl), i32(-1), i32(-1)]));
    return r.array(readEndpoint);
  }

  // Finds a suitable endpoint, connects to it and signs in: anonymously, or
  // with a user name when one is given.
  async signIn({ username, password } = {}) {
    await this.open();
    const endpoint = chooseEndpoint(await this.getEndpoints(), this.security, username);
    // Keep the address the user reached, but use the path the server announced.
    const announced = /^opc\.tcp:\/\/[^/]+(\/.*)$/.exec(endpoint.endpoint_url || '')?.[1];
    if (!this.fixedUrl && announced) this.endpointUrl += announced;
    if (endpoint.certificate) this.checkServer(endpoint.certificate);
    if (endpoint.security_mode !== 'None') {
      this.socket.destroy();
      await this.open(endpoint);
    }
    this.endpoint = endpoint;
    try {
      await this.createSession(endpoint, { username, password });
    } catch (err) {
      throw this.keys ? this.explainDistrust(err) : err;
    }
    // Only now has the server shown that it holds the certificate's key.
    if (this.keys || username) this.known?.remember(this.address, this.serverCertificate);
  }

  checkServer(certificate) {
    const change = this.known?.changed(this.address, certificate);
    if (!change) return;
    throw Object.assign(new UaError(`the certificate of ${this.address} has changed since the last connection. Before: ${change.known}. Now: ${change.presented}. Nothing was sent to sign in`, { kind: 'changed' }), { change });
  }

  async createSession(endpoint, { username, password }) {
    const uri = this.own?.uri || 'urn:fieldscope';
    const clientNonce = crypto.randomBytes(32);
    const ownCertificate = this.keys ? this.own.certificate : null;
    const r = await this.call(461, Buffer.concat([
      str(uri), str('urn:fieldscope'), u8(2), str('Fieldscope'), u32(1), str(null), str(null), i32(-1),
      str(null), str(this.endpointUrl), str('Fieldscope'), bytes(clientNonce), bytes(ownCertificate), f64(60000), u32(0),
    ]));
    r.nodeId();
    const start = r.o;
    r.nodeId();
    this.authToken = Buffer.from(r.buf.subarray(start, r.o));
    this.session = true;
    r.f64();
    const nonce = r.bytes();
    const certificate = r.bytes() || endpoint.certificate;
    // It may differ from the one announced, and it protects the password.
    if (certificate) this.checkServer(certificate);
    this.serverCertificate = certificate;
    r.array(readEndpoint);
    r.array((x) => { x.bytes(); x.bytes(); });
    r.str();
    const signature = r.bytes();

    let clientSignature = NO_SIGNATURE;
    if (this.keys) {
      const policy = POLICIES[policyName(endpoint.security_policy)];
      // Proves that the server holds the key for the certificate it showed.
      const proven = leafCertificate(certificate).equals(leafCertificate(endpoint.certificate)) && signature
        && verify(policy, Buffer.concat([ownCertificate, clientNonce]), publicKeyOf(certificate), signature);
      if (!proven) throw new UaError('the server could not prove that its certificate is its own');
      clientSignature = Buffer.concat([str(policy.signatureUri), bytes(sign(policy, Buffer.concat([certificate, nonce || Buffer.alloc(0)]), this.own.privateKey))]);
    }

    // Prefer a policy that lets the password be encrypted. A token without its
    // own policy uses the one of the connection.
    const wanted = username ? 'user name' : 'anonymous';
    const usable = endpoint.user_tokens
      .filter((t) => t.kind === wanted)
      .map((t) => ({ ...t, security_policy: t.security_policy || endpoint.security_policy }));
    const token = usable.find((t) => POLICIES[policyName(t.security_policy)]) || usable[0];
    if (!token) {
      throw new UaError(username ? 'this server does not accept a user name' : 'this server requires a user name and password', { kind: 'login' });
    }
    let identity;
    if (username) {
      const enc = encryptPassword(password || '', token.security_policy, certificate, nonce);
      identity = Buffer.concat([typeId(324), u8(1), bytes(Buffer.concat([str(token.policy_id), str(username), bytes(enc.data), str(enc.algorithm)]))]);
    } else {
      identity = Buffer.concat([typeId(321), u8(1), bytes(str(token.policy_id))]);
    }
    try {
      await this.call(467, Buffer.concat([clientSignature, i32(-1), i32(-1), identity, NO_SIGNATURE]));
    } catch (err) {
      if ([0x801f0000, 0x80200000, 0x80210000].includes(err.status)) {
        throw new UaError(`the server refused the sign-in (${err.message})`, { status: err.status, kind: 'login' });
      }
      throw err;
    }
  }

  // How the connection is protected, and who is on the other end.
  describeSecurity() {
    if (!this.keys) return { text: 'not encrypted', expired: false };
    const cert = new crypto.X509Certificate(leafCertificate(this.endpoint.certificate));
    const until = new Date(cert.validTo);
    return {
      text: `${this.keys.encrypted ? 'encrypted' : 'signed but not encrypted'} with ${policyName(this.endpoint.security_policy)}. Server certificate ${thumbprint(cert.raw)}, valid until ${until.toISOString().slice(0, 10)}`,
      expired: until < new Date(),
    };
  }

  // Child objects and variables of each node.
  async browse(nodeIds, limit) {
    const readResult = (r) => ({ status: r.u32(), next: r.bytes(), refs: r.array(readReference) });
    const r = await this.call(527, Buffer.concat([
      NULL_NODE, Buffer.alloc(8), u32(0), u32(limit),
      array(nodeIds.map((id) => Buffer.concat([encodeNodeId(id), u32(0), typeId(33), u8(1), u32(3), u32(63)]))),
    ]));
    const results = r.array(readResult);
    for (const res of results) {
      while (res.next?.length && res.refs.length < limit) {
        const more = (await this.call(533, Buffer.concat([u8(0), array([bytes(res.next)])]))).array(readResult)[0];
        if (!more || isBad(more.status)) break;
        res.refs.push(...more.refs);
        res.next = more.next;
      }
      res.more = !!res.next?.length;
    }
    return results;
  }

  // Attribute 13 is Value; 2 is NodeClass.
  async read(nodeIds, attribute = 13) {
    const r = await this.call(631, Buffer.concat([
      f64(0), u32(0),
      array(nodeIds.map((id) => Buffer.concat([encodeNodeId(id), u32(attribute), str(null), u16(0), str(null)]))),
    ]));
    return r.array((x) => x.dataValue());
  }

  async close() {
    if (!this.socket) return;
    try {
      // Frees the session now; servers allow only a few.
      if (this.session && !this.socket.destroyed) await this.call(473, u8(1));
    } catch { /* closing anyway */ }
    this.socket.destroy();
  }
}

function readReference(r) {
  r.nodeId(); r.u8();
  const ref = { node: r.nodeId(), name: r.qualifiedName() };
  ref.name = r.localizedText() || ref.name;
  ref.variable = r.u32() === 2;
  r.nodeId();
  return ref;
}
