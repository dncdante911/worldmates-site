/**
 * Orchestrates private + group chat on the Wondertag messages/group pages:
 * encrypt/decrypt, REST send/fetch, Socket.IO push, and rendering into the
 * EXISTING DOM structure from layout/messages/content.phtml (reusing its CSS
 * classes so bubbles look identical, without touching the legacy PHP-rendered
 * history/reactions/product-card features it also has — those still work
 * for non-E2EE content since we only replace the parts that must be
 * decrypted client-side).
 *
 * Integration strategy (deliberately minimal-touch, per plan):
 *   - We do NOT edit Wo_GetUserMessages/Wo_GetGroupMessages — we wrap them so
 *     their existing side effects (header, avatar, call buttons, composer
 *     enable/disable) still run untouched, then we overwrite
 *     .messages-container with our own decrypted render afterward.
 *   - We intercept form.sendMessages submit in the CAPTURE phase (before any
 *     bubble-phase jQuery handlers from content.phtml's inline <script> can
 *     run) and stopImmediatePropagation() for text-only sends, so the old
 *     socket/ajaxForm branches never fire for what we handle. File uploads
 *     are left alone (event not intercepted) so the legacy ajaxSubmit
 *     fallback keeps working until media E2EE is implemented.
 */

import { getE2EE } from './e2ee';
import type { GroupE2EEService } from './groupE2EE';
import { CIPHER_VERSION_GROUP } from './groupE2EE';
import {
  getPrivateMessages, sendPrivateMessage, markPrivateSeen, sendPrivateTyping, editPrivateMessage,
  getGroupMessages, sendGroupMessage, markGroupSeen, sendGroupTyping, editGroupMessage,
  getChatsList,
  type WireMessage,
} from './nodeApiShim';
import type { MessageItem } from './socketClient';
import {
  WM_DEBUG, wmDebugError, ensureCoreBootstrap, getMyUserId, getGroupE2EEInstance,
  onPrivateMessage, onGroupMessage,
} from './core';

let myUserId = 0;
let groupE2EE: GroupE2EEService | null = null;
const renderedIds = new Set<string>(); // `${scope}:${id}` dedupe key

