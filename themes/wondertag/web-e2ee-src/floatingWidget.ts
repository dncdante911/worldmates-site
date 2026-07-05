/**
 * E2EE wiring for the floating chat popup widget (layout/chat/*.phtml),
 * shown site-wide EXCEPT on /messages (mutually exclusive — confirmed via
 * container.phtml's `$wo['page'] != 'messages'` guard). Multiple popups can
 * be open simultaneously (private + group), unlike the single-conversation
 * /messages page, so everything here is scoped per-wrapper via delegated
 * event listeners rather than binding once at init.
 *
 * DOM contract (confirmed by reading xhr/chat.php + layout/chat/*.phtml):
 *   Private popup:  .chat-wrapper.chat_<recipientId>
 *                    → .chat-messages-wrapper.chat-messages-wrapper-<id> > .chat-messages
 *                    → form[class*="chat-sending-form-<id>"], textarea#sendMessage (scoped)
 *   Group popup:    .chat-wrapper.chat_group_<groupId>
 *                    → .chat-messages-wrapper.group-messages-wrapper-<id> > .chat-messages
 *                    → form[class*="group-chat-sending-<id>"], textarea#sendMessage (scoped)
 *   Bubble markup (chat/chat-list.phtml): .messages-wrapper.messages-text[data-message-id]
 *                    > .message.incoming|.message.outgoing > .message-text
 *
 * History load: GET f=chat&s=load_chat_messages&recipient_id=X (private only —
 * group history comes inline in the initial load_chat_tab response). We hook
 * jQuery's ajaxComplete for both, then decrypt+re-render .chat-messages.
 *
 * Pagination ("load more" on scroll) uses the legacy broken socket.emit path
 * for both private/group popups — not wired here (known gap; popups are a
 * small transient view, scrollback is a nice-to-have not core chat).
 */

import { getE2EE } from './e2ee';
import { CIPHER_VERSION_GROUP } from './groupE2EE';
import {
  getPrivateMessages, sendPrivateMessage, markPrivateSeen,
  getGroupMessages, sendGroupMessage, markGroupSeen,
  type WireMessage,
} from './nodeApiShim';
import type { MessageItem } from './socketClient';
import {
  wmDebugError, getMyUserId, getGroupE2EEInstance, onPrivateMessage, onGroupMessage, WM_DEBUG,
} from './core';
import {
  escapeHtml, decryptPrivateText, decryptGroupText, buildActionsHtml, buildReactionsDisplayHtml,
  installActionsHandler, wireMessageActions,
} from './chatController';

const renderedIds = new Set<string>();

// ─── DOM helpers ────────────────────────────────────────────────────────────

function findPrivateWrapper(recipientId: number): HTMLElement | null {
  return document.querySelector(`.chat_${recipientId}`);
}
function findGroupWrapper(groupId: number): HTMLElement | null {
  return document.querySelector(`.chat_group_${groupId}`);
}

function messagesContainerOf(wrapper: HTMLElement): HTMLElement | null {
  return wrapper.querySelector('.chat-messages');
}

// ─── Bubble rendering (matches chat/chat-list.phtml structure) ────────────

function buildWidgetBubbleHtml(msg: WireMessage, text: string, isOutgoing: boolean): string {
  const dir = isOutgoing ? 'outgoing' : 'incoming';
  const textHtml = text ? `<p class="message-text" dir="auto">${escapeHtml(text)}</p>` : '';
  const mediaHtml = msg.media
    ? `<div class="message-media"><img src="${escapeHtml(msg.media)}" alt="media" style="max-width:180px;border-radius:8px;"></div>`
    : '';
  // Structure matches layout/chat/chat-list.phtml exactly (.valign is Wondertag's
  // flex-align utility class, load-bearing for layout — omitting it was the bug
  // that made everything pile up with no structure). Outgoing color comes from
  // chat-modern.css (.chat-messages-wrapper .outgoing .message-text) since the
  // original template colors it via inline style using a per-conversation
  // chat_color we don't have client-side — using the theme accent instead.
  // Actions: same react/edit/translate/delete toolbar as /messages (all call
  // our own handlers directly against the PHP AJAX endpoints — see
  // installActionsHandler in chatController.ts). Reply omitted for the widget:
  // Wo_ReplyChatMessage doesn't exist anywhere in the theme (pre-existing dead
  // reference) and we haven't confirmed this popup even has reply-preview DOM
  // to hook a reply banner into.
  //
  // IMPORTANT: the actions block MUST be a CHILD of `.message.${dir}`, not a
  // sibling — it previously sat outside that div, so the CSS rules keying off
  // `.incoming .wmc-actions`/`.outgoing .wmc-actions` never matched here, and
  // with no explicit left/right the toolbar fell into flex flow as the next
  // item after `.message`, landing on the opposite side from the bubble.
  return `<div class="messages-wrapper messages-text valign" id="messageId_${msg.id}" data-message-id="${msg.id}">
    <div class="message ${dir}">
      ${textHtml}
      ${mediaHtml}
      ${buildReactionsDisplayHtml(msg.id)}
      ${buildActionsHtml(msg.id, { canReply: false })}
      <div class="clear"></div>
    </div>
    <div class="clear"></div>
  </div>`;
}

