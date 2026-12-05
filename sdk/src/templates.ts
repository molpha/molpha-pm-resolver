/**
 * Time-pinned source templates (`catalog/`), and the check that a market's binding settles on one.
 *
 * `catalog/rules.ts` holds the parameters, calendars and times; `catalog/build.ts` the sources and
 * `recognizeSource`. Both are dependency-light so the app can carry byte-identical copies.
 */
import { recognizeSource, type TemplateMatch } from "./catalog/build.js";
import { valueOf } from "./catalog/rules.js";
import type { BindingView } from "./programs.js";

export * from "./catalog/build.js";
export * from "./catalog/rules.js";

export interface MarketCheck {
  /** Null when the source is not a known template: nothing pins it to a time. */
  match: TemplateMatch | null;
  /**
   * True when the source is a known template and the binding agrees with it: trading stops by the
   * time the outcome can be known, and the value kind and void values are the template's.
   */
  pinned: boolean;
  /** Why `pinned` is false, in words an agent can relay. */
  issues: string[];
}

/** Whether a market's binding settles on a fixed, time-pinned data point. Reads nothing. */
export function checkBinding(b: Pick<BindingView, "preimage" | "endTs" | "valueKind" | "voidValues" | "observeAfter" | "observeBefore">): MarketCheck {
  const match = recognizeSource(b.preimage, b.observeAfter);
  if (!match) {
    return { match, pinned: false, issues: ["the source is not built from a known template, so nothing shows it is pinned to a time"] };
  }
  const issues: string[] = [];
  if (match.windowSecs) {
    // Live: the binding's window is what pins the value to a time.
    if (b.observeAfter !== match.readyAt) issues.push(`rounds count from ${b.observeAfter}, not from ${match.readyAt}, the hour the template reads`);
    if (b.observeBefore !== b.observeAfter + match.windowSecs) {
      issues.push(
        b.observeBefore === 0
          ? "the source reads a live value and the binding has no closing window: any later round settles it"
          : `the closing window is ${b.observeBefore - b.observeAfter} s, the template's is ${match.windowSecs} s`,
      );
    }
  } else if (b.observeBefore !== 0) {
    issues.push("the binding has a closing window the template does not use");
  }
  if (b.endTs > match.closesAt) {
    issues.push(`trading closes at ${b.endTs}, after ${match.closesAt}, when the data point is fixed or published: the outcome is known while trading is open`);
  }
  const signs = valueOf(match.params).type;
  if (b.valueKind !== signs) issues.push(`the binding reads the value as ${b.valueKind}, the template signs ${signs}`);
  if (b.voidValues.length > 0) issues.push("the binding has void values the template never signs");
  return { match, pinned: issues.length === 0, issues };
}
