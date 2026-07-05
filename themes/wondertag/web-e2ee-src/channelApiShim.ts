/**
 * Thin typed wrappers around the Node.js Channels REST API
 * (`/api/node/channel/*`). Field names/response shapes below were verified
 * directly against `nodejs/routes/channels/{management,posts,comments,
 * reactions,subscriptions}.js` (not just inferred), since a few endpoints
 * have subtle gotchas:
 *
 *   - `channel/list` is the ONE endpoint that's actually a shared dispatcher
 *     (`channelsDispatcher` in routes/channels/index.js) keyed off a `type`
 *     field — every other endpoint here (details/posts/comments/reactions/
 *     subscribe) is a dedicated route with no `type`/`action` param needed.
 *   - `channel/list`'s `total_count` is just `channels.length` for THIS
 *     page (not a true grand total) — there's no `has_more` either, so
 *     pagination there has to use the "got a full page → assume there's
 *     more" heuristic. `channel/posts` and `channel/comments`, by contrast,
 *     DO return a real `total_count` and an honest `has_more` flag — don't
 *     conflate the two pagination shapes.
 *   - Comment reactions accept ONLY the field name `reaction`; post
 *     reactions accept `reaction` OR `emoji` — always send `reaction` so the
 *     same call shape works for both.
 *   - `add-comment` returns no comment object at all (bare success) — the
 *     created comment only ever arrives via its own `channel:comment_added`
 *     socket push (see core.ts's onChannelCommentAdded).
 */

import { nodePost } from './nodeApiShim';

// ─── Wire types (verified against formatChannel/formatPost/formatComment) ──

export interface ChannelSummary {
  id: number;
  name: string;
  username: string | null;
  avatar_url: string;
  description: string | null;
  subscribers_count: number;
  posts_count: number;
  owner_id: number;
  is_owner: boolean;
  is_private: boolean;
  is_verified: boolean;
  is_admin: boolean;
  is_subscribed: boolean;
  unread_count: number;
  is_premium: boolean;
  created_time: number;
  category: string | null;
}

export interface ChannelMedia {
  url: string;
  type: 'image' | 'video' | 'audio' | 'file';
  filename: string | null;
}

export interface ChannelReaction {
  emoji: string;
  count: number;
  user_reacted?: boolean;
  user_ids?: number[];
  recent_users?: unknown;
}

export interface ChannelPollOption {
  id: number;
  text: string;
  vote_count: number;
  percent: number;
  is_voted: boolean;
}

export interface ChannelPoll {
  id: number;
  question: string;
  poll_type: 'regular' | 'quiz';
  is_anonymous: boolean;
  allows_multiple_answers: boolean;
  is_closed: boolean;
  total_votes: number;
  created_by: number;
  options: ChannelPollOption[];
}

export interface ChannelPost {
  id: number;
  author_id: number;
  author_username: string | null;
  author_name: string;
  author_avatar: string;
  text: string | null;
  poll: ChannelPoll | null;
  media: ChannelMedia[];
  created_time: number;
  is_edited: boolean;
  edited_time: number | null;
  is_pinned: boolean;
  views_count: number;
  reactions_count: number;
  comments_count: number;
  reactions: ChannelReaction[];
  is_paywall: boolean;
  paywall_type: 'free' | 'stars' | 'subscribers_only' | null;
  paywall_price_stars: number | null;
  has_access: boolean;
  already_purchased: boolean;
}

export interface ChannelComment {
  id: number;
  user_id: number;
  username: string | null;
  user_name: string;
  user_avatar: string;
  text: string;
  sticker: string | null;
  time: number;
  edited_time: number | null;
  reply_to_comment_id: number | null;
  reactions_count: number;
  reactions: ChannelReaction[];
  written_as_channel: boolean;
  channel_name: string | null;
  channel_avatar: string | null;
}

interface ApiEnvelope {
  api_status: number;
  error_code?: number | null;
  error_message?: string | null;
}

// ─── Channel list / discovery ───────────────────────────────────────────────
// All three go through the shared `type`-dispatched /channel/list endpoint —
// there is no dedicated route for any of these.

async function fetchChannelList(type: 'get_list' | 'get_subscribed' | 'search', opts: {
  query?: string; limit?: number; offset?: number;
} = {}): Promise<{ channels: ChannelSummary[]; hasMore: boolean }> {
  const limit = opts.limit ?? 20;
  const resp = await nodePost<ApiEnvelope & { channels?: ChannelSummary[] }>('/api/node/channel/list', {
    type, query: opts.query, limit, offset: opts.offset ?? 0,
  });
  const channels = resp.channels ?? [];
  // No real total_count/has_more from this endpoint — "got a full page" is
  // the only signal available that more might exist.
  return { channels, hasMore: channels.length === limit };
}

export const getChannelList       = (opts?: { limit?: number; offset?: number }) => fetchChannelList('get_list', opts);
export const getSubscribedChannels = (opts?: { limit?: number; offset?: number }) => fetchChannelList('get_subscribed', opts);
export const searchChannels       = (query: string, opts?: { limit?: number; offset?: number }) => fetchChannelList('search', { ...opts, query });

export async function getChannelDetails(channelId: number): Promise<{ channel: ChannelSummary; admins: unknown[] } | null> {
  const resp = await nodePost<ApiEnvelope & { channel?: ChannelSummary; admins?: unknown[] }>('/api/node/channel/details', {
    channel_id: channelId,
  });
  if (resp.api_status !== 200 || !resp.channel) {
    console.error('[WM-Channels] getChannelDetails failed:', resp.error_message);
    return null;
  }
  return { channel: resp.channel, admins: resp.admins ?? [] };
}

