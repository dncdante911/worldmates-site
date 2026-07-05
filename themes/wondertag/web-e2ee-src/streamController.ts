/**
 * Powers a channel's livestream page (layout/channel/stream-view.phtml):
 * a custom-built video player (live via LiveKit + recorded via a plain
 * <video>, one shared control-bar shell, features gated per mode — see the
 * livestream-viewing plan's feature table) plus a Twitch-style live chat
 * panel wired to the SEPARATE, ephemeral `livestream:chat:*` socket events
 * (not the channel's post/comment events).
 *
 * Mode selection: if the channel has an active stream, go live; otherwise
 * fall back to a list of past recordings for that channel (each playable,
 * with speed control — quality selection and live chat only make sense in
 * live mode, see core.ts's onChannelStream* / onLivestreamChat* wiring).
 */

import { ensureCoreBootstrap, wmDebugError, getMyUserId, joinChannelRoom, leaveChannelRoom, WM_DEBUG,
  onChannelStreamStarted, onChannelStreamEnded, onChannelStreamUpdated,
  joinLivestreamChat, leaveLivestreamChat, sendLivestreamChatMessage, reactLivestreamChatMessage,
  onLivestreamChatMessage, onLivestreamChatReaction, onLivestreamChatError,
  type CoreBootstrapOptions,
} from './core';
import { getActiveStream, joinStream, leaveStream, getChannelRecordings, recordingFileUrl,
  getChannelClips, createClip, clipFileUrl,
  type JoinStreamResult, type StreamRecording, type StreamClip,
} from './streamApiShim';
import { LivePlayer, type StreamQuality } from './livePlayer';
import { escapeHtml } from './chatController';

const CHAT_REACTIONS = ['❤️', '😂', '👍', '😮', '🔥', '😢'];

let channelId = 0;
let mode: 'live' | 'recorded' | 'offline' = 'offline';
let livePlayer: LivePlayer | null = null;
let currentRecording: StreamRecording | null = null;
let controlsHideTimer: ReturnType<typeof setTimeout> | null = null;
let joinedLivestreamChat = false;

function root(): HTMLElement | null {
  return document.querySelector('#wm-stream-root');
}

// ─── Player shell (shared by live + recorded modes) ────────────────────────

function renderPlayerShell(): void {
  const r = root();
  if (!r) return;
  r.innerHTML = `
    <div class="wm-stream-page">
      <div class="wm-stream-main">
        <div class="wm-player" id="wm-player">
          <video id="wm-player-video" playsinline></video>
          <div class="wm-player-live-tag" id="wm-player-live-tag" style="display:none">🔴 LIVE</div>
          <div class="wm-player-overlay-msg" id="wm-player-overlay-msg" style="display:none"></div>
          <div class="wm-player-controls" id="wm-player-controls">
            <button type="button" class="wm-player-btn" id="wm-player-playpause" title="Play/Pause">▶</button>
            <input type="range" class="wm-player-seek" id="wm-player-seek" min="0" max="100" value="0" style="display:none">
            <button type="button" class="wm-player-btn" id="wm-player-mute" title="Mute">🔊</button>
            <input type="range" class="wm-player-volume" id="wm-player-volume" min="0" max="100" value="100" title="Volume">
            <select class="wm-player-select" id="wm-player-quality" style="display:none" title="Quality">
              <option value="auto">Auto</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option>
            </select>
            <select class="wm-player-select" id="wm-player-speed" style="display:none" title="Speed">
              <option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="1.25">1.25x</option><option value="1.5">1.5x</option><option value="2">2x</option>
            </select>
            <span class="wm-player-spacer"></span>
            <button type="button" class="wm-player-btn" id="wm-player-clip-btn" title="Create clip" style="display:none">✂</button>
            <button type="button" class="wm-player-btn" id="wm-player-fullscreen" title="Fullscreen">⛶</button>
          </div>
          <div class="wm-clip-panel" id="wm-clip-panel" style="display:none">
            <div class="wm-clip-panel-row">
              <label>Start <input type="text" class="wm-clip-time-input" id="wm-clip-start" value="0:00"></label>
              <button type="button" class="wm-clip-use-btn" id="wm-clip-start-use">Use current time</button>
            </div>
            <div class="wm-clip-panel-row">
              <label>End <input type="text" class="wm-clip-time-input" id="wm-clip-end" value="0:15"></label>
              <button type="button" class="wm-clip-use-btn" id="wm-clip-end-use">Use current time</button>
            </div>
            <div class="wm-clip-panel-footer">
              <span class="wm-clip-duration" id="wm-clip-duration-label"></span>
              <span class="wm-clip-panel-spacer"></span>
              <button type="button" class="wm-clip-cancel-btn" id="wm-clip-cancel-btn">Cancel</button>
              <button type="button" class="wm-clip-create-btn" id="wm-clip-create-btn">Create clip</button>
            </div>
          </div>
        </div>
        <div class="wm-stream-info" id="wm-stream-info"></div>
        <div class="wm-stream-recordings-list" id="wm-stream-recordings-list" style="display:none"></div>
        <div class="wm-stream-clips-list" id="wm-stream-clips-list" style="display:none"></div>
      </div>
      <div class="wm-stream-chat" id="wm-stream-chat" style="display:none">
        <div class="wm-chat-header">Live chat</div>
        <div class="wm-chat-messages" id="wm-chat-messages"></div>
        <div class="wm-chat-composer">
          <input type="text" class="wm-chat-input" id="wm-chat-input" placeholder="Say something…" maxlength="500">
          <button type="button" class="wm-chat-send-btn" id="wm-chat-send-btn">Send</button>
        </div>
      </div>
    </div>`;
  wirePlayerChrome();
}

