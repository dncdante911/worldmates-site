/**
 * Powers a single channel's feed page (layout/channel/channel-view.phtml):
 * header, pinned-post bar, post cards, reactions, in-flow comment sections,
 * cursor-based "load more", and live updates via the channel's Socket.IO room.
 *
 * Reaction model: posts are single-emoji-per-user server-side (reacting
 * again REPLACES the previous emoji, it does not add a second one) — the UI
 * uses a fixed 5-emoji row per post rather than a free-form picker, so
 * "tap the same one to remove, tap a different one to switch" is the only
 * interaction, matching what the server actually does.
 *
 * Comment submission: `add-comment` returns no comment object at all — the
 * created comment only ever arrives via this client's own `channel:comment_added`
 * socket echo, which requires the channel room to already be joined before
 * submitting (done at page init, well before any composer interaction is
 * possible either way).
 */

import { ensureCoreBootstrap, wmDebugError, getMyUserId, joinChannelRoom, leaveChannelRoom, WM_DEBUG,
  onChannelPostCreated, onChannelPostUpdated, onChannelPostDeleted, onChannelPostPinned, onChannelPostReaction,
  onChannelCommentAdded, onChannelCommentDeleted, onChannelCommentReaction,
  onChannelStreamStarted, onChannelStreamEnded, onStreamViewerCount,
  type CoreBootstrapOptions,
} from './core';
import {
  getChannelDetails, getChannelPosts, getPostComments, addComment, deleteComment,
  addPostReaction, removePostReaction, addCommentReaction, registerPostView, markChannelRead, votePoll,
  subscribeToChannel, unsubscribeFromChannel,
  type ChannelSummary, type ChannelPost, type ChannelComment,
} from './channelApiShim';
import { getActiveStream } from './streamApiShim';
import { escapeHtml } from './chatController';
import { renderChannelText } from './channelTextFormat';

const REACTION_EMOJI = ['👍', '❤️', '😂', '😮', '😢'];

let channelId = 0;
let myUserId = 0;
let hasMorePosts = false;
let loadingPosts = false;
let oldestLoadedPostId: number | null = null;
const renderedPostIds = new Set<number>();
const commentsLoadedFor = new Set<number>();
const renderedCommentKeys = new Set<string>(); // `${postId}:${commentId}`
let viewObserver: IntersectionObserver | null = null;

// ─── DOM helpers ────────────────────────────────────────────────────────────

function feedRoot(): HTMLElement | null {
  return document.querySelector('#wm-channel-feed-root');
}
function postsContainer(): HTMLElement | null {
  return document.querySelector('#wm-channel-posts');
}
function postEl(postId: number): HTMLElement | null {
  return document.querySelector(`#wm-post-${postId}`);
}

// ─── Rendering: header ──────────────────────────────────────────────────────

function renderHeader(channel: ChannelSummary): void {
  const root = feedRoot();
  if (!root) return;
  const existing = root.querySelector('#wm-channel-header');
  const subBtnLabel = channel.is_subscribed ? 'Unsubscribe' : 'Subscribe';
  const subBtnClass = channel.is_subscribed ? 'wm-channel-subscribe-btn subscribed' : 'wm-channel-subscribe-btn';
  const verifiedBadge = channel.is_verified
    ? `<svg class="wm-channel-verified" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"><path fill="currentColor" d="M23,12L20.56,9.22L20.9,5.54L17.29,4.72L15.4,1.54L12,3L8.6,1.54L6.71,4.72L3.1,5.53L3.44,9.21L1,12L3.44,14.78L3.1,18.47L6.71,19.29L8.6,22.47L12,21L15.4,22.46L17.29,19.28L20.9,18.46L20.56,9.22Z"/></svg>`
    : '';
  const html = `
    <div class="wm-channel-header" id="wm-channel-header" data-channel-id="${channel.id}">
      <img class="wm-channel-header-avatar" src="${escapeHtml(channel.avatar_url || '')}" alt="">
      <div class="wm-channel-header-info">
        <h2 class="wm-channel-header-name">${escapeHtml(channel.name)} ${verifiedBadge}</h2>
        <p class="wm-channel-header-meta">${channel.subscribers_count.toLocaleString()} subscribers · ${channel.posts_count.toLocaleString()} posts</p>
        ${channel.description ? `<p class="wm-channel-header-desc">${escapeHtml(channel.description)}</p>` : ''}
      </div>
      <a class="wm-channel-live-badge" id="wm-channel-live-badge" href="${escapeHtml(`/stream?id=${channel.id}`)}" style="display:none">
        <span class="wm-live-dot"></span> LIVE <span class="wm-live-viewers" id="wm-channel-live-viewers"></span>
      </a>
      <button type="button" class="btn-mat ${subBtnClass}" id="wm-channel-subscribe-btn">${subBtnLabel}</button>
    </div>
    <div class="wm-pinned-bar" id="wm-pinned-bar" style="display:none"></div>
    <div class="wm-channel-posts" id="wm-channel-posts"></div>
    <div class="load-more pointer" id="wm-channel-load-more-wrap" style="display:none">
      <span class="btn btn-default text-center pointer" id="wm-channel-load-more"><span>Load more</span></span>
    </div>`;
  if (existing) root.innerHTML = html; else root.insertAdjacentHTML('beforeend', html);

  document.querySelector('#wm-channel-subscribe-btn')?.addEventListener('click', onSubscribeClick);
  document.querySelector('#wm-channel-load-more')?.addEventListener('click', () => loadPosts(false));
}

