/**
 * Shared E2EE + transport bootstrap — runs ONCE per page load, from a
 * <script> in container.phtml (site-wide layout, loads on every page before
 * any page-specific content). Both the full /messages page (chatController.ts)
 * and the floating chat widget (floatingWidget.ts) register against this
 * instead of each doing their own token fetch / device registration / socket
 * connection, since a page can only show one or the other but both need the
 * same underlying device identity and live connection.
 */

import { getE2EE, initE2EE } from './e2ee';
import { GroupE2EEService } from './groupE2EE';
import { setNodeToken, e2eeNodeApi, groupE2EEApiShim } from './nodeApiShim';
import {
  createChatSocket, type MessageItem,
  type ChannelPostCreatedEvent, type ChannelPostUpdatedEvent, type ChannelPostDeletedEvent,
  type ChannelPostPinnedEvent, type ChannelPostReactionEvent,
  type ChannelCommentAddedEvent, type ChannelCommentDeletedEvent, type ChannelCommentReactionEvent,
  type ChannelStreamStartedEvent, type ChannelStreamEndedEvent, type ChannelStreamUpdatedEvent,
  type StreamViewerCountEvent, type LivestreamChatMessage, type LivestreamChatReactionEvent,
  type LivestreamChatErrorEvent,
} from './socketClient';
import type { Socket } from 'socket.io-client';

// ─── Diagnostic snapshot ────────────────────────────────────────────────────
// Console logs get lost when the legacy broken socket floods the console with
// repeating reconnect errors. This object always reflects current state —
// type `WM_DEBUG` in the console at ANY time, no need to catch a fleeting log.

export interface WMDebugState {
  bootstrapStartedAt: string | null;
  bootstrapDoneAt: string | null;
  nodeTokenSet: boolean;
  myUserId: number;
  deviceId: string | null;
  e2eeRegistered: boolean;
  socketStatus: string;
  socketConnected: boolean;
  legacyAjaxHookInstalled: boolean;
  composerInterceptorInstalled: boolean;
  sidebarLastRefreshAt: string | null;
  sidebarLastPatchedCount: number | null;
  historyLastLoadedFor: string | null;
  historyLastRenderedCount: number | null;
  floatingWidgetsOpen: string[];
  channelRoomJoined: string | null;
  channelFeedLastLoadedFor: string | null;
  channelFeedLastRenderedCount: number | null;
  errors: string[];
}

export const WM_DEBUG: WMDebugState = {
  bootstrapStartedAt: null, bootstrapDoneAt: null, nodeTokenSet: false, myUserId: 0,
  deviceId: null, e2eeRegistered: false, socketStatus: 'not started', socketConnected: false,
  legacyAjaxHookInstalled: false, composerInterceptorInstalled: false,
  sidebarLastRefreshAt: null, sidebarLastPatchedCount: null,
  historyLastLoadedFor: null, historyLastRenderedCount: null,
  floatingWidgetsOpen: [],
  channelRoomJoined: null, channelFeedLastLoadedFor: null, channelFeedLastRenderedCount: null,
  errors: [],
};
(window as any).WM_DEBUG = WM_DEBUG;

export function wmDebugError(context: string, e: unknown): void {
  const msg = `[${new Date().toLocaleTimeString()}] ${context}: ${e instanceof Error ? e.message : String(e)}`;
  WM_DEBUG.errors.push(msg);
  console.error(`[WM-Core] ${context}`, e);
}

// ─── Shared state ───────────────────────────────────────────────────────────

let myUserId = 0;
let groupE2EEInstance: GroupE2EEService | null = null;
let coreReadyPromise: Promise<void> | null = null;
let chatSocket: Socket | null = null;

export function getMyUserId(): number { return myUserId; }

export function getGroupE2EEInstance(): GroupE2EEService {
  if (!groupE2EEInstance) throw new Error('[WM-Core] Not bootstrapped yet');
  return groupE2EEInstance;
}

