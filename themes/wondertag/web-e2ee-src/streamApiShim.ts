/**
 * Thin typed wrappers around the Node.js Livestream + Recordings REST API
 * (`/api/node/channels/:id/livestream/*`, `/api/node/recordings/*`). Field
 * names verified directly against `nodejs/routes/channels/livestream.js` and
 * `nodejs/routes/recordings.js` (not just inferred) — a few gotchas:
 *
 *   - `livestream/join` does NOT require the viewer to be subscribed to the
 *     channel — any authenticated user can watch.
 *   - `livestream/leave` is a documented no-op kept only for client
 *     compatibility (viewer counts are derived from LiveKit webhooks now) —
 *     still call it so behavior matches native clients, but don't await it
 *     with any urgency (fire-and-forget is fine).
 *   - Recording/clip FILE urls (for direct <video src>) need the access
 *     token as a query param, not a header, since <video> can't send custom
 *     request headers — the backend's authMiddleware already supports
 *     `req.query.access_token` as a fallback for exactly this reason.
 */

import { nodeGet, nodePost, getNodeToken, NODE_BASE_URL } from './nodeApiShim';

// ─── Wire types (verified against livestream.js's join/active handlers) ────

export interface ActiveStreamInfo {
  stream_id: number;
  room_name: string;
  title: string;
  description: string | null;
  quality: string;
  category: string | null;
  tags: string | null;
  viewer_count: number;
  host_user_id: number;
  host_name: string;
  host_avatar: string;
  social_links: unknown[];
  is_adult: boolean;
  chat_mode: 'all' | 'followers';
  started_at: number;
}

export interface JoinStreamResult {
  stream_id: number;
  room_name: string;
  quality: string;
  livekit_url: string;
  token: string;
  identity: string;
  host_user_id: number;
  host_name: string;
  host_avatar: string;
  title: string;
  description: string | null;
  category: string | null;
  social_links: unknown[];
  is_adult: boolean;
  chat_mode: 'all' | 'followers';
  following: boolean;
  follower_count: number;
  is_host: boolean;
  viewer_count: number;
}

interface ApiEnvelope { api_status: number; error_message?: string; }

export async function getActiveStream(channelId: number): Promise<ActiveStreamInfo | null> {
  const resp = await nodeGet<ApiEnvelope & { active: boolean; stream?: ActiveStreamInfo }>(
    `/api/node/channels/${channelId}/livestream/active`,
  );
  return resp.active && resp.stream ? resp.stream : null;
}

export async function joinStream(channelId: number): Promise<JoinStreamResult | null> {
  const resp = await nodePost<ApiEnvelope & JoinStreamResult>(
    `/api/node/channels/${channelId}/livestream/join`, {},
  );
  if (resp.api_status !== 200) {
    console.error('[WM-Stream] joinStream failed:', resp.error_message);
    return null;
  }
  return resp;
}

/** Documented server no-op — fire-and-forget is fine, see file header. */
export function leaveStream(channelId: number): void {
  nodePost(`/api/node/channels/${channelId}/livestream/leave`, {}).catch(() => {});
}

// ─── Recordings ─────────────────────────────────────────────────────────────

export interface StreamRecording {
  id: number;
  room_name: string;
  type: 'group_call' | 'channel_stream' | 'private_call';
  uploader_id: number;
  filename: string;
  file_size: number;
  duration: number;
  mime_type: string;
  title: string | null;
  description: string | null;
  created_at: string;
}

export async function getChannelRecordings(channelId: number): Promise<StreamRecording[]> {
  const resp = await nodeGet<ApiEnvelope & { recordings?: StreamRecording[] }>(
    `/api/node/recordings/channel/${channelId}`,
  );
  return resp.recordings ?? [];
}

/** Direct, headerless URL for a <video src> / <a href download> — auth via query param (see file header). */
export function recordingFileUrl(recordingId: number): string {
  return `${NODE_BASE_URL}/api/node/recordings/file/${recordingId}?access_token=${encodeURIComponent(getNodeToken())}`;
}

// ─── Clips ──────────────────────────────────────────────────────────────────

export interface StreamClip {
  id: number;
  recording_id: number;
  channel_id: number;
  filename: string;
  file_size: number;
  duration: number;
  start_seconds: number;
  end_seconds: number;
  title: string | null;
  created_at: string;
}

export async function getChannelClips(channelId: number): Promise<StreamClip[]> {
  const resp = await nodeGet<ApiEnvelope & { clips?: StreamClip[] }>(
    `/api/node/clips/channel/${channelId}`,
  );
  return resp.clips ?? [];
}

/** Server enforces 5-60s and bounds against the recording's own duration — this is just the request shape. */
export async function createClip(recordingId: number, startSeconds: number, endSeconds: number, title?: string): Promise<StreamClip | null> {
  const resp = await nodePost<ApiEnvelope & { clip?: StreamClip }>(
    `/api/node/recordings/${recordingId}/clip`, { start_seconds: startSeconds, end_seconds: endSeconds, title },
  );
  if (resp.api_status !== 200 || !resp.clip) {
    console.error('[WM-Stream] createClip failed:', resp.error_message);
    return null;
  }
  return resp.clip;
}

export function clipFileUrl(clipId: number): string {
  return `${NODE_BASE_URL}/api/node/clips/file/${clipId}?access_token=${encodeURIComponent(getNodeToken())}`;
}
