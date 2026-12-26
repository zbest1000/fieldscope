// Read-only OPC UA binary client: UACP + SecureConversation (SecurityPolicy
// None) + the Session, View and Attribute services needed to list and read
// variables. It has no Write or Call service.

import crypto from 'node:crypto';
import { tcpConnect, tcpRequest } from '../transport/transport.js';

export const POLICY = 'http://opcfoundation.org/UA/SecurityPolicy#';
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
  0x80130000: 'Bad_SecurityChecksFailed',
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
function messageBody(buf) {
  const parts = [];
  for (let o = 0; o < buf.length;) {
    const r = new Reader(buf, o);
    const type = r.take(3).toString('latin1');
    const chunk = r.u8();
    const size = r.u32();
    if (type === 'ERR') throw errorFrom(buf.subarray(o));
    if (type !== 'MSG' || size < 24) throw new UaError('the server sent an unexpected message');
    if (chunk === 0x41) throw errorFrom(buf.subarray(o + 16)); // A: aborted
    r.take(16); // channel, token, sequence number, request ID
    parts.push(r.take(size - 24));
    o = r.o;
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
  r.bytes(); // server certificate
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

// ---- password encryption (Part 4, 7.36.2) -------------------------------------
const OAEP = {
  Basic256: 'sha1', Basic256Sha256: 'sha1', Aes128_Sha256_RsaOaep: 'sha1', Aes256_Sha256_RsaPss: 'sha256',
};

function firstCertificate(der) {
  // The field may hold a chain; X.509 length is in the DER header.
  if (der?.length > 4 && der[0] === 0x30 && der[1] === 0x82) return der.subarray(0, 4 + der.readUInt16BE(2));
  return der;
}

function encryptPassword(password, policyUri, certificate, nonce) {
  const hash = OAEP[policyUri?.slice(POLICY.length)];
  if (!hash || !certificate) {
    throw new UaError('this server only accepts the password in a form Fieldscope will not send, because others on the network could read it', { kind: 'login' });
  }
  const key = new crypto.X509Certificate(firstCertificate(certificate)).publicKey;
  const secret = Buffer.concat([Buffer.from(password, 'utf8'), nonce || Buffer.alloc(0)]);
  const plain = Buffer.concat([u32(secret.length), secret]);
  const step = key.asymmetricKeyDetails.modulusLength / 8 - (hash === 'sha256' ? 66 : 42);
  const out = [];
  for (let i = 0; i < plain.length; i += step) {
    out.push(crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: hash }, plain.subarray(i, i + step)));
  }
  return {
    data: Buffer.concat(out),
    algorithm: hash === 'sha256' ? 'http://opcfoundation.org/UA/security/rsa-oaep-sha2-256' : 'http://www.w3.org/2001/04/xmlenc#rsa-oaep',
  };
}

// ---- client -------------------------------------------------------------------
export class UaClient {
  constructor({ host, port, endpointUrl, timeout = 5000 }) {
    Object.assign(this, { host, port, endpointUrl, timeout });
    this.seq = 0;
    this.authToken = NULL_NODE;
    this.last = null; // the latest exchange, for the Raw tab
  }

  async exchange(request) {
    const { data, rttMs } = await tcpRequest(this.socket, request, { timeout: this.timeout, isComplete: messageComplete });
    this.last = { tx: request.toString('hex'), rx: data.toString('hex') };
    this.rttMs = rttMs;
    return data;
  }

