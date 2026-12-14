import Decimal from "decimal.js";

// Arbitrary-precision decimals with half-up rounding. Values cross module
// boundaries as strings and never pass through a JavaScript number.
const D = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });

/** ISO 4217 minor units of the currencies Pier accepts. */
const MINOR_UNITS: Record<string, number> = { USD: 2, CAD: 2, MXN: 2, EUR: 2, GBP: 2, AUD: 2 };
export const minorUnits = (currency: string | null): number => (currency ? MINOR_UNITS[currency] : undefined) ?? 2;

const PLAIN = /^\d{1,12}(\.\d{1,6})?$/;

/** A non-negative plain decimal with at most six fractional digits, e.g. "12.5". No signs, separators or exponents. */
export function isPlainDecimal(value: string): boolean {
  return PLAIN.test(value);
}

/** Quantity times unit price, rounded once to the currency's minor units. */
export function extend(quantity: string, unitPrice: string, currency: string | null): string {
  return new D(quantity).times(unitPrice).toFixed(minorUnits(currency));
}

/** Sum of amounts, at the currency's minor units. Negative entries subtract. */
export function sumMoney(amounts: string[], currency: string | null): string {
  return amounts.reduce((acc, a) => acc.plus(a), new D(0)).toFixed(minorUnits(currency));
}

export function roundMoney(amount: string, currency: string | null): string {
  return new D(amount).toFixed(minorUnits(currency));
}

export const negate = (amount: string): string => new D(amount).negated().toString();
export const decimalsEqual = (a: string, b: string): boolean => new D(a).equals(b);
export const multiply = (a: string, b: string): string => new D(a).times(b).toString();

/** Negative when a is smaller, zero when equal, positive when a is larger. */
export const compareDecimals = (a: string, b: string): number => new D(a).comparedTo(b);
/** a minus b, rounded once to the currency's minor units. */
export const subtractMoney = (a: string, b: string, currency: string | null): string => new D(a).minus(b).toFixed(minorUnits(currency));
/** Exact quotient shown to at most six decimal places, for normalised unit prices. */
export const divide = (a: string, b: string): string => new D(a).div(b).toDecimalPlaces(6).toString();
export const isPositive = (a: string): boolean => new D(a).greaterThan(0);
