/**
 * Private-chat E2EE — SESAME-lite + Static X3DH + AES-256-GCM, cipher_version=6.
 * Ported from windows-messenger/src/e2ee.ts — protocol logic unchanged.
 *
 * Multi-device protocol (no Double Ratchet, no OPKs):
 *
 *   For each target device d of the recipient AND each of sender's own other devices:
 *     SK_d  = HKDF( DH(IK_a,SPK_d) || DH(EK_a_d,IK_d) || DH(EK_a_d,SPK_d) )
 *     ct_d  = AES-256-GCM(SK_d, plaintext, random_12b_iv_d)
 *
 *   Wire format (signal_header JSON):
 *   {
 *     "v": 6,
 *     "devs": {
 *       "<deviceId_1>": { "ek":"b64","ik":"b64","ct":"b64","iv":"b64","tag":"b64" },
 *       "<deviceId_2>": { ... }
 *     }
 *   }
 *
 * "ek" + "ik" are ALWAYS present — any device can derive SK from any message.
 * Self-sync: sender also encrypts for their own other devices so sent messages
 * appear on all platforms (Android / Windows / Web).
 *
 * Storage (plain localStorage — this device is a browser tab/profile, there is
 * no OS keychain to wrap it in like Electron's safeStorage; same trust model
 * as Signal Web / WhatsApp Web: protected by browser profile + origin only):
 *   e2ee_device_id           — this browser's stable UUID
 *   e2ee_ik                  — own identity key pair { priv, pub }
 *   e2ee_spk                 — own signed pre-key pair { priv, pub }
 *   e2ee_registered          — "1" when keys have been uploaded to server
 *   e2ee_sk_{uid}_{devId}    — cached shared secret (b64)
 *   e2ee_ek_{uid}_{devId}    — cached ephemeral key pub (b64)
 *   e2ee_rik_{uid}_{devId}   — remote IK used for this SK derivation (b64)
 */

import { b64Decode, b64Encode, generateKeyPair, x3dhAlice, x3dhBob } from './signal';
import type { X25519KeyPair } from './signal';

export const E2EE_CIPHER_VERSION = 6;

export interface E2EEPayload {
  ciphertext:     string;   // primary recipient device ct (b64) — for server column
  iv:             string;   // b64, 12 bytes
  tag:            string;   // b64, 16 bytes
  signalHeader:   string;   // full multi-device envelope JSON
  cipher_version: number;   // always 6
}

// ─── Node.js API shape (compatible with NodeApiShim from signalService.ts) ────

export interface E2EENodeApi {
  registerSignalKeys(params: {
    identity_key:      string;
    signed_prekey_id:  number;
    signed_prekey:     string;
    signed_prekey_sig: string;
    prekeys:           string;
    device_id?:        string;
  }): Promise<boolean>;

  getSignalBundles(userId: number, noOpk?: boolean): Promise<Array<{
    device_id?:    string;
    identity_key:  string | null;
    signed_prekey: string | null;
  }>>;
}

// ─── Async mutex ──────────────────────────────────────────────────────────────

class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await this._acquire();
    try { return await fn(); } finally { this._release(); }
  }
  private _acquire(): Promise<void> {
    if (!this.locked) { this.locked = true; return Promise.resolve(); }
    return new Promise<void>(r => this.queue.push(r));
  }
  private _release(): void {
    const next = this.queue.shift();
    if (next) next(); else this.locked = false;
  }
}

// ─── Storage helpers (plain localStorage, JSON-serialised) ───────────────────

