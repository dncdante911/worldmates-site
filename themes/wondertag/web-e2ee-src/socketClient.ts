/**
 * Real-time transport — Socket.IO client wiring, mirroring
 * windows-messenger/src/socket.ts's connection options and event names
 * exactly, so the backend needs zero changes to support the web client.
 */

import { io, type Socket } from 'socket.io-client';
import { SOCKET_URL } from './nodeApiShim';
import type { ChannelPost, ChannelComment } from './channelApiShim';

export interface MessageItem {
  [key: string]: unknown;
}

// ─── Channel events (routes/channels/*.js broadcasts, channel_${channelId} room) ──
// Unlike private/group chat (server auto-joins the user's own room on
// `join`), channel room membership is client-driven — see core.ts's
// joinChannelRoom/leaveChannelRoom, which emit `channel:subscribe`/
// `channel:unsubscribe` (handled in nodejs/listeners/channels-listener.js).

export interface ChannelPostCreatedEvent { channelId: number; post: ChannelPost; }
/** PARTIAL payload — only these fields, not a full ChannelPost. Patch the existing card, don't replace it. */
export interface ChannelPostUpdatedEvent { postId: number; text?: string | null; media?: unknown; updatedAt: number; }
export interface ChannelPostDeletedEvent { postId: number; }
export interface ChannelPostPinnedEvent { postId: number; isPinned: boolean; }
export interface ChannelPostReactionEvent { postId: number; userId: number; emoji: string; action: 'add' | 'remove'; }
/** REDUCED comment shape (no reactions/sticker/reply-id) — fine, a brand-new comment has none of those yet. */
export interface ChannelCommentAddedEvent { channelId: number; postId: number; comment: Partial<ChannelComment>; }
export interface ChannelCommentDeletedEvent { postId: number; commentId: number; }
export interface ChannelCommentReactionEvent { postId: number; commentId: number; userId: number; emoji: string; action: 'add' | 'remove'; }

// ─── Livestream events (routes/channels/livestream.js + listeners/livestream-chat-listener.js) ──
// channel:stream_* reach the already-joined channel_${channelId} room (see
// core.ts's joinChannelRoom) — no extra room-join needed to know a stream
// started/ended while browsing a channel. livestream:chat:* are a SEPARATE,
// ephemeral (not persisted) chat channel scoped to the live session itself —
// join/leave it explicitly via joinLivestreamChat/leaveLivestreamChat.

export interface ChannelStreamStartedEvent {
  channelId: number; streamId: number; roomName: string; quality: string; title: string;
  isPremium?: boolean; hostUserId: number; hostName: string; hostAvatar: string;
  startedAt?: number; targetBitrate?: number; livekitUrl?: string;
}
export interface ChannelStreamEndedEvent { channelId: number; streamId: number; roomName: string; }
export interface ChannelStreamUpdatedEvent { channelId: number; streamId: number; title?: string; description?: string; }
export interface StreamViewerCountEvent { roomName: string; channelId: number; count: number; }

export interface LivestreamChatMessage {
  id: string; channelId: number; userId: number; author: string; avatar: string;
  isHost: boolean; text: string; time: number;
}
export interface LivestreamChatReactionEvent { channelId: number; messageId: string; emoji: string; userId: number; }
export interface LivestreamChatErrorEvent { code: string; channelId: number; }

export interface TypingEvent {
  from_user_id?: number;
  group_id?:     number;
  [key: string]: unknown;
}

export interface MessageSeenEvent {
  [key: string]: unknown;
}

export interface SocketHandlers {
  onStatus?:              (status: string) => void;
  onConnected?:           () => void;

  onMessage?:             (msg: MessageItem) => void;
  onGroupMessage?:        (msg: MessageItem & { group_id: number }) => void;
  onTyping?:              (event: TypingEvent) => void;
  onTypingDone?:          (event: TypingEvent) => void;
  onMessageSeen?:         (event: MessageSeenEvent) => void;

  onUserOnline?:          (data: Record<string, unknown>) => void;
  onUserOffline?:         (data: Record<string, unknown>) => void;

  /** E2EE self-heal signals (see docs/SIGNAL_E2EE_HANDOFF.md) */
  onSessionResetRequest?: (data: { from_user_id?: number; [k: string]: unknown }) => void;
  onIdentityChanged?:     (data: { user_id?: number; device_id?: string; [k: string]: unknown }) => void;

  /** Channels (see channels-listener.js) */
  onChannelPostCreated?:     (e: ChannelPostCreatedEvent) => void;
  onChannelPostUpdated?:     (e: ChannelPostUpdatedEvent) => void;
  onChannelPostDeleted?:     (e: ChannelPostDeletedEvent) => void;
  onChannelPostPinned?:      (e: ChannelPostPinnedEvent) => void;
  onChannelPostReaction?:    (e: ChannelPostReactionEvent) => void;
  onChannelCommentAdded?:    (e: ChannelCommentAddedEvent) => void;
  onChannelCommentDeleted?:  (e: ChannelCommentDeletedEvent) => void;
  onChannelCommentReaction?: (e: ChannelCommentReactionEvent) => void;

  /** Livestreams (see livestream.js + livestream-chat-listener.js) */
  onChannelStreamStarted?:   (e: ChannelStreamStartedEvent) => void;
  onChannelStreamEnded?:     (e: ChannelStreamEndedEvent) => void;
  onChannelStreamUpdated?:   (e: ChannelStreamUpdatedEvent) => void;
  onStreamViewerCount?:      (e: StreamViewerCountEvent) => void;
  onLivestreamChatMessage?:  (e: LivestreamChatMessage) => void;
  onLivestreamChatReaction?: (e: LivestreamChatReactionEvent) => void;
  onLivestreamChatError?:    (e: LivestreamChatErrorEvent) => void;
}

