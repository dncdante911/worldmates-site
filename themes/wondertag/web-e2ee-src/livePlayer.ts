/**
 * Thin wrapper around livekit-client's Room for VIEWER-ONLY playback (no
 * publishing/hosting from the browser — that's out of scope, see the
 * livestream-viewing plan). Isolated in its own module so streamController.ts
 * never has to know LiveKit's API shape directly.
 *
 * Quality switching is a pure client<->SFU capability
 * (RemoteTrackPublication.setVideoQuality) — no backend endpoint involved,
 * since the ingress already publishes 3 simulcast layers per stream.
 */

import { Room, RoomEvent, Track, VideoQuality, type RemoteTrack, type RemoteTrackPublication, type RemoteParticipant } from 'livekit-client';

export type StreamQuality = 'auto' | 'high' | 'medium' | 'low';

export interface LivePlayerHandlers {
  onVideoAttached?: () => void;
  onDisconnected?: () => void;
  onError?: (e: Error) => void;
}

const QUALITY_MAP: Record<'high' | 'medium' | 'low', VideoQuality> = {
  high: VideoQuality.HIGH, medium: VideoQuality.MEDIUM, low: VideoQuality.LOW,
};

export class LivePlayer {
  private room: Room | null = null;
  private videoEl: HTMLVideoElement;
  private audioEls: HTMLAudioElement[] = [];
  private handlers: LivePlayerHandlers = {};

  constructor(videoEl: HTMLVideoElement) {
    this.videoEl = videoEl;
  }

  async connect(livekitUrl: string, token: string, handlers: LivePlayerHandlers = {}): Promise<void> {
    this.handlers = handlers;
    const room = new Room({ adaptiveStream: true, dynacast: true });
    this.room = room;

    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub: RemoteTrackPublication, _participant: RemoteParticipant) => {
      if (track.kind === Track.Kind.Video) {
        track.attach(this.videoEl);
        this.handlers.onVideoAttached?.();
      } else if (track.kind === Track.Kind.Audio) {
        const audioEl = track.attach() as HTMLAudioElement;
        audioEl.style.display = 'none';
        document.body.appendChild(audioEl);
        this.audioEls.push(audioEl);
      }
    });

    room.on(RoomEvent.Disconnected, () => this.handlers.onDisconnected?.());

    try {
      await room.connect(livekitUrl, token);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      this.handlers.onError?.(err);
      throw err;
    }
  }

  /** 'auto' just requests HIGH and lets LiveKit's adaptiveStream/dynacast downgrade under real bandwidth pressure — there's no distinct "auto" value in the SDK's VideoQuality enum. */
  setQuality(quality: StreamQuality): void {
    if (!this.room) return;
    const target = quality === 'auto' ? VideoQuality.HIGH : QUALITY_MAP[quality];
    this.room.remoteParticipants.forEach((participant) => {
      participant.videoTrackPublications.forEach((pub) => {
        if ('setVideoQuality' in pub) (pub as RemoteTrackPublication).setVideoQuality(target);
      });
    });
  }

  setVolume(volume: number): void {
    this.videoEl.volume = Math.max(0, Math.min(1, volume));
  }

  setMuted(muted: boolean): void {
    this.videoEl.muted = muted;
  }

  async disconnect(): Promise<void> {
    this.audioEls.forEach(el => el.remove());
    this.audioEls = [];
    if (this.room) {
      await this.room.disconnect();
      this.room = null;
    }
  }
}
