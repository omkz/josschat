<!--
  Adult self-attestation gate (R4.1 to R4.3). The Chat view renders it instead
  of every matchmaking control until the Tester has confirmed the current terms
  version. Confirming posts to `/api/attestation`; the server records the
  Tester, the timestamp and the current terms version. The gate only reports a
  confirmation the server accepted.
-->
<script lang="ts">
  import { VIEW_PATHS } from '../../view';
  import type { AttestationStatus, AuthClient } from '../auth/authClient';

  let {
    auth,
    termsVersion,
    onconfirmed,
    onunauthenticated = () => window.location.assign(VIEW_PATHS.login),
  }: {
    auth: Pick<AuthClient, 'confirmAttestation'>;
    /** The terms version reported by `/api/me`. */
    termsVersion: number;
    /** Called once the server has stored a current Adult_Attestation. */
    onconfirmed: (attestation: AttestationStatus) => void;
    /** Called when the session is gone; defaults to opening the Login_View. */
    onunauthenticated?: () => void;
  } = $props();

  type GateError = 'not-eligible' | 'retry';

  let pending = $state(false);
  let error = $state<GateError | null>(null);
  /**
   * Moves focus to the gate heading so screen reader users hear the terms first.
   * An attachment receives the element itself once it is in the document, so the
   * focus call does not depend on the ordering of `bind:this` and `onMount` effects.
   */
  function focusOnMount(node: HTMLElement): void {
    node.focus();
  }

  async function confirm(): Promise<void> {
    if (pending) return;
    pending = true;
    error = null;
    const result = await auth.confirmAttestation();
    pending = false;
    switch (result.kind) {
      case 'ok':
        if (result.attestation.current) {
          onconfirmed(result.attestation);
        } else {
          error = 'retry';
        }
        break;
      case 'unauthenticated':
        onunauthenticated();
        break;
      case 'not-eligible':
        error = 'not-eligible';
        break;
      case 'network-error':
      case 'unexpected-response':
        error = 'retry';
        break;
    }
  }
</script>

<section class="gate" aria-labelledby="attestation-heading">
  <h1 id="attestation-heading" tabindex="-1" {@attach focusOnMount}>Adults only</h1>
  <div class="terms" id="attestation-terms">
    <p>JossChat is for adults only. You must be 18 or older to use random video chat.</p>
    <p>
      By confirming, you declare that you are an adult. This confirmation is a self-declaration. It is not age
      verification, and JossChat does not check your age.
    </p>
    <p>You will be connected with strangers. Use Report or Block if someone makes you uncomfortable.</p>
    <p class="version">Terms version {termsVersion}</p>
  </div>

  {#if error === 'not-eligible'}
    <p class="error" role="alert">This account cannot use random chat. Contact the JossChat team if you think this is a mistake.</p>
  {:else if error === 'retry'}
    <p class="error" role="alert">Your confirmation could not be saved. Check your connection and try again.</p>
  {/if}

  <button
    type="button"
    onclick={confirm}
    disabled={pending || error === 'not-eligible'}
    aria-describedby="attestation-terms"
  >
    {#if pending}Saving…{:else if error === 'retry'}Try again{:else}I am 18 or older{/if}
  </button>
  <p class="visually-hidden" role="status" aria-live="polite">{pending ? 'Saving your confirmation' : ''}</p>
</section>

<style>
  .gate {
    display: grid;
    justify-items: start;
    gap: var(--space-4);
  }
  h1:focus {
    outline: none;
  }
  h1:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
  .terms {
    display: grid;
    gap: var(--space-3);
    padding: var(--space-4);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    background: var(--color-surface);
  }
  .terms p {
    color: var(--color-text-muted);
  }
  .version {
    font-size: var(--font-size-sm);
  }
  .error {
    color: var(--color-error);
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
  button {
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius-md);
    background: var(--color-accent-fill);
    color: var(--color-on-accent);
    box-shadow: var(--glow-button);
    font-weight: var(--font-weight-strong);
  }
  button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
</style>
