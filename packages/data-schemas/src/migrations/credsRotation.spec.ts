import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Document } from 'mongodb';
import type { CredentialKeySet } from './credsRotation';
import { CREDENTIAL_ROTATION_JOURNAL, rotateCredentialKeys } from './credsRotation';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

type CryptoModule = typeof import('~/crypto');

const OLD: CredentialKeySet = {
  key: crypto.randomBytes(32).toString('hex'),
  iv: crypto.randomBytes(16).toString('hex'),
};
const NEW: CredentialKeySet = {
  key: crypto.randomBytes(32).toString('hex'),
  iv: crypto.randomBytes(16).toString('hex'),
};

/** `~/crypto` reads `CREDS_KEY`/`CREDS_IV` once at load, so each key set gets its own copy. */
function loadCrypto(keys: CredentialKeySet): CryptoModule {
  const saved = { key: process.env.CREDS_KEY, iv: process.env.CREDS_IV };
  process.env.CREDS_KEY = keys.key;
  process.env.CREDS_IV = keys.iv;
  let loaded: CryptoModule | undefined;
  jest.isolateModules(() => {
    loaded = jest.requireActual<CryptoModule>('~/crypto');
  });
  process.env.CREDS_KEY = saved.key;
  process.env.CREDS_IV = saved.iv;
  return loaded!;
}

const oldCrypto = loadCrypto(OLD);
const newCrypto = loadCrypto(NEW);

let mongoServer: MongoMemoryServer;
const db = () => mongoose.connection.db!;
const col = (name: string) => db().collection(name);

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

interface Seeded {
  collection: string;
  id: unknown;
  path: string;
  plaintext: string;
  decrypt: (value: string, c: CryptoModule) => Promise<string> | string;
}

const legacy = (v: string, c: CryptoModule) => c.decrypt(v);
const v2 = (v: string, c: CryptoModule) => c.decryptV2(v);
const v3 = (v: string, c: CryptoModule) => c.decryptV3(v);

function getPath(doc: Document | null, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((value, key) => (value == null ? value : (value as Document)[key]), doc);
}

/** One value per stored field and format, written by the real `~/crypto` under the old key. */
async function seed(): Promise<Seeded[]> {
  const c = oldCrypto;
  const seeded: Seeded[] = [];
  const add = async (
    collection: string,
    path: string,
    plaintext: string,
    doc: Document,
    decrypt: Seeded['decrypt'],
  ) => {
    const { insertedId } = await col(collection).insertOne(doc);
    seeded.push({ collection, id: insertedId, path, plaintext, decrypt });
  };

  await add(
    'tokens',
    'token',
    'mcp-access',
    { type: 'mcp_oauth', token: await c.encryptV2('mcp-access') },
    v2,
  );
  await add(
    'tokens',
    'token',
    '{"grant":1}',
    { type: 'pr_oauth', token: await c.encrypt('{"grant":1}') },
    legacy,
  );
  await add('keys', 'value', 'sk-user-v3', { value: c.encryptV3('sk-user-v3') }, v3);
  await add(
    'keys',
    'value',
    'sk-user-legacy',
    { value: await c.encrypt('sk-user-legacy') },
    legacy,
  );
  await add(
    'pluginauths',
    'value',
    'plugin-secret',
    { value: await c.encrypt('plugin-secret') },
    legacy,
  );
  await add(
    'actions',
    'metadata.api_key',
    'action%20key',
    { metadata: { api_key: await c.encryptV2('action%20key') } },
    v2,
  );
  await add('users', 'totpSecret', 'TOTPV3', { totpSecret: c.encryptV3('TOTPV3') }, v3);
  await add('users', 'totpSecret', 'TOTPV2', { totpSecret: await c.encryptV2('TOTPV2') }, v2);
  await add(
    'mcpservers',
    'config.apiKey.key',
    'server-key',
    { config: { apiKey: { key: await c.encryptV2('server-key') } } },
    v2,
  );
  await add(
    'skillsynccredentials',
    'encryptedToken',
    'gh-token',
    { encryptedToken: await c.encryptV2('gh-token') },
    v2,
  );
  await add(
    'agentchannels',
    'encryptedBotToken',
    'xoxb',
    { encryptedBotToken: c.encryptV3('xoxb') },
    v3,
  );
  await add(
    'channelidentities',
    'slackReply.encryptedUrl',
    'https://hooks.example/reply',
    { slackReply: { encryptedUrl: await c.encrypt('https://hooks.example/reply') } },
    legacy,
  );
  await add(
    'channelruns',
    'execution.encryptedApiKey',
    'run-key',
    { execution: { encryptedApiKey: c.encryptV3('run-key') } },
    v3,
  );
  await add(
    'configs',
    'config.endpoints.custom.0.apiKey',
    'custom-endpoint-key',
    {
      config: {
        endpoints: { custom: [{ name: 'x', apiKey: c.encryptV3('custom-endpoint-key') }] },
      },
    },
    v3,
  );
  return seeded;
}

async function snapshot(): Promise<Record<string, Document[]>> {
  const names = (await db().listCollections().toArray()).map((c) => c.name).sort();
  const entries = await Promise.all(
    names.map(async (name) => [name, await col(name).find({}).sort({ _id: 1 }).toArray()] as const),
  );
  return Object.fromEntries(entries);
}