function playerEl(): HTMLElement | null { return document.querySelector('#wm-player'); }
function videoEl(): HTMLVideoElement | null { return document.querySelector('#wm-player-video'); }

function showOverlayMessage(text: string): void {
  const el = document.querySelector<HTMLElement>('#wm-player-overlay-msg');
  if (!el) return;
  el.textContent = text;
  el.style.display = text ? '' : 'none';
}

// ─── Player chrome wiring (play/pause, volume, quality, speed, fullscreen) ──

function wirePlayerChrome(): void {
  const video = videoEl();
  const playPauseBtn = document.querySelector<HTMLButtonElement>('#wm-player-playpause');
  const muteBtn = document.querySelector<HTMLButtonElement>('#wm-player-mute');
  const volumeSlider = document.querySelector<HTMLInputElement>('#wm-player-volume');
  const qualitySelect = document.querySelector<HTMLSelectElement>('#wm-player-quality');
  const speedSelect = document.querySelector<HTMLSelectElement>('#wm-player-speed');
  const seekSlider = document.querySelector<HTMLInputElement>('#wm-player-seek');
  const fullscreenBtn = document.querySelector<HTMLButtonElement>('#wm-player-fullscreen');
  const player = playerEl();
  if (!video || !player) return;

  playPauseBtn?.addEventListener('click', () => {
    if (video.paused) { video.play(); playPauseBtn.textContent = '⏸'; }
    else { video.pause(); playPauseBtn.textContent = '▶'; }
  });
  video.addEventListener('play',  () => { if (playPauseBtn) playPauseBtn.textContent = '⏸'; });
  video.addEventListener('pause', () => { if (playPauseBtn) playPauseBtn.textContent = '▶'; });

  muteBtn?.addEventListener('click', () => {
    video.muted = !video.muted;
    muteBtn.textContent = video.muted ? '🔇' : '🔊';
    livePlayer?.setMuted(video.muted);
  });
  volumeSlider?.addEventListener('input', () => {
    const v = parseInt(volumeSlider.value, 10) / 100;
    video.volume = v;
    livePlayer?.setVolume(v);
    if (muteBtn) muteBtn.textContent = v === 0 ? '🔇' : '🔊';
  });

  qualitySelect?.addEventListener('change', () => {
    livePlayer?.setQuality(qualitySelect.value as StreamQuality);
  });

  speedSelect?.addEventListener('change', () => {
    video.playbackRate = parseFloat(speedSelect.value);
  });

  if (seekSlider) {
    video.addEventListener('timeupdate', () => {
      if (!video.duration || seekSlider.matches(':active')) return;
      seekSlider.value = String((video.currentTime / video.duration) * 100);
    });
    seekSlider.addEventListener('input', () => {
      if (video.duration) video.currentTime = (parseInt(seekSlider.value, 10) / 100) * video.duration;
    });
  }

  fullscreenBtn?.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else player.requestFullscreen();
  });

  // Auto-hide the control bar over the video after a few seconds of no
  // mouse movement — standard modern-player UX, matches the "premium" feel
  // asked for elsewhere in the channels UI.
  const controls = document.querySelector<HTMLElement>('#wm-player-controls');
  const showControls = () => {
    controls?.classList.remove('wm-player-controls-hidden');
    if (controlsHideTimer) clearTimeout(controlsHideTimer);
    controlsHideTimer = setTimeout(() => controls?.classList.add('wm-player-controls-hidden'), 3000);
  };
  player.addEventListener('mousemove', showControls);
  player.addEventListener('mouseleave', () => controls?.classList.add('wm-player-controls-hidden'));
  showControls();

  wireClipPanel(video);
}