export function escapeHtml(s: string): string {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function activeConversation(): { type: 'private' | 'group'; id: number } | null {
  const groupId = parseInt($val('#messages-group-id') || '0', 10);
  const userId  = parseInt($val('#user-id') || '0', 10);
  if (groupId > 0) return { type: 'group', id: groupId };
  if (userId  > 0) return { type: 'private', id: userId };
  return null;
}

function $val(selector: string): string {
  const el = document.querySelector<HTMLInputElement>(selector);
  return el ? el.value : '';
}

// ─── Decryption ─────────────────────────────────────────────────────────────

export async function decryptPrivateText(msg: WireMessage): Promise<string> {
  if (msg.cipher_version === 3 || msg.cipher_version === 6) {
    if (!msg.text || !msg.iv || !msg.tag) {
      console.warn(`[WM-Chat] msg ${msg.id} cv=${msg.cipher_version} missing text/iv/tag — skipping decrypt`);
      return '';
    }
    const plain = await getE2EE().decryptMessage(msg.from_id, msg.text, msg.iv, msg.tag, msg.signal_header, msg.id);
    if (plain === null) {
      console.warn(`[WM-Chat] msg ${msg.id} from=${msg.from_id} cv=${msg.cipher_version} DECRYPT FAILED ` +
        `(no envelope entry for our device, or bad ciphertext — see [E2EE] logs above)`);
      return '🔒 [не удалось расшифровать]';
    }
    console.debug(`[WM-Chat] msg ${msg.id} decrypted OK (${plain.length} chars)`);
    return plain;
  }
  // cipher_version 1/2/5 — server already returns plaintext in `text`
  return msg.text || '';
}

export async function decryptGroupText(groupId: number, msg: WireMessage): Promise<string> {
  if (msg.cipher_version === CIPHER_VERSION_GROUP) {
    if (!msg.text || !msg.iv || !msg.tag) {
      console.warn(`[WM-Chat] group msg ${msg.id} cv=${msg.cipher_version} missing text/iv/tag — skipping decrypt`);
      return '';
    }
    const plain = await groupE2EE!.decrypt(groupId, msg.text, msg.iv, msg.tag);
    if (plain === null) {
      console.warn(`[WM-Chat] group msg ${msg.id} group=${groupId} DECRYPT FAILED (no/mismatched group key — see [GroupE2EE] logs)`);
      return '🔒 [не удалось расшифровать]';
    }
    console.debug(`[WM-Chat] group msg ${msg.id} decrypted OK (${plain.length} chars)`);
    return plain;
  }
  if (msg.cipher_version === 3 || msg.cipher_version === 5) {
    // Signal Sender Key / Sender-Key-v5 group schemes — not implemented for
    // the web client (see plan's "known gap, inherited not introduced").
    console.warn(`[WM-Chat] group msg ${msg.id} cv=${msg.cipher_version} uses a group E2EE scheme not implemented on web (Sender Key)`);
    return '🔒 [сообщение зашифровано — откройте в приложении]';
  }
  return msg.text || '';
}

// ─── Rendering ──────────────────────────────────────────────────────────────

// Message actions: reply, react, edit, translate, delete.
//
// REDESIGNED after two rounds of "doesn't work" feedback. Root causes:
//   1. The floating widget's markup put .wmc-actions as a SIBLING of
//      .message.incoming/outgoing, not a descendant — so the CSS rules
//      keying off `.incoming .wmc-actions`/`.outgoing .wmc-actions` never
//      matched there at all, and with only `top` set and no `left`/`right`,
//      the toolbar fell into normal flex flow as the *next* item after
//      .message — landing on the opposite side from the bubble.
//   2. Even where positioning was structurally correct (/messages), the
//      toolbar was `position:absolute` above the bubble, shown only via
//      `:hover` + `pointer-events:none/auto` toggling. Moving the mouse
//      from the bubble up into the toolbar could cross out of the hover
//      target's box first (especially across the gap between stacked
//      messages), flipping pointer-events back to `none` before the click
//      landed — exactly the "hard to hover onto, keeps jumping" symptom.
//
// Fix: the actions row is now IN NORMAL DOCUMENT FLOW directly under the
// message text (always laid out the same way regardless of surface), with
// `pointer-events` never toggled — it's just always clickable. The reaction
// picker is a plain in-flow toggle (click the smiley) instead of a
// Bootstrap dropdown, so it can't get misaligned or clipped by an ancestor.
//
// Also no longer calling the legacy globals (Wo_DeleteMessage /
// Wo_RegisterMessageReaction) — the latter branches on the `node_socket_flow`
// admin toggle and emits over the broken legacy socket in that mode, which
// likely explains reactions never reaching the server. We call the same
// underlying PHP AJAX endpoints ourselves instead, with console logging at
// every step so a failure is visible rather than silent.
//
// Forward intentionally NOT included yet — needs a conversation-picker UI.
const REACTION_EMOJI: Array<[id: number, emoji: string]> = [
  [1, '👍'], [2, '❤️'], [3, '😂'], [4, '😮'], [5, '😢'],
];

export function buildActionsHtml(msgId: number, opts: { canReply?: boolean; canEdit?: boolean } = {}): string {
  const canReply = opts.canReply !== false;
  const canEdit = opts.canEdit === true;
  const reactionItems = REACTION_EMOJI.map(([id, emoji]) =>
    `<span class="wmc-reaction-item" data-wmc-action="react" data-reaction-id="${id}">${emoji}</span>`
  ).join('');
  const replyBtn = canReply ? `
      <button type="button" class="wmc-action-btn" data-wmc-action="reply" title="Reply">
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24"><path fill="currentColor" d="M11 20L1 12l10-8v5c5.523 0 10 4.477 10 10 0 .273-.01.543-.032.81-1.463-2.774-4.33-4.691-7.655-4.805L13 15h-2v5zm-2-7h4.034l.347.007c1.285.043 2.524.31 3.676.766C15.59 12.075 13.42 11 11 11H9V8.161L4.202 12 9 15.839V13z" /></svg>
      </button>` : '';
  // Edit only ever shown on your own messages — the server rejects editing
  // someone else's (messages.js:731/700 both check msg.from_id !== userId).
  const editBtn = canEdit ? `
      <button type="button" class="wmc-action-btn" data-wmc-action="edit" title="Edit">
        <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
      </button>` : '';
  return `
    <div class="wmc-actions" data-msg-id="${msgId}">
      <div class="wmc-actions-row">
        ${replyBtn}
        <button type="button" class="wmc-action-btn" data-wmc-action="react-toggle" title="React">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24"><path fill="currentColor" d="M12 22C6.477 22 2 17.523 2 12S6.477 2 12 2s10 4.477 10 10-4.477 10-10 10zm0-2a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm-5-7h2a3 3 0 0 0 6 0h2a5 5 0 0 1-10 0zm1-2a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm8 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z" /></svg>
        </button>
        ${editBtn}
        <button type="button" class="wmc-action-btn" data-wmc-action="translate" title="Translate">
          <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24"><path fill="currentColor" d="M12.87 15.07l-2.54-2.51.03-.03A17.5 17.5 0 0 0 14.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/></svg>
        </button>
        <button type="button" class="wmc-action-btn wmc-action-danger" data-wmc-action="delete" title="Delete">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24"><path fill="currentColor" d="M12 22C6.477 22 2 17.523 2 12S6.477 2 12 2s10 4.477 10 10-4.477 10-10 10zm0-2a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm-5-9h10v2H7v-2z"></path></svg>
        </button>
      </div>
      <div class="wmc-react-menu">${reactionItems}</div>
    </div>`;
}

/**
 * Matches the stock reaction-display container exactly
 * (layout/messages/messages-text-list.phtml:111-113: `.like-stat.post-like-status`
 * > `span.like-emo.post-reactions-icons-m-<id>`) — reactToMessage() below
 * writes the server's returned HTML into this exact class on success. We
 * never rendered this element before, so a successful reaction had nowhere
 * to display even though it registered fine server-side.
 */
export function buildReactionsDisplayHtml(msgId: number): string {
  return `<div class="valign like-stat stat-item post-like-status">
    <span class="like-emo post-reactions-icons-m-${msgId}"></span>
  </div>`;
}

// ─── Message action handlers (react / delete / edit / translate) ─────────
//
// After two rounds where "still doesn't work" came back with no further
// detail, these no longer just console.error on failure — every failure is
// also written directly into the page next to the message (.wmc-error), so
// whatever goes wrong is visible without opening DevTools at all. That text
// is exactly what's needed to pin down the real cause on the next round.

function woAjaxUrl(): string | null {
  const fn = (window as any).Wo_Ajax_Requests_File;
  return typeof fn === 'function' ? fn() : null;
}

/**
 * The site-wide `$.ajaxSetup({ data: { hash: ... } })` (script.js) only
 * supplies this default for calls that DON'T pass their own `data` object —
 * jQuery's ajax settings merge treats `data` as a whole-value override, not
 * something it merges key-by-key, so a call that passes its own `data` (like
 * ours) silently loses `hash` entirely. Without it, the PHP-side
 * `Wo_CheckMainSession($hash_id)` check fails and several legacy endpoints
 * (register_reaction, delete_message) return a completely empty response
 * with no error JSON at all — this was the actual cause of "reactions/delete
 * don't work" (confirmed: response body was a literal empty string). Fix:
 * read the same hash value ourselves and include it explicitly every time.
 */
function woSessionHash(): string {
  const jq = (window as any).jQuery || (window as any).$;
  return jq ? jq('.main_session').val() || '' : '';
}

function showInlineError(msgId: number, label: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[WM-Chat] ${label} failed for msg ${msgId}:`, err);
  const container = document.getElementById(`messageId_${msgId}`);
  const actionsEl = container?.querySelector('.wmc-actions');
  if (!container || !actionsEl) return;
  let el = container.querySelector<HTMLElement>('.wmc-error');
  if (!el) {
    el = document.createElement('div');
    el.className = 'wmc-error';
    actionsEl.insertAdjacentElement('afterend', el);
  }
  el.textContent = `⚠ ${label}: ${message}`;
}

function reactToMessage(msgId: number, reactionId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const jq = (window as any).jQuery || (window as any).$;
    const url = woAjaxUrl();
    if (!jq) { reject(new Error('jQuery not found on window')); return; }
    if (!url) { reject(new Error('Wo_Ajax_Requests_File() not available')); return; }
    console.log(`[WM-Chat] reacting to msg ${msgId} with reaction ${reactionId}, POST url:`, url);
    jq.get(url, { f: 'messages', s: 'register_reaction', message_id: msgId, reaction: reactionId, hash: woSessionHash() })
      .done((data: any) => {
        console.log('[WM-Chat] reaction response:', data);
        if (data && data.status == 200) {
          if (data.reactions != null) {
            const el = document.querySelector(`.post-reactions-icons-m-${msgId}`);
            if (el) el.innerHTML = data.reactions;
          }
          resolve();
        } else {
          reject(new Error('server response: ' + JSON.stringify(data).slice(0, 200)));
        }
      })
      .fail((xhr: any) => reject(new Error(`HTTP ${xhr.status}: ${String(xhr.responseText).slice(0, 200)}`)));
  });
}

function deleteMessageDirect(msgId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const jq = (window as any).jQuery || (window as any).$;
    const url = woAjaxUrl();
    if (!jq) { reject(new Error('jQuery not found on window')); return; }
    if (!url) { reject(new Error('Wo_Ajax_Requests_File() not available')); return; }
    if (!window.confirm('Delete this message?')) { resolve(); return; }
    console.log(`[WM-Chat] deleting msg ${msgId}, POST url:`, url);
    jq.get(url, { f: 'messages', s: 'delete_message', message_id: msgId, hash: woSessionHash() })
      .done((data: any) => {
        console.log('[WM-Chat] delete response:', data);
        if (data && data.status == 200) {
          document.getElementById(`messageId_${msgId}`)?.remove();
          resolve();
        } else {
          reject(new Error('server response: ' + JSON.stringify(data).slice(0, 200)));
        }
      })
      .fail((xhr: any) => reject(new Error(`HTTP ${xhr.status}: ${String(xhr.responseText).slice(0, 200)}`)));
  });
}

function bubbleTextEl(msgId: number): HTMLElement | null {
  return document.querySelector(`#messageId_${msgId} .message-text`);
}

function toggleReactionMenu(msgId: number): void {
  const root = document.querySelector(`.wmc-actions[data-msg-id="${msgId}"]`);
  const menu = root?.querySelector('.wmc-react-menu');
  if (!menu) return;
  document.querySelectorAll('.wmc-react-menu.open').forEach(el => { if (el !== menu) el.classList.remove('open'); });
  menu.classList.toggle('open');
}

/**
 * Inline "See translation" toggle — fetches from Google's unofficial free
 * web-widget endpoint (translate.googleapis.com/translate_a/single,
 * client=gtx). No API key, no backend involved, works from the browser
 * because that endpoint is what Google's own Translate web widget/extension
 * calls from arbitrary sites. It's undocumented/unofficial (could change
 * without notice) — good enough for "let the user understand what they were
 * sent", not something to depend on for anything critical.
 */
async function fetchGoogleTranslation(text: string, targetLang: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`translate HTTP ${resp.status}`);
  const data = await resp.json();
  const chunks = (data?.[0] ?? []) as Array<[string, string]>;
  const result = chunks.map(c => c[0]).join('');
  if (!result) throw new Error('translate returned empty result');
  return result;
}

