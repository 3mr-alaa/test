import { SENSITIVE_FIELDS, fieldSpec, responseMti } from './spec.js';
import { maskPan } from '../util/pan.js';

/** In-memory representation of an ISO 8583 message. Values are always strings. */
export class IsoMessage {
  mti: string;
  private readonly fields = new Map<number, string>();

  constructor(mti: string, fields?: Record<number, string> | Map<number, string>) {
    this.mti = mti;
    if (fields) {
      const entries = fields instanceof Map ? fields.entries() : Object.entries(fields).map(
        ([k, v]) => [Number(k), v] as [number, string],
      );
      for (const [id, value] of entries) if (value !== undefined && value !== null) this.set(id, value);
    }
  }

  set(id: number, value: string | number | undefined | null): this {
    if (value === undefined || value === null || value === '') {
      this.fields.delete(id);
      return this;
    }
    fieldSpec(id); // throws on unknown elements so typos never reach the wire
    this.fields.set(id, String(value));
    return this;
  }

  get(id: number): string | undefined {
    return this.fields.get(id);
  }

  require(id: number): string {
    const value = this.fields.get(id);
    if (value === undefined) throw new Error(`Mandatory field ${id} is missing`);
    return value;
  }

  has(id: number): boolean {
    return this.fields.has(id);
  }

  unset(id: number): this {
    this.fields.delete(id);
    return this;
  }

  fieldIds(): number[] {
    return [...this.fields.keys()].sort((a, b) => a - b);
  }

  entries(): [number, string][] {
    return this.fieldIds().map((id) => [id, this.fields.get(id)!]);
  }

  clone(): IsoMessage {
    return new IsoMessage(this.mti, new Map(this.fields));
  }

  /** Build the matching response shell, carrying the echo-back elements. */
  toResponse(responseCode: string, echoFields: number[] = [
    2, 3, 4, 7, 11, 12, 13, 14, 15, 18, 22, 25, 32, 37, 41, 42, 49, 62, 70, 90,
  ]): IsoMessage {
    const response = new IsoMessage(responseMti(this.mti));
    for (const id of echoFields) {
      const value = this.fields.get(id);
      if (value !== undefined) response.set(id, value);
    }
    response.set(39, responseCode);
    return response;
  }

  /** Log/audit-safe projection: sensitive elements masked or dropped. */
  toSafeObject(): Record<string, string> {
    const out: Record<string, string> = { mti: this.mti };
    for (const [id, value] of this.entries()) {
      if (id === 2) out['2'] = maskPan(value);
      else if (SENSITIVE_FIELDS.has(id)) out[String(id)] = `[REDACTED:${value.length}]`;
      else out[String(id)] = value;
    }
    return out;
  }

  toString(): string {
    return JSON.stringify(this.toSafeObject());
  }
}
