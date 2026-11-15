import type { DayKey, TrafficChannel, TrafficPlatform } from "@smartprop/shared";
import { Op } from "sequelize";
import { MetricEventModel } from "../models/metric-event.model.js";

/**
 * Atribucion de un visitante (D3, BUG-M5-06-1): canal, plataforma y campania del evento de ENTRADA que dejo ese
 * visitante en el dia (el primero con `signals`: es el unico con `channel` no nulo). Se busca por el hash diario, que
 * ya es seudonimo (sal diaria que se descarta): nada de IP ni user-agent llega aca. Corre en la transaccion del
 * contexto del tenant (RLS) y lleva `tenantId` (guard): el hash tambien es por tenant, asi que no hay cruces.
 */
export interface EntryAttribution {
  channel: TrafficChannel;
  platform: TrafficPlatform | null;
  campaign: string | null;
}

export interface VisitorEntryRepository {
  findEntry(
    tenantId: string,
    day: DayKey,
    visitorDayHash: string,
  ): Promise<EntryAttribution | null>;
}

export function createVisitorEntryRepository(): VisitorEntryRepository {
  return {
    async findEntry(tenantId, day, visitorDayHash) {
      const row = await MetricEventModel.findOne({
        where: { tenantId, day, visitorDayHash, channel: { [Op.ne]: null } },
        attributes: ["channel", "platform", "campaign"],
        order: [
          ["occurredAt", "ASC"],
          ["id", "ASC"],
        ],
        raw: true,
      });
      if (!row?.channel) return null;
      return { channel: row.channel, platform: row.platform, campaign: row.campaign };
    },
  };
}