// ─── Incoming-message dispatch registry ────────────────────────────────────
// Multiple listeners (messages page, N floating widget popups) can all react
// to the same socket events — each decides for itself whether the message is
// relevant to what it's currently showing.

type PrivateHandler = (m: MessageItem) => void;
type GroupHandler    = (m: MessageItem & { group_id: number }) => void;

const privateHandlers = new Set<PrivateHandler>();
const groupHandlers   = new Set<GroupHandler>();

export function onPrivateMessage(handler: PrivateHandler): () => void {
  privateHandlers.add(handler);
  return () => privateHandlers.delete(handler);
}

export function onGroupMessage(handler: GroupHandler): () => void {
  groupHandlers.add(handler);
  return () => groupHandlers.delete(handler);
}

// ─── Channel dispatch registries ────────────────────────────────────────────
// Same fan-out pattern as private/group above, one Set per event type.

const channelPostCreatedHandlers     = new Set<(e: ChannelPostCreatedEvent) => void>();
const channelPostUpdatedHandlers     = new Set<(e: ChannelPostUpdatedEvent) => void>();
const channelPostDeletedHandlers     = new Set<(e: ChannelPostDeletedEvent) => void>();
const channelPostPinnedHandlers      = new Set<(e: ChannelPostPinnedEvent) => void>();
const channelPostReactionHandlers    = new Set<(e: ChannelPostReactionEvent) => void>();
const channelCommentAddedHandlers    = new Set<(e: ChannelCommentAddedEvent) => void>();
const channelCommentDeletedHandlers  = new Set<(e: ChannelCommentDeletedEvent) => void>();
const channelCommentReactionHandlers = new Set<(e: ChannelCommentReactionEvent) => void>();

export function onChannelPostCreated(h: (e: ChannelPostCreatedEvent) => void): () => void {
  channelPostCreatedHandlers.add(h); return () => channelPostCreatedHandlers.delete(h);
}
export function onChannelPostUpdated(h: (e: ChannelPostUpdatedEvent) => void): () => void {
  channelPostUpdatedHandlers.add(h); return () => channelPostUpdatedHandlers.delete(h);
}
export function onChannelPostDeleted(h: (e: ChannelPostDeletedEvent) => void): () => void {
  channelPostDeletedHandlers.add(h); return () => channelPostDeletedHandlers.delete(h);
}
export function onChannelPostPinned(h: (e: ChannelPostPinnedEvent) => void): () => void {
  channelPostPinnedHandlers.add(h); return () => channelPostPinnedHandlers.delete(h);
}
export function onChannelPostReaction(h: (e: ChannelPostReactionEvent) => void): () => void {
  channelPostReactionHandlers.add(h); return () => channelPostReactionHandlers.delete(h);
}
export function onChannelCommentAdded(h: (e: ChannelCommentAddedEvent) => void): () => void {
  channelCommentAddedHandlers.add(h); return () => channelCommentAddedHandlers.delete(h);
}
export function onChannelCommentDeleted(h: (e: ChannelCommentDeletedEvent) => void): () => void {
  channelCommentDeletedHandlers.add(h); return () => channelCommentDeletedHandlers.delete(h);
}
export function onChannelCommentReaction(h: (e: ChannelCommentReactionEvent) => void): () => void {
  channelCommentReactionHandlers.add(h); return () => channelCommentReactionHandlers.delete(h);
}

/**
 * Channel room membership is CLIENT-DRIVEN, unlike private/group chat (where
 * the server auto-joins the user's own room on `join`) — the server exposes
 * `channel:subscribe`/`channel:unsubscribe` socket handlers
 * (nodejs/listeners/channels-listener.js) that must be explicitly emitted to
 * start/stop receiving `channel_${channelId}` broadcasts.
 */
export function joinChannelRoom(channelId: number): void {
  if (!chatSocket) { console.error('[WM-Core] joinChannelRoom: socket not connected yet'); return; }
  chatSocket.emit('channel:subscribe', { channelId, userId: myUserId });
  WM_DEBUG.channelRoomJoined = String(channelId);
  console.log('[WM-Core] joined channel room', channelId);
}