function setLiveBadge(active: boolean, viewerCount?: number): void {
  const badge = document.querySelector<HTMLElement>('#wm-channel-live-badge');
  if (!badge) return;
  badge.style.display = active ? '' : 'none';
  if (active && viewerCount !== undefined) {
    const viewersEl = document.querySelector('#wm-channel-live-viewers');
    if (viewersEl) viewersEl.textContent = `· ${viewerCount.toLocaleString()} watching`;
  }
}

async function refreshLiveBadge(): Promise<void> {
  try {
    const stream = await getActiveStream(channelId);
    setLiveBadge(!!stream, stream?.viewer_count);
  } catch (e) {
    wmDebugError('refreshLiveBadge', e);
  }
}

async function onSubscribeClick(event: Event): Promise<void> {
  const btn = event.currentTarget as HTMLButtonElement;
  const wasSubscribed = btn.classList.contains('subscribed');
  btn.disabled = true;
  try {
    const result = wasSubscribed ? await unsubscribeFromChannel(channelId) : await subscribeToChannel(channelId);
    if (result.ok) {
      btn.classList.toggle('subscribed', !wasSubscribed);
      btn.textContent = wasSubscribed ? 'Subscribe' : 'Unsubscribe';
    } else if (result.error) {
      alert(result.error);
    }
  } catch (e) {
    wmDebugError('channel feed subscribe click', e);
  } finally {
    btn.disabled = false;
  }
}

// ─── Rendering: reaction row ────────────────────────────────────────────────

function buildReactionRowHtml(post: ChannelPost): string {
  const byEmoji = new Map(post.reactions.map(r => [r.emoji, r]));
  const chips = REACTION_EMOJI.map((emoji) => {
    const r = byEmoji.get(emoji);
    const count = r?.count ?? 0;
    const active = !!r?.user_reacted;
    return `<button type="button" class="wm-reaction-chip${active ? ' active' : ''}" data-emoji="${escapeHtml(emoji)}">${emoji}${count > 0 ? `<span class="wm-reaction-count">${count}</span>` : ''}</button>`;
  }).join('');
  return `<div class="wm-reaction-row">${chips}</div>`;
}

async function onReactionChipClick(postId: number, emoji: string, chip: HTMLElement): Promise<void> {
  const row = chip.parentElement;
  if (!row) return;
  const wasActive = chip.classList.contains('active');
  try {
    const ok = wasActive ? await removePostReaction(postId, emoji) : await addPostReaction(postId, emoji);
    if (!ok) return;
    // Optimistic local update — server broadcast (channel:post_reaction) will
    // also arrive and re-confirm the same state for any other open tab/user.
    row.querySelectorAll<HTMLElement>('.wm-reaction-chip.active').forEach(el => {
      el.classList.remove('active');
      bumpChipCount(el, -1);
    });
    if (!wasActive) {
      chip.classList.add('active');
      bumpChipCount(chip, +1);
    }
    chip.classList.add('pop');
    setTimeout(() => chip.classList.remove('pop'), 260);
  } catch (e) {
    wmDebugError('channel post reaction', e);
  }
}

function bumpChipCount(chip: HTMLElement, delta: number): void {
  const countEl = chip.querySelector<HTMLElement>('.wm-reaction-count');
  const current = countEl ? parseInt(countEl.textContent || '0', 10) : 0;
  const next = Math.max(0, current + delta);
  if (next === 0) {
    countEl?.remove();
  } else if (countEl) {
    countEl.textContent = String(next);
  } else {
    chip.insertAdjacentHTML('beforeend', `<span class="wm-reaction-count">${next}</span>`);
  }
}