describe('rotateCredentialKeys', () => {
  it('re-encrypts every field and format so the new key reads the original plaintext', async () => {
    const seeded = await seed();
    await col('tokens').insertOne({ type: 'verify', token: 'plain-hash-not-ciphertext' });
    await col('refreshtokenbridges').insertOne({ encryptedNewRefreshToken: 'x' });
    await col('openidrefreshflights').insertOne({ encryptedResult: 'x' });
    await col('librechatCredentialMetadata').insertOne({
      _id: 'primary',
      fingerprints: { CREDS_KEY: 'old', CREDS_IV: 'old', JWT_SECRET: 'jwt' },
    } as unknown as Document);

    const result = await rotateCredentialKeys(mongoose.connection, { from: OLD, to: NEW });

    expect(result.failures).toEqual([]);
    expect(Object.values(result.fields).reduce((sum, f) => sum + f.rotated, 0)).toBe(seeded.length);
    for (const value of seeded) {
      const doc = await col(value.collection).findOne({ _id: value.id } as Document);
      const stored = getPath(doc, value.path) as string;
      await expect(Promise.resolve(value.decrypt(stored, newCrypto))).resolves.toBe(
        value.plaintext,
      );
    }
    expect(await col('tokens').findOne({ type: 'verify' })).toMatchObject({
      token: 'plain-hash-not-ciphertext',
    });
    expect(result.deleted).toEqual({ refreshtokenbridges: 1, openidrefreshflights: 1 });
    expect(await col('refreshtokenbridges').countDocuments()).toBe(0);
    expect(result.fingerprintRecord).toBe('updated');
    const hash = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
    expect(await col('librechatCredentialMetadata').findOne({})).toMatchObject({
      fingerprints: { CREDS_KEY: hash(NEW.key), CREDS_IV: hash(NEW.iv), JWT_SECRET: 'jwt' },
    });
  });

  it('writes nothing on a dry run', async () => {
    const seeded = await seed();
    await col('openidrefreshflights').insertOne({ encryptedResult: 'x' });
    const before = await snapshot();

    const result = await rotateCredentialKeys(mongoose.connection, {
      from: OLD,
      to: NEW,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.failures).toEqual([]);
    expect(Object.values(result.fields).reduce((sum, f) => sum + f.rotated, 0)).toBe(seeded.length);
    expect(result.deleted.openidrefreshflights).toBe(1);
    expect(await snapshot()).toEqual(before);
  });

  it('skips values an earlier run already rotated, so a rerun changes nothing', async () => {
    const seeded = await seed();
    await rotateCredentialKeys(mongoose.connection, { from: OLD, to: NEW });
    const before = await snapshot();

    const rerun = await rotateCredentialKeys(mongoose.connection, { from: OLD, to: NEW });

    expect(rerun.failures).toEqual([]);
    expect(Object.values(rerun.fields).reduce((sum, f) => sum + f.skipped, 0)).toBe(seeded.length);
    expect(Object.values(rerun.fields).reduce((sum, f) => sum + f.rotated, 0)).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(await col(CREDENTIAL_ROTATION_JOURNAL).countDocuments()).toBe(seeded.length);
  });

  it('reports unreadable values by id and reason without exposing them', async () => {
    /** Not a whole cipher block, so decryption fails every time (random bytes pass ~1/256). */
    const corrupt = `${crypto.randomBytes(16).toString('hex')}:abcd`;
    const { insertedId: corruptId } = await col('tokens').insertOne({
      type: 'mcp_oauth',
      token: corrupt,
    });
    const plaintextSecret = 'plain-secret-in-v2-only-field';
    await col('actions').insertOne({ metadata: { api_key: plaintextSecret } });
    const wrongKey = await loadCrypto({
      key: crypto.randomBytes(32).toString('hex'),
      iv: crypto.randomBytes(16).toString('hex'),
    }).encryptV2('other-key-secret');
    await col('skillsynccredentials').insertOne({ encryptedToken: wrongKey });

    const result = await rotateCredentialKeys(mongoose.connection, { from: OLD, to: NEW });

    expect(result.failures).toEqual(
      expect.arrayContaining([
        { collection: 'tokens', id: String(corruptId), field: 'token', reason: 'decrypt_failed' },
        expect.objectContaining({ collection: 'actions', reason: 'unexpected_format' }),
      ]),
    );
    const output = JSON.stringify(result);
    expect(output).not.toContain(plaintextSecret);
    expect(output).not.toContain(corrupt);
    expect(output).not.toContain('other-key-secret');
    expect(await col('tokens').findOne({ _id: corruptId })).toMatchObject({ token: corrupt });
    expect(await col('actions').findOne({})).toMatchObject({
      metadata: { api_key: plaintextSecret },
    });
  });

  it('refuses to write when records it cannot carry over exist', async () => {
    await seed();
    await col('messages').insertOne({ privateText: 'sealed' });
    const before = await snapshot();

    await expect(rotateCredentialKeys(mongoose.connection, { from: OLD, to: NEW })).rejects.toThrow(
      'messages.privateText',
    );
    expect(await snapshot()).toEqual(before);

    const dryRun = await rotateCredentialKeys(mongoose.connection, {
      from: OLD,
      to: NEW,
      dryRun: true,
    });
    expect(dryRun.unsupported['messages.privateText']).toBe(1);
  });

  it('rejects malformed or identical keys before touching the database', async () => {
    await expect(
      rotateCredentialKeys(mongoose.connection, { from: OLD, to: { key: 'short', iv: NEW.iv } }),
    ).rejects.toThrow('64 hex characters');
    await expect(
      rotateCredentialKeys(mongoose.connection, {
        from: OLD,
        to: { key: OLD.key.toUpperCase(), iv: OLD.iv },
      }),
    ).rejects.toThrow('same');
  });
});
