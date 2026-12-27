// Where Fieldscope keeps its database and its OPC UA certificate.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

export const dataDir = () => process.env.FIELDSCOPE_DATA || DEFAULT;
