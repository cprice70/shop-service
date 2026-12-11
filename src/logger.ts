import { pino } from "pino";

export function createLogger(level: string) {
  return pino({ level, base: { service: "shop-service" } });
}

export type Logger = ReturnType<typeof createLogger>;
