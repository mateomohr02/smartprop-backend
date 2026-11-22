import { describe, expect, it, vi } from "vitest";
import { EmailSendError, type EmailMessage } from "./email-sender.js";
import { FakeEmailSender } from "./fake-email-sender.js";
import { RecipientRoutingEmailSender } from "./recipient-routing-sender.js";

const message = (overrides: Partial<EmailMessage> = {}): EmailMessage => ({
  from: { address: "avisos@smartprop.example.com", name: "SmartProp" },
  to: ["permitido@example.com"],
  subject: "Invitacion",
  text: "Hola",
  idempotencyKey: ["sp", "0123", "4567"].join(""),
  ...overrides,
});

function setup(allowed: readonly string[] = ["Permitido@Example.com"]) {
  const real = new FakeEmailSender();
  const local = new FakeEmailSender();
  const onDiverted = vi.fn<(count: number) => void>();
  const sender = new RecipientRoutingEmailSender({ real, local, allowed, onDiverted });
  return { real, local, onDiverted, sender };
}

describe("RecipientRoutingEmailSender (D30)", () => {
  it("una direccion de la lista sale por el proveedor real (sin distinguir mayusculas) y no se desvia", async () => {
    const { real, local, onDiverted, sender } = setup();
    await sender.send(message({ to: ["PERMITIDO@example.COM"] }));
    expect(real.sent).toHaveLength(1);
    expect(local.sent).toHaveLength(0);
    expect(onDiverted).not.toHaveBeenCalled();
  });

  it("cualquier otra direccion va al envio local y nunca toca al proveedor real", async () => {
    const { real, local, onDiverted, sender } = setup();
    await sender.send(message({ to: ["inventada@demo-norte.example.com"] }));
    expect(real.attempts).toBe(0);
    expect(local.sent.map((m) => m.to)).toEqual([["inventada@demo-norte.example.com"]]);
    expect(onDiverted).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("un mensaje con destinatarios mezclados se parte: cada uno por su camino, con el mismo contenido", async () => {
    const { real, local, onDiverted, sender } = setup();
    await sender.send(message({ to: ["permitido@example.com", "otro@example.com"] }));
    expect(real.sent.map((m) => m.to)).toEqual([["permitido@example.com"]]);
    expect(local.sent.map((m) => m.to)).toEqual([["otro@example.com"]]);
    expect(real.sent[0]?.subject).toBe(local.sent[0]?.subject);
    expect(onDiverted).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("con la lista vacia nada sale por el proveedor real", async () => {
    const { real, local, sender } = setup([]);
    await sender.send(message());
    expect(real.attempts).toBe(0);
    expect(local.sent).toHaveLength(1);
  });

  it("el aviso de lo desviado lleva solo una cantidad, nunca una direccion", async () => {
    const { onDiverted, sender } = setup();
    await sender.send(message({ to: ["secreto@example.com"] }));
    expect(onDiverted.mock.calls).toEqual([[1]]);
    expect(JSON.stringify(onDiverted.mock.calls)).not.toContain("secreto");
  });

  it("un mensaje invalido no sale por ningun camino", async () => {
    const { real, local, sender } = setup();
    await expect(sender.send(message({ subject: "x\r\nBcc: a@b.co" }))).rejects.toBeInstanceOf(
      EmailSendError,
    );
    expect(real.attempts + local.attempts).toBe(0);
  });

  it("si falla el proveedor real el error se propaga (el outbox reintenta) y no se avisa ningun desvio", async () => {
    const { real, local, onDiverted, sender } = setup();
    real.alwaysFail = true;
    await expect(
      sender.send(message({ to: ["permitido@example.com", "otro@example.com"] })),
    ).rejects.toBeInstanceOf(EmailSendError);
    expect(local.sent).toHaveLength(0);
    expect(onDiverted).not.toHaveBeenCalled();
  });
});