// ─── Clip creation (recorded mode only — needs a finished recording) ───────

function secondsToTimeLabel(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

/** Returns NaN for anything that doesn't parse as [m:]ss or plain seconds. */
function timeLabelToSeconds(label: string): number {
  const trimmed = label.trim();
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  const m = trimmed.match(/^(\d+):(\d{1,2})$/);
  if (!m) return NaN;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function updateClipDurationLabel(): void {
  const startInput = document.querySelector<HTMLInputElement>('#wm-clip-start');
  const endInput = document.querySelector<HTMLInputElement>('#wm-clip-end');
  const label = document.querySelector<HTMLElement>('#wm-clip-duration-label');
  const createBtn = document.querySelector<HTMLButtonElement>('#wm-clip-create-btn');
  if (!startInput || !endInput || !label || !createBtn) return;

  const start = timeLabelToSeconds(startInput.value);
  const end = timeLabelToSeconds(endInput.value);
  const duration = end - start;
  const valid = !isNaN(start) && !isNaN(end) && duration >= 5 && duration <= 60;

  label.textContent = isNaN(start) || isNaN(end)
    ? 'Enter valid times (m:ss)'
    : `${duration}s clip${duration < 5 || duration > 60 ? ' — must be 5-60s' : ''}`;
  label.classList.toggle('wm-clip-duration-invalid', !valid);
  createBtn.disabled = !valid;
}

function wireClipPanel(video: HTMLVideoElement): void {
  const clipBtn = document.querySelector<HTMLButtonElement>('#wm-player-clip-btn');
  const panel = document.querySelector<HTMLElement>('#wm-clip-panel');
  const startInput = document.querySelector<HTMLInputElement>('#wm-clip-start');
  const endInput = document.querySelector<HTMLInputElement>('#wm-clip-end');
  const cancelBtn = document.querySelector<HTMLButtonElement>('#wm-clip-cancel-btn');
  const createBtn = document.querySelector<HTMLButtonElement>('#wm-clip-create-btn');
  if (!clipBtn || !panel || !startInput || !endInput) return;

  clipBtn.addEventListener('click', () => {
    const willShow = panel.style.display === 'none';
    if (willShow) {
      const start = video.currentTime;
      startInput.value = secondsToTimeLabel(start);
      endInput.value = secondsToTimeLabel(Math.min(start + 15, video.duration || start + 15));
      updateClipDurationLabel();
    }
    panel.style.display = willShow ? '' : 'none';
  });
  cancelBtn?.addEventListener('click', () => { panel.style.display = 'none'; });

  document.querySelector('#wm-clip-start-use')?.addEventListener('click', () => {
    startInput.value = secondsToTimeLabel(video.currentTime);
    updateClipDurationLabel();
  });
  document.querySelector('#wm-clip-end-use')?.addEventListener('click', () => {
    endInput.value = secondsToTimeLabel(video.currentTime);
    updateClipDurationLabel();
  });
  startInput.addEventListener('input', updateClipDurationLabel);
  endInput.addEventListener('input', updateClipDurationLabel);

  createBtn?.addEventListener('click', async () => {
    if (!currentRecording) return;
    const start = timeLabelToSeconds(startInput.value);
    const end = timeLabelToSeconds(endInput.value);
    if (isNaN(start) || isNaN(end)) return;
    createBtn.disabled = true;
    createBtn.textContent = 'Creating…';
    try {
      const clip = await createClip(currentRecording.id, start, end);
      if (clip) {
        panel.style.display = 'none';
        loadClipsList();
      } else {
        wmDebugError('createClip', new Error('server rejected clip'));
      }
    } catch (e) {
      wmDebugError('createClip', e);
    } finally {
      createBtn.disabled = false;
      createBtn.textContent = 'Create clip';
    }
  });
}

function clipCardHtml(clip: StreamClip): string {
  return `
    <button type="button" class="wm-recording-card wm-clip-card" data-clip-id="${clip.id}">
      <div class="wm-recording-card-thumb">✂</div>
      <div class="wm-recording-card-title">${escapeHtml(clip.title || `Clip (${clip.duration}s)`)}</div>
      <div class="wm-recording-card-meta">${new Date(clip.created_at).toLocaleDateString()} · ${clip.duration}s</div>
    </button>`;
}

async function loadClipsList(): Promise<void> {
  if (!currentRecording) return;
  const listEl = document.querySelector<HTMLElement>('#wm-stream-clips-list');
  if (!listEl) return;
  try {
    const clips = await getChannelClips(channelId);
    if (clips.length === 0) { listEl.style.display = 'none'; return; }
    listEl.style.display = '';
    listEl.innerHTML = `
      <h3 class="wm-stream-recordings-heading">Clips</h3>
      <div class="wm-recordings-grid">${clips.map(clipCardHtml).join('')}</div>`;
    listEl.querySelectorAll<HTMLButtonElement>('.wm-clip-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        const clip = clips.find(c => c.id === parseInt(btn.dataset.clipId || '0', 10));
        if (clip) {
          const video = videoEl();
          if (video) { video.src = clipFileUrl(clip.id); video.play().catch(() => {}); }
        }
      });
    });
  } catch (e) {
    wmDebugError('loadClipsList', e);
  }
}

