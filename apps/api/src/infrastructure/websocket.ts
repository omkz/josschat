/**
 * Node.js WebSocket runtime adapter (R1.2). The only file that couples the
 * signaling module to `ws` and `@hono/node-server`'s built-in WebSocket
 * support: it creates the `WebSocketServer({ noServer: true })` that `serve`
 * attaches to the HTTP server's `upgrade` event, and exposes the matching
 * `upgradeWebSocket` helper. Modules receive the helper through `createApp`
 * and depend only on Hono's runtime-neutral `UpgradeWebSocket` type.
 */
import { upgradeWebSocket, type WebSocketLike } from '@hono/node-server';
import { MAX_SIGNALING_MESSAGE_BYTES } from '@josschat/shared';
import type { UpgradeWebSocket } from 'hono/ws';
import { WebSocketServer } from 'ws';

/**
 * Hard frame limit enforced by `ws` before any message reaches the app. It is
 * larger than `MAX_SIGNALING_MESSAGE_BYTES` so that a moderately oversized
 * message still reaches the signaling handler and gets a typed `oversize`
 * error (R5.5); anything beyond this closes the socket with 1009 and bounds
 * per-connection memory.
 */
export const WS_MAX_PAYLOAD_BYTES = 4 * MAX_SIGNALING_MESSAGE_BYTES;

export interface NodeWebSocket {
  /** Pass to `serve({ fetch, websocket: { server } })`. */
  readonly server: WebSocketServer;
  /** Pass to `createApp({ signaling: { upgradeWebSocket } })`. */
  readonly upgradeWebSocket: UpgradeWebSocket<WebSocketLike>;
}

export function createNodeWebSocket(): NodeWebSocket {
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    // Compression stays off: it adds CPU and memory cost per connection and
    // signaling messages are small.
    perMessageDeflate: false,
  });
  return { server, upgradeWebSocket };
}
