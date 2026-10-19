/** Claim one wizard launch synchronously, before any async approval or insert.
 * A failed attempt releases the claim; a queued launch keeps it until unmount. */
export function createWizardLaunchGate() {
  let claimed = false;
  return {
    start(): boolean {
      if (claimed) return false;
      claimed = true;
      return true;
    },
    release(): void { claimed = false; },
  };
}
