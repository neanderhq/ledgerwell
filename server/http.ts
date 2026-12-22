export class Problem extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function field(value: unknown, label: string, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit) {
    throw new Problem(400, `Enter a valid ${label}.`);
  }
  return value.trim();
}

export function bookDate(value: unknown): string {
  const date = field(value, "date", 10);
  const parsed = new Date(date + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date || date < "1900-01-01") {
    throw new Problem(400, "Enter a valid date.");
  }
  return date;
}

export function uuid(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    throw new Problem(400, "Invalid record.");
  }
  return value.toLowerCase();
}