/** navigator.language reflects the OS/browser locale (e.g. uk-UA in Ukraine, pl-PL in Poland) — matches "translate to my system's language" as requested. */
async function toggleTranslation(msgId: number): Promise<void> {
  const container = document.getElementById(`messageId_${msgId}`);
  const textEl = bubbleTextEl(msgId);
  if (!container || !textEl) throw new Error(`bubble/text element not found for msg ${msgId}`);
  const existing = container.querySelector('.wmc-translation');
  if (existing) { existing.remove(); return; }
  const text = textEl.textContent?.trim() ?? '';
  if (!text) return;
  const targetLang = (navigator.language || 'en').split('-')[0];
  console.log(`[WM-Chat] translating msg ${msgId} -> ${targetLang} (navigator.language=${navigator.language})`);
  const div = document.createElement('div');
  div.className = 'wmc-translation';
  div.textContent = '…';
  textEl.insertAdjacentElement('afterend', div);
  try {
    div.textContent = await fetchGoogleTranslation(text, targetLang);
  } catch (e) {
    div.remove();
    throw e;
  }
}

// ─── Edit mode ──────────────────────────────────────────────────────────────

let editingMessageId: number | null = null;
let editingIsGroup = false;

function enterEditMode(msgId: number): void {
  const textarea = document.querySelector<HTMLTextAreaElement>('#sendMessage');
  if (!textarea) return;
  const conv = activeConversation();
  editingMessageId = msgId;
  editingIsGroup = conv?.type === 'group';
  textarea.value = bubbleTextEl(msgId)?.textContent?.trim() ?? '';
  textarea.focus();
  console.log(`[WM-Chat] editing msg ${msgId} (group=${editingIsGroup}), current text:`, textarea.value);
}