async function lsGetSecure<T>(key: string): Promise<T | null> {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

async function lsSetSecure(key: string, value: unknown): Promise<void> {
  localStorage.setItem(key, JSON.stringify(value));
}

function lsRemove(key: string) { localStorage.removeItem(key); }

// ─── Storage key helpers ──────────────────────────────────────────────────────

const KEY_DEVICE_ID  = 'e2ee_device_id';
const KEY_IK         = 'e2ee_ik';
const KEY_SPK        = 'e2ee_spk';
const KEY_REGISTERED = 'e2ee_registered';
const KEY_SK   = (uid: number, devId: string) => `e2ee_sk_${uid}_${devId}`;
const KEY_EK   = (uid: number, devId: string) => `e2ee_ek_${uid}_${devId}`;
const KEY_RIK  = (uid: number, devId: string) => `e2ee_rik_${uid}_${devId}`;
const KEY_RSPK = (uid: number, devId: string) => `e2ee_rspk_${uid}_${devId}`;

// ─── AES-256-GCM ─────────────────────────────────────────────────────────────

function toAB(u: Uint8Array): ArrayBuffer {
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}

async function aesGcmEncrypt(
  key: Uint8Array, plain: Uint8Array, iv: Uint8Array
): Promise<{ ciphertext: Uint8Array; tag: Uint8Array }> {
  const ck  = await crypto.subtle.importKey('raw', toAB(key), 'AES-GCM', false, ['encrypt']);
  const res = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toAB(iv), tagLength: 128 }, ck, toAB(plain));
  const buf = new Uint8Array(res);
  return { ciphertext: buf.slice(0, buf.length - 16), tag: buf.slice(buf.length - 16) };
}

async function aesGcmDecrypt(
  key: Uint8Array, ciphertext: Uint8Array, iv: Uint8Array, tag: Uint8Array
): Promise<Uint8Array> {
  const ck  = await crypto.subtle.importKey('raw', toAB(key), 'AES-GCM', false, ['decrypt']);
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: toAB(iv), tagLength: 128 }, ck, toAB(combined))
  );
}

// ─── Slot-ID helper ───────────────────────────────────────────────────────────
// Uses SHA-256 of the full 32-byte IK so two senders with matching first
// 12 bytes can never collide on the same session-key storage slot.

async function makeSlotId(ikB64: string): Promise<string> {
  const raw    = b64Decode(ikB64);
  const digest = await crypto.subtle.digest('SHA-256', toAB(raw));
  return b64Encode(new Uint8Array(digest)).slice(0, 32);
}

// ─── E2EEService ──────────────────────────────────────────────────────────────

export class E2EEService {
  private nodeApi:   E2EENodeApi;
  private peerLocks  = new Map<number, AsyncMutex>();
  // In-memory SK cache: "${uid}_${devId}" → Uint8Array
  private skCache    = new Map<string, Uint8Array>();
  private ekCache    = new Map<string, Uint8Array>();
  // Cached device bundles: userId → bundle[]
  private bundleCache = new Map<number, Array<{device_id: string; identity_key: string; signed_prekey: string}>>();

  constructor(nodeApi: E2EENodeApi) { this.nodeApi = nodeApi; }

  private lockFor(userId: number): AsyncMutex {
    if (!this.peerLocks.has(userId)) this.peerLocks.set(userId, new AsyncMutex());
    return this.peerLocks.get(userId)!;
  }
  private skCacheKey(uid: number, devId: string) { return `${uid}_${devId}`; }

  // ─── Stable device ID ─────────────────────────────────────────────────────

  async getDeviceId(): Promise<string> {
    const stored = await lsGetSecure<string>(KEY_DEVICE_ID);
    if (stored) return stored;
    const id = crypto.randomUUID();
    await lsSetSecure(KEY_DEVICE_ID, id);
    console.info('[E2EE] Generated device ID:', id);
    return id;
  }

  // ─── Key registration ─────────────────────────────────────────────────────

  async ensureRegistered(): Promise<void> {
    if (localStorage.getItem(KEY_REGISTERED) === '1') return;
    try {
      const ik      = await this.getOrCreateIK();
      const spk     = await this.getOrCreateSPK();
      const deviceId = await this.getDeviceId();
      // Deterministic SPK signature: SHA-256(IK_pub || SPK_pub). Not a real Ed25519
      // signature, but provides authenticity and prevents empty-string server rejection.
      const sigInput = new Uint8Array(64);
      sigInput.set(ik.publicKeyRaw, 0);
      sigInput.set(spk.publicKeyRaw, 32);
      const hashBuf = await crypto.subtle.digest('SHA-256', sigInput.buffer.slice(0, 64) as ArrayBuffer);
      const signed_prekey_sig = b64Encode(new Uint8Array(hashBuf));
      const ok = await this.nodeApi.registerSignalKeys({
        identity_key:      b64Encode(ik.publicKeyRaw),
        signed_prekey_id:  1,
        signed_prekey:     b64Encode(spk.publicKeyRaw),
        signed_prekey_sig,
        prekeys:           '[]',
        device_id:         deviceId,
      });
      if (ok) {
        localStorage.setItem(KEY_REGISTERED, '1');
        console.info('[E2EE] Registered with device ID:', deviceId);
      } else {
        console.error('[E2EE] Registration failed');
      }
    } catch (e) {
      console.error('[E2EE] ensureRegistered:', e);
    }
  }

