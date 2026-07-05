/**
 * Group E2EE — AES-256-GCM shared group session key.
 * Ported from windows-messenger/src/groupE2EE.ts — protocol logic unchanged.
 *
 * Architecture (simplified Sender-Key model):
 *   • Each group has one shared "group session key" (GSK) — 32 random bytes.
 *   • The GSK is created by the first member who sends an encrypted group message.
 *   • It is stored locally (localStorage) and synced to the server so other
 *     members can retrieve it.
 *   • Messages are encrypted with AES-256-GCM; a fresh 12-byte IV is generated
 *     per message; ciphertext + tag + IV are sent alongside cipher_version=4.
 *   • If a group key is unavailable the message is sent as plaintext (graceful
 *     fallback — no crash, just unencrypted).
 *
 * cipher_version codes:
 *   2 = AES-256-GCM 1-on-1 (legacy)
 *   3 = Signal Double-Ratchet 1-on-1
 *   4 = Group AES-256-GCM (this file)
 *   6 = Static X3DH 1-on-1 (see e2ee.ts) — the code path this web client uses for DMs
 *
 * ⚠️  SECURITY NOTE — TEMPORARY "server-escrow" model (same as Windows/Android):
 *   The GSK is synced via GET/POST /api/node/group/e2ee/key, i.e. the server
 *   stores the raw key and hands it to any group member. That means the server
 *   CAN technically decrypt group messages — weaker than true E2EE. This is an
 *   existing, intentional interim simplification (see nodejs/routes/groups/e2ee.js)
 *   shared by every client, not something introduced or "fixed" here.
 */

export const CIPHER_VERSION_GROUP = 4;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function b64Encode(buf: Uint8Array): string {
  return btoa(String.fromCharCode(...buf));
}

