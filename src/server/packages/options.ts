// Plain constants shared by server code and client forms.
export const CURRENCIES = ["USD", "CAD", "MXN", "EUR", "GBP", "AUD"] as const;

export const DELIVERY_BASES = {
  delivered_to_site: "Delivered to site",
  supplier_pickup: "Pickup from supplier",
  other: "Other (describe in notes)",
} as const;
export type DeliveryBasis = keyof typeof DELIVERY_BASES;