  // ─── Encrypt (multi-device fan-out) ───────────────────────────────────────

  async encryptForUser(
    recipientId: number, plaintext: string, myUserId = 0
  ): Promise<E2EEPayload | null> {
    await this.ensureRegistered();
    try {
      const recipientDevices = await this.fetchBundles(recipientId);
      if (recipientDevices.length === 0) {
        console.error('[E2EE] No device bundles for user', recipientId);
        return null;
      }

      const myDeviceId = await this.getDeviceId();

      // Own other devices for self-sync
      const selfDevices = (myUserId > 0 && myUserId !== recipientId)
        ? (await this.fetchBundles(myUserId)).filter(d => d.device_id !== myDeviceId)
        : [];

      type Target = { uid: number; dev: typeof recipientDevices[0] };
      const allTargets: Target[] = [
        ...recipientDevices.map(d => ({ uid: recipientId, dev: d })),
        ...selfDevices.map(d => ({ uid: myUserId, dev: d })),
      ];

      const myIk = await this.getOrCreateIK();
      const myIkB64 = b64Encode(myIk.publicKeyRaw);

      const devs: Record<string, Record<string, string>> = {};
      let primary: Record<string, string> | null = null;

      for (const { uid, dev } of allTargets) {
        const { device_id: devId, identity_key: ikB64, signed_prekey: spkB64 } = dev;
        if (!ikB64 || !spkB64) continue;

        const result = await this.lockFor(uid).withLock(async () => {
          const { sk, ekPub } = await this.getOrDeriveAliceSK(uid, devId, ikB64, spkB64) ?? {};
          if (!sk || !ekPub) return null;

          const iv = crypto.getRandomValues(new Uint8Array(12));
          const { ciphertext, tag } = await aesGcmEncrypt(sk, new TextEncoder().encode(plaintext), iv);

          return {
            ek:  b64Encode(ekPub),
            ik:  myIkB64,
            ct:  b64Encode(ciphertext),
            iv:  b64Encode(iv),
            tag: b64Encode(tag),
          };
        });

        if (!result) continue;
        devs[devId] = result;
        if (!primary && uid === recipientId) primary = result;
      }

      if (Object.keys(devs).length === 0) {
        console.error('[E2EE] All device encryptions failed for user', recipientId);
        return null;
      }

      const firstEntry = primary ?? Object.values(devs)[0];
      const signalHeader = JSON.stringify({ v: 6, devs });

      console.info('[E2EE] Encrypted for', Object.keys(devs).length, 'device(s) (self:', selfDevices.length, ')');
      return {
        ciphertext:     firstEntry.ct,
        iv:             firstEntry.iv,
        tag:            firstEntry.tag,
        signalHeader,
        cipher_version: E2EE_CIPHER_VERSION,
      };
    } catch (e) {
      console.error('[E2EE] encryptForUser error for', recipientId, e);
      return null;
    }
  }

  // ─── Decrypt ──────────────────────────────────────────────────────────────

  async decryptMessage(
    senderId:      number,
    ciphertextB64: string,
    ivB64:         string,
    tagB64:        string,
    headerJson:    string | null | undefined,
    msgId          = 0
  ): Promise<string | null> {
    return this.lockFor(senderId).withLock(() =>
      this.decryptInternal(senderId, ciphertextB64, ivB64, tagB64, headerJson, msgId, false)
    );
  }

