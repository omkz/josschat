/**
 * Stream source for the Playground's second panel. It exposes the same
 * `remoteStream` / `onRemoteStream` shape as the chat controller, so the
 * existing `RemoteVideo` component can show the local camera stream without a
 * second `getUserMedia` request. The stream is the one the camera controller
 * already attached to the hidden source `<video>`; this module never opens,
 * clones or stops a stream.
 *
 * Framework-independent: no Svelte, no DOM.
 */
export interface LocalStreamSource {
  readonly remoteStream: MediaStream | null;
  onRemoteStream(listener: (stream: MediaStream | null) => void): () => void;
  /** Publishes the current stream (or null). Notifies only on a change. */
  set(stream: MediaStream | null): void;
}

export function createLocalStreamSource(): LocalStreamSource {
  let current: MediaStream | null = null;
  const listeners = new Set<(stream: MediaStream | null) => void>();
  return {
    get remoteStream() {
      return current;
    },
    onRemoteStream(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(stream) {
      if (stream === current) return;
      current = stream;
      for (const listener of [...listeners]) listener(stream);
    },
  };
}
