/** Shared with client forms, so nothing here may import server-only modules. */
export const ADJUSTMENTS = ["freight", "tax", "fees", "discount"] as const;
export type AdjustmentKey = (typeof ADJUSTMENTS)[number];
export const ADJUSTMENT_STATUSES = { unknown: "Not stated", not_applicable: "Does not apply", known: "Amount stated" } as const;
export const LEAD_TIME_TRIGGERS = {
  unknown: "Not stated",
  after_order: "After order",
  after_approved_submittals: "After approved submittals",
  after_payment: "After payment",
  other: "Other (say which in the source)",
} as const;
export const TAX_BASES = { unknown: "Not stated", exclusive: "Prices exclude tax", inclusive: "Prices include tax" } as const;
/** Lines a quote may carry beyond the number of requested lines. */
export const MAX_EXTRA_QUOTE_LINES = 500;