function cancelEditMode(): void {
  editingMessageId = null;
  const textarea = document.querySelector<HTMLTextAreaElement>('#sendMessage');
  if (textarea) textarea.value = '';
}

async function submitEdit(newText: string): Promise<void> {
  const msgId = editingMessageId!;
  const isGroup = editingIsGroup;
  cancelEditMode();
  console.log(`[WM-Chat] submitting edit for msg ${msgId}, group=${isGroup}`);
  const ok = isGroup ? await editGroupMessage(msgId, newText) : await editPrivateMessage(msgId, newText);
  if (!ok) { console.error('[WM-Chat] edit failed for message', msgId); return; }
  const el = document.querySelector(`#messageId_${msgId} .message-text`);
  if (el) el.textContent = newText;
  console.log('[WM-Chat] edit applied for message', msgId);
}

// ─── Direct per-bubble action wiring ────────────────────────────────────────
// Switched away from a single document-level delegated click listener after
// two rounds of "still doesn't work" with no further detail — a delegated
// listener depends on the click event bubbling all the way up to `document`
// uninterrupted, which is a real assumption on a legacy page full of its own
// jQuery/Bootstrap handlers we don't fully control. Attaching listeners
// directly to each button removes that assumption entirely: the listener is
// on the exact element clicked, so it fires regardless of what any other
// script on the page does with propagation elsewhere.
//
// Called once per rendered bubble, right after its HTML is inserted (see
// appendBubble in chatController.ts / appendWidgetBubble in floatingWidget.ts).