function wireReactionRow(container: HTMLElement, postId: number): void {
  container.querySelectorAll<HTMLElement>('.wm-reaction-chip').forEach((chip) => {
    chip.addEventListener('click', () => onReactionChipClick(postId, chip.dataset.emoji || '', chip));
  });
}

// ─── Rendering: post card ───────────────────────────────────────────────────

function buildMediaHtml(post: ChannelPost): string {
  if (!post.media || post.media.length === 0) return '';
  const items = post.media.map((m) => {
    if (m.type === 'video') {
      return `<video class="wm-post-media-item" src="${escapeHtml(m.url)}" controls preload="metadata"></video>`;
    }
    if (m.type === 'audio') {
      return `<audio class="wm-post-media-item" src="${escapeHtml(m.url)}" controls></audio>`;
    }
    return `<img class="wm-post-media-item" src="${escapeHtml(m.url)}" alt="" loading="lazy">`;
  }).join('');
  return `<div class="wm-post-media-grid wm-post-media-count-${Math.min(post.media.length, 5)}">${items}</div>`;
}

function buildPaywallHtml(post: ChannelPost): string {
  if (!post.is_paywall || post.has_access) return '';
  const priceLabel = post.paywall_type === 'stars' ? `${post.paywall_price_stars ?? 0} ⭐` : 'Subscribers only';
  return `<div class="wm-post-paywall">🔒 ${escapeHtml(priceLabel)} — content locked</div>`;
}

function buildPollHtml(poll: ChannelPost['poll'], postId: number): string {
  if (!poll) return '';
  const hasVoted = poll.options.some(o => o.is_voted);
  const showResults = hasVoted || poll.is_closed;
  const maxPercent = Math.max(0, ...poll.options.map(o => o.percent));
  const isTie = poll.options.filter(o => o.percent === maxPercent).length === poll.options.length;
  const optionsHtml = poll.options.map((opt) => {
    if (showResults) {
      const isWinner = poll.total_votes > 0 && !isTie && opt.percent === maxPercent;
      return `
        <div class="wm-poll-option wm-poll-option-result${opt.is_voted ? ' voted' : ''}${isWinner ? ' wm-poll-option-winner' : ''}">
          <div class="wm-poll-option-bar" style="width:${opt.percent}%"></div>
          <span class="wm-poll-option-label">${escapeHtml(opt.text)}</span>
          <span class="wm-poll-option-pct">${opt.percent}%</span>
        </div>`;
    }
    return `
      <button type="button" class="wm-poll-option wm-poll-option-vote" data-poll-id="${poll.id}" data-option-id="${opt.id}">
        ${escapeHtml(opt.text)}
      </button>`;
  }).join('');
  const closedTag = poll.is_closed ? `<span class="wm-poll-closed-tag">Closed</span>` : '';
  return `
    <div class="wm-poll" id="wm-poll-${postId}" data-post-id="${postId}">
      <div class="wm-poll-question">${escapeHtml(poll.question)} ${closedTag}</div>
      <div class="wm-poll-options">${optionsHtml}</div>
      <div class="wm-poll-meta">${poll.total_votes.toLocaleString()} votes${poll.allows_multiple_answers ? ' · multiple choice' : ''}</div>
    </div>`;
}

async function onPollOptionClick(pollId: number, optionId: number, btn: HTMLElement): Promise<void> {
  const pollEl = btn.closest<HTMLElement>('.wm-poll');
  const postId = parseInt(pollEl?.dataset.postId || '0', 10);
  if (!postId) return;
  btn.setAttribute('disabled', 'true');
  try {
    const poll = await votePoll(pollId, [optionId], channelId);
    if (poll && pollEl) {
      pollEl.outerHTML = buildPollHtml(poll, postId);
      wirePoll(postEl(postId)!, postId);
    }
  } catch (e) {
    wmDebugError('channel poll vote', e);
  }
}

function wirePoll(el: HTMLElement, postId: number): void {
  el.querySelectorAll<HTMLElement>('.wm-poll-option-vote').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pollId = parseInt(btn.dataset.pollId || '0', 10);
      const optionId = parseInt(btn.dataset.optionId || '0', 10);
      if (pollId && optionId) onPollOptionClick(pollId, optionId, btn);
    });
  });
}

