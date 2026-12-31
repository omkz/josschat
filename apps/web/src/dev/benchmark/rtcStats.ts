/**
 * Outgoing video stats of a connected Match for the dev-only Benchmark_Runner
 * (M4.3 Requirement 2.2: outgoing frame rate and resolution).
 *
 * DEV only. Tracks `RTCPeerConnection` instances by replacing the global
 * constructor with a subclass that records each instance in a weak set. The
 * subclass adds no behavior: every call goes to the browser class, and
 * `prototype`-based feature checks still see the browser methods. The app's
 * RTC engine reads the global at connection time, so connections made after
 * the benchmark tools load are tracked. Only `getStats()` is read; no SDP,
 * ICE candidate or media is touched.
 */
import type { OutgoingVideoStats } from "./runner";

const tracked = new Set<WeakRef<RTCPeerConnection>>();
let installed = false;

export function trackPeerConnections(scope: { RTCPeerConnection?: typeof RTCPeerConnection } = globalThis): void {
  if (installed) return;
  const Original = scope.RTCPeerConnection;
  if (typeof Original !== "function" || typeof WeakRef !== "function") return;
  installed = true;
  class TrackedPeerConnection extends Original {
    constructor(configuration?: RTCConfiguration) {
      super(configuration);
      tracked.add(new WeakRef(this));
    }
  }
  scope.RTCPeerConnection = TrackedPeerConnection;
}

function connectedPeers(): RTCPeerConnection[] {
  const peers: RTCPeerConnection[] = [];
  for (const ref of tracked) {
    const pc = ref.deref();
    if (!pc || pc.connectionState === "closed") {
      tracked.delete(ref);
      continue;
    }
    if (pc.connectionState === "connected") peers.push(pc);
  }
  return peers;
}

export function isMatchConnected(): boolean {
  return connectedPeers().length > 0;
}

/** The outbound video RTP stream with the most frames sent, or `null`. */
export async function readOutgoingVideo(): Promise<OutgoingVideoStats | null> {
  let best: OutgoingVideoStats | null = null;
  for (const pc of connectedPeers()) {
    const report = await pc.getStats();
    report.forEach((stats: RTCStats & Partial<RTCOutboundRtpStreamStats>) => {
      if (stats.type !== "outbound-rtp" || stats.kind !== "video" || typeof stats.framesSent !== "number") return;
      if (best !== null && best.framesSent >= stats.framesSent) return;
      best = {
        id: stats.id,
        framesSent: stats.framesSent,
        frameWidth: typeof stats.frameWidth === "number" ? stats.frameWidth : null,
        frameHeight: typeof stats.frameHeight === "number" ? stats.frameHeight : null,
        timestamp: stats.timestamp,
      };
    });
  }
  return best;
}
