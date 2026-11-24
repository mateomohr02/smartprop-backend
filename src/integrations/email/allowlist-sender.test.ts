import { describe, expect, it, vi } from "vitest";
import { AllowlistEmailSender } from "./allowlist-sender.js";
import { EmailSendError, type EmailMessage } from "./email-sender.js";
import { FakeEmailSender } from "./fake-email-sender.js";
import { currentEmailJob, runWithEmailJob } from "./job-context.js";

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
  const onDropped = vi.fn<(count: number) => void>();
  const sender = new AllowlistEmailSender({ real, allowed, onDropped });
  return { real, onDropped, sender };
}

describe("AllowlistEmailSender (modo allowlist)", () => {
  it("una direccion de la lista sale por el proveedor real, sin distinguir mayusculas", async () => {
    const { real, onDropped, sender } = setup();
    await sender.send(message({ to: ["PERMITIDO@example.COM"] }));
    expect(real.sent).toHaveLength(1);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("cualquier otra direccion se descarta: no sale y no falla", async () => {
    const { real, onDropped, sender } = setup();
    await expect(
      sender.send(message({ to: ["cliente@otra.example.com"] })),
    ).resolves.toBeUndefined();
    expect(real.attempts).toBe(0);
    expect(onDropped).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("destinatarios mezclados: sale el permitido y el resto se descarta", async () => {
    const { real, onDropped, sender } = setup();
    await sender.send(message({ to: ["permitido@example.com", "otro@example.com"] }));
    expect(real.sent.map((m) => m.to)).toEqual([["permitido@example.com"]]);
    expect(onDropped).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("con la lista vacia no sale nada", async () => {
    const { real, onDropped, sender } = setup([]);
    await sender.send(message());
    expect(real.attempts).toBe(0);
    expect(onDropped).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("el aviso lleva solo una cantidad, nunca una direccion", async () => {
    const { onDropped, sender } = setup();
    await sender.send(message({ to: ["secreto@example.com"] }));
    expect(JSON.stringify(onDropped.mock.calls)).not.toContain("secreto");
  });

  it("un mensaje invalido falla aunque se fuera a descartar", async () => {
    const { real, onDropped, sender } = setup();
    await expect(
      sender.send(message({ to: ["otro@example.com"], subject: "x\r\nBcc: a@b.co" })),
    ).rejects.toBeInstanceOf(EmailSendError);
    expect(real.attempts).toBe(0);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("si falla el proveedor real el error se propaga (el outbox reintenta) y no se avisa descarte", async () => {
    const { real, onDropped, sender } = setup();
    real.alwaysFail = true;
    await expect(
      sender.send(message({ to: ["permitido@example.com", "otro@example.com"] })),
    ).rejects.toBeInstanceOf(EmailSendError);
    expect(onDropped).not.toHaveBeenCalled();
  });
});

describe("contexto del job de email", () => {
  it("expone el id y el tipo dentro de runWithEmailJob y nada fuera", async () => {
    expect(currentEmailJob()).toBeUndefined();
    const seen = await runWithEmailJob({ jobId: "j1", type: "email" }, async () => {
      await Promise.resolve();
      return currentEmailJob();
    });
    expect(seen).toEqual({ jobId: "j1", type: "email" });
    expect(currentEmailJob()).toBeUndefined();
  });
});
