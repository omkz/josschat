/**
 * Uniform lifecycle shape for every engine that owns a disposable resource,
 * so the Playground orchestrator can drive them the same way.
 *
 * `InitArgs` lets each engine type its own `init` parameters
 * (for example `Lifecycle<[HTMLCanvasElement]>` for the Render_Engine).
 */
export interface Lifecycle<InitArgs extends readonly unknown[] = []> {
  /** Acquire resources. No-op if already initialized. */
  init(...args: InitArgs): Promise<void> | void;
  /** Begin producing output. */
  start(): void;
  /** Stop doing work but keep resources warm. */
  pause(): void;
  /** Resume work and reset any internal clocks or windows the engine owns. */
  resume(): void;
  /** User-visible stop. Distinct from `pause`. */
  stop(): void;
  /** Release every resource unconditionally. Safe to call from any state. */
  dispose(): void;
}
