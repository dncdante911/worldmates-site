/**
 * Powers the "Channels" browse/discover/search page (layout/channel/channels-list.phtml).
 * Renders entirely client-side into `#wm-channels-root` — the PHP template is
 * a thin shell (page chrome + tab bar only), matching the pattern established
 * by chatController.ts for /messages.
 *
 * No live socket updates on this view (see plan: not worth joining N channel
 * rooms just to watch subscriber counts drift while browsing a list) —
 * subscribe/unsubscribe patches just that card's own button+count locally.
 */

import { ensureCoreBootstrap, wmDebugError, type CoreBootstrapOptions } from './core';
import {
  getChannelList, getSubscribedChannels, searchChannels,
  subscribeToChannel, unsubscribeFromChannel,
  type ChannelSummary,
} from './channelApiShim';
import { escapeHtml } from './chatController';

type Mode = 'subscribed' | 'discover' | 'search';

let currentMode: Mode = 'subscribed';
let currentOffset = 0;
let currentQuery = '';
let hasMore = false;
let loading = false;

const PAGE_SIZE = 24;

function root(): HTMLElement | null {
  return document.querySelector('#wm-channels-root');
}
function grid(): HTMLElement | null {
  return document.querySelector('#wm-channels-grid');
}

function channelCardHtml(ch: ChannelSummary): string {
  const verifiedBadge = ch.is_verified
    ? `<svg class="wm-channel-verified" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24"><path fill="currentColor" d="M23,12L20.56,9.22L20.9,5.54L17.29,4.72L15.4,1.54L12,3L8.6,1.54L6.71,4.72L3.1,5.53L3.44,9.21L1,12L3.44,14.78L3.1,18.47L6.71,19.29L8.6,22.47L12,21L15.4,22.46L17.29,19.28L20.9,18.46L20.56,9.22Z"/></svg>`
    : '';
  const descHtml = ch.description
    ? `<p class="wm-channel-card-desc">${escapeHtml(ch.description)}</p>`
    : '';
  const subBtnLabel = ch.is_subscribed ? 'Unsubscribe' : 'Subscribe';
  const subBtnClass = ch.is_subscribed ? 'wm-channel-subscribe-btn subscribed' : 'wm-channel-subscribe-btn';
  const unreadBadge = ch.is_subscribed && ch.unread_count > 0
    ? `<span class="wm-channel-unread-badge">${ch.unread_count > 99 ? '99+' : ch.unread_count}</span>`
    : '';
  return `
    <div class="wm-channel-card" data-channel-id="${ch.id}">
      <a class="wm-channel-card-link" href="${escapeHtml(`/channel?id=${ch.id}`)}">
        <div class="wm-channel-card-avatar-wrap">
          <img class="wm-channel-card-avatar" src="${escapeHtml(ch.avatar_url || '')}" alt="" loading="lazy">
          ${unreadBadge}
        </div>
        <div class="wm-channel-card-body">
          <h4 class="wm-channel-card-name">${escapeHtml(ch.name)} ${verifiedBadge}</h4>
          <p class="wm-channel-card-meta">${ch.subscribers_count.toLocaleString()} subscribers · ${ch.posts_count.toLocaleString()} posts</p>
          ${descHtml}
        </div>
      </a>
      <button type="button" class="btn-mat ${subBtnClass}" data-channel-id="${ch.id}">${subBtnLabel}</button>
    </div>`;
}

