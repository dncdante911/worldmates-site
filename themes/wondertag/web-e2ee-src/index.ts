/**
 * Entry point for wondertag-e2ee.bundle.js. Exposes `window.WondertagChat`
 * for the theme's plain <script> pages to call into (this site has no
 * app-wide JS module system, so this bundle attaches itself as a global):
 *
 *   - `initSiteWide({nodeToken, myUserId})` — call from container.phtml on
 *     EVERY page load. Bootstraps the E2EE device + socket connection once,
 *     and wires up the floating chat widget (popups from the "Chats" panel,
 *     hidden on /messages) since it can appear on any other page.
 *   - `initMessagesPage({nodeToken, myUserId})` — call from
 *     messages/content.phtml. Assumes initSiteWide already ran (container.phtml
 *     wraps every page, including /messages, so it always has); only adds
 *     the /messages-page-specific DOM wiring (sidebar, composer, history).
 *
 * `initStreamPage` is intentionally NOT imported here — it (transitively)
 * pulls in livekit-client, which roughly quadrupled this bundle's size.
 * Since this bundle loads on EVERY page (welcome, profile, chat, channels...)
 * that cost isn't worth paying site-wide for a feature only the /stream page
 * uses. It lives in its own entry point (streamEntry.ts -> a separate
 * wondertag-stream.bundle.js, see build.mjs), loaded by container.phtml only
 * when $wo['page'] == 'stream', and merges into this same window.WondertagChat
 * object once loaded.
 */

import { ensureCoreBootstrap, type CoreBootstrapOptions } from './core';
import { initFloatingWidgetSupport } from './floatingWidget';
import {
  initMessagesPage, loadPrivateHistory, loadGroupHistory, refreshSidebarPreviews, replyToMessage,
} from './chatController';
import { initChannelsListPage } from './channelsListController';
import { initChannelFeedPage } from './channelFeedController';

let floatingWidgetInstalled = false;

export async function initSiteWide(opts: CoreBootstrapOptions): Promise<void> {
  await ensureCoreBootstrap(opts);
  if (!floatingWidgetInstalled) {
    floatingWidgetInstalled = true;
    initFloatingWidgetSupport();
  }
}

(window as any).WondertagChat = {
  initSiteWide,
  initMessagesPage,
  loadPrivateHistory,
  loadGroupHistory,
  refreshSidebarPreviews,
  replyToMessage,
  initChannelsListPage,
  initChannelFeedPage,
};
