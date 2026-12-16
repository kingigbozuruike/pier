export function GET() {
  return new Response("Item,Description,Spec,Qty,UOM,Notes\nW-01,THHN copper building wire,UL 83,10,FT,Synthetic only\n", {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="synthetic-takeoff.csv"' },
  });
}
