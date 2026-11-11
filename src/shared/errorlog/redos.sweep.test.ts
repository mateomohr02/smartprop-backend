import { describe, expect, it } from "vitest";
import { sanitizeError } from "../outbox/sanitize-error.js";
import { cleanFrame, computeFingerprint } from "./fingerprint.js";
import { scrubStack, scrubText } from "./scrubber.js";

/**
 * Barrido de ReDoS: patrones hostiles repetidos hasta 2.000, 8.000, 20.000 y 100.000 caracteres sobre
 * todas las funciones que procesan texto no confiable. Ninguna combinacion puede tardar mas de 50 ms
 * (se toma la mejor de 3 corridas para no medir el ruido del recolector de basura).
 */
const SIZES = [2_000, 8_000, 20_000, 100_000] as const;
const LIMIT_MS = 50;

const SEEDS: readonly string[] = [
  "a",
  "a-",
  "a.",
  "%",
  "%40",
  "1 ",
  "1-",
  "0",
  ".",
  "?",
  "&",
  "=",
  "(",
  ")",
  '"',
  "'",
  "\\",
  " ",
  "\n",
  "@",
  "x@",
  "a://",
  "://@",
  "Key (",
  "Key (a)=(",
  "token",
  "token=",
  "password=",
  "password=a ",
  "password=\\",
  "pass:",
  "Authorization: ",
  "Bearer ",
  "cookie=",
  "eyJ.",
  "eyJa.b.",
  "re_",
  "re_1",
  "whsec_",
  "ghp_",
  "AKIA",
  "sk_live_",
  "APP_USR-",
  "Unexpected token '",
  "Unexpected token 'a', \"",
  " is not valid JSON",
  '"x" is not valid JSON',
  'Unexpected "a" is not valid JSON',
  'Token "',
  'Token "a" is',
  "Unexpected non-whitespace character after JSON at position ",
  'malformed array literal: "',
  'time zone "',
  "invalid hexadecimal digit: ",
  'invalid input syntax for type uuid: "',
  "at a (",
  "    at f (a:1:1)\n",
  "a@b.c ",
  "+54 9 ",
  "12.345.",
  "20-1234567",
  "C:\\Users\\",
  "/Users/",
  "/home/",
];

function best(task: () => void): number {
  let min = Infinity;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    task();
    min = Math.min(min, performance.now() - started);
  }
  return min;
}

const FUNCTIONS: ReadonlyArray<readonly [string, (input: string) => unknown]> = [
  ["scrubText", (x) => scrubText(x)],
  ["scrubStack", (x) => scrubStack(x)],
  ["sanitizeError", (x) => sanitizeError(new Error(x))],
  ["computeFingerprint", (x) => computeFingerprint({ errorType: "Error", stack: x, route: x })],
  ["cleanFrame (stack crudo)", (x) => cleanFrame(x)],
  ["cleanFrame (frame hostil)", (x) => cleanFrame(`Error\n    at ${x}`)],
];

describe("barrido de ReDoS", () => {
  for (const [name, fn] of FUNCTIONS) {
    it(`${name}: ningun patron hostil tarda mas de ${LIMIT_MS} ms`, () => {
      const slow: string[] = [];
      for (const seed of SEEDS) {
        for (const size of SIZES) {
          const input = seed.repeat(Math.ceil(size / seed.length)).slice(0, size);
          fn(input); // calentamiento: la primera corrida compila las regex
          const elapsed = best(() => fn(input));
          if (elapsed >= LIMIT_MS) {
            slow.push(`${JSON.stringify(seed)} x ${size}: ${elapsed.toFixed(1)} ms`);
          }
        }
      }
      expect(slow).toEqual([]);
    });
  }
});
