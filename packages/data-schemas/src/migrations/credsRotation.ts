import crypto from 'node:crypto';
import type { Connection } from 'mongoose';
import type { Document } from 'mongodb';
import logger from '~/config/winston';

/** A `CREDS_KEY` (64 hex characters) and `CREDS_IV` (32 hex characters) pair. */
export interface CredentialKeySet {
  key: string;
  iv: string;
}

export type CredentialCipherFormat = 'legacy' | 'v2' | 'v3';

export interface CredentialRotationOptions {
  from: CredentialKeySet;
  to: CredentialKeySet;
  dryRun?: boolean;
}

export interface CredentialRotationFieldResult {
  found: number;
  rotated: number;
  /** Already rotated by an earlier, interrupted run (matched in the journal). */
  skipped: number;
  failed: number;
}

export interface CredentialRotationFailure {
  collection: string;
  id: string;
  field: string;
  /** A stable code; never the stored value or its plaintext. */
  reason: 'unexpected_format' | 'decrypt_failed' | 'verify_failed' | 'changed_concurrently';
}

export interface CredentialRotationResult {
  dryRun: boolean;
  fields: Record<string, CredentialRotationFieldResult>;
  failures: CredentialRotationFailure[];
  /** Short-lived records removed (or, on a dry run, that would be removed). */
  deleted: Record<string, number>;
  /** Records the rotation cannot carry over, by collection. Zero is expected. */
  unsupported: Record<string, number>;
  fingerprintRecord: 'updated' | 'absent' | 'unchanged';
}

interface EncryptedField {
  collection: string;
  /** Dot path of a string field. */
  path: string;
  formats: readonly CredentialCipherFormat[];
  filter?: Document;
}

/** Token types whose `token` is ciphertext; other types hold hashes or plain values. */
export const ENCRYPTED_TOKEN_TYPES = [
  'mcp_oauth',
  'mcp_oauth_refresh',
  'mcp_oauth_client',
  'oauth',
  'oauth_refresh',
  'pr_oauth',
] as const;

/** Every stored field written with the `CREDS_KEY`/`CREDS_IV` ciphers in `~/crypto`. */
export const ENCRYPTED_FIELDS: readonly EncryptedField[] = [
  {
    collection: 'tokens',
    path: 'token',
    formats: ['v2', 'legacy'],
    filter: { type: { $in: [...ENCRYPTED_TOKEN_TYPES] } },
  },
  { collection: 'keys', path: 'value', formats: ['v3', 'legacy'] },
  { collection: 'pluginauths', path: 'value', formats: ['v3', 'legacy'] },
  { collection: 'actions', path: 'metadata.api_key', formats: ['v2'] },
  { collection: 'actions', path: 'metadata.oauth_client_id', formats: ['v2'] },
  { collection: 'actions', path: 'metadata.oauth_client_secret', formats: ['v2'] },
  { collection: 'users', path: 'totpSecret', formats: ['v3', 'v2'] },
  { collection: 'users', path: 'pendingTotpSecret', formats: ['v3', 'v2'] },
  { collection: 'mcpservers', path: 'config.apiKey.key', formats: ['v2'] },
  { collection: 'mcpservers', path: 'config.oauth.client_secret', formats: ['v2'] },
  { collection: 'skillsynccredentials', path: 'encryptedToken', formats: ['v2'] },
  { collection: 'agentchannels', path: 'encryptedBotToken', formats: ['v3', 'legacy'] },
  { collection: 'agentchannels', path: 'encryptedSigningSecret', formats: ['v3', 'legacy'] },
  { collection: 'channelidentities', path: 'slackReply.encryptedUrl', formats: ['v3', 'legacy'] },
  { collection: 'channelruns', path: 'execution.encryptedApiKey', formats: ['v3', 'legacy'] },
];

/** Admin config documents hold `v3:` secrets at any depth (`~/admin/secrets` registry). */
const CONFIG_COLLECTION = 'configs';

/** Encrypted with values that expire within minutes; deleting them costs at most a re-login. */
const SHORT_LIVED_COLLECTIONS = ['refreshtokenbridges', 'openidrefreshflights'] as const;

export const CREDENTIAL_ROTATION_JOURNAL = 'librechatCredentialRotation';
const CREDENTIAL_METADATA_COLLECTION = 'librechatCredentialMetadata';
const CREDENTIAL_METADATA_ID = 'primary';

interface Cipher {
  key: Buffer;
  iv: Buffer;
}

function toCipher(keys: CredentialKeySet, label: string): Cipher {
  if (!/^[0-9a-f]{64}$/i.test(keys.key) || !/^[0-9a-f]{32}$/i.test(keys.iv)) {
    throw new Error(
      `[CredentialRotation] The ${label} key must be 64 hex characters and its IV 32 hex characters.`,
    );
  }
  return { key: Buffer.from(keys.key, 'hex'), iv: Buffer.from(keys.iv, 'hex') };
}

