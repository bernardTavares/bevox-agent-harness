import { describe, expect, it } from "vitest";

import {
  PERSONAL_DATA_DIGIT_RUN_MIN,
  hasPersonalData,
} from "../../../../src/knowledge/tasks/personal-data.js";

// Every value here is invented: repeated digits and the example.com domain.

describe("hasPersonalData: what it finds", () => {
  it.each([
    ["an e-mail address", "Can you write to someone@example.com about it?"],
    ["an e-mail address with a plus and a subdomain", "Is first.last+tag@mail.example.com right?"],
    ["an e-mail address in upper case", "IS SOMEONE@EXAMPLE.COM RIGHT?"],
  ])("%s", (_label, text) => {
    expect(hasPersonalData(text)).toBe(true);
  });

  it.each([
    ["a phone with a country code, an area code in parentheses and a dash", "+55 (11) 91111-1111"],
    ["a phone with an area code in parentheses", "Is (11) 1111-1111 still your number?"],
    ["a phone with spaces only", "call 11 91111 1111 please"],
    ["a phone with dots", "call 11.91111.1111 please"],
    ["a phone with no punctuation", "call 11911111111 please"],
    ["a local phone of eight digits", "is 1111-1111 the number?"],
    ["a local phone of eight digits with no dash", "is 11111111 the number?"],
  ])("%s", (_label, text) => {
    expect(hasPersonalData(text)).toBe(true);
  });

  it.each([
    ["a CPF with punctuation", "My CPF is 111.111.111-11, can I book?"],
    ["a CPF with no punctuation", "My CPF is 11111111111, can I book?"],
    ["a CNPJ with punctuation", "Do you invoice 11.111.111/0001-11?"],
    ["a CNPJ with no punctuation", "Do you invoice 11111111000111?"],
  ])("%s", (_label, text) => {
    expect(hasPersonalData(text)).toBe(true);
  });

  it.each([
    ["seven digits in a row", "what about order 1111111?"],
    ["seven digits split by spaces", "what about order 111 11 11?"],
    ["seven digits split by a dash", "what about order 111-1111?"],
    ["seven digits split by a dot", "what about order 111.1111?"],
    ["seven digits around parentheses", "what about (111) 1111?"],
    ["digits split by a typographic dash", "what about 1111–1111?"],
    ["a long run at the very start and end", "1111111"],
  ])("a long run of digits: %s", (_label, text) => {
    expect(hasPersonalData(text)).toBe(true);
  });

  it("counts digits, not characters: seven is the least", () => {
    expect(PERSONAL_DATA_DIGIT_RUN_MIN).toBe(7);
    expect(hasPersonalData("code 111111")).toBe(false);
    expect(hasPersonalData("code 111 111")).toBe(false);
    expect(hasPersonalData("code 1111111")).toBe(true);
    expect(hasPersonalData("code 111 111 1")).toBe(true);
  });
});

describe("hasPersonalData: what must pass", () => {
  it.each([
    ["a plain question", "Do you open on Saturdays?"],
    ["a price", "Does the consultation cost R$ 120,50?"],
    ["a price with a thousands separator", "Is the package R$ 1.250,00?"],
    ["a price in another notation", "Is it $1,250.00 a month?"],
    ["an hour", "Do you close at 18h30?"],
    ["an hour with a colon", "Do you close at 18:30?"],
    ["a range of hours", "Are you open from 9h to 18h30?"],
    ["a year", "Will you open on the holidays of 2026?"],
    ["a two-digit quantity", "Can I book 12 sessions at once?"],
    ["a quantity and a year", "Can I book 12 sessions in 2026?"],
    ["a date with slashes", "Are you open on 25/12/2026?"],
    ["a percentage", "Is there a 10% discount for 6 months?"],
    ["a duration", "Does the session last 45 minutes?"],
    ["an at sign that is not an address", "Do you answer @ night?"],
    ["an empty text", ""],
  ])("%s", (_label, text) => {
    expect(hasPersonalData(text)).toBe(false);
  });

  it("a letter between digits ends a run", () => {
    // Six digits, then a letter, then two: no run of seven.
    expect(hasPersonalData("room 111111b11")).toBe(false);
  });
});
