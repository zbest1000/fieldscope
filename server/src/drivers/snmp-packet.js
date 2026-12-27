// Checks an SNMP v1/v2c response before net-snmp decodes it. The library loops
// forever, using ever more memory, when a field claims to be longer than the
// packet. A timeout cannot stop that, so such a packet must not reach it.

const INTEGER = 0x02;
const OCTETS = 0x04;
const OID = 0x06;
const SEQUENCE = 0x30;
const RESPONSE = 0xa2;
// NULL, noSuchObject, noSuchInstance, endOfMibView: the library skips exactly
// two bytes for these, so they must be empty.
const EMPTY = new Set([0x05, 0x80, 0x81, 0x82]);

// Splits a buffer into its fields. Throws unless they fill it exactly.
function fields(buf) {
  const out = [];
  let o = 0;
  while (o < buf.length) {
    const tag = buf.readUInt8(o);
    let length = buf.readUInt8(o + 1);
    o += 2;
    if (length & 0x80) {
      const size = length & 0x7f;
      if (size < 1 || size > 4) throw new Error('bad length');
      length = buf.readUIntBE(o, size);
      o += size;
    }
    if (o + length > buf.length) throw new Error('field is longer than the packet');
    out.push({ tag, value: buf.subarray(o, o + length) });
    o += length;
  }
  return out;
}

function expect(list, ...tags) {
  if (list.length !== tags.length || tags.some((t, i) => t !== null && list[i].tag !== t)) throw new Error('unexpected fields');
  return list.map((f) => f.value);
}

// Returns { requestId, lastOid } as hex, or null when the packet is malformed.
export function checkResponse(packet) {
  try {
    const [message] = expect(fields(packet), SEQUENCE);
    const [, , pdu] = expect(fields(message), INTEGER, OCTETS, RESPONSE);
    const [requestId, , , list] = expect(fields(pdu), INTEGER, INTEGER, INTEGER, SEQUENCE);
    let lastOid = null;
    for (const varbind of fields(list)) {
      if (varbind.tag !== SEQUENCE) throw new Error('unexpected fields');
      const [name, value] = fields(varbind.value);
      expect(fields(varbind.value), OID, null);
      if (!name.value.length || (value.tag === OID && !value.value.length)) throw new Error('empty OID');
      if (EMPTY.has(value.tag) && value.value.length) throw new Error('unexpected value');
      lastOid = name.value.toString('hex');
    }
    return { requestId: requestId.toString('hex'), lastOid };
  } catch {
    return null;
  }
}
