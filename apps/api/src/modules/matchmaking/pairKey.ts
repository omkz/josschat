/**
 * Canonical, order-independent key for a pair of testers: the sorted "minId:maxId".
 *
 * The `block.pair_key` column uses the same format, so "neither tester blocks the
 * other" is one lookup whichever side blocked (R6.3). The Matchmaker uses it for
 * block and Rematch_Cooldown checks; moderation uses it when storing a Block.
 */
export function pairKey(x: string, y: string): string {
  return x < y ? `${x}:${y}` : `${y}:${x}`;
}