// ─── Live mode ──────────────────────────────────────────────────────────────

function renderStreamInfo(stream: JoinStreamResult | StreamRecording, isLive: boolean): void {
  const info = document.querySelector('#wm-stream-info');
  if (!info) return;
  if (isLive) {
    const s = stream as JoinStreamResult;
    info.innerHTML = `
      <h2 class="wm-stream-title">${escapeHtml(s.title || 'Untitled stream')}</h2>
      <p class="wm-stream-meta">
        <img class="wm-stream-host-avatar" src="${escapeHtml(s.host_avatar || '')}" alt="">
        ${escapeHtml(s.host_name)} · ${s.viewer_count.toLocaleString()} watching
      </p>
      ${s.description ? `<p class="wm-stream-desc">${escapeHtml(s.description)}</p>` : ''}`;
  } else {
    const r = stream as StreamRecording;
    info.innerHTML = `
      <h2 class="wm-stream-title">${escapeHtml(r.title || 'Recording')}</h2>
      <p class="wm-stream-meta">${new Date(r.created_at).toLocaleString()} · ${Math.round(r.duration / 60)} min</p>
      ${r.description ? `<p class="wm-stream-desc">${escapeHtml(r.description)}</p>` : ''}`;
  }
}

async function enterLiveMode(): Promise<void> {
  mode = 'live';
  const joined = await joinStream(channelId);
  if (!joined) { showOverlayMessage('Could not join stream.'); return; }

  renderStreamInfo(joined, true);
  document.querySelector<HTMLElement>('#wm-player-live-tag')!.style.display = '';
  document.querySelector<HTMLElement>('#wm-player-quality')!.style.display = '';
  document.querySelector<HTMLElement>('#wm-player-seek')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-player-speed')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-player-clip-btn')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-stream-recordings-list')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-stream-clips-list')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-stream-chat')!.style.display = '';

  const video = videoEl();
  if (!video) return;
  livePlayer = new LivePlayer(video);
  try {
    await livePlayer.connect(joined.livekit_url, joined.token, {
      onVideoAttached: () => { video.play().catch(() => {}); },
      onDisconnected: () => showOverlayMessage('Stream disconnected.'),
      onError: (e) => { wmDebugError('livePlayer.connect', e); showOverlayMessage('Could not connect to stream.'); },
    });
  } catch (e) {
    wmDebugError('enterLiveMode', e);
  }

  joinLivestreamChat(channelId);
  joinedLivestreamChat = true;
  wireChatComposer();
}