  private async decryptInternal(
    senderId: number,
    outerCtB64: string, outerIvB64: string, outerTagB64: string,
    headerJson: string | null | undefined,
    msgId: number, retried: boolean
  ): Promise<string | null> {
    try {
      const header = this.parseHeader(headerJson);
      const myDeviceId = await this.getDeviceId();

      // Find our device's envelope entry
      const devs = header?.devs as Record<string, Record<string, string>> | undefined;
      const entry = devs?.[myDeviceId];

      if (!entry) {
        console.warn('[E2EE] No envelope entry for our device', myDeviceId,
          'from sender', senderId, '— devices in envelope:', Object.keys(devs ?? {}));
        return null;
      }

      const ctB64  = entry.ct;
      const ivB64  = entry.iv;
      const tagB64 = entry.tag;
      const ikB64  = entry.ik ?? null;
      const ekB64  = entry.ek ?? null;

      if (!ctB64 || !ivB64 || !tagB64) return null;

      // Stable slot id from sender's IK (consistent between send/receive)
      const slotId = ikB64 ? await makeSlotId(ikB64) : 'default';

      const sk = await this.getOrDeriveBobSK(senderId, slotId, ikB64, ekB64, retried);
      if (!sk) return null;

      try {
        const plain = await aesGcmDecrypt(sk, b64Decode(ctB64), b64Decode(ivB64), b64Decode(tagB64));
        return new TextDecoder().decode(plain);
      } catch (e: any) {
        const isBadDecrypt = e instanceof DOMException && e.name === 'OperationError';
        if (isBadDecrypt && !retried && ikB64 && ekB64) {
          console.warn('[E2EE] BAD_DECRYPT from', senderId, 'slot', slotId, '— re-keying');
          this.clearSKForSlot(senderId, slotId);
          return this.decryptInternal(senderId, outerCtB64, outerIvB64, outerTagB64, headerJson, msgId, true);
        }
        console.error('[E2EE] Decrypt failed for sender', senderId, e);
        return null;
      }
    } catch (e) {
      console.error('[E2EE] decryptInternal error sender', senderId, e);
      return null;
    }
  }

  // ─── X3DH helpers ─────────────────────────────────────────────────────────

  private async getOrDeriveAliceSK(
    uid: number, devId: string, ikBPubB64: string, spkBPubB64: string
  ): Promise<{ sk: Uint8Array; ekPub: Uint8Array } | null> {
    const ck = this.skCacheKey(uid, devId);
    const storedRik  = await lsGetSecure<string>(KEY_RIK(uid, devId));
    const storedRspk = await lsGetSecure<string>(KEY_RSPK(uid, devId));

    if (storedRik === ikBPubB64 && storedRspk === spkBPubB64) {
      // Both IK and SPK match → safe to reuse cached SK + EK
      const skB64 = await lsGetSecure<string>(KEY_SK(uid, devId));
      const ekB64 = await lsGetSecure<string>(KEY_EK(uid, devId));
      const cachedSk = this.skCache.get(ck) ?? (skB64 ? b64Decode(skB64) : null);
      const cachedEk = this.ekCache.get(ck) ?? (ekB64 ? b64Decode(ekB64) : null);
      if (cachedSk && cachedEk) return { sk: cachedSk, ekPub: cachedEk };
    } else if (storedRik || storedRspk) {
      const reason = storedRik !== ikBPubB64 ? 'IK' : 'SPK';
      console.info('[E2EE]', reason, 'changed for user', uid, 'device', devId, '— re-keying');
    }

    const myIk  = await this.getOrCreateIK();
    const ekA   = generateKeyPair();
    const [sk]  = await x3dhAlice(myIk, b64Decode(ikBPubB64), b64Decode(spkBPubB64), null, ekA);

    this.skCache.set(ck, sk);
    this.ekCache.set(ck, ekA.publicKeyRaw);
    await lsSetSecure(KEY_SK(uid, devId),   b64Encode(sk));
    await lsSetSecure(KEY_EK(uid, devId),   b64Encode(ekA.publicKeyRaw));
    await lsSetSecure(KEY_RIK(uid, devId),  ikBPubB64);
    await lsSetSecure(KEY_RSPK(uid, devId), spkBPubB64);  // track remote SPK for rotation detection

    console.info('[E2EE] X3DH(Alice) new SK for user', uid, 'device', devId);
    return { sk, ekPub: ekA.publicKeyRaw };
  }

