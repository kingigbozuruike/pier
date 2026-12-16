export function GET() {
  return new Response([
    "Item,Description,Spec,Qty,UOM,Notes",
    "W-01,Demo copper conductor 12 AWG,UL 83,10,FT,Synthetic only",
    "L-01,Demo panel luminaire 2x4,4000K,4,EA,Synthetic only",
    "D-01,Demo outlet device 20A,NEMA 5-20R,8,EA,Synthetic only",
  ].join("\n") + "\n", {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="synthetic-takeoff.csv"' },
  });
}