// ─── Recorded mode ──────────────────────────────────────────────────────────

async function enterOfflineMode(): Promise<void> {
  mode = 'offline';
  document.querySelector<HTMLElement>('#wm-player')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-stream-chat')!.style.display = 'none';
  const listEl = document.querySelector<HTMLElement>('#wm-stream-recordings-list');
  if (!listEl) return;
  listEl.style.display = '';
  listEl.innerHTML = `<div class="wm-stream-loading">Loading recordings…</div>`;

  try {
    const recordings = await getChannelRecordings(channelId);
    if (recordings.length === 0) {
      listEl.innerHTML = `<div class="wm-stream-empty">This channel isn't live right now, and has no past recordings yet.</div>`;
      return;
    }
    listEl.innerHTML = `
      <h3 class="wm-stream-recordings-heading">Not live right now — past broadcasts</h3>
      <div class="wm-recordings-grid">
        ${recordings.map(r => `
          <button type="button" class="wm-recording-card" data-recording-id="${r.id}">
            <div class="wm-recording-card-thumb">▶</div>
            <div class="wm-recording-card-title">${escapeHtml(r.title || 'Recording')}</div>
            <div class="wm-recording-card-meta">${new Date(r.created_at).toLocaleDateString()} · ${Math.round(r.duration / 60)} min</div>
          </button>`).join('')}
      </div>`;
    listEl.querySelectorAll<HTMLButtonElement>('.wm-recording-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rec = recordings.find(r => r.id === parseInt(btn.dataset.recordingId || '0', 10));
        if (rec) playRecording(rec);
      });
    });
  } catch (e) {
    wmDebugError('enterOfflineMode', e);
    listEl.innerHTML = `<div class="wm-stream-empty">Could not load recordings.</div>`;
  }
}

function playRecording(rec: StreamRecording): void {
  mode = 'recorded';
  currentRecording = rec;
  document.querySelector<HTMLElement>('#wm-player')!.style.display = '';
  document.querySelector<HTMLElement>('#wm-player-live-tag')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-player-quality')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-player-seek')!.style.display = '';
  document.querySelector<HTMLElement>('#wm-player-speed')!.style.display = '';
  document.querySelector<HTMLElement>('#wm-player-clip-btn')!.style.display = '';
  document.querySelector<HTMLElement>('#wm-clip-panel')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-stream-recordings-list')!.style.display = 'none';
  document.querySelector<HTMLElement>('#wm-stream-chat')!.style.display = 'none';

  renderStreamInfo(rec, false);
  const video = videoEl();
  if (!video) return;
  video.src = recordingFileUrl(rec.id);
  video.play().catch(() => {});

  loadClipsList();
}

// ─── Live chat ──────────────────────────────────────────────────────────────