function buildPostCardHtml(post: ChannelPost): string {
  const textHtml = post.text ? `<div class="wm-post-text">${renderChannelText(post.text)}</div>` : '';
  const editedTag = post.is_edited ? `<span class="wm-post-edited">edited</span>` : '';
  return `
    <div class="wm-post-card${post.is_pinned ? ' wm-post-pinned' : ''}" id="wm-post-${post.id}" data-post-id="${post.id}">
      <div class="wm-post-header">
        <img class="wm-post-avatar" src="${escapeHtml(post.author_avatar || '')}" alt="">
        <div class="wm-post-header-info">
          <span class="wm-post-author">${escapeHtml(post.author_name)}</span>
          <span class="wm-post-time">${escapeHtml(new Date(post.created_time * 1000).toLocaleString())} ${editedTag}</span>
        </div>
      </div>
      ${textHtml}
      ${post.has_access ? buildPollHtml(post.poll, post.id) : ''}
      ${buildPaywallHtml(post)}
      ${post.has_access ? buildMediaHtml(post) : ''}
      ${buildReactionRowHtml(post)}
      <div class="wm-post-footer">
        <span class="wm-post-views">${post.views_count.toLocaleString()} views</span>
        <button type="button" class="wm-post-comments-btn" data-post-id="${post.id}">${post.comments_count.toLocaleString()} comments</button>
      </div>
      <div class="wm-comments-section" id="wm-comments-${post.id}" style="display:none">
        <div class="wm-comments-list" id="wm-comments-list-${post.id}"></div>
        <div class="load-more pointer wm-comments-load-more" id="wm-comments-load-more-${post.id}" style="display:none">
          <span class="btn btn-default text-center pointer"><span>Load more comments</span></span>
        </div>
        <div class="wm-comment-composer" data-post-id="${post.id}">
          <input type="text" class="wm-comment-input" placeholder="Write a comment…" data-post-id="${post.id}">
          <button type="button" class="wm-comment-send-btn" data-post-id="${post.id}">Send</button>
        </div>
      </div>
    </div>`;
}

function wirePostCard(el: HTMLElement, post: ChannelPost): void {
  wireReactionRow(el, post.id);
  wirePoll(el, post.id);
  el.querySelector('.wm-post-comments-btn')?.addEventListener('click', () => toggleCommentPanel(post.id));
  const sendBtn = el.querySelector<HTMLButtonElement>('.wm-comment-send-btn');
  const input = el.querySelector<HTMLInputElement>('.wm-comment-input');
  const submit = () => submitComment(post.id, input);
  sendBtn?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  if (viewObserver) viewObserver.observe(el);
}

function appendPostCard(post: ChannelPost, prepend: boolean): void {
  if (renderedPostIds.has(post.id)) return;
  renderedPostIds.add(post.id);
  const container = postsContainer();
  if (!container) return;
  const html = buildPostCardHtml(post);
  if (prepend) container.insertAdjacentHTML('afterbegin', html);
  else container.insertAdjacentHTML('beforeend', html);
  const el = postEl(post.id);
  if (el) wirePostCard(el, post);
  updatePinnedBar();
}

// ─── Pinned bar ─────────────────────────────────────────────────────────────

function updatePinnedBar(): void {
  const bar = document.querySelector<HTMLElement>('#wm-pinned-bar');
  if (!bar) return;
  const pinned = Array.from(document.querySelectorAll<HTMLElement>('.wm-post-card.wm-post-pinned'));
  if (pinned.length === 0) { bar.style.display = 'none'; return; }
  bar.style.display = '';
  bar.innerHTML = `📌 ${pinned.length} pinned post${pinned.length > 1 ? 's' : ''}`;
}

// ─── Comments ───────────────────────────────────────────────────────────────

function buildCommentHtml(comment: Partial<ChannelComment>, postId: number): string {
  const id = comment.id ?? 0;
  const text = comment.text ? renderChannelText(comment.text) : '';
  const time = comment.time ? new Date(comment.time * 1000).toLocaleString() : '';
  return `
    <div class="wm-comment-row" id="wm-comment-${postId}-${id}" data-comment-id="${id}">
      <img class="wm-comment-avatar" src="${escapeHtml(comment.user_avatar || comment.channel_avatar || '')}" alt="">
      <div class="wm-comment-body">
        <div class="wm-comment-meta">
          <span class="wm-comment-author">${escapeHtml(comment.user_name || comment.channel_name || 'Unknown')}</span>
          <span class="wm-comment-time">${escapeHtml(time)}</span>
        </div>
        ${text ? `<div class="wm-comment-text">${text}</div>` : ''}
      </div>
    </div>`;
}

