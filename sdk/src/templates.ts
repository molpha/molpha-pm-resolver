/**
 * Time-pinned source templates (`catalog/`), and the check that a market's binding settles on one.
 *
 * `catalog/rules.ts` holds the parameters, calendars and times; `catalog/build.ts` the sources and
 * `recognizeSource`. Both are dependency-light so the app can carry byte-identical copies.
 */
import { recognizeSource, type TemplateMatch } from "./catalog/build.js";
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
export function checkBinding(b: Pick<BindingView, "preimage" | "endTs" | "valueKind" | "voidValues">): MarketCheck {
  const match = recognizeSource(b.preimage);
  if (!match) {
    return { match, pinned: false, issues: ["the source is not built from a known template, so nothing shows it is pinned to a time"] };
  }
  const issues: string[] = [];
  if (b.endTs > match.closesAt) {
    issues.push(`trading closes at ${b.endTs}, after ${match.closesAt}, when the data point is fixed or published: the outcome is known while trading is open`);
  }
  if (b.valueKind !== "int256") issues.push(`the binding reads the value as ${b.valueKind}, the template signs int256`);
  if (b.voidValues.length > 0) issues.push("the binding has void values the template never signs");
  return { match, pinned: issues.length === 0, issues };
}