export function leaveChannelRoom(channelId: number): void {
  if (!chatSocket) return;
  chatSocket.emit('channel:unsubscribe', { channelId, userId: myUserId });
  if (WM_DEBUG.channelRoomJoined === String(channelId)) WM_DEBUG.channelRoomJoined = null;
  console.log('[WM-Core] left channel room', channelId);
}

// ─── Livestream dispatch registries + client-driven chat room ──────────────

const channelStreamStartedHandlers   = new Set<(e: ChannelStreamStartedEvent) => void>();
const channelStreamEndedHandlers     = new Set<(e: ChannelStreamEndedEvent) => void>();
const channelStreamUpdatedHandlers   = new Set<(e: ChannelStreamUpdatedEvent) => void>();
const streamViewerCountHandlers      = new Set<(e: StreamViewerCountEvent) => void>();
const livestreamChatMessageHandlers  = new Set<(e: LivestreamChatMessage) => void>();
const livestreamChatReactionHandlers = new Set<(e: LivestreamChatReactionEvent) => void>();
const livestreamChatErrorHandlers    = new Set<(e: LivestreamChatErrorEvent) => void>();

export function onChannelStreamStarted(h: (e: ChannelStreamStartedEvent) => void): () => void {
  channelStreamStartedHandlers.add(h); return () => channelStreamStartedHandlers.delete(h);
}
export function onChannelStreamEnded(h: (e: ChannelStreamEndedEvent) => void): () => void {
  channelStreamEndedHandlers.add(h); return () => channelStreamEndedHandlers.delete(h);
}
export function onChannelStreamUpdated(h: (e: ChannelStreamUpdatedEvent) => void): () => void {
  channelStreamUpdatedHandlers.add(h); return () => channelStreamUpdatedHandlers.delete(h);
}
export function onStreamViewerCount(h: (e: StreamViewerCountEvent) => void): () => void {
  streamViewerCountHandlers.add(h); return () => streamViewerCountHandlers.delete(h);
}
export function onLivestreamChatMessage(h: (e: LivestreamChatMessage) => void): () => void {
  livestreamChatMessageHandlers.add(h); return () => livestreamChatMessageHandlers.delete(h);
}
export function onLivestreamChatReaction(h: (e: LivestreamChatReactionEvent) => void): () => void {
  livestreamChatReactionHandlers.add(h); return () => livestreamChatReactionHandlers.delete(h);
}
export function onLivestreamChatError(h: (e: LivestreamChatErrorEvent) => void): () => void {
  livestreamChatErrorHandlers.add(h); return () => livestreamChatErrorHandlers.delete(h);
}

/**
 * Livestream chat is a SEPARATE, ephemeral room from the channel's own
 * channel_${channelId} room (see nodejs/listeners/livestream-chat-listener.js)
 * — join it only while actually viewing the live stream page, not just
 * browsing the channel feed.
 */
export function joinLivestreamChat(channelId: number): void {
  if (!chatSocket) { console.error('[WM-Core] joinLivestreamChat: socket not connected yet'); return; }
  chatSocket.emit('livestream:chat:join', { channelId });
}
export function leaveLivestreamChat(channelId: number): void {
  if (!chatSocket) return;
  chatSocket.emit('livestream:chat:leave', { channelId });
}
export function sendLivestreamChatMessage(channelId: number, text: string): void {
  if (!chatSocket) { console.error('[WM-Core] sendLivestreamChatMessage: socket not connected yet'); return; }
  chatSocket.emit('livestream:chat:send', { channelId, text });
}
export function reactLivestreamChatMessage(channelId: number, messageId: string, emoji: string): void {
  if (!chatSocket) return;
  chatSocket.emit('livestream:chat:react', { channelId, messageId, emoji });
}

// ─── Bootstrap ──────────────────────────────────────────────────────────────

export interface CoreBootstrapOptions {
  nodeToken: string;
  myUserId: number;
}

