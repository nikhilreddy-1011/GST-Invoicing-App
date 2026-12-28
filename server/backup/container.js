// The encrypted file format of the automatic backups: compressed, then AES-256-GCM. The
// description in front can be read without the key, but cannot be changed without it showing.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { derive } from '../recovery/keys.js';

const MAGIC = Buffer.from('GSTBK1\n');
const TAG = 16;

export function sealBackup(key, description, content) {
  const iv = randomBytes(12);
  const header = Buffer.from(JSON.stringify({ ...description, sha256: createHash('sha256').update(content).digest('hex'), iv: iv.toString('base64') }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  const cipher = createCipheriv('aes-256-gcm', derive(key, 'backup'), iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(gzipSync(content)), cipher.final()]);
  return Buffer.concat([MAGIC, length, header, cipher.getAuthTag(), body]);
}

export function openBackup(key, data) {
  const wrong = () => new Error('This is not a backup of this app, it is damaged, or RECOVERY_KEY is not the one it was made with.');
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw wrong();
  try {
    const start = MAGIC.length + 4;
    const end = start + data.readUInt32BE(MAGIC.length);
    const header = data.subarray(start, end);
    const description = JSON.parse(header.toString());
    const decipher = createDecipheriv('aes-256-gcm', derive(key, 'backup'), Buffer.from(description.iv, 'base64'), { authTagLength: TAG });
    decipher.setAAD(header);
    decipher.setAuthTag(data.subarray(end, end + TAG));
    const content = gunzipSync(Buffer.concat([decipher.update(data.subarray(end + TAG)), decipher.final()]));
    if (createHash('sha256').update(content).digest('hex') !== description.sha256) throw wrong();
    return { description, content };
  } catch {
    throw wrong();
  }
}