  // Hello + OpenSecureChannel with SecurityPolicy None.
  async open() {
    ({ socket: this.socket } = await tcpConnect(this.host, this.port, this.timeout));
    this.socket.on('error', () => {}); // a late reset must not crash the process
    const ack = await this.exchange(buildHello(this.endpointUrl));
    const kind = ack.toString('latin1', 0, 3);
    if (kind === 'ERR') throw Object.assign(errorFrom(ack), { stage: 'hello' });
    if (kind !== 'ACK') throw new UaError('the port did not answer as an OPC UA server', { kind: 'not-opcua' });
    const seq = ++this.seq;
    const opn = await this.exchange(frame('OPN', Buffer.concat([
      u32(0), str(`${POLICY}None`), bytes(null), bytes(null), u32(seq), u32(seq), typeId(446),
      this.requestHeader(seq), u32(0), u32(0), u32(1), bytes(null), u32(600000),
    ])));
    if (opn.toString('latin1', 0, 3) === 'ERR') throw Object.assign(errorFrom(opn), { stage: 'channel' });
    const r = new Reader(opn, 12);
    r.str(); r.bytes(); r.bytes(); r.take(8);
    r.nodeId();
    const status = readResponseHeader(r);
    if (status) throw Object.assign(new UaError(statusText(status), { status }), { stage: 'channel' });
    r.u32();
    this.channel = r.u32();
    this.token = r.u32();
    return this;
  }

  requestHeader(handle) {
    const now = BigInt(Date.now() + 11644473600000) * 10000n;
    const time = Buffer.alloc(8);
    time.writeBigInt64LE(now);
    return Buffer.concat([this.authToken, time, u32(handle), u32(0), str(null), u32(this.timeout), NULL_EXTENSION]);
  }

  async call(service, body) {
    const seq = ++this.seq;
    const message = frame('MSG', Buffer.concat([
      u32(this.channel), u32(this.token), u32(seq), u32(seq), typeId(service), this.requestHeader(seq), body,
    ]));
    const r = new Reader(messageBody(await this.exchange(message)));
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

  // Signs in anonymously, or with a user name when one is given.
  async login({ username, password } = {}) {
    let r = await this.call(461, Buffer.concat([
      str('urn:fieldscope'), str('urn:fieldscope'), u8(2), str('Fieldscope'), u32(1), str(null), str(null), i32(-1),
      str(null), str(this.endpointUrl), str('Fieldscope'), bytes(crypto.randomBytes(32)), bytes(null), f64(60000), u32(0),
    ]));
    r.nodeId();
    const start = r.o;
    r.nodeId();
    this.authToken = Buffer.from(r.buf.subarray(start, r.o));
    this.session = true;
    r.f64();
    const nonce = r.bytes();
    const certificate = r.bytes();
    const open = r.array(readEndpoint).filter((e) => e.security_mode === 'None');
    if (!open.length) {
      throw new UaError('this server only accepts encrypted connections, which Fieldscope does not support', { kind: 'security' });
    }
    const tokens = open.flatMap((e) => e.user_tokens);
    const wanted = username ? 'user name' : 'anonymous';
    // Prefer a policy that lets the password be encrypted.
    const usable = tokens.filter((t) => t.kind === wanted);
    const policy = usable.find((t) => OAEP[t.security_policy?.slice(POLICY.length)]) || usable[0];
    if (!policy) {
      throw new UaError(username ? 'this server does not accept a user name' : 'this server requires a user name and password', { kind: 'login' });
    }
    let identity;
    if (username) {
      const enc = encryptPassword(password || '', policy.security_policy, certificate, nonce);
      identity = Buffer.concat([typeId(324), u8(1), bytes(Buffer.concat([str(policy.policy_id), str(username), bytes(enc.data), str(enc.algorithm)]))]);
    } else {
      identity = Buffer.concat([typeId(321), u8(1), bytes(str(policy.policy_id))]);
    }
    const noSignature = Buffer.concat([str(null), bytes(null)]);
    try {
      r = await this.call(467, Buffer.concat([noSignature, i32(-1), i32(-1), identity, noSignature]));
    } catch (err) {
      if ([0x801f0000, 0x80200000, 0x80210000].includes(err.status)) {
        throw new UaError(`the server refused the sign-in (${err.message})`, { status: err.status, kind: 'login' });
      }
      throw err;
    }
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
