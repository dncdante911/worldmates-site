/**
 * Lightweight, dependency-free rich-text renderer for channel post/comment
 * text — bold/italic/links/hashtags/mentions, mirroring the same basic
 * markup Android/Windows render. Used for both post bodies and comment text
 * (same rules apply to both, per the mobile/desktop apps).
 *
 * Built ONE TOKEN AT A TIME with a single regex `.exec()` loop rather than
 * chained `.replace()` calls — chaining is a classic bug source here: an
 * earlier replace's inserted `<a href="...">` HTML can get re-matched and
 * mangled by a later replace pass (e.g. a bold-marker replace corrupting a
 * link's own href). Every literal character of user input, whether it's a
 * "gap" between recognized tokens or the text captured inside one, passes
 * through `escapeHtml()` — only the wrapping tag markup (written by this
 * file, never user-controlled) is ever inserted as literal HTML.
 *
 * Two XSS-relevant details, easy to get subtly wrong:
 *   1. `escapeHtml()` (chatController.ts) is text-NODE-safe, not
 *      attribute-VALUE-safe — it only guarantees `&`/`<`/`>` are escaped
 *      (via a textContent→innerHTML round-trip), it does NOT escape `"`.
 *      Never feed its output into a quoted HTML attribute — URLs go through
 *      `encodeURI`/`encodeURIComponent` instead, which is what the browser
 *      itself expects in that context.
 *   2. The URL-matching regex itself excludes `"'<>` as a second line of
 *      defense — a URL containing a literal quote simply fails to match as
 *      a link and falls through to plain escaped text.
 */

import { escapeHtml } from './chatController';

const TOKEN_RE =
  /(https?:\/\/[^\s<>"']+)|(\*\*[^*\n]+\*\*)|([*_][^*_\n]+[*_])|(#[\p{L}\p{N}_]+)|(@[A-Za-z0-9_.]+)/gu;

function renderToken(token: string): string {
  if (/^https?:\/\//.test(token)) {
    return `<a href="${encodeURI(token)}" target="_blank" rel="noopener noreferrer nofollow ugc">${escapeHtml(token)}</a>`;
  }
  if (token.startsWith('**') && token.endsWith('**')) {
    return `<strong>${escapeHtml(token.slice(2, -2))}</strong>`;
  }
  if ((token.startsWith('*') && token.endsWith('*')) || (token.startsWith('_') && token.endsWith('_'))) {
    return `<em>${escapeHtml(token.slice(1, -1))}</em>`;
  }
  if (token.startsWith('#')) {
    const tag = token.slice(1);
    return `<a class="wm-ch-hashtag" href="${encodeURI(`/directory/search?query=${tag}`)}">${escapeHtml(token)}</a>`;
  }
  if (token.startsWith('@')) {
    const handle = token.slice(1);
    return `<a class="wm-ch-mention" href="${encodeURI(`/${handle}`)}">${escapeHtml(token)}</a>`;
  }
  // Shouldn't happen (every branch above the regex can produce is handled),
  // but never emit unescaped text if a future regex change adds a case here.
  return escapeHtml(token);
}

/** Renders channel post/comment text to safe HTML. Newlines become `<br>`, applied last (after all escaping). */
export function renderChannelText(raw: string): string {
  if (!raw) return '';
  let out = '';
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(raw)) !== null) {
    out += escapeHtml(raw.slice(lastIndex, match.index));
    out += renderToken(match[0]);
    lastIndex = match.index + match[0].length;
  }
  out += escapeHtml(raw.slice(lastIndex));
  return out.replace(/\n/g, '<br>');
}