function appendComment(postId: number, comment: Partial<ChannelComment>, atStart = false): void {
  const key = `${postId}:${comment.id}`;
  if (comment.id != null) {
    if (renderedCommentKeys.has(key)) return;
    renderedCommentKeys.add(key);
  }
  const list = document.querySelector(`#wm-comments-list-${postId}`);
  if (!list) return;
  const html = buildCommentHtml(comment, postId);
  if (atStart) list.insertAdjacentHTML('afterbegin', html);
  else list.insertAdjacentHTML('beforeend', html);
}

async function loadCommentsFor(postId: number, reset: boolean): Promise<void> {
  const list = document.querySelector(`#wm-comments-list-${postId}`);
  if (!list) return;
  if (reset) { list.innerHTML = ''; renderedCommentKeys.forEach(k => { if (k.startsWith(`${postId}:`)) renderedCommentKeys.delete(k); }); }
  const offset = reset ? 0 : list.children.length;
  try {
    const { comments, hasMore } = await getPostComments(postId, { limit: 50, offset });
    comments.forEach(c => appendComment(postId, c));
    const loadMoreWrap = document.querySelector<HTMLElement>(`#wm-comments-load-more-${postId}`);
    if (loadMoreWrap) loadMoreWrap.style.display = hasMore ? '' : 'none';
    commentsLoadedFor.add(postId);
  } catch (e) {
    wmDebugError('loadCommentsFor', e);
  }
}

function toggleCommentPanel(postId: number): void {
  const section = document.querySelector<HTMLElement>(`#wm-comments-${postId}`);
  if (!section) return;
  const willShow = section.style.display === 'none';
  section.style.display = willShow ? '' : 'none';
  if (willShow && !commentsLoadedFor.has(postId)) loadCommentsFor(postId, true);
}

async function submitComment(postId: number, input: HTMLInputElement | null): Promise<void> {
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  input.disabled = true;
  try {
    const ok = await addComment(postId, text);
    if (ok) {
      input.value = '';
      // The comment itself renders when its own channel:comment_added echo
      // arrives (see onChannelCommentAdded below) — add-comment's own REST
      // response never includes the created comment's data.
    } else {
      wmDebugError('submitComment', new Error('server rejected comment'));
    }
  } catch (e) {
    wmDebugError('submitComment', e);
  } finally {
    input.disabled = false;
    input.focus();
  }
}

// ─── History loading (cursor-based, newest-first) ──────────────────────────

async function loadPosts(reset: boolean): Promise<void> {
  if (loadingPosts) return;
  loadingPosts = true;
  try {
    if (reset) {
      const container = postsContainer();
      if (container) container.innerHTML = '';
      renderedPostIds.clear();
      oldestLoadedPostId = null;
    }
    const { posts, hasMore } = await getChannelPosts(channelId, {
      limit: 20,
      beforePostId: reset ? undefined : (oldestLoadedPostId ?? undefined),
    });
    posts.forEach(p => appendPostCard(p, false));
    if (posts.length > 0) oldestLoadedPostId = posts[posts.length - 1].id;
    // Mark read using the newest post's id (posts are newest-first, so the
    // FIRST page's first entry is the highest id) — only on the initial
    // load, not on "load more" of older posts.
    if (reset && posts.length > 0) {
      markChannelRead(channelId, posts[0].id).catch(e => wmDebugError('markChannelRead', e));
    }
    hasMorePosts = hasMore;
    const wrap = document.querySelector<HTMLElement>('#wm-channel-load-more-wrap');
    if (wrap) wrap.style.display = hasMorePosts ? '' : 'none';
    WM_DEBUG.channelFeedLastLoadedFor = `channel:${channelId}`;
    WM_DEBUG.channelFeedLastRenderedCount = posts.length;
    console.log(`[WM-Channels] loadPosts: rendered ${posts.length} post(s) for channel ${channelId}, hasMore=${hasMorePosts}`);
  } catch (e) {
    wmDebugError('loadPosts', e);
  } finally {
    loadingPosts = false;
  }
}

// ─── Live socket handlers ───────────────────────────────────────────────────