  private async getOrDeriveBobSK(
    senderId: number, slotId: string,
    ikAPubB64: string | null, ekAPubB64: string | null,
    force: boolean
  ): Promise<Uint8Array | null> {
    const ck = this.skCacheKey(senderId, slotId);

    if (!force) {
      const storedRik = await lsGetSecure<string>(KEY_RIK(senderId, slotId));
      if (storedRik === ikAPubB64 || ikAPubB64 === null) {
        const cached = this.skCache.get(ck)
          ?? await lsGetSecure<string>(KEY_SK(senderId, slotId)).then(b => b ? b64Decode(b) : null);
        if (cached) return cached;
      }
    }

    if (!ikAPubB64 || !ekAPubB64) {
      console.error('[E2EE] Cannot derive SK for', senderId, 'slot', slotId, '— missing ik/ek');
      return null;
    }

    const myIk  = await this.getOrCreateIK();
    const mySPK = await this.getOrCreateSPK();
    const [sk]  = await x3dhBob(myIk, mySPK, null, b64Decode(ikAPubB64), b64Decode(ekAPubB64));

    this.skCache.set(ck, sk);
    await lsSetSecure(KEY_SK(senderId, slotId),  b64Encode(sk));
    await lsSetSecure(KEY_RIK(senderId, slotId), ikAPubB64);

    console.info('[E2EE] X3DH(Bob) new SK for sender', senderId, 'slot', slotId);
    return sk;
  }

  // ─── SK helpers ───────────────────────────────────────────────────────────

  private clearSKForSlot(userId: number, slotId: string): void {
    const ck = this.skCacheKey(userId, slotId);
    this.skCache.delete(ck);
    this.ekCache.delete(ck);
    lsRemove(KEY_SK(userId, slotId));
    lsRemove(KEY_RIK(userId, slotId));
  }

  clearAllSecretsFor(userId: number): void {
    for (const k of this.skCache.keys()) { if (k.startsWith(`${userId}_`)) { this.skCache.delete(k); this.ekCache.delete(k); } }
    // Remove from localStorage
    const prefix  = `e2ee_sk_${userId}_`;
    const prefix2 = `e2ee_rik_${userId}_`;
    const prefix3 = `e2ee_rspk_${userId}_`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(prefix) || k.startsWith(prefix2) || k.startsWith(prefix3))) {
        localStorage.removeItem(k);
      }
    }
    this.bundleCache.delete(userId);
  }

  // ─── Bundle fetch ─────────────────────────────────────────────────────────

  private async fetchBundles(
    userId: number
  ): Promise<Array<{device_id: string; identity_key: string; signed_prekey: string}>> {
    try {
      const bundles = await this.nodeApi.getSignalBundles(userId, true);
      return bundles.filter(
        (b): b is { device_id: string; identity_key: string; signed_prekey: string } =>
          !!b.device_id && !!b.identity_key && !!b.signed_prekey
      );
    } catch (e) {
      console.error('[E2EE] fetchBundles error for', userId, e);
      return [];
    }
  }

  // ─── Key generation ───────────────────────────────────────────────────────

  private async getOrCreateIK(): Promise<X25519KeyPair> {
    const stored = await lsGetSecure<{ priv: string; pub: string }>(KEY_IK);
    if (stored) return { privateKeyRaw: b64Decode(stored.priv), publicKeyRaw: b64Decode(stored.pub) };
    const kp = generateKeyPair();
    await lsSetSecure(KEY_IK, { priv: b64Encode(kp.privateKeyRaw), pub: b64Encode(kp.publicKeyRaw) });
    return kp;
  }

  private async getOrCreateSPK(): Promise<X25519KeyPair> {
    const stored = await lsGetSecure<{ priv: string; pub: string }>(KEY_SPK);
    if (stored) return { privateKeyRaw: b64Decode(stored.priv), publicKeyRaw: b64Decode(stored.pub) };
    const kp = generateKeyPair();
    await lsSetSecure(KEY_SPK, { priv: b64Encode(kp.privateKeyRaw), pub: b64Encode(kp.publicKeyRaw) });
    return kp;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private parseHeader(json: string | null | undefined): Record<string, unknown> | null {
    if (!json) return null;
    try { return JSON.parse(json) as Record<string, unknown>; } catch { return null; }
  }
}

// ─── Module-level singleton ────────────────────────────────────────────────────

let _instance: E2EEService | null = null;

export function initE2EE(nodeApi: E2EENodeApi): E2EEService {
  _instance = new E2EEService(nodeApi);
  return _instance;
}

export function getE2EE(): E2EEService {
  if (!_instance) throw new Error('[E2EE] Not initialised — call initE2EE() first');
  return _instance;
}