export function wireMessageActions(root: HTMLElement, msgId: number): void {
  const actionsEl = root.querySelector<HTMLElement>('.wmc-actions');
  if (!actionsEl) { console.error(`[WM-Chat] wireMessageActions: .wmc-actions not found for msg ${msgId}`); return; }

  actionsEl.querySelectorAll<HTMLElement>('[data-wmc-action]').forEach((btn) => {
    btn.addEventListener('click', (event: MouseEvent) => {
      event.stopPropagation();
      const action = btn.dataset.wmcAction;
      console.log(`[WM-Chat] action "${action}" clicked on msg ${msgId}`);
      switch (action) {
        case 'reply':        replyToMessage(msgId); break;
        case 'edit':          enterEditMode(msgId); break;
        case 'react-toggle':  toggleReactionMenu(msgId); break;
        case 'translate':
          toggleTranslation(msgId).catch(e => showInlineError(msgId, 'translate', e));
          break;
        case 'delete':
          deleteMessageDirect(msgId).catch(e => showInlineError(msgId, 'delete', e));
          break;
        case 'react': {
          const reactionId = parseInt(btn.dataset.reactionId || '0', 10);
          if (reactionId) reactToMessage(msgId, reactionId).catch(e => showInlineError(msgId, 'react', e));
          actionsEl.querySelector('.wmc-react-menu')?.classList.remove('open');
          break;
        }
      }
    });
  });
}

// Purely cosmetic (closes an open reaction picker when clicking elsewhere) —
// not on the critical path, safe to keep delegated.
let outsideClickHandlerInstalled = false;
export function installActionsHandler(): void {
  if (outsideClickHandlerInstalled) return;
  outsideClickHandlerInstalled = true;
  document.addEventListener('click', (event: Event) => {
    if ((event.target as HTMLElement).closest('.wmc-actions')) return;
    document.querySelectorAll('.wmc-react-menu.open').forEach(el => el.classList.remove('open'));
  });
}

function buildBubbleHtml(msg: WireMessage, text: string, isOutgoing: boolean): string {
  const dir = isOutgoing ? 'outgoing' : 'incoming';
  const timeTitle = escapeHtml(msg.time_text || '');
  let mediaHtml = '';
  if (msg.media) {
    mediaHtml = `<div class="message-media"><img src="${escapeHtml(msg.media)}" alt="media" style="max-width:220px;border-radius:8px;"></div>`;
  }
  const textHtml = text
    ? `<p class="message-text" dir="auto">${escapeHtml(text)}</p>`
    : '';
  return `
    <div class="message-contnaier valign" id="messageId_${msg.id}">
      <div class="messages-wrapper messages-text tag_msg_wrapper message-model wmc-bubble-row ${dir}"
           data-message-id="${msg.id}" data-toggle="tooltip" title="${timeTitle}">
        ${textHtml}
        ${mediaHtml}
        ${buildReactionsDisplayHtml(msg.id)}
        ${buildActionsHtml(msg.id, { canEdit: isOutgoing })}
        <div class="clear"></div>
      </div>
      <div class="clear"></div>
      <div class="message-typing"></div>
    </div>
    <div class="clear"></div>`;
}

/** Reply UI hook — sets the composer's reply_id + shows the "Replying to" banner. */
export function replyToMessage(msgId: number): void {
  const replyIdInput = document.querySelector<HTMLInputElement>('.message_reply_id');
  if (replyIdInput) replyIdInput.value = String(msgId);
  const replyBox = document.querySelector<HTMLElement>('.message_reply_text');
  if (replyBox) replyBox.style.display = '';
  document.querySelector<HTMLTextAreaElement>('#sendMessage')?.focus();
}

function appendBubble(msg: WireMessage, text: string, isOutgoing: boolean, scope: string): void {
  const key = `${scope}:${msg.id}`;
  if (renderedIds.has(key)) { console.debug(`[WM-Chat] msg ${msg.id} already rendered (${scope}) — skipping dupe`); return; }
  renderedIds.add(key);

  const container = document.querySelector('.messages-container');
  if (!container) { console.error('[WM-Chat] .messages-container not found in DOM — cannot render msg', msg.id); return; }
  container.querySelector('.no-messages')?.remove();
  container.insertAdjacentHTML('beforeend', buildBubbleHtml(msg, text, isOutgoing));
  const bubbleRoot = document.getElementById(`messageId_${msg.id}`);
  if (bubbleRoot) wireMessageActions(bubbleRoot, msg.id);
  container.scrollTop = container.scrollHeight;
}

// ─── History loading ────────────────────────────────────────────────────────