/** Goes through the shared `type`-dispatched /channel/list endpoint (see fetchChannelList's comment) — no dedicated route for this one either. */
export async function markChannelRead(channelId: number, lastPostId: number): Promise<boolean> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/list', {
    type: 'mark_read', channel_id: channelId, last_post_id: lastPostId,
  });
  return resp.api_status === 200;
}

export interface ChannelActionResult { ok: boolean; error?: string; }

export async function subscribeToChannel(channelId: number): Promise<ChannelActionResult> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/subscribe', { channel_id: channelId });
  if (resp.api_status !== 200) console.error('[WM-Channels] subscribe failed:', resp.error_message);
  return { ok: resp.api_status === 200, error: resp.error_message ?? undefined };
}

/** Server rejects with "Owner cannot unsubscribe from own channel" (api_status 400) if you own the channel — this is an intentional business rule, not a bug. */
export async function unsubscribeFromChannel(channelId: number): Promise<ChannelActionResult> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/unsubscribe', { channel_id: channelId });
  if (resp.api_status !== 200) console.error('[WM-Channels] unsubscribe failed:', resp.error_message);
  return { ok: resp.api_status === 200, error: resp.error_message ?? undefined };
}

// ─── Posts ──────────────────────────────────────────────────────────────────

export async function getChannelPosts(channelId: number, opts: {
  limit?: number; beforePostId?: number;
} = {}): Promise<{ posts: ChannelPost[]; totalCount: number; hasMore: boolean }> {
  const resp = await nodePost<ApiEnvelope & { posts?: ChannelPost[]; total_count?: number; has_more?: boolean }>(
    '/api/node/channel/posts',
    { channel_id: channelId, limit: opts.limit ?? 20, before_post_id: opts.beforePostId },
  );
  return {
    posts: resp.posts ?? [],
    totalCount: resp.total_count ?? 0,
    hasMore: !!resp.has_more,
  };
}

export async function registerPostView(postId: number): Promise<void> {
  try { await nodePost('/api/node/channel/post-view', { post_id: postId }); }
  catch (e) { console.debug('[WM-Channels] registerPostView (non-critical) failed', e); }
}

// ─── Comments ───────────────────────────────────────────────────────────────

export async function getPostComments(postId: number, opts: {
  limit?: number; offset?: number;
} = {}): Promise<{ comments: ChannelComment[]; totalCount: number; hasMore: boolean }> {
  const resp = await nodePost<ApiEnvelope & { comments?: ChannelComment[]; total_count?: number; has_more?: boolean }>(
    '/api/node/channel/comments',
    { post_id: postId, limit: opts.limit ?? 50, offset: opts.offset ?? 0 },
  );
  return {
    comments: resp.comments ?? [],
    totalCount: resp.total_count ?? 0,
    hasMore: !!resp.has_more,
  };
}

/** No comment object comes back from this call — see file header. Only tells you whether the write succeeded. */
export async function addComment(postId: number, text: string, opts: { replyToId?: number } = {}): Promise<boolean> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/add-comment', {
    post_id: postId, text, reply_to_id: opts.replyToId,
  });
  if (resp.api_status !== 200) console.error('[WM-Channels] addComment failed:', resp.error_message);
  return resp.api_status === 200;
}

export async function deleteComment(postId: number, commentId: number): Promise<boolean> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/delete-comment', { post_id: postId, comment_id: commentId });
  return resp.api_status === 200;
}

// ─── Reactions ──────────────────────────────────────────────────────────────
// Post reactions are single-emoji-per-user server-side (reacting again
// REPLACES the previous emoji, it does not add a second one) — reflect that
// in the UI, don't build a multi-select reaction picker.

export async function addPostReaction(postId: number, emoji: string): Promise<boolean> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/post-reaction', { post_id: postId, reaction: emoji });
  return resp.api_status === 200;
}

export async function removePostReaction(postId: number, emoji?: string): Promise<boolean> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/post-unreaction', { post_id: postId, reaction: emoji });
  return resp.api_status === 200;
}

/** Comment reactions only ever accept the field name `reaction` (unlike post reactions, which also accept `emoji`). */
export async function addCommentReaction(commentId: number, emoji: string): Promise<boolean> {
  const resp = await nodePost<ApiEnvelope>('/api/node/channel/comment-reaction', { comment_id: commentId, reaction: emoji });
  return resp.api_status === 200;
}

// ─── Polls ──────────────────────────────────────────────────────────────────

/**
 * Votes on a channel poll. `channelId` (sent as `page_id`, matching the
 * server's own field name) is optional but needed for the server to also
 * broadcast `channel_poll_updated` to room `page${channelId}` for OTHER
 * viewers — we don't listen for that event ourselves (would need a second,
 * poll-specific room-join mechanism, not worth it for this phase), we just
 * apply our OWN vote's returned `poll` object directly to the DOM.
 */
export async function votePoll(pollId: number, optionIds: number[], channelId?: number): Promise<ChannelPoll | null> {
  const resp = await nodePost<ApiEnvelope & { poll?: ChannelPoll }>('/api/node/channel/poll/vote', {
    poll_id: pollId, option_ids: optionIds, page_id: channelId,
  });
  if (resp.api_status !== 200 || !resp.poll) {
    console.error('[WM-Channels] votePoll failed:', resp.error_message);
    return null;
  }
  return resp.poll;
}