export function detectCredentialFormat(value: string): CredentialCipherFormat | null {
  if (/^v3:[0-9a-f]{32}:[0-9a-f]*$/i.test(value)) {
    return 'v3';
  }
  if (/^[0-9a-f]{32}:[0-9a-f]+$/i.test(value)) {
    return 'v2';
  }
  if (/^[0-9a-f]+$/i.test(value) && value.length % 32 === 0) {
    return 'legacy';
  }
  return null;
}

function cbc(mode: 'encrypt' | 'decrypt', cipher: Cipher, iv: Buffer, data: Buffer): Buffer {
  const algorithm = 'aes-256-cbc';
  const engine =
    mode === 'encrypt'
      ? crypto.createCipheriv(algorithm, cipher.key, iv)
      : crypto.createDecipheriv(algorithm, cipher.key, iv);
  return Buffer.concat([engine.update(data), engine.final()]);
}

function ctr(cipher: Cipher, iv: Buffer, data: Buffer): Buffer {
  const engine = crypto.createCipheriv('aes-256-ctr', cipher.key, iv);
  return Buffer.concat([engine.update(data), engine.final()]);
}

/** Byte-compatible with `decrypt`, `decryptV2` and `decryptV3` in `~/crypto`, for an explicit key. */
export function decryptWith(
  value: string,
  format: CredentialCipherFormat,
  cipher: CredentialKeySet,
): string {
  const keys = toCipher(cipher, 'decryption');
  if (format === 'legacy') {
    return cbc('decrypt', keys, keys.iv, Buffer.from(value, 'hex')).toString('utf8');
  }
  const parts = value.split(':');
  if (format === 'v2') {
    return cbc(
      'decrypt',
      keys,
      Buffer.from(parts[0], 'hex'),
      Buffer.from(parts[1], 'hex'),
    ).toString('utf8');
  }
  return ctr(keys, Buffer.from(parts[1], 'hex'), Buffer.from(parts[2], 'hex')).toString('utf8');
}

/** Byte-compatible with `encrypt`, `encryptV2` and `encryptV3` in `~/crypto`, for an explicit key. */
export function encryptWith(
  plaintext: string,
  format: CredentialCipherFormat,
  cipher: CredentialKeySet,
): string {
  const keys = toCipher(cipher, 'encryption');
  const data = Buffer.from(plaintext, 'utf8');
  if (format === 'legacy') {
    return cbc('encrypt', keys, keys.iv, data).toString('hex');
  }
  const iv = crypto.randomBytes(16);
  if (format === 'v2') {
    return `${iv.toString('hex')}:${cbc('encrypt', keys, iv, data).toString('hex')}`;
  }
  return `v3:${iv.toString('hex')}:${ctr(keys, iv, data).toString('hex')}`;
}

function getPath(doc: Document, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((value, key) => (value == null ? value : (value as Document)[key]), doc);
}

function collectV3Paths(value: unknown, prefix: string, paths: string[]): void {
  if (typeof value === 'string') {
    if (prefix && value.startsWith('v3:')) {
      paths.push(prefix);
    }
    return;
  }
  if (value == null || typeof value !== 'object' || value instanceof Date) {
    return;
  }
  for (const [key, child] of Object.entries(value as Document)) {
    if (key === '_id' && !prefix) {
      continue;
    }
    collectV3Paths(child, prefix ? `${prefix}.${key}` : key, paths);
  }
}

function hash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Re-encrypts every stored credential from one `CREDS_KEY`/`CREDS_IV` pair to another, keeping
 * each value's format. Run it with the application stopped. Each value is decrypted with the old
 * key, encrypted with the new one, decrypted again and compared before it is written; the write
 * is guarded by the old ciphertext. `v3` (AES-CTR) decrypts under any key without an error, so a
 * value must never be rotated twice: a journal records the hash of every ciphertext this rotation
 * wrote, and a rerun skips values that match it. Values and plaintexts are never logged or
 * returned.
 */
