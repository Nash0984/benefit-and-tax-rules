// Types for rule-book.js, for apps written in TypeScript.
export type RuleValue = number | boolean | string | unknown[] | Record<string, unknown>;
export type Facts = Record<string, number | boolean | string | unknown[] | Record<string, unknown>>;
export interface RuleSource { label: string; url: string; detail: string | null }
export interface RuleExplanation { id: string; title: string; statement: string | null; versionFrom: string; inForceFrom: string; status: string; sources: RuleSource[] }
export interface TraceSource { citation: string; url: string | null; role: string; quoteSha256: string | null }
export interface TraceEntry {
  id: string;
  title: string;
  jurisdiction: string | null;
  kind: string | null;
  unit: string | null;
  period: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  status: string;
  overridden: boolean;
  uprated?: { index: string; baseDate: string; baseIndex: number; targetIndex: number; roundingStep: number; roundingMode: string } | null;
  value: RuleValue;
  reads: Record<string, unknown>;
  matchedCase: { index: number; priority: number; legalBasis: TraceSource[] } | null;
  matchedCases?: Array<{ index: number; priority: number; legalBasis: TraceSource[] }>;
  sources: TraceSource[];
}
export interface FlipPointStep { delta: number; value: number; from: RuleValue; to: RuleValue }
export interface FlipPointResult { fact: string; start: number; base: RuleValue; up: FlipPointStep | null; down: FlipPointStep | null }
export function isIsoDate(value: unknown): value is string;
export function isTypedFact(raw: unknown): raw is { value: unknown; unit?: string; period?: string };
export type GeoLevel = 'zip' | 'municipality' | 'county_fips' | 'metro_area' | 'rating_area' | 'state';
export const DEFAULT_GEO_LEVELS: readonly ['zip', 'municipality', 'county_fips', 'metro_area', 'rating_area', 'state', 'US'];
export const PERIOD_PER_YEAR: Readonly<Record<'year' | 'month' | 'semimonth' | 'biweek' | 'week' | 'day', number>>;
export function resolveFactEntry(
  facts: Facts,
  factName: string,
  options?: { ruleId?: string | null },
): { found: boolean; key: string; raw: unknown };
export class RuleError extends Error {
  code?: string;
  missingFacts?: string[];
  ruleId?: string;
}
export class RuleBook {
  constructor(records: unknown[], options?: { includeDrafts?: boolean; overrides?: Record<string, unknown> | Map<string, unknown> | null });
  withOverrides(overrides: Record<string, unknown> | Map<string, unknown>): RuleBook;
  rule(id: string): unknown;
  versionOn(id: string, day: string): unknown;
  value(id: string, facts: Facts, day: string): RuleValue;
  trace(id: string, facts: Facts, day: string): { value: RuleValue; trace: TraceEntry[] };
  missingFacts(id: string, facts: Facts, day: string): string[];
  flipPoint(id: string, facts: Facts, day: string, factKey: string, options?: { step?: number; limit?: number; min?: number }): FlipPointResult;
  checkGovernance(day: string): { ok: boolean; problems: string[] };
  explain(id: string, day: string): RuleExplanation;
  inForceFrom(id: string, day: string): string;
}