function appendWidgetBubble(wrapper: HTMLElement, msg: WireMessage, text: string, isOutgoing: boolean, scope: string): void {
  const key = `${scope}:${msg.id}`;
  if (renderedIds.has(key)) return;
  renderedIds.add(key);
  const container = messagesContainerOf(wrapper);
  if (!container) return;
  container.querySelector('.empty_state')?.remove();
  container.insertAdjacentHTML('beforeend', buildWidgetBubbleHtml(msg, text, isOutgoing));
  const bubbleRoot = document.getElementById(`messageId_${msg.id}`);
  if (bubbleRoot) wireMessageActions(bubbleRoot, msg.id);
  const scrollWrapper = wrapper.querySelector('.chat-messages-wrapper');
  if (scrollWrapper) scrollWrapper.scrollTop = scrollWrapper.scrollHeight;
}

// ─── History decrypt ────────────────────────────────────────────────────────

async function decryptPrivateWidgetHistory(recipientId: number): Promise<void> {
  const wrapper = findPrivateWrapper(recipientId);
  if (!wrapper) return;
  console.log('[WM-Widget] decrypting private history for', recipientId);
  const scope = `wpriv:${recipientId}`;
  const messages = await getPrivateMessages(recipientId, { limit: 30 });
  const container = messagesContainerOf(wrapper);
  if (!container) return;
  container.innerHTML = '';
  renderedIds.forEach(k => { if (k.startsWith(scope + ':')) renderedIds.delete(k); });
  const myUserId = getMyUserId();
  for (const msg of messages) {
    const text = await decryptPrivateText(msg);
    appendWidgetBubble(wrapper, msg, text, msg.from_id === myUserId, scope);
  }
  const last = messages[messages.length - 1];
  if (last) markPrivateSeen(recipientId, last.id);
}

async function decryptGroupWidgetHistory(groupId: number): Promise<void> {
  const wrapper = findGroupWrapper(groupId);
  if (!wrapper) return;
  console.log('[WM-Widget] decrypting group history for', groupId);
  const scope = `wgrp:${groupId}`;
  const messages = await getGroupMessages(groupId, { limit: 30 });
  const container = messagesContainerOf(wrapper);
  if (!container) return;
  container.innerHTML = '';
  renderedIds.forEach(k => { if (k.startsWith(scope + ':')) renderedIds.delete(k); });
  const myUserId = getMyUserId();
  for (const msg of messages) {
    const text = await decryptGroupText(groupId, msg);
    appendWidgetBubble(wrapper, msg, text, msg.from_id === myUserId, scope);
  }
  const last = messages[messages.length - 1];
  if (last) markGroupSeen(groupId, last.id);
}

// ─── Sending ────────────────────────────────────────────────────────────────

async function sendPrivateFromWidget(recipientId: number, text: string): Promise<void> {
  const myUserId = getMyUserId();
  const payload = await getE2EE().encryptForUser(recipientId, text, myUserId);
  if (!payload) { wmDebugError('sendPrivateFromWidget:encrypt', new Error(`no bundle for ${recipientId}`)); return; }
  const sent = await sendPrivateMessage({
    recipientId, ciphertext: payload.ciphertext, ivB64: payload.iv, tagB64: payload.tag,
    signalHeader: payload.signalHeader, cipherVersion: payload.cipher_version,
  });
  const wrapper = findPrivateWrapper(recipientId);
  if (sent && wrapper) appendWidgetBubble(wrapper, sent, text, true, `wpriv:${recipientId}`);
}

