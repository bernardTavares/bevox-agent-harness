/**
 * The rule that looks for personal data in a text, in code.
 *
 * `ai.triage` makes a candidate question out of what a customer typed, and a
 * candidate question is read by other people. The model is told to leave
 * personal data out; this rule checks what it wrote, so that a question does
 * not depend on the model having obeyed.
 *
 * Two things are looked for:
 *  - an e-mail address;
 *  - a long run of digits: seven or more, counting digits that are separated
 *    only by spaces, dots, dashes or parentheses. A phone number, a CPF (11
 *    digits) and a CNPJ (14 digits) are such runs however they are written:
 *    `(11) 91111-1111`, `111.111.111-11`, `11.111.111/0001-11` (the eight
 *    digits before the slash are enough) or the bare digits.
 *
 * The rule errs on the side of finding: a date written with dots or dashes,
 * two years joined by a dash and a number of a million or more with its
 * separators are runs of seven digits too. A candidate question seldom needs
 * one, and what the rule finds is discarded, not published.
 *
 * What is not a run: a price, an hour such as `18h30` or `18:30`, a year, a
 * quantity, a date written with slashes.
 */

/** The fewest digits that make a long run. */
export const PERSONAL_DATA_DIGIT_RUN_MIN = 7;

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/u;

// A digit, then six or more times: separators (or none) and another digit.
// The dashes are the hyphen and the typographic ones (U+2010 to U+2015).
const LONG_DIGIT_RUN = new RegExp(
  `\\p{Nd}(?:[\\s.()\\u2010-\\u2015-]*\\p{Nd}){${PERSONAL_DATA_DIGIT_RUN_MIN - 1},}`,
  "u",
);

/** Whether the text holds an e-mail address or a long run of digits. */
export function hasPersonalData(text: string): boolean {
  return EMAIL.test(text) || LONG_DIGIT_RUN.test(text);
}
