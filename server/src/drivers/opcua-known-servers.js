// Remembers the certificate of each OPC UA server, like SSH's known_hosts. The
// first one is accepted; a different one later stops the connection until a
// person accepts it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { leafCertificate, thumbprint } from './opcua-security.js';

const fingerprint = (der) => crypto.createHash('sha256').update(leafCertificate(der)).digest('hex');

export class KnownServers {
  constructor(dir) { this.file = path.join(dir, 'opcua-servers.json'); }

  // Read each time: the file is small, and a person may edit it.
  list() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    try {
      const list = JSON.parse(text);
      if (!Array.isArray(list)) throw new Error('not a list');
      return list;
    } catch (err) {
      // Starting over silently would accept any certificate.
      throw new Error(`The list of known OPC UA servers in ${this.file} cannot be read (${err.message}). Repair it, or delete it to start again.`);
    }
  }

  save(entry) {
    const list = this.list().filter((e) => e.address !== entry.address);
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(temporary, `${JSON.stringify([...list, entry], null, 2)}\n`);
    fs.renameSync(temporary, this.file);
    return entry;
  }

  // Returns the difference, or null when the certificate is new or the same.
  changed(address, certificate) {
    const known = this.list().find((e) => e.address === address);
    if (!known || known.fingerprint === fingerprint(certificate)) return null;
    return { address, known: known.thumbprint, presented: thumbprint(leafCertificate(certificate)), fingerprint: fingerprint(certificate) };
  }

  remember(address, certificate) {
    if (this.list().some((e) => e.address === address)) return;
    this.save({ address, fingerprint: fingerprint(certificate), thumbprint: thumbprint(leafCertificate(certificate)), since: new Date().toISOString() });
  }

  // Accepts exactly the certificate the person was shown.
  accept({ address, presented, fingerprint: print } = {}) {
    if (!this.list().some((e) => e.address === address)) throw new Error('this server is not in the list of known servers');
    if (!/^[0-9a-f]{64}$/.test(print) || !/^[0-9A-F]{40}$/.test(presented)) throw new Error('a certificate fingerprint and thumbprint are required');
    return this.save({ address, fingerprint: print, thumbprint: presented, since: new Date().toISOString() });
  }
}