/**
 * Un-hides + enables the composer directly, instead of relying on the legacy
 * Wo_GetUserMessages/Wo_GetGroupMessages AJAX success callback to do it (that
 * callback only fires this UI update when its own `data.status == 200` check
 * passes, and it may not for reasons unrelated to us — e.g. can_replay logic.
 * Since WE independently confirmed the conversation is loadable via our own
 * REST call by the time this runs, force the composer open regardless).
 */
function ensureComposerEnabled(): void {
  document.querySelector('.tag_msg_write')?.classList.remove('hidden');
  const textarea = document.querySelector<HTMLTextAreaElement>('#sendMessage');
  if (textarea) {
    textarea.disabled = false;
    if (textarea.value === textarea.placeholder) textarea.value = '';
  }
  const fileInput = document.querySelector<HTMLInputElement>('#sendMessasgeFile');
  if (fileInput) fileInput.disabled = false;
}

export async function loadPrivateHistory(peerId: number): Promise<void> {
  console.log('[WM-Chat] loadPrivateHistory: peer =', peerId);
  const scope = `priv:${peerId}`;
  const messages = await getPrivateMessages(peerId, { limit: 30 });
  const container = document.querySelector('.messages-container');
  if (!container) { console.error('[WM-Chat] .messages-container not found — page markup mismatch?'); return; }
  container.innerHTML = '';
  renderedIds.forEach(k => { if (k.startsWith(scope + ':')) renderedIds.delete(k); });
  for (const msg of messages) {
    const text = await decryptPrivateText(msg);
    appendBubble(msg, text, msg.from_id === myUserId, scope);
  }
  console.log(`[WM-Chat] loadPrivateHistory: rendered ${messages.length} message(s) for peer ${peerId}`);
  WM_DEBUG.historyLastLoadedFor = `private:${peerId}`;
  WM_DEBUG.historyLastRenderedCount = messages.length;
  ensureComposerEnabled();
  const last = messages[messages.length - 1];
  if (last) markPrivateSeen(peerId, last.id);
}

export async function loadGroupHistory(groupId: number): Promise<void> {
  console.log('[WM-Chat] loadGroupHistory: group =', groupId);
  const scope = `grp:${groupId}`;
  const messages = await getGroupMessages(groupId, { limit: 30 });
  const container = document.querySelector('.messages-container');
  if (!container) { console.error('[WM-Chat] .messages-container not found — page markup mismatch?'); return; }
  container.innerHTML = '';
  renderedIds.forEach(k => { if (k.startsWith(scope + ':')) renderedIds.delete(k); });
  for (const msg of messages) {
    const text = await decryptGroupText(groupId, msg);
    appendBubble(msg, text, msg.from_id === myUserId, scope);
  }
  console.log(`[WM-Chat] loadGroupHistory: rendered ${messages.length} message(s) for group ${groupId}`);
  WM_DEBUG.historyLastLoadedFor = `group:${groupId}`;
  WM_DEBUG.historyLastRenderedCount = messages.length;
  ensureComposerEnabled();
  const last = messages[messages.length - 1];
  if (last) markGroupSeen(groupId, last.id);
}

// ─── Sidebar preview (conversation list "last message" snippet) ───────────
// The sidebar entries are server-rendered (layout/messages/messages-recipients-list.phtml,
// `.header-message` inside `#messages-recipient-<user_id>`) and can only ever
// show ciphertext for E2EE messages since the server can't decrypt them. We
// fetch the same list from Node (which includes the same iv/tag/signal_header
// fields as message history) and patch just that text node client-side.

function truncatePreview(text: string): string {
  return text.length > 60 ? text.slice(0, 57) + '…' : text;
}

async function patchSidebarPreview(peerId: number, text: string): Promise<void> {
  const el = document.querySelector(`#messages-recipient-${peerId} .header-message`);
  if (!el) { console.debug(`[WM-Chat] sidebar entry for peer ${peerId} not in DOM (not in visible list) — skipping preview patch`); return; }
  el.textContent = truncatePreview(text);
}

export async function refreshSidebarPreviews(): Promise<void> {
  console.log('[WM-Chat] refreshing sidebar conversation previews...');
  const chats = await getChatsList({ limit: 30 });
  let patched = 0;
  for (const chat of chats) {
    if (!chat.last_message) continue;
    const text = await decryptPrivateText(chat.last_message);
    if (text) { await patchSidebarPreview(chat.user_id, text); patched++; }
  }
  WM_DEBUG.sidebarLastRefreshAt = new Date().toLocaleTimeString();
  WM_DEBUG.sidebarLastPatchedCount = patched;
  console.log(`[WM-Chat] sidebar previews patched: ${patched}/${chats.length}`);
}

// ─── Sending ────────────────────────────────────────────────────────────────