/**
 * Creates a managed Socket.IO connection.
 * Returns a { socket, destroy } object; call destroy() when leaving the page.
 */
export function createChatSocket(token: string, handlers: SocketHandlers): { socket: Socket; destroy: () => void } {
  let destroyed = false;

  const socket = io(SOCKET_URL, {
    transports:           ['websocket'],
    auth:                 { token },
    reconnectionDelay:    3000,
    reconnectionDelayMax: 15000,
    timeout:              15000,
  });

  socket.on('connect_error', (err: Error) => {
    handlers.onStatus?.(`Connection error: ${err.message}`);
  });

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  socket.on('connect', () => {
    handlers.onStatus?.('Connected');
    // JoinController resolves the real user_id server-side from this token
    // (Wo_AppsSessions lookup) — both fields intentionally carry the token.
    socket.emit('join', { user_id: token, access_token: token });
    handlers.onConnected?.();
  });

  socket.on('disconnect', (reason: string) => {
    handlers.onStatus?.(`Disconnected (${reason})`);
    if (reason === 'io server disconnect') {
      setTimeout(() => { if (!destroyed) socket.connect(); }, 5000);
    }
  });

  socket.on('reconnect', () => {
    handlers.onStatus?.('Reconnected');
    socket.emit('join', { user_id: token, access_token: token });
  });

  // ── Private messages ─────────────────────────────────────────────────────

  socket.on('private_message', (data: MessageItem) => handlers.onMessage?.(data));
  socket.on('new_message',     (data: MessageItem) => handlers.onMessage?.(data));

  // ── Group messages ────────────────────────────────────────────────────────

  socket.on('group_message', (data: MessageItem & { group_id: number }) => handlers.onGroupMessage?.(data));

  // ── Channels ──────────────────────────────────────────────────────────────

  socket.on('channel:post_created',     (d: ChannelPostCreatedEvent)     => handlers.onChannelPostCreated?.(d));
  socket.on('channel:post_updated',     (d: ChannelPostUpdatedEvent)     => handlers.onChannelPostUpdated?.(d));
  socket.on('channel:post_deleted',     (d: ChannelPostDeletedEvent)     => handlers.onChannelPostDeleted?.(d));
  socket.on('channel:post_pinned',      (d: ChannelPostPinnedEvent)      => handlers.onChannelPostPinned?.(d));
  socket.on('channel:post_reaction',    (d: ChannelPostReactionEvent)    => handlers.onChannelPostReaction?.(d));
  socket.on('channel:comment_added',    (d: ChannelCommentAddedEvent)    => handlers.onChannelCommentAdded?.(d));
  socket.on('channel:comment_deleted',  (d: ChannelCommentDeletedEvent)  => handlers.onChannelCommentDeleted?.(d));
  socket.on('channel:comment_reaction', (d: ChannelCommentReactionEvent) => handlers.onChannelCommentReaction?.(d));

  // ── Livestreams ───────────────────────────────────────────────────────────

  socket.on('channel:stream_started', (d: ChannelStreamStartedEvent) => handlers.onChannelStreamStarted?.(d));
  socket.on('channel:stream_ended',   (d: ChannelStreamEndedEvent)   => handlers.onChannelStreamEnded?.(d));
  socket.on('channel:stream_updated', (d: ChannelStreamUpdatedEvent) => handlers.onChannelStreamUpdated?.(d));
  socket.on('stream:viewer_count',    (d: StreamViewerCountEvent)    => handlers.onStreamViewerCount?.(d));
  socket.on('livestream:chat',          (d: LivestreamChatMessage)         => handlers.onLivestreamChatMessage?.(d));
  socket.on('livestream:chat:reaction', (d: LivestreamChatReactionEvent)   => handlers.onLivestreamChatReaction?.(d));
  socket.on('livestream:chat:error',    (d: LivestreamChatErrorEvent)      => handlers.onLivestreamChatError?.(d));

  // ── Typing indicators ─────────────────────────────────────────────────────

  socket.on('typing',      (data: TypingEvent) => handlers.onTyping?.(data));
  socket.on('typing_done', (data: TypingEvent) => handlers.onTypingDone?.(data));

  // ── Read receipts ─────────────────────────────────────────────────────────

  socket.on('lastseen',      (data: MessageSeenEvent) => handlers.onMessageSeen?.(data));
  socket.on('seen_messages', (data: MessageSeenEvent) => handlers.onMessageSeen?.(data));

  // ── Presence ──────────────────────────────────────────────────────────────

  socket.on('on_user_loggedin',  (data: Record<string, unknown>) => handlers.onUserOnline?.({ ...data, is_online: true }));
  socket.on('on_user_loggedoff', (data: Record<string, unknown>) => handlers.onUserOffline?.({ ...data, is_online: false }));

  // ── E2EE self-heal (session_reset_request / identity_changed) ──────────────

  socket.on('signal:session_reset_request', (data: any) => handlers.onSessionResetRequest?.(data));
  socket.on('identity_changed',             (data: any) => handlers.onIdentityChanged?.(data));

  return {
    socket,
    destroy: () => { destroyed = true; socket.disconnect(); },
  };
}