function installLiveHandlers(): void {
  onChannelStreamStarted((e) => {
    if (e.channelId !== channelId) return;
    setLiveBadge(true, 0);
  });
  onChannelStreamEnded((e) => {
    if (e.channelId !== channelId) return;
    setLiveBadge(false);
  });
  onStreamViewerCount((e) => {
    if (e.channelId !== channelId) return;
    setLiveBadge(true, e.count);
  });
  onChannelPostCreated((e) => {
    if (e.channelId !== channelId) return;
    appendPostCard(e.post, true);
  });
  onChannelPostUpdated((e) => {
    const el = postEl(e.postId);
    if (!el) return;
    if (e.text !== undefined) {
      const textEl = el.querySelector('.wm-post-text');
      const html = e.text ? renderChannelText(e.text) : '';
      if (textEl) textEl.innerHTML = html;
      else if (html) el.querySelector('.wm-post-header')?.insertAdjacentHTML('afterend', `<div class="wm-post-text">${html}</div>`);
    }
    el.querySelector('.wm-post-time')?.insertAdjacentHTML('beforeend', ' <span class="wm-post-edited">edited</span>');
  });
  onChannelPostDeleted((e) => {
    postEl(e.postId)?.remove();
    renderedPostIds.delete(e.postId);
    updatePinnedBar();
  });
  onChannelPostPinned((e) => {
    const el = postEl(e.postId);
    el?.classList.toggle('wm-post-pinned', e.isPinned);
    updatePinnedBar();
  });
  onChannelPostReaction((e) => {
    const el = postEl(e.postId);
    if (!el) return;
    // Only patch OUR OWN reaction state from the echo (the local optimistic
    // update in onReactionChipClick already handles our own click's UI) —
    // for OTHER users' reactions we still bump the visible count so it
    // stays accurate without needing a full re-fetch.
    if (e.userId === myUserId) return;
    const row = el.querySelector('.wm-reaction-row');
    const chip = row?.querySelector<HTMLElement>(`.wm-reaction-chip[data-emoji="${CSS.escape(e.emoji)}"]`);
    if (chip) bumpChipCount(chip, e.action === 'add' ? 1 : -1);
  });
  onChannelCommentAdded((e) => {
    if (e.postId == null) return;
    const el = postEl(e.postId);
    if (el) {
      const countBtn = el.querySelector('.wm-post-comments-btn');
      if (countBtn) countBtn.textContent = `${(parseInt(countBtn.textContent || '0', 10) || 0) + 1} comments`;
    }
    const section = document.querySelector<HTMLElement>(`#wm-comments-${e.postId}`);
    if (section && section.style.display !== 'none') appendComment(e.postId, e.comment);
  });
  onChannelCommentDeleted((e) => {
    document.querySelector(`#wm-comment-${e.postId}-${e.commentId}`)?.remove();
  });
  onChannelCommentReaction((e) => {
    // Comment-level reaction chips aren't rendered in this phase's UI (kept
    // deliberately simple — see plan) — nothing to patch visually yet.
  });
}

// ─── View tracking ──────────────────────────────────────────────────────────

function installViewObserver(): void {
  const seen = new Set<number>();
  viewObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const postId = parseInt((entry.target as HTMLElement).dataset.postId || '0', 10);
      if (!postId || seen.has(postId)) return;
      seen.add(postId);
      registerPostView(postId);
      viewObserver?.unobserve(entry.target);
    });
  }, { threshold: 0.5 });
}

// ─── Entry point ────────────────────────────────────────────────────────────

export async function initChannelFeedPage(opts: CoreBootstrapOptions & { channelId: number }): Promise<void> {
  console.log('[WM-Channels] === initChannelFeedPage START ===', opts.channelId);
  try {
    await ensureCoreBootstrap(opts);
    myUserId = getMyUserId();
    channelId = opts.channelId;

    const root = feedRoot();
    if (!root) { console.error('[WM-Channels] #wm-channel-feed-root not found'); return; }

    installViewObserver();
    installLiveHandlers();

    const details = await getChannelDetails(channelId);
    if (!details) { root.innerHTML = '<div class="wm-channel-not-found">Channel not found.</div>'; return; }
    renderHeader(details.channel);
    refreshLiveBadge();

    await loadPosts(true);

    joinChannelRoom(channelId);
    window.addEventListener('beforeunload', () => leaveChannelRoom(channelId));

    console.log('[WM-Channels] === initChannelFeedPage DONE ===');
  } catch (e) {
    wmDebugError('initChannelFeedPage', e);
    throw e;
  }
}