function appendChatMessage(msg: { id: string; author: string; avatar: string; isHost: boolean; text: string }): void {
  const list = document.querySelector('#wm-chat-messages');
  if (!list) return;
  const safeId = escapeHtml(msg.id);
  const html = `
    <div class="wm-chat-msg" id="wm-chat-msg-${safeId}" data-msg-id="${safeId}">
      <span class="wm-chat-msg-author${msg.isHost ? ' host' : ''}">${escapeHtml(msg.author)}${msg.isHost ? ' 👑' : ''}:</span>
      <span class="wm-chat-msg-text">${escapeHtml(msg.text)}</span>
      <button type="button" class="wm-chat-msg-react-btn" data-msg-id="${safeId}" title="React">😀</button>
      <span class="wm-chat-msg-reactions" id="wm-chat-msg-reactions-${safeId}"></span>
      <div class="wm-chat-msg-reaction-picker" id="wm-chat-msg-picker-${safeId}" style="display:none">
        ${CHAT_REACTIONS.map(e => `<button type="button" class="wm-chat-reaction-btn" data-emoji="${e}" data-msg-id="${safeId}">${e}</button>`).join('')}
      </div>
    </div>`;
  list.insertAdjacentHTML('beforeend', html);
  list.scrollTop = list.scrollHeight;

  const msgEl = document.querySelector(`#wm-chat-msg-${CSS.escape(msg.id)}`);
  msgEl?.querySelector('.wm-chat-msg-react-btn')?.addEventListener('click', () => {
    const picker = document.querySelector<HTMLElement>(`#wm-chat-msg-picker-${CSS.escape(msg.id)}`);
    if (picker) picker.style.display = picker.style.display === 'none' ? '' : 'none';
  });
  msgEl?.querySelectorAll<HTMLButtonElement>('.wm-chat-reaction-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetMsgId = btn.dataset.msgId;
      if (!targetMsgId) return;
      reactLivestreamChatMessage(channelId, targetMsgId, btn.dataset.emoji || '');
      const picker = document.querySelector<HTMLElement>(`#wm-chat-msg-picker-${CSS.escape(targetMsgId)}`);
      if (picker) picker.style.display = 'none';
    });
  });
}

function wireChatComposer(): void {
  const input = document.querySelector<HTMLInputElement>('#wm-chat-input');
  const sendBtn = document.querySelector<HTMLButtonElement>('#wm-chat-send-btn');
  const submit = () => {
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    sendLivestreamChatMessage(channelId, text);
    input.value = '';
  };
  sendBtn?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}

function installLiveSocketHandlers(): void {
  onChannelStreamStarted((e) => {
    if (e.channelId !== channelId || mode === 'live') return;
    enterLiveMode();
  });
  onChannelStreamEnded((e) => {
    if (e.channelId !== channelId || mode !== 'live') return;
    showOverlayMessage('The stream has ended.');
    livePlayer?.disconnect();
    if (joinedLivestreamChat) { leaveLivestreamChat(channelId); joinedLivestreamChat = false; }
    enterOfflineMode();
  });
  onChannelStreamUpdated((e) => {
    if (e.channelId !== channelId) return;
    const titleEl = document.querySelector('.wm-stream-title');
    if (titleEl && e.title) titleEl.textContent = e.title;
  });
  onLivestreamChatMessage((msg) => {
    if (msg.channelId !== channelId) return;
    appendChatMessage(msg);
  });
  onLivestreamChatReaction((e) => {
    if (e.channelId !== channelId) return;
    const el = document.querySelector(`#wm-chat-msg-reactions-${CSS.escape(e.messageId)}`);
    if (el) el.textContent = (el.textContent || '') + e.emoji;
  });
  onLivestreamChatError((e) => {
    if (e.channelId !== channelId) return;
    wmDebugError('livestream chat', new Error(`rejected: ${e.code}`));
  });
}

// ─── Entry point ────────────────────────────────────────────────────────────

export async function initStreamPage(opts: CoreBootstrapOptions & { channelId: number }): Promise<void> {
  console.log('[WM-Stream] === initStreamPage START ===', opts.channelId);
  try {
    await ensureCoreBootstrap(opts);
    channelId = opts.channelId;

    const r = root();
    if (!r) { console.error('[WM-Stream] #wm-stream-root not found'); return; }

    renderPlayerShell();
    installLiveSocketHandlers();
    joinChannelRoom(channelId);

    const active = await getActiveStream(channelId);
    if (active) {
      await enterLiveMode();
    } else {
      await enterOfflineMode();
    }

    window.addEventListener('beforeunload', () => {
      leaveChannelRoom(channelId);
      if (joinedLivestreamChat) leaveLivestreamChat(channelId);
      if (mode === 'live') { leaveStream(channelId); livePlayer?.disconnect(); }
    });

    console.log('[WM-Stream] === initStreamPage DONE ===');
  } catch (e) {
    wmDebugError('initStreamPage', e);
    throw e;
  }
}
