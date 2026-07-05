/**
 * Entry point for wondertag-stream.bundle.js — a SEPARATE bundle from the
 * main wondertag-e2ee.bundle.js (see index.ts's file header for why: this
 * one pulls in livekit-client, which is large, and is only needed on the
 * /stream page). Loaded by container.phtml only when $wo['page'] == 'stream',
 * AFTER the main bundle, so window.WondertagChat already exists — this just
 * merges initStreamPage onto it rather than replacing it.
 */

import { initStreamPage } from './streamController';

(window as any).WondertagChat = (window as any).WondertagChat || {};
(window as any).WondertagChat.initStreamPage = initStreamPage;
