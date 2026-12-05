/**
 * Time-pinned sources for markets. A dated template reads one closed, fixed data point, so every round
 * of it signs the same value and a cranker cannot shop for a side (README "Trust assumptions"); a live
 * one is pinned by the binding's 2-minute closing window.
 *
 * The templates live in `catalog/` (byte-identical copies of `@molpha/pm-markets`' `sdk/src/catalog/`;
 * `catalog.test.ts` checks they have not drifted).
 */
import { recognizeSource, type TemplateMatch } from "./catalog/build";
import { valueOf } from "./catalog/rules";

export { buildSource, hlCandleClose, recognizeSource, type TemplateMatch } from "./catalog/build";
export { HL_INTERVAL_MS, type HlInterval } from "./catalog/rules";

export interface PinCheck {
  pinned: boolean;
  /** Why the market is not shown as pinned (empty when pinned). */
  issues: string[];
  /** The template and data point the source was built from; null when it is not one. */
  match: TemplateMatch | null;
}

/**
 * Whether a binding's stored source is exactly a template source (re-derived byte for byte from the
 * parameters it names) and the market fits it. Mirrors `checkBinding` in `@molpha/pm-markets`: a
 * market created outside this app can bind any source, and only a re-derived template shows the value
 * is fixed to one point in time.
 */
export function checkPinned(b: {
  preimage: Uint8Array;
  endTs: number;
  valueKind: string;
  voidValues: Uint8Array[];
  observeAfter: number;
  observeBefore: number;
}): PinCheck {
  const match = recognizeSource(b.preimage, b.observeAfter);
  if (!match) return { pinned: false, issues: ["The source is not a known template, so nothing shows it reads one fixed point in time."], match };
  const issues: string[] = [];
  if (match.windowSecs) {
    // A live value: the binding's window is what pins it to a time.
    if (b.observeAfter !== match.readyAt || b.observeBefore !== b.observeAfter + match.windowSecs) {
      issues.push(
        b.observeBefore === 0
          ? "The source reads a live value and the binding has no closing window: any later round settles it."
          : `The closing window is not the template's ${match.windowSecs} s from the hour.`,
      );
    }
  } else if (b.observeBefore !== 0) {
    issues.push("The binding has a closing window the template does not use.");
  }
  if (b.endTs > match.closesAt) {
    issues.push("Trading closes after the data point is fixed or published: the outcome is known while trading is open.");
  }
  const signs = valueOf(match.params).type;
  if (b.valueKind !== signs) issues.push(`The binding reads the value as ${b.valueKind}; the template signs ${signs}.`);
  if (b.voidValues.length > 0) issues.push("The binding has void values the template never signs.");
  return { pinned: issues.length === 0, issues, match };
}
