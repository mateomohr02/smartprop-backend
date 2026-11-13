import { describe, expect, it } from "vitest";
import { buildRevalidationTags } from "./revalidate.handler.js";

describe("buildRevalidationTags (L08)", () => {
  it("siempre los tres tags del tenant y un listing:<id> por publicacion (sin repetir, orden estable)", () => {
    expect(buildRevalidationTags("T1", ["b", "a", "b"])).toEqual([
      "tenant:T1:listings",
      "tenant:T1:sitemap",
      "tenant:T1:locations",
      "listing:a",
      "listing:b",
    ]);
  });

  it("sin publicaciones solo los del tenant", () => {
    expect(buildRevalidationTags("T1", [])).toHaveLength(3);
  });
});
