// An owner allowlist never overrides these exclusions.
const MODEL = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/;
const FIELD = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const TECHNICAL =
  /^(?:ir(?:\.|$)|ai(?:[._]|$)|res\.(?:users|config)|res\.(?:groups|device)(?:[._]|$)|base(?:\.|$)|web(?:\.|$)|bus(?:\.|$)|auth[._]|iap(?:\.|$)|mail(?:\.|$)|fetchmail(?:\.|$)|sms(?:\.|$)|payment\.(?:token|provider)(?:\.|$)|account\.online(?:\.|$))/;
const SECRET =
  /password|passwd|secret|token|apikey|privatekey|credential|totp|sessionid|accesskey|signingkey|encryptionkey/;

export function isSafeErpModel(model: string): boolean {
  return (
    typeof model === "string" && model.length <= 120 && MODEL.test(model) && !TECHNICAL.test(model)
  );
}

export function isAllowedErpModel(model: string, models: readonly string[]): boolean {
  return isSafeErpModel(model) && models.includes(model);
}

export function isSafeErpField(field: string): boolean {
  if (typeof field !== "string" || field.length > 240) return false;
  const parts = field.split(".");
  return (
    parts.length <= 4 &&
    parts.every(
      (part) =>
        FIELD.test(part) &&
        !part.startsWith("__") &&
        part !== "constructor" &&
        part !== "prototype" &&
        !SECRET.test(part.replace(/_/g, "").toLowerCase()),
    )
  );
}

export const ERP_AGGREGATES = [
  "sum",
  "avg",
  "min",
  "max",
  "count",
  "count_distinct",
  "bool_and",
  "bool_or",
] as const;
export const ERP_DATE_GROUPS = ["day", "week", "month", "quarter", "year"] as const;

export function isErpAggregateField(value: string): boolean {
  const [field, aggregate, extra] = value.split(":");
  return (
    !!field &&
    !field.includes(".") &&
    isSafeErpField(field) &&
    extra === undefined &&
    (aggregate === undefined || ERP_AGGREGATES.some((item) => item === aggregate))
  );
}

export function isErpGroupField(value: string): boolean {
  const [field, interval, extra] = value.split(":");
  return (
    !!field &&
    !field.includes(".") &&
    isSafeErpField(field) &&
    extra === undefined &&
    (interval === undefined || ERP_DATE_GROUPS.some((item) => item === interval))
  );
}

export function erpOrderFields(order: string): string[] | null {
  if (typeof order !== "string" || order.length > 1000) return null;
  const parts = order.split(",");
  if (parts.length > 10) return null;
  const fields: string[] = [];
  for (const part of parts) {
    const match = /^([a-zA-Z_][a-zA-Z0-9_.]*)(?: +(asc|desc))?(?: +nulls +(first|last))?$/i.exec(
      part.trim(),
    );
    if (!match?.[1] || !isSafeErpField(match[1])) return null;
    fields.push(match[1]);
  }
  return fields;
}
