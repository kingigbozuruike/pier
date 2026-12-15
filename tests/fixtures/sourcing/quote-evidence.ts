export function quoteText(input: {
  reference: string; through: string; deliveryBy: string; price: number; freight: number; total: number;
  lines: { quantity: string; unit: string }[];
}) {
  return [
    "PIER QUOTE 1", `RFQ: ${input.reference}`, "Currency: USD", "Scope: as requested; no substitutions",
    "Delivery: as requested", ...input.lines.map((line, i) => `Line: ${i + 1} | ${line.quantity} | ${line.unit} | ${input.price}`),
    `Freight: ${input.freight}`, "Tax basis: exclusive", "Tax: none", "Fees: none", "Discount: none",
    `Total: ${input.total}`, `Valid until: ${input.through}`, `Delivery by: ${input.deliveryBy}`, "Lead time: 35 days after_order",
  ].join("\n");
}

export function textQuotePdf(text: string) {
  const lines = text.split("\n").map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj`);
  const stream = `BT /F1 10 Tf 50 740 Td 14 TL ${lines.join(" T*\n")} ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  return Buffer.from(pdf + `xref\n0 6\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