async function sendGroupFromWidget(groupId: number, text: string): Promise<void> {
  const enc = await getGroupE2EEInstance().encrypt(groupId, text);
  if (!enc) { wmDebugError('sendGroupFromWidget:encrypt', new Error(`group encrypt failed ${groupId}`)); return; }
  const sent = await sendGroupMessage({
    groupId, ciphertext: enc.ciphertext, ivB64: enc.iv, tagB64: enc.tag, cipherVersion: CIPHER_VERSION_GROUP,
  });
  const wrapper = findGroupWrapper(groupId);
  if (sent && wrapper) appendWidgetBubble(wrapper, sent, text, true, `wgrp:${groupId}`);
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

const PRIVATE_FORM_RE = /(?:^|\s)chat-sending-form-(\d+)(?:\s|$)/;
const GROUP_FORM_RE   = /(?:^|\s)group-chat-sending-(\d+)(?:\s|$)/;

function installWidgetComposerInterceptor(): void {
  document.addEventListener('submit', (event: Event) => {
    const form = event.target as HTMLFormElement;
    if (!form || !form.className) return;

    const privMatch = PRIVATE_FORM_RE.exec(form.className);
    const groupMatch = GROUP_FORM_RE.exec(form.className);
    if (!privMatch && !groupMatch) return;

    const fileInput = form.querySelector<HTMLInputElement>('input[name="sendMessageFile"]');
    if (fileInput && fileInput.files && fileInput.files.length > 0) return; // defer media to legacy path

    const textarea = form.querySelector<HTMLTextAreaElement>('#sendMessage, [name="textSendMessage"]');
    const text = textarea?.value ?? '';
    if (!text.trim()) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (textarea) textarea.value = '';

    if (privMatch) {
      const recipientId = parseInt(privMatch[1], 10);
      console.log('[WM-Widget] intercepted private send to', recipientId);
      sendPrivateFromWidget(recipientId, text).catch(e => wmDebugError('sendPrivateFromWidget', e));
    } else if (groupMatch) {
      const groupId = parseInt(groupMatch[1], 10);
      console.log('[WM-Widget] intercepted group send to', groupId);
      sendGroupFromWidget(groupId, text).catch(e => wmDebugError('sendGroupFromWidget', e));
    }
  }, true); // capture phase, ahead of the widget's own bubble-phase jQuery handlers
  console.log('[WM-Widget] composer interceptor installed (delegated)');
}

function installWidgetAjaxHook(): void {
  const jq = (window as any).jQuery || (window as any).$;
  if (!jq || typeof jq(document).ajaxComplete !== 'function') {
    console.error('[WM-Widget] jQuery not found — cannot hook widget history loads');
    return;
  }
  jq(document).ajaxComplete((_event: unknown, _xhr: unknown, settings: { url?: string }) => {
    const url = settings?.url || '';
    if (url.indexOf('s=load_chat_messages') !== -1) {
      const m = /recipient_id=(\d+)/.exec(url);
      if (m) decryptPrivateWidgetHistory(parseInt(m[1], 10)).catch(e => wmDebugError('decryptPrivateWidgetHistory', e));
    } else if (url.indexOf('s=load_chat_tab') !== -1) {
      const uid = /recipient_id=(\d+)/.exec(url);
      const gid = /group_id=(\d+)/.exec(url);
      if (uid) decryptPrivateWidgetHistory(parseInt(uid[1], 10)).catch(e => wmDebugError('decryptPrivateWidgetHistory', e));
      else if (gid) decryptGroupWidgetHistory(parseInt(gid[1], 10)).catch(e => wmDebugError('decryptGroupWidgetHistory', e));
    }
  });
  console.log('[WM-Widget] ajaxComplete hook installed');
}

function trackOpenWidgets(): void {
  // Best-effort snapshot for WM_DEBUG — not load-bearing for functionality.
  setInterval(() => {
    WM_DEBUG.floatingWidgetsOpen = Array.from(document.querySelectorAll('.chat-wrapper[class*="chat_"]'))
      .map(el => el.className).filter(c => /\bchat_(group_)?\d+\b/.test(c));
  }, 3000);
}

export function initFloatingWidgetSupport(): void {
  console.log('[WM-Widget] initFloatingWidgetSupport()');
  installWidgetComposerInterceptor();
  installWidgetAjaxHook();
  installActionsHandler();
  trackOpenWidgets();

  onPrivateMessage((raw: MessageItem) => {
    const msg = raw as unknown as WireMessage;
    const myUserId = getMyUserId();
    const otherParty = msg.from_id === myUserId ? msg.to_id : msg.from_id;
    const wrapper = findPrivateWrapper(otherParty);
    if (!wrapper) return; // no popup open for this sender — nothing to update
    decryptPrivateText(msg).then(text => appendWidgetBubble(wrapper, msg, text, msg.from_id === myUserId, `wpriv:${otherParty}`));
    if (msg.from_id !== myUserId) markPrivateSeen(otherParty, msg.id);
  });

  onGroupMessage((raw: MessageItem & { group_id: number }) => {
    const msg = raw as unknown as WireMessage;
    const wrapper = findGroupWrapper(raw.group_id);
    if (!wrapper) return;
    const myUserId = getMyUserId();
    decryptGroupText(raw.group_id, msg).then(text => appendWidgetBubble(wrapper, msg, text, msg.from_id === myUserId, `wgrp:${raw.group_id}`));
    if (msg.from_id !== myUserId) markGroupSeen(raw.group_id, msg.id);
  });
}