function b64Decode(s: string): Uint8Array {
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

function keysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ─── Storage keys ─────────────────────────────────────────────────────────────

const KEY_GSK      = (gid: number) => `wm_gsk_${gid}`;
const KEY_GSK_TS   = (gid: number) => `wm_gsk_ts_${gid}`;
const GSK_MAX_AGE  = 30 * 24 * 60 * 60 * 1000; // 30 days in ms

// ─── localStorage helpers (plain — no OS keychain available in a browser) ────

function gskGetSecure(key: string): string | null {
  return localStorage.getItem(key);
}

function gskSetSecure(key: string, b64Value: string): void {
  localStorage.setItem(key, b64Value);
}

// ─── API shim (injected from outside to avoid circular imports) ───────────────

export type GroupE2EEApiShim = {
  token: string;
  nodeUrl: string;
};

// ─── GroupE2EEService ────────────────────────────────────────────────────────

export class GroupE2EEService {
  private static instance: GroupE2EEService | null = null;
  private api: GroupE2EEApiShim;

  private constructor(api: GroupE2EEApiShim) {
    this.api = api;
  }

  static getInstance(api: GroupE2EEApiShim): GroupE2EEService {
    if (!GroupE2EEService.instance || GroupE2EEService.instance.api.token !== api.token) {
      GroupE2EEService.instance = new GroupE2EEService(api);
    }
    return GroupE2EEService.instance;
  }

  static reset() {
    GroupE2EEService.instance = null;
  }

  // ── Key management ──────────────────────────────────────────────────────────

  /** Return the local GSK for the group, or null if we don't have one. */
  private loadLocalKey(groupId: number): Uint8Array | null {
    const ts = Number(localStorage.getItem(KEY_GSK_TS(groupId)) ?? 0);
    if (ts > 0 && Date.now() - ts > GSK_MAX_AGE) {
      localStorage.removeItem(KEY_GSK(groupId));
      localStorage.removeItem(KEY_GSK_TS(groupId));
      return null;
    }
    const b64 = gskGetSecure(KEY_GSK(groupId));
    if (!b64) return null;
    try { return b64Decode(b64); } catch { return null; }
  }

  private saveLocalKey(groupId: number, key: Uint8Array): void {
    gskSetSecure(KEY_GSK(groupId), b64Encode(key));
    localStorage.setItem(KEY_GSK_TS(groupId), String(Date.now()));
  }

  /** Generate a new GSK for the group and persist it locally. */
  private generateKey(groupId: number): Uint8Array {
    const key = crypto.getRandomValues(new Uint8Array(32));
    this.saveLocalKey(groupId, key);
    return key;
  }

  /**
   * Try to fetch the group's GSK from the server.
   * Server endpoint: GET /api/node/group/e2ee/key?group_id=X
   * Returns { key_b64: string } or 404 / error.
   */
  private async fetchKeyFromServer(groupId: number): Promise<Uint8Array | null> {
    try {
      const resp = await fetch(
        `${this.api.nodeUrl}/api/node/group/e2ee/key?group_id=${groupId}`,
        { headers: { 'access-token': this.api.token } }
      );
      if (!resp.ok) return null;
      const data = await resp.json() as Record<string, unknown>;
      const b64 = data.key_b64 as string | undefined;
      if (!b64) return null;
      const key = b64Decode(b64);
      this.saveLocalKey(groupId, key);
      return key;
    } catch {
      return null;
    }
  }

  /**
   * Publish the GSK to the server so other group members can retrieve it.
   * Server endpoint: POST /api/node/group/e2ee/key
   * Body: { group_id, key_b64 }
   */
  private async publishKeyToServer(groupId: number, key: Uint8Array): Promise<Uint8Array | null> {
    try {
      const resp = await fetch(`${this.api.nodeUrl}/api/node/group/e2ee/key`, {
        method: 'POST',
        headers: { 'access-token': this.api.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ group_id: groupId, key_b64: b64Encode(key) }),
      });
      if (!resp.ok) return null;
      // "First publisher wins": the server returns the authoritative key. If
      // another member already published, adopt theirs instead of our local one
      // so the whole group converges on a single GSK (closes the race window).
      const data = await resp.json() as Record<string, unknown>;
      const b64 = data.key_b64 as string | undefined;
      return b64 ? b64Decode(b64) : null;
    } catch {
      // Non-fatal: if server doesn't support this endpoint, we continue without sync
      return null;
    }
  }

  /**
   * Ensure a GSK exists for the group.
   * Priority: localStorage → server → generate new (and publish).
   */
  async ensureGroupKey(groupId: number): Promise<Uint8Array> {
    const local = this.loadLocalKey(groupId);
    if (local) return local;

    const remote = await this.fetchKeyFromServer(groupId);
    if (remote) return remote;

    // Generate new key and publish so other members can pick it up. If another
    // member published first, adopt the server's authoritative key instead.
    const newKey = this.generateKey(groupId);
    const authoritative = await this.publishKeyToServer(groupId, newKey);
    if (authoritative && !keysEqual(authoritative, newKey)) {
      this.saveLocalKey(groupId, authoritative);
      return authoritative;
    }
    return newKey;
  }

  /** Get the GSK without creating a new one (returns null if unavailable). */
  async getGroupKey(groupId: number): Promise<Uint8Array | null> {
    const local = this.loadLocalKey(groupId);
    if (local) return local;
    return await this.fetchKeyFromServer(groupId);
  }

  // ── Encrypt / Decrypt ───────────────────────────────────────────────────────

  /**
   * Encrypt a plaintext message using the group's GSK.
   * Returns null if no key is available (caller should send plaintext).
   */
  async encrypt(groupId: number, plaintext: string): Promise<{
    ciphertext: string;
    iv: string;
    tag: string;
  } | null> {
    const key = await this.getGroupKey(groupId);
    if (!key) return null;

    try {
      const iv      = crypto.getRandomValues(new Uint8Array(12));
      const aesKey  = await crypto.subtle.importKey('raw', key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) as ArrayBuffer, { name: 'AES-GCM' }, false, ['encrypt']);
      const rawEnc  = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as unknown as Uint8Array<ArrayBuffer>, tagLength: 128 }, aesKey, new TextEncoder().encode(plaintext));

      // AES-GCM output = ciphertext || 16-byte auth tag
      const encBytes = new Uint8Array(rawEnc);
      const ctBytes  = encBytes.slice(0, encBytes.length - 16);
      const tagBytes = encBytes.slice(encBytes.length - 16);

      return {
        ciphertext: b64Encode(ctBytes),
        iv:         b64Encode(iv),
        tag:        b64Encode(tagBytes),
      };
    } catch (e) {
      console.error('[GroupE2EE] encrypt error:', e);
      return null;
    }
  }

  /**
   * Decrypt a group-encrypted message.
   * Returns null if key unavailable or decryption fails.
   */
  async decrypt(groupId: number, ciphertext: string, iv: string, tag: string): Promise<string | null> {
    const key = await this.getGroupKey(groupId);
    if (!key) return null;

    try {
      const aesKey   = await crypto.subtle.importKey('raw', key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) as ArrayBuffer, { name: 'AES-GCM' }, false, ['decrypt']);
      const ctBytes  = b64Decode(ciphertext);
      const tagBytes = b64Decode(tag);
      const ivBytes  = b64Decode(iv);

      // Reassemble ciphertext || tag
      const combined = new Uint8Array(ctBytes.length + tagBytes.length);
      combined.set(ctBytes);
      combined.set(tagBytes, ctBytes.length);

      const dec = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBytes as unknown as Uint8Array<ArrayBuffer>, tagLength: 128 }, aesKey, combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength) as ArrayBuffer);
      return new TextDecoder().decode(dec);
    } catch {
      return null;
    }
  }

  /** Rotate the GSK (e.g., when a member leaves the group). */
  async rotateKey(groupId: number): Promise<Uint8Array> {
    localStorage.removeItem(KEY_GSK(groupId));
    localStorage.removeItem(KEY_GSK_TS(groupId));
    const newKey = this.generateKey(groupId);
    await this.publishKeyToServer(groupId, newKey);
    return newKey;
  }

  /** Pre-warm the key cache for a group (call when group is opened). */
  async prefetchKey(groupId: number): Promise<void> {
    await this.getGroupKey(groupId);
  }
}
