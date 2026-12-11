import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { encodeCBOR } from '@levischuck/tiny-cbor';

// A throwaway vault, and a device made of plain code: it holds a key and answers the way Face ID does.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-passkeys-'));
process.env.BRAIN_VAULT_DATA = DATA;
const passkeys = await import('../server/passkeys.js');
const auth = await import('../server/auth.js');
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const ORIGIN = 'http://localhost:4593';
const req = (origin = ORIGIN, agent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1') => ({ get: (name) => ({ origin, 'user-agent': agent })[name.toLowerCase()] });
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const sha = (data) => crypto.createHash('sha256').update(data).digest();

function device() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = crypto.randomBytes(20);
  let count = 0;
  const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64(id),
    add(options, { origin = ORIGIN, verified = true } = {}) {
      const cose = encodeCBOR(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      const authData = Buffer.concat([sha(options.rp.id), Buffer.from([verified ? 0x45 : 0x41]), Buffer.alloc(4), Buffer.alloc(16), length, id, Buffer.from(cose)]);
      const attestationObject = encodeCBOR(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(authData)]]));
      return {
        id: b64(id),
        rawId: b64(id),
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: { clientDataJSON: b64(clientData('webauthn.create', options.challenge, origin)), attestationObject: b64(attestationObject), transports: ['internal'] },
      };
    },
    answer(options, { origin = ORIGIN, verified = true, key = privateKey } = {}) {
      count += 1;
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(count);
      const authData = Buffer.concat([sha(options.rpId), Buffer.from([verified ? 0x05 : 0x01]), counter]);
      const client = clientData('webauthn.get', options.challenge, origin);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha(client)]), key);
      return { id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(client), authenticatorData: b64(authData), signature: b64(signature) } };
    },
  };
}

const phone = device();

test('before any device is added there is nothing to sign in with', async () => {
  assert.equal(passkeys.any(), false);
  await assert.rejects(() => passkeys.startSignIn(req()), /No device has been added/);
});

test('a device is added and then signs in', async () => {
  const adding = await passkeys.startAdding(req());
  assert.equal(adding.options.authenticatorSelection.userVerification, 'required');
  const list = await passkeys.finishAdding(req(), adding.ticket, phone.add(adding.options));
  assert.equal(list.length, 1);
  assert.equal(list[0].label, 'iPhone');
  assert.equal(passkeys.any(), true);

  const start = await passkeys.startSignIn(req());
  assert.equal(await passkeys.finishSignIn(start.ticket, phone.answer(start.options)), true);
  assert.ok(passkeys.list()[0].lastUsed);
});

test('what the server keeps cannot sign in by itself: no private key is stored', () => {
  const saved = JSON.stringify(auth.configFile.read().passkeys);
  assert.ok(!/"d"|privateKey/.test(saved));
});

test('an answer is good once: the same ticket cannot be used again', async () => {
  const start = await passkeys.startSignIn(req());
  const answer = phone.answer(start.options);
  assert.equal(await passkeys.finishSignIn(start.ticket, answer), true);
  await assert.rejects(() => passkeys.finishSignIn(start.ticket, answer), /took too long/);
});

test('an answer to an older question is refused', async () => {
  const first = await passkeys.startSignIn(req());
  const second = await passkeys.startSignIn(req());
  assert.equal(await passkeys.finishSignIn(second.ticket, phone.answer(first.options)), false);
});

test('a different key, another website, or no face check are all refused', async () => {
  const stranger = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  let start = await passkeys.startSignIn(req());
  assert.equal(await passkeys.finishSignIn(start.ticket, phone.answer(start.options, { key: stranger })), false);
  start = await passkeys.startSignIn(req());
  assert.equal(await passkeys.finishSignIn(start.ticket, phone.answer(start.options, { origin: 'https://evil.example' })), false);
  start = await passkeys.startSignIn(req());
  assert.equal(await passkeys.finishSignIn(start.ticket, phone.answer(start.options, { verified: false })), false);
  start = await passkeys.startSignIn(req());
  assert.equal(await passkeys.finishSignIn(start.ticket, device().answer(start.options)), false); // a device that was never added
});

test('a device added on another website name is refused when adding', async () => {
  const adding = await passkeys.startAdding(req());
  await assert.rejects(() => passkeys.finishAdding(req(), adding.ticket, device().add(adding.options, { origin: 'https://evil.example' })), /could not be added/);
  assert.equal(passkeys.list().length, 1);
});

test('a removed device can no longer sign in', async () => {
  const start = await passkeys.startSignIn(req());
  await passkeys.remove(passkeys.list()[0].id);
  assert.equal(passkeys.any(), false);
  assert.equal(await passkeys.finishSignIn(start.ticket, phone.answer(start.options)), false);
});

test('passkeys are not offered on a plain http address that is not this computer', async () => {
  await assert.rejects(() => passkeys.startAdding(req('http://vault.example')), /secure/);
});
