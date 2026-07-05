/**
 * Thin fetch-based client for the Node.js real-time API
 * (https://worldmates.club:449), mirroring windows-messenger/src/api.ts's
 * request shape exactly: form-urlencoded POST bodies, `access-token` header,
 * matching the Kotlin/Android @FormUrlEncoded convention server-side expects.
 */

import type { E2EENodeApi } from './e2ee';
import type { GroupE2EEApiShim } from './groupE2EE';

export const NODE_BASE_URL = 'https://worldmates.club:449';
export const SOCKET_URL    = 'https://worldmates.club:449/';

// ─── Token store ────────────────────────────────────────────────────────────
// Set once at bootstrap after exchanging the PHP web session for a Node
// access-token (see bootstrap.ts / xhr/get_node_token.php). Not persisted to
// localStorage — re-fetched fresh on every page load.

let _token = '';

export function setNodeToken(token: string): void {
  _token = token;
}

export function getNodeToken(): string {
  if (!_token) throw new Error('[nodeApiShim] Node token not set — call setNodeToken() after bootstrap');
  return _token;
}

// ─── Low-level request helpers ─────────────────────────────────────────────

function buildForm(data: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined && v !== null) p.set(k, String(v));
  }
  return p.toString();
}

async function doRequest(url: string, init: RequestInit): Promise<string> {
  const method = init.method || 'GET';
  const t0 = performance.now();
  console.debug(`[WM-API] → ${method} ${url}`);
  let resp: Response;
  try {
    resp = await fetch(url, init);
  } catch (e) {
    console.error(`[WM-API] ✗ ${method} ${url} — network error (offline? CORS blocked? wrong port?)`, e);
    throw e;
  }
  const text = await resp.text();
  const ms = Math.round(performance.now() - t0);
  if (!resp.ok) {
    console.error(`[WM-API] ✗ ${method} ${url} -> HTTP ${resp.status} (${ms}ms): ${text.slice(0, 300)}`);
    throw new Error(`[nodeApiShim] ${url} -> HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  console.debug(`[WM-API] ✓ ${method} ${url} -> ${resp.status} (${ms}ms)`);
  return text;
}

function parseJson<T>(text: string): T {
  try { return JSON.parse(text) as T; }
  catch (e) { throw new Error(`[nodeApiShim] Invalid JSON response: ${text.slice(0, 200)}`); }
}

export async function nodePost<T>(path: string, data: Record<string, unknown>): Promise<T> {
  const text = await doRequest(`${NODE_BASE_URL}${path}`, {
    method:  'POST',
    headers: { 'access-token': getNodeToken(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    buildForm(data),
  });
  return parseJson<T>(text);
}

export async function nodeGet<T>(path: string): Promise<T> {
  const text = await doRequest(`${NODE_BASE_URL}${path}`, {
    method:  'GET',
    headers: { 'access-token': getNodeToken() },
  });
  return parseJson<T>(text);
}

// ─── Signal (E2EE) endpoints — implements E2EENodeApi for e2ee.ts ─────────

export async function registerSignalKeys(payload: {
  identity_key:      string;
  signed_prekey_id:  number;
  signed_prekey:     string;
  signed_prekey_sig: string;
  prekeys:           string;
  device_id?:        string;
}): Promise<boolean> {
  try {
    const resp = await nodePost<Record<string, unknown>>('/api/node/signal/register', payload);
    const ok = resp.api_status === 200 || resp.api_status === '200';
    console.log(`[WM-E2EE] registerSignalKeys device=${payload.device_id} -> ${ok ? 'OK' : 'FAILED'}`, resp);
    return ok;
  } catch (e) {
    console.error('[WM-E2EE] registerSignalKeys threw', e);
    return false;
  }
}

export async function getSignalBundles(userId: number, noOpk = false): Promise<Array<{
  device_id?:    string;
  identity_key:  string | null;
  signed_prekey: string | null;
}>> {
  try {
    const path = noOpk
      ? `/api/node/signal/bundles/${userId}?no_opk=1`
      : `/api/node/signal/bundles/${userId}`;
    const resp = await nodeGet<Record<string, unknown>>(path);
    const devices = (resp.devices as Array<Record<string, unknown>> | undefined) ?? [];
    const filtered = devices
      .filter(d => d.identity_key && d.signed_prekey)
      .map(d => ({
        device_id:     (d.device_id as string | undefined) ?? 'legacy',
        identity_key:  d.identity_key as string,
        signed_prekey: d.signed_prekey as string,
      }));
    console.log(`[WM-E2EE] getSignalBundles user=${userId} -> ${filtered.length} device(s) with usable keys ` +
      `(${devices.length} total)`, filtered.map(d => d.device_id));
    if (devices.length > 0 && filtered.length === 0) {
      console.warn(`[WM-E2EE] user ${userId} has ${devices.length} device(s) registered but NONE have usable keys — likely not E2EE-registered yet`);
    }
    return filtered;
  } catch (e) {
    console.error('[WM-E2EE] getSignalBundles failed for user', userId, e);
    return [];
  }
}

export const e2eeNodeApi: E2EENodeApi = { registerSignalKeys, getSignalBundles };

// ─── Group E2EE shim ────────────────────────────────────────────────────────

export function groupE2EEApiShim(): GroupE2EEApiShim {
  return { token: getNodeToken(), nodeUrl: NODE_BASE_URL };
}

// ─── Chat messages (private) — POST /api/node/chat/* ───────────────────────
// Field names/shapes mirror nodejs/routes/private-chats/messages.js exactly
// (buildMessage() response shape, sendMessage() request body).

export interface WireMessage {
  id: number;
  from_id: number;
  to_id: number;
  text: string;
  iv: string | null;
  tag: string | null;
  cipher_version: number;
  signal_header: string | null;
  media: string;
  mediaFileName: string;
  stickers: string;
  time: number;
  time_text: string;
  reply_id: number;
  reply_to_text?: string;
  reply_to_name?: string;
  story_id: number;
  [key: string]: unknown;
}

export interface ChatListItem {
  user_id: number;
  username: string;
  avatar: string;
  last_message: WireMessage | null;
  message_count: number;
  [key: string]: unknown;
}

/** POST /api/node/chat/chats — conversation list with encrypted last_message previews. */
export async function getChatsList(opts: { limit?: number; offset?: number } = {}): Promise<ChatListItem[]> {
  const resp = await nodePost<{ api_status: number; data?: ChatListItem[] }>('/api/node/chat/chats', {
    limit:  opts.limit  ?? 30,
    offset: opts.offset ?? 0,
  });
  const list = resp.data ?? [];
  console.log(`[WM-Chat] chats list: ${list.length} conversation(s)`,
    list.map(c => ({ user_id: c.user_id, cv: c.last_message?.cipher_version })));
  return list;
}

export async function getPrivateMessages(recipientId: number, opts: {
  limit?: number; afterMessageId?: number; beforeMessageId?: number;
} = {}): Promise<WireMessage[]> {
  const resp = await nodePost<{ api_status: number; messages?: WireMessage[] }>('/api/node/chat/get', {
    recipient_id:      recipientId,
    limit:              opts.limit ?? 30,
    after_message_id:   opts.afterMessageId,
    before_message_id:  opts.beforeMessageId,
  });
  const msgs = resp.messages ?? [];
  console.log(`[WM-Chat] history: recipient=${recipientId} -> ${msgs.length} message(s)`,
    msgs.map(m => ({ id: m.id, cv: m.cipher_version, from: m.from_id })));
  return msgs;
}

export async function sendPrivateMessage(params: {
  recipientId: number;
  ciphertext:  string;
  ivB64:       string;
  tagB64:      string;
  signalHeader: string;
  cipherVersion: number;
  replyId?: number;
}): Promise<WireMessage | null> {
  console.log(`[WM-Chat] send: recipient=${params.recipientId} cv=${params.cipherVersion} ` +
    `ct_len=${params.ciphertext.length} devices_in_header=${countHeaderDevices(params.signalHeader)}`);
  const resp = await nodePost<{ api_status: number; message?: WireMessage; error_message?: string }>('/api/node/chat/send', {
    recipient_id:   params.recipientId,
    text:           params.ciphertext,
    iv:             params.ivB64,
    tag:            params.tagB64,
    signal_header:  params.signalHeader,
    cipher_version: params.cipherVersion,
    reply_id:       params.replyId ?? 0,
  });
  if (resp.api_status !== 200) {
    console.error('[WM-Chat] send FAILED:', resp.api_status, resp.error_message);
    return null;
  }
  console.log('[WM-Chat] send OK, message id =', resp.message?.id);
  return resp.message ?? null;
}

function countHeaderDevices(signalHeaderJson: string): number {
  try { return Object.keys(JSON.parse(signalHeaderJson)?.devs ?? {}).length; } catch { return 0; }
}

export async function markPrivateSeen(recipientId: number, messageId: number): Promise<void> {
  try { await nodePost('/api/node/chat/seen', { recipient_id: recipientId, message_id: messageId }); }
  catch { /* non-critical */ }
}

export async function sendPrivateTyping(recipientId: number): Promise<void> {
  try { await nodePost('/api/node/chat/typing', { recipient_id: recipientId }); }
  catch { /* non-critical */ }
}

/**
 * POST /api/node/chat/edit — edit a previously sent message.
 * IMPORTANT CAVEAT: this endpoint (nodejs/routes/private-chats/messages.js:716)
 * takes plain `text` and re-encrypts it SERVER-SIDE with the legacy
 * timestamp-derived key (crypto.encryptForStorage) — it does not accept
 * cipher_version/iv/tag/signal_header. Editing a true-E2EE (v3/v6) message
 * therefore silently downgrades that message's encryption to the weaker
 * server-side scheme. This is a pre-existing backend limitation, not
 * something introduced here — flagged to the user, not silently hidden.
 */
export async function editPrivateMessage(messageId: number, newText: string): Promise<boolean> {
  try {
    const resp = await nodePost<{ api_status: number; error_message?: string }>('/api/node/chat/edit', {
      message_id: messageId, text: newText,
    });
    if (resp.api_status !== 200) { console.error('[WM-Chat] edit failed:', resp.error_message); return false; }
    return true;
  } catch (e) { console.error('[WM-Chat] editPrivateMessage error', e); return false; }
}

// ─── Chat messages (group) — POST /api/node/group/messages/* ───────────────

export async function getGroupMessages(groupId: number, opts: {
  limit?: number; afterMessageId?: number; beforeMessageId?: number;
} = {}): Promise<WireMessage[]> {
  const resp = await nodePost<{ api_status: number; messages?: WireMessage[] }>('/api/node/group/messages/get', {
    group_id:           groupId,
    limit:              opts.limit ?? 30,
    after_message_id:   opts.afterMessageId,
    before_message_id:  opts.beforeMessageId,
  });
  const msgs = resp.messages ?? [];
  console.log(`[WM-Chat] group history: group=${groupId} -> ${msgs.length} message(s)`,
    msgs.map(m => ({ id: m.id, cv: m.cipher_version, from: m.from_id })));
  return msgs;
}

export async function sendGroupMessage(params: {
  groupId: number;
  ciphertext: string;
  ivB64: string;
  tagB64: string;
  cipherVersion: number;
  replyId?: number;
}): Promise<WireMessage | null> {
  console.log(`[WM-Chat] group send: group=${params.groupId} cv=${params.cipherVersion} ct_len=${params.ciphertext.length}`);
  const resp = await nodePost<{ api_status: number; message?: WireMessage; error_message?: string }>('/api/node/group/messages/send', {
    group_id:       params.groupId,
    text:           params.ciphertext,
    iv:             params.ivB64,
    tag:            params.tagB64,
    cipher_version: params.cipherVersion,
    reply_id:       params.replyId ?? 0,
  });
  if (resp.api_status !== 200) {
    console.error('[WM-Chat] group send FAILED:', resp.api_status, resp.error_message);
    return null;
  }
  console.log('[WM-Chat] group send OK, message id =', resp.message?.id);
  return resp.message ?? null;
}

export async function markGroupSeen(groupId: number, messageId: number): Promise<void> {
  try { await nodePost('/api/node/group/messages/seen', { group_id: groupId, message_id: messageId }); }
  catch { /* non-critical */ }
}

export async function sendGroupTyping(groupId: number): Promise<void> {
  try { await nodePost('/api/node/group/messages/typing', { group_id: groupId }); }
  catch { /* non-critical */ }
}

/** POST /api/node/group/messages/edit — same server-side re-encrypt caveat as editPrivateMessage. */
export async function editGroupMessage(messageId: number, newText: string): Promise<boolean> {
  try {
    const resp = await nodePost<{ api_status: number; error_message?: string }>('/api/node/group/messages/edit', {
      message_id: messageId, text: newText,
    });
    if (resp.api_status !== 200) { console.error('[WM-Chat] group edit failed:', resp.error_message); return false; }
    return true;
  } catch (e) { console.error('[WM-Chat] editGroupMessage error', e); return false; }
}