export async function rotateCredentialKeys(
  connection: Connection,
  options: CredentialRotationOptions,
): Promise<CredentialRotationResult> {
  toCipher(options.from, 'old');
  toCipher(options.to, 'new');
  if (
    options.from.key.toLowerCase() === options.to.key.toLowerCase() &&
    options.from.iv.toLowerCase() === options.to.iv.toLowerCase()
  ) {
    throw new Error('[CredentialRotation] The old and new keys are the same.');
  }

  const db = connection.db;
  if (!db) {
    throw new Error('[CredentialRotation] The database connection is not open.');
  }
  const dryRun = options.dryRun === true;
  const journal = db.collection<{ _id: string; hash: string; rotatedAt: Date }>(
    CREDENTIAL_ROTATION_JOURNAL,
  );
  const result: CredentialRotationResult = {
    dryRun,
    fields: {},
    failures: [],
    deleted: {},
    unsupported: {},
    fingerprintRecord: 'absent',
  };

  result.unsupported = {
    'messages.privateText': await db
      .collection('messages')
      .countDocuments({ privateText: { $exists: true } }),
    'conversations.agentEventActorSuspension': await db
      .collection('conversations')
      .countDocuments({ agentEventActorSuspension: { $exists: true, $ne: null } }),
  };
  const unsupported = Object.entries(result.unsupported).filter(([, count]) => count > 0);
  if (!dryRun && unsupported.length > 0) {
    throw new Error(
      `[CredentialRotation] Refusing to rotate: ${unsupported.map(([name]) => name).join(', ')} would become unreadable.`,
    );
  }

  const rotateValue = async (
    collection: string,
    id: unknown,
    path: string,
    value: string,
    formats: readonly CredentialCipherFormat[],
  ): Promise<void> => {
    const label = `${collection}.${path}`;
    const stats = (result.fields[label] ??= { found: 0, rotated: 0, skipped: 0, failed: 0 });
    stats.found += 1;
    const journalId = `${collection}:${String(id)}:${path}`;
    const fail = (reason: CredentialRotationFailure['reason']) => {
      stats.failed += 1;
      result.failures.push({ collection, id: String(id), field: path, reason });
    };

    const entry = await journal.findOne({ _id: journalId });
    if (entry && entry.hash === hash(value)) {
      stats.skipped += 1;
      return;
    }

    const format = detectCredentialFormat(value);
    if (!format || !formats.includes(format)) {
      return fail('unexpected_format');
    }

    let plaintext: string;
    let rotated: string;
    try {
      plaintext = decryptWith(value, format, options.from);
      rotated = encryptWith(plaintext, format, options.to);
    } catch {
      return fail('decrypt_failed');
    }
    if (decryptWith(rotated, format, options.to) !== plaintext) {
      return fail('verify_failed');
    }
    if (dryRun) {
      stats.rotated += 1;
      return;
    }

    /** Journal first: a crash after the write still leaves the new ciphertext recognizable. */
    await journal.updateOne(
      { _id: journalId },
      { $set: { hash: hash(rotated), rotatedAt: new Date() } },
      { upsert: true },
    );
    const written = await db
      .collection(collection)
      .updateOne({ _id: id, [path]: value } as Document, { $set: { [path]: rotated } });
    if (written.modifiedCount !== 1) {
      await journal.deleteOne({ _id: journalId });
      return fail('changed_concurrently');
    }
    stats.rotated += 1;
  };

  for (const field of ENCRYPTED_FIELDS) {
    const cursor = db
      .collection(field.collection)
      .find(
        { ...field.filter, [field.path]: { $type: 'string', $ne: '' } },
        { projection: { [field.path]: 1 } },
      );
    for await (const doc of cursor) {
      const value = getPath(doc, field.path);
      if (typeof value === 'string') {
        await rotateValue(field.collection, doc._id, field.path, value, field.formats);
      }
    }
  }

  for await (const doc of db.collection(CONFIG_COLLECTION).find({})) {
    const paths: string[] = [];
    collectV3Paths(doc, '', paths);
    for (const path of paths) {
      await rotateValue(CONFIG_COLLECTION, doc._id, path, getPath(doc, path) as string, ['v3']);
    }
  }

  for (const name of SHORT_LIVED_COLLECTIONS) {
    const collection = db.collection(name);
    result.deleted[name] = dryRun
      ? await collection.countDocuments({})
      : (await collection.deleteMany({})).deletedCount;
  }

  const metadata = db.collection<{ _id: string; fingerprints?: Record<string, string> }>(
    CREDENTIAL_METADATA_COLLECTION,
  );
  const record = await metadata.findOne({ _id: CREDENTIAL_METADATA_ID });
  if (record) {
    result.fingerprintRecord = dryRun ? 'unchanged' : 'updated';
    if (!dryRun) {
      await metadata.updateOne(
        { _id: CREDENTIAL_METADATA_ID },
        {
          $set: {
            'fingerprints.CREDS_KEY': hash(options.to.key),
            'fingerprints.CREDS_IV': hash(options.to.iv),
          },
        },
      );
    }
  }

  const rotated = Object.values(result.fields).reduce((sum, field) => sum + field.rotated, 0);
  logger.info(
    `[CredentialRotation] ${dryRun ? 'Dry run: ' : ''}${rotated} values ${dryRun ? 'would be ' : ''}rotated, ${result.failures.length} failed`,
  );
  return result;
}