async function sendCurrentMessage(text: string): Promise<void> {
  if (editingMessageId !== null) {
    if (!text.trim()) { cancelEditMode(); return; }
    await submitEdit(text.trim());
    return;
  }
  const conv = activeConversation();
  if (!conv) { console.error('[WM-Chat] sendCurrentMessage: no active conversation (#user-id / #messages-group-id both 0)'); return; }
  if (!text.trim()) return;
  const replyId = parseInt($val('.message_reply_id') || '0', 10) || undefined;
  console.log(`[WM-Chat] sending ${conv.type} message to ${conv.id}: "${text.slice(0, 50)}"${text.length > 50 ? '…' : ''}`);

  if (conv.type === 'private') {
    const payload = await getE2EE().encryptForUser(conv.id, text, myUserId);
    if (!payload) {
      console.error(`[WM-Chat] encryptForUser(${conv.id}) returned null — recipient has no registered ` +
        `E2EE device bundle yet (they may not have opened the app/site since this feature shipped), ` +
        `or the encryption step itself threw (see [E2EE] logs above). Message NOT sent.`);
      return;
    }
    const sent = await sendPrivateMessage({
      recipientId: conv.id,
      ciphertext: payload.ciphertext, ivB64: payload.iv, tagB64: payload.tag,
      signalHeader: payload.signalHeader, cipherVersion: payload.cipher_version,
      replyId,
    });
    if (sent) { appendBubble(sent, text, true, `priv:${conv.id}`); patchSidebarPreview(conv.id, text); }
  } else {
    const enc = await groupE2EE!.encrypt(conv.id, text);
    if (!enc) { console.error(`[WM-Chat] group encrypt(${conv.id}) failed — see [GroupE2EE] logs above. Message NOT sent.`); return; }
    const sent = await sendGroupMessage({
      groupId: conv.id,
      ciphertext: enc.ciphertext, ivB64: enc.iv, tagB64: enc.tag,
      cipherVersion: CIPHER_VERSION_GROUP, replyId,
    });
    if (sent) appendBubble(sent, text, true, `grp:${conv.id}`);
  }
}

// ─── Socket push handling ───────────────────────────────────────────────────

function handleIncomingPrivate(raw: MessageItem): void {
  const msg = raw as unknown as WireMessage;
  console.log(`[WM-Socket] private_message/new_message received: id=${msg.id} from=${msg.from_id} to=${msg.to_id} cv=${msg.cipher_version}`);
  const otherParty = msg.from_id === myUserId ? msg.to_id : msg.from_id;

  // Sidebar preview updates regardless of which conversation is currently open.
  decryptPrivateText(msg).then(text => { if (text) patchSidebarPreview(otherParty, text); });

  const conv = activeConversation();
  if (!conv || conv.type !== 'private') {
    console.debug('[WM-Socket] no private conversation open — not rendering bubble (will show on next loadPrivateHistory)');
    return;
  }
  if (otherParty !== conv.id) {
    console.debug(`[WM-Socket] message is for peer ${otherParty}, current open chat is ${conv.id} — not rendering bubble`);
    return;
  }
  decryptPrivateText(msg).then(text => appendBubble(msg, text, msg.from_id === myUserId, `priv:${conv.id}`));
  if (msg.from_id !== myUserId) markPrivateSeen(conv.id, msg.id);
}

function handleIncomingGroup(raw: MessageItem & { group_id: number }): void {
  const msg = raw as unknown as WireMessage;
  console.log(`[WM-Socket] group_message received: id=${msg.id} group=${raw.group_id} from=${msg.from_id} cv=${msg.cipher_version}`);
  const conv = activeConversation();
  if (!conv || conv.type !== 'group' || conv.id !== raw.group_id) {
    console.debug(`[WM-Socket] group ${raw.group_id} is not the currently open chat — not rendering`);
    return;
  }
  decryptGroupText(conv.id, msg).then(text => appendBubble(msg, text, msg.from_id === myUserId, `grp:${conv.id}`));
  if (msg.from_id !== myUserId) markGroupSeen(conv.id, msg.id);
}

// ─── Typing (best-effort, fire-and-forget) ─────────────────────────────────

let typingTimer: number | undefined;
function onComposerInput(): void {
  const conv = activeConversation();
  if (!conv) return;
  if (typingTimer) return; // throttle: one typing ping per 3s while typing
  typingTimer = window.setTimeout(() => { typingTimer = undefined; }, 3000);
  if (conv.type === 'private') sendPrivateTyping(conv.id);
  else sendGroupTyping(conv.id);
}

// ─── Wiring into the existing legacy page ──────────────────────────────────