function wireCardActions(container: HTMLElement): void {
  container.querySelectorAll<HTMLButtonElement>('.wm-channel-subscribe-btn').forEach((btn) => {
    btn.addEventListener('click', async (event) => {
      event.preventDefault();
      const channelId = parseInt(btn.dataset.channelId || '0', 10);
      if (!channelId) return;
      const wasSubscribed = btn.classList.contains('subscribed');
      btn.disabled = true;
      try {
        const result = wasSubscribed ? await unsubscribeFromChannel(channelId) : await subscribeToChannel(channelId);
        if (result.ok) {
          btn.classList.toggle('subscribed', !wasSubscribed);
          btn.textContent = wasSubscribed ? 'Subscribe' : 'Unsubscribe';
          const card = btn.closest<HTMLElement>('.wm-channel-card');
          const metaEl = card?.querySelector('.wm-channel-card-meta');
          if (metaEl) {
            const m = metaEl.textContent?.match(/^([\d,]+)/);
            if (m) {
              const current = parseInt(m[1].replace(/,/g, ''), 10);
              const next = wasSubscribed ? Math.max(0, current - 1) : current + 1;
              metaEl.textContent = metaEl.textContent!.replace(/^[\d,]+/, next.toLocaleString());
            }
          }
        } else if (result.error) {
          alert(result.error);
        }
      } catch (e) {
        wmDebugError('channel subscribe/unsubscribe', e);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function fetchCurrentMode(offset: number): Promise<{ channels: ChannelSummary[]; hasMore: boolean }> {
  if (currentMode === 'subscribed') return getSubscribedChannels({ limit: PAGE_SIZE, offset });
  if (currentMode === 'search')     return searchChannels(currentQuery, { limit: PAGE_SIZE, offset });
  return getChannelList({ limit: PAGE_SIZE, offset });
}

async function loadPage(reset: boolean): Promise<void> {
  const g = grid();
  if (!g || loading) return;
  loading = true;
  if (reset) { currentOffset = 0; g.innerHTML = ''; }
  try {
    const { channels, hasMore: more } = await fetchCurrentMode(currentOffset);
    hasMore = more;
    currentOffset += channels.length;
    if (channels.length === 0 && reset) {
      g.innerHTML = `<div class="wm-channels-empty">No channels found.</div>`;
    } else {
      g.insertAdjacentHTML('beforeend', channels.map(channelCardHtml).join(''));
      wireCardActions(g);
    }
    updateLoadMoreVisibility();
    console.log(`[WM-Channels] loaded ${channels.length} channel(s) for mode=${currentMode}, hasMore=${hasMore}`);
  } catch (e) {
    wmDebugError('channelsListController.loadPage', e);
  } finally {
    loading = false;
  }
}

function updateLoadMoreVisibility(): void {
  const wrap = document.querySelector<HTMLElement>('#wm-channels-load-more-wrap');
  if (wrap) wrap.style.display = hasMore ? '' : 'none';
}

function switchMode(mode: Mode): void {
  currentMode = mode;
  document.querySelectorAll<HTMLElement>('.wm-channels-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.mode === mode);
  });
  loadPage(true);
}

function renderShell(): void {
  const r = root();
  if (!r) { console.error('[WM-Channels] #wm-channels-root not found in DOM'); return; }
  r.innerHTML = `
    <div class="wm-channels-toolbar">
      <div class="wm-channels-tabs">
        <button type="button" class="wm-channels-tab active" data-mode="subscribed">Subscribed</button>
        <button type="button" class="wm-channels-tab" data-mode="discover">Discover</button>
      </div>
      <div class="wm-channels-search">
        <input type="text" id="wm-channels-search-input" placeholder="Search channels…" autocomplete="off">
      </div>
    </div>
    <div class="wm-channels-grid" id="wm-channels-grid"></div>
    <div class="load-more pointer" id="wm-channels-load-more-wrap" style="display:none">
      <span class="btn btn-default text-center pointer" id="wm-channels-load-more"><span>Load more</span></span>
    </div>`;

  document.querySelectorAll<HTMLElement>('.wm-channels-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchMode(tab.dataset.mode as Mode));
  });

  document.querySelector('#wm-channels-load-more')?.addEventListener('click', () => loadPage(false));

  const searchInput = document.querySelector<HTMLInputElement>('#wm-channels-search-input');
  let searchTimer: number | undefined;
  searchInput?.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      const q = searchInput.value.trim();
      currentQuery = q;
      currentMode = q ? 'search' : 'subscribed';
      document.querySelectorAll<HTMLElement>('.wm-channels-tab').forEach((tab) => {
        tab.classList.toggle('active', !q && tab.dataset.mode === 'subscribed');
      });
      loadPage(true);
    }, 350);
  });
}

export async function initChannelsListPage(opts: CoreBootstrapOptions): Promise<void> {
  console.log('[WM-Channels] === initChannelsListPage START ===');
  try {
    await ensureCoreBootstrap(opts);
    renderShell();
    await loadPage(true);
    console.log('[WM-Channels] === initChannelsListPage DONE ===');
  } catch (e) {
    wmDebugError('initChannelsListPage', e);
    throw e;
  }
}