/** Idempotent — safe to call from multiple places; only runs once per page load. */
export function ensureCoreBootstrap(opts: CoreBootstrapOptions): Promise<void> {
  if (coreReadyPromise) return coreReadyPromise;

  coreReadyPromise = (async () => {
    WM_DEBUG.bootstrapStartedAt = new Date().toLocaleTimeString();
    WM_DEBUG.myUserId = opts.myUserId;
    console.log('[WM-Core] === bootstrap START === myUserId =', opts.myUserId,
      '— type WM_DEBUG in the console at any time to see current state.');
    try {
      myUserId = opts.myUserId;
      setNodeToken(opts.nodeToken);
      WM_DEBUG.nodeTokenSet = true;
      initE2EE(e2eeNodeApi);
      groupE2EEInstance = GroupE2EEService.getInstance(groupE2EEApiShim());

      console.log('[WM-Core] ensuring E2EE device is registered...');
      await getE2EE().ensureRegistered();
      WM_DEBUG.e2eeRegistered = true;
      WM_DEBUG.deviceId = await getE2EE().getDeviceId();
      console.log('[WM-Core] device id =', WM_DEBUG.deviceId);

      const { socket } = createChatSocket(opts.nodeToken, {
        onStatus: (s) => { WM_DEBUG.socketStatus = s; console.log('[WM-Socket] status:', s); },
        onConnected: () => {
          WM_DEBUG.socketConnected = true;
          console.log('[WM-Socket] connected + joined room for user', myUserId);
        },
        onMessage:      (m) => privateHandlers.forEach(h => h(m)),
        onGroupMessage: (m) => groupHandlers.forEach(h => h(m)),
        onIdentityChanged: (e) => {
          console.log('[WM-Socket] identity_changed:', e);
          if (typeof e.user_id === 'number') getE2EE().clearAllSecretsFor(e.user_id);
        },
        onSessionResetRequest: (e) => {
          console.log('[WM-Socket] session_reset_request:', e);
          if (typeof e.from_user_id === 'number') getE2EE().clearAllSecretsFor(e.from_user_id);
        },
        onChannelPostCreated:     (e) => channelPostCreatedHandlers.forEach(h => h(e)),
        onChannelPostUpdated:     (e) => channelPostUpdatedHandlers.forEach(h => h(e)),
        onChannelPostDeleted:     (e) => channelPostDeletedHandlers.forEach(h => h(e)),
        onChannelPostPinned:      (e) => channelPostPinnedHandlers.forEach(h => h(e)),
        onChannelPostReaction:    (e) => channelPostReactionHandlers.forEach(h => h(e)),
        onChannelCommentAdded:    (e) => channelCommentAddedHandlers.forEach(h => h(e)),
        onChannelCommentDeleted:  (e) => channelCommentDeletedHandlers.forEach(h => h(e)),
        onChannelCommentReaction: (e) => channelCommentReactionHandlers.forEach(h => h(e)),
        onChannelStreamStarted:   (e) => channelStreamStartedHandlers.forEach(h => h(e)),
        onChannelStreamEnded:     (e) => channelStreamEndedHandlers.forEach(h => h(e)),
        onChannelStreamUpdated:   (e) => channelStreamUpdatedHandlers.forEach(h => h(e)),
        onStreamViewerCount:      (e) => streamViewerCountHandlers.forEach(h => h(e)),
        onLivestreamChatMessage:  (e) => livestreamChatMessageHandlers.forEach(h => h(e)),
        onLivestreamChatReaction: (e) => livestreamChatReactionHandlers.forEach(h => h(e)),
        onLivestreamChatError:    (e) => livestreamChatErrorHandlers.forEach(h => h(e)),
      });
      chatSocket = socket;

      WM_DEBUG.bootstrapDoneAt = new Date().toLocaleTimeString();
      console.log('[WM-Core] === bootstrap DONE ===');
    } catch (e) {
      wmDebugError('ensureCoreBootstrap', e);
      throw e;
    }
  })();

  return coreReadyPromise;
}
