import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import { createChallengeService } from "./challenge.js";
import { createTicketService } from "./ticket.js";

const SECRET = "s".repeat(48);
const USER = "11111111-1111-4111-8111-111111111111";
const BH = "h".repeat(43);
const TENANT = "22222222-2222-4222-8222-222222222222";

function setup(ttlSeconds = 60) {
  const clock = new FakeClock("2026-11-21T12:00:00Z");
  return { clock, tickets: createTicketService({ secrets: [SECRET], ttlSeconds, clock }) };
}

describe("ticket de traspaso de Google (D28)", () => {
  it("emite y verifica: lleva usuario y tenant, sin otros datos", () => {
    const { tickets } = setup();
    const verified = tickets.verify(tickets.issue({ userId: USER, tenantId: TENANT, bh: BH }));
    expect(verified).toMatchObject({ userId: USER, tenantId: TENANT, bh: BH });
    expect(verified?.nonce).toHaveLength(22);
  });

  it("cada ticket tiene un nonce distinto", () => {
    const { tickets } = setup();
    const a = tickets.verify(tickets.issue({ userId: USER, tenantId: TENANT, bh: BH }));
    const b = tickets.verify(tickets.issue({ userId: USER, tenantId: TENANT, bh: BH }));
    expect(a?.nonce).not.toBe(b?.nonce);
  });

  it("el bh va dentro de la firma: cambiarlo invalida el ticket", () => {
    const { tickets } = setup();
    const parts = tickets.issue({ userId: USER, tenantId: TENANT, bh: BH }).split(".");
    parts[4] = "j".repeat(43);
    expect(tickets.verify(parts.join("."))).toBeNull();
  });

  it("vence", () => {
    const { tickets, clock } = setup(60);
    const value = tickets.issue({ userId: USER, tenantId: TENANT, bh: BH });
    clock.advance(59_000);
    expect(tickets.verify(value)).not.toBeNull();
    clock.advance(2_000);
    expect(tickets.verify(value)).toBeNull();
  });

  it("rechaza una firma alterada, otro tenant, otro secreto y basura", () => {
    const { tickets, clock } = setup();
    const value = tickets.issue({ userId: USER, tenantId: TENANT, bh: BH });
    const parts = value.split(".");
    expect(
      tickets.verify(
        [parts[0], "33333333-3333-4333-8333-333333333333", ...parts.slice(2)].join("."),
      ),
    ).toBeNull();
    expect(tickets.verify(`${value.slice(0, -2)}AA`)).toBeNull();
    const other = createTicketService({ secrets: ["x".repeat(48)], ttlSeconds: 60, clock });
    expect(other.verify(value)).toBeNull();
    for (const junk of ["", "a.b.c", "x".repeat(400)]) expect(tickets.verify(junk)).toBeNull();
  });

  it("verifica con el secreto anterior durante una rotacion", () => {
    const { clock } = setup();
    const old = createTicketService({ secrets: [SECRET], ttlSeconds: 60, clock });
    const rotated = createTicketService({
      secrets: ["n".repeat(48), SECRET],
      ttlSeconds: 60,
      clock,
    });
    expect(rotated.verify(old.issue({ userId: USER, tenantId: TENANT, bh: BH }))).not.toBeNull();
  });

  it("no se confunde con un desafio de 2FA ni al reves", () => {
    const { tickets, clock } = setup();
    const challenge = createChallengeService({ secrets: [SECRET], ttlSeconds: 60, clock });
    expect(challenge.verify(tickets.issue({ userId: USER, tenantId: TENANT, bh: BH }))).toBeNull();
    expect(tickets.verify(challenge.issue(USER).value)).toBeNull();
  });

  it("exige secretos largos e ids validos", () => {
    const clock = new FakeClock("2026-11-21T12:00:00Z");
    expect(() => createTicketService({ secrets: ["corto"], ttlSeconds: 60, clock })).toThrow();
    const { tickets } = setup();
    expect(() => tickets.issue({ userId: "no-uuid", tenantId: TENANT, bh: BH })).toThrow();
  });
});