/**
 * Instead of wrapping Wo_GetUserMessages/Wo_GetGroupMessages (which only lets
 * us react to when the legacy AJAX call *starts*, not when it *finishes*),
 * hook jQuery's global ajaxComplete event. The legacy success handler is what
 * un-hides the composer (.tag_msg_write) and hides the loading spinner
 * (.msg_progress) — if we render before it finishes, or race it, our
 * decrypted bubbles can get clobbered by its ciphertext-filled data.html, or
 * the composer can appear to stay hidden depending on timing. Reacting to
 * ajaxComplete guarantees we always render AFTER the legacy call is fully
 * done, deterministically, regardless of who was faster.
 */
function installLegacyAjaxHook(): void {
  const jq = (window as any).jQuery || (window as any).$;
  if (!jq || typeof jq(document).ajaxComplete !== 'function') {
    console.error('[WM-Chat] jQuery not found on page — cannot hook legacy AJAX completion, ' +
      'decrypted history may be overwritten by the old ciphertext render. Falling back to immediate render.');
    return;
  }
  jq(document).ajaxComplete((_event: unknown, _xhr: unknown, settings: { url?: string }) => {
    const url = settings?.url || '';
    if (url.indexOf('s=get_user_messages') !== -1) {
      const uid = parseInt($val('#user-id') || '0', 10);
      console.log('[WM-Chat] legacy get_user_messages request finished — re-rendering decrypted history for user', uid);
      if (uid > 0) loadPrivateHistory(uid).catch(e => console.error('[WM-Chat] loadPrivateHistory', e));
    } else if (url.indexOf('s=get_group_messages') !== -1) {
      const gid = parseInt($val('#messages-group-id') || '0', 10);
      console.log('[WM-Chat] legacy get_group_messages request finished — re-rendering decrypted history for group', gid);
      if (gid > 0) loadGroupHistory(gid).catch(e => console.error('[WM-Chat] loadGroupHistory', e));
    }
  });
  console.log('[WM-Chat] legacy AJAX completion hook installed (ajaxComplete)');
}

function installComposerInterceptor(): void {
  const form = document.querySelector('form.sendMessages');
  if (!form) {
    console.error('[WM-Chat] form.sendMessages not found in DOM — send interception NOT installed, ' +
      'messages will go out via the old plaintext path.');
    return;
  }

  form.addEventListener('submit', (event: Event) => {
    const fileInput = document.querySelector<HTMLInputElement>('#sendMessasgeFile');
    const hasFile = !!(fileInput && fileInput.files && fileInput.files.length > 0);
    const sticker = $val('#chatStickerMessage');
    if (hasFile || sticker) {
      console.log('[WM-Chat] submit has file/sticker — deferring to legacy ajaxSubmit path (not yet E2EE)');
      return;
    }

    const textarea = document.querySelector<HTMLTextAreaElement>('#sendMessage');
    const text = textarea?.value ?? '';
    if (!text.trim()) return;

    console.log('[WM-Chat] intercepted submit — sending via E2EE+REST path');
    event.preventDefault();
    event.stopImmediatePropagation();

    if (textarea) textarea.value = '';
    sendCurrentMessage(text).catch(e => console.error('[WM-Chat] send failed', e));
  }, true); // capture phase — runs before content.phtml's bubble-phase jQuery handlers
  console.log('[WM-Chat] composer submit interceptor installed');

  const textarea = document.querySelector<HTMLTextAreaElement>('#sendMessage');
  textarea?.addEventListener('input', onComposerInput);
}

// ─── Public entry point ─────────────────────────────────────────────────────

export interface InitOptions {
  nodeToken: string;
  myUserId: number;
}

export async function initMessagesPage(opts: InitOptions): Promise<void> {
  console.log('[WM-Chat] === initMessagesPage START ===');
  try {
    await ensureCoreBootstrap(opts);
    myUserId = getMyUserId();
    groupE2EE = getGroupE2EEInstance();

    onPrivateMessage((m) => handleIncomingPrivate(m));
    onGroupMessage((m) => handleIncomingGroup(m));

    installLegacyAjaxHook();
    WM_DEBUG.legacyAjaxHookInstalled = true;
    installComposerInterceptor();
    WM_DEBUG.composerInterceptorInstalled = true;
    installActionsHandler();
    refreshSidebarPreviews().catch(e => wmDebugError('refreshSidebarPreviews', e));

    // If a conversation is already open on page load (e.g. deep link), decrypt it now.
    const conv = activeConversation();
    if (conv?.type === 'private') loadPrivateHistory(conv.id).catch(e => wmDebugError('loadPrivateHistory(initial)', e));
    if (conv?.type === 'group')   loadGroupHistory(conv.id).catch(e => wmDebugError('loadGroupHistory(initial)', e));

    console.log('[WM-Chat] === initMessagesPage DONE === active conversation on load:', conv);
  } catch (e) {
    wmDebugError('initMessagesPage', e);
    throw e;
  }
}
