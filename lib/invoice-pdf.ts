import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage, type PDFImage } from "pdf-lib";
import { formatDate, money, type CustomerInvoice, type SettlementStatement } from "./invoice.ts";

// Draws the customer invoice and the weekly vendor statement. Built-in PDF fonts only draw plain Latin characters, so anything else becomes "?".
const PUNCTUATION: Record<string, string> = { "\u2014": "-", "\u2013": "-", "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2022": "-", "\u2026": "...", "\u20b9": "Rs ", "\u00d7": "x" };
const safe = (s: unknown) => String(s ?? "").replace(/[\u2014\u2013\u2018\u2019\u201c\u201d\u2022\u2026\u20b9]/g, (c) => PUNCTUATION[c]).replace(/[^\x20-\x7e\u00a0-\u00ff]/g, "?");
const ink = rgb(0.1, 0.1, 0.1), grey = rgb(0.4, 0.4, 0.4), line = rgb(0.15, 0.15, 0.15), teal = rgb(0.082, 0.373, 0.396), coral = rgb(0.945, 0.357, 0.353), tint = rgb(0.95, 0.96, 0.96);
const W = 595, H = 842, M = 24;

type Ctx = { pdf: PDFDocument; page: PDFPage; f: PDFFont; b: PDFFont; logo: PDFImage | null; y: number };

async function loadLogo(pdf: PDFDocument): Promise<PDFImage | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");
    return await pdf.embedPng(await readFile(path.join(process.cwd(), "public", "brand", "sheplates-wordmark-coral.png")));
  } catch { return null; }
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of safe(text).split("\n")) {
    let current = "";
    for (const word of para.split(/\s+/)) {
      const tryLine = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(tryLine, size) > width && current) { out.push(current); current = word; } else current = tryLine;
    }
    out.push(current);
  }
  return out;
}
const right = (ctx: Ctx, text: string, xRight: number, y: number, size = 8, font?: PDFFont) => { const fnt = font || ctx.f; const t = safe(text); ctx.page.drawText(t, { x: xRight - fnt.widthOfTextAtSize(t, size), y, size, font: fnt, color: ink }); };
const left = (ctx: Ctx, text: string, x: number, y: number, size = 8, font?: PDFFont, color = ink) => ctx.page.drawText(safe(text), { x, y, size, font: font || ctx.f, color });
const hline = (ctx: Ctx, y: number, x1 = M, x2 = W - M) => ctx.page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: 0.6, color: line });
const vline = (ctx: Ctx, x: number, y1: number, y2: number) => ctx.page.drawLine({ start: { x, y: y1 }, end: { x, y: y2 }, thickness: 0.6, color: line });

async function start(): Promise<Ctx> {
  const pdf = await PDFDocument.create();
  const f = await pdf.embedFont(StandardFonts.Helvetica), b = await pdf.embedFont(StandardFonts.HelveticaBold);
  const logo = await loadLogo(pdf);
  return { pdf, page: pdf.addPage([W, H]), f, b, logo, y: H - M };
}
function header(ctx: Ctx, title: string) {
  ctx.page.drawRectangle({ x: M, y: M, width: W - 2 * M, height: H - 2 * M, borderColor: line, borderWidth: 0.8 });
  if (ctx.logo) { const h = 30, w = (ctx.logo.width / ctx.logo.height) * h; ctx.page.drawImage(ctx.logo, { x: (W - w) / 2, y: H - M - 42, width: w, height: h }); }
  else { const t = "Sheplates"; ctx.page.drawText(t, { x: (W - ctx.b.widthOfTextAtSize(t, 22)) / 2, y: H - M - 36, size: 22, font: ctx.b, color: coral }); }
  hline(ctx, H - M - 54);
  const tw = ctx.b.widthOfTextAtSize(title, 12);
  ctx.page.drawText(title, { x: (W - tw) / 2, y: H - M - 80, size: 12, font: ctx.b, color: ink });
  ctx.y = H - M - 94;
}
function newPage(ctx: Ctx, title: string) { ctx.page = ctx.pdf.addPage([W, H]); header(ctx, title); }

/** Label / value rows in a column, wrapping long values. Returns the height used. */
function block(ctx: Ctx, rows: Array<[string, string]>, x: number, y: number, labelW: number, valueW: number, size = 8): number {
  let cursor = y;
  for (const [label, value] of rows) {
    left(ctx, label, x, cursor, size, ctx.b);
    const lines = wrap(value || "-", ctx.f, size, valueW);
    lines.forEach((ln, i) => left(ctx, ln, x + labelW, cursor - i * (size + 3), size));
    cursor -= Math.max(1, lines.length) * (size + 3) + 5;
  }
  return y - cursor;
}

// ---------------------------------------------------------------------------------------------------------------- customer invoice
export async function renderCustomerInvoicePdf(inv: CustomerInvoice): Promise<Uint8Array> {
  const ctx = await start();
  header(ctx, inv.title);
  const colX = M + 12, midX = W / 2 + 4;
  const top = ctx.y;
  const leftRows: Array<[string, string]> = [["Invoice To:", inv.customer.name], ["GSTIN:", inv.customer.gstin || "Unregistered"], ["Customer Address:", inv.customer.address || "-"], ["Order ID:", inv.orderNumber]];
  const leftHeight = block(ctx, leftRows, colX, top, 96, midX - colX - 96 - 12);
  const v = inv.vendor;
  left(ctx, inv.issuedByLine, midX, top, 8, ctx.b);
  const issuedLines = wrap(inv.issuedByLine, ctx.b, 8, W - M - midX - 8);
  const rightTop = top - (issuedLines.length - 1) * 11 - 13;
  const rightRows: Array<[string, string]> = [["Restaurant / Store:", v.name], ["GSTIN:", v.gstin || "-"], ["Address:", v.address || "-"], ["State:", v.state || inv.seller.state]];
  const rightHeight = block(ctx, rightRows, midX, rightTop, 96, W - M - midX - 96 - 8);
  let y = Math.min(top - leftHeight, rightTop - rightHeight) - 6;
  const metaTop = y;
  const metaLeft: Array<[string, string]> = [["Document:", "INV"], ["Invoice No:", inv.invoiceNo], ["Date of Invoice:", formatDate(inv.issuedOn)], ["HSN Code:", inv.hsn]];
  const metaRight: Array<[string, string]> = [["Place of Supply:", inv.placeOfSupply], ["Service Description:", inv.serviceDescription], ["Category:", "B2C"], ["Reverse Charges Applicable:", inv.reverseCharge]];
  const h1 = block(ctx, metaLeft, colX, metaTop, 96, 150), h2 = block(ctx, metaRight, midX, metaTop, 120, W - M - midX - 120 - 8);
  y = metaTop - Math.max(h1, h2) - 2;
  hline(ctx, y);

  // item table
  const cols = [{ t: "Sr No", w: 34, a: "c" }, { t: "Description", w: 150, a: "c" }, { t: "Unit Of Measure", w: 62, a: "c" }, { t: "Quantity", w: 48, a: "c" }, { t: "Unit Price", w: 56, a: "c" }, { t: "Amount(Rs.)", w: 62, a: "c" }, { t: "Discount", w: 50, a: "c" }, { t: "Net Assessable Value(Rs.)", w: 0, a: "r" }];
  const inner = W - 2 * M; cols[cols.length - 1].w = inner - cols.slice(0, -1).reduce((s, c) => s + c.w, 0);
  const xs: number[] = []; let acc = M; for (const c of cols) { xs.push(acc); acc += c.w; }
  const tableHeader = () => {
    const top2 = ctx.y; const rowH = 22;
    cols.forEach((c, i) => { const lines = wrap(c.t, ctx.b, 7.5, c.w - 6); lines.forEach((ln, k) => { const tw = ctx.b.widthOfTextAtSize(ln, 7.5); ctx.page.drawText(ln, { x: xs[i] + (c.w - tw) / 2, y: top2 - 9 - k * 9, size: 7.5, font: ctx.b, color: ink }); }); if (i) vline(ctx, xs[i], top2, top2 - rowH); });
    hline(ctx, top2 - rowH); ctx.y = top2 - rowH;
  };
  ctx.y = y; tableHeader();
  const rowH = 24;
  for (const l of inv.lines) {
    if (ctx.y - rowH - 22 < M + 24) { newPage(ctx, inv.title); tableHeader(); }
    const yy = ctx.y; const base = yy - 15;
    const cells = [String(l.no) + ".", l.description, l.unit, String(l.quantity), money(l.unitPrice), money(l.amount), money(l.discount), money(l.net)];
    cells.forEach((cell, i) => {
      const size = 8; const text = i === 1 ? wrap(cell, ctx.f, size, cols[i].w - 8)[0] : cell; const tw = ctx.f.widthOfTextAtSize(safe(text), size);
      const x = cols[i].a === "r" ? xs[i] + cols[i].w - 6 - tw : xs[i] + (cols[i].w - tw) / 2;
      left(ctx, text, x, base, size);
      if (i) vline(ctx, xs[i], yy, yy - rowH);
    });
    hline(ctx, yy - rowH); ctx.y = yy - rowH;
  }
  // subtotal
  { const yy = ctx.y; left(ctx, "Subtotal", xs[1] + 10, yy - 15, 8.5, ctx.b); right(ctx, money(inv.subtotal), W - M - 6, yy - 15, 8.5, ctx.b); vline(ctx, xs[2], yy, yy - 22); vline(ctx, xs[cols.length - 1], yy, yy - 22); vline(ctx, xs[1], yy, yy - 22); hline(ctx, yy - 22); ctx.y = yy - 22; }

  // taxes (they need room for the totals, the signature and the seller details; start a fresh page when there is not enough)
  if (ctx.y - 300 < M) newPage(ctx, inv.title);
  const taxX = W - M - 215;
  let ty = ctx.y - 18;
  if (inv.taxes.length) {
    left(ctx, "Taxes", taxX, ty, 8.5, ctx.b); left(ctx, "Rate", taxX + 130, ty, 8.5, ctx.b); ty -= 14;
    for (const t of inv.taxes) { left(ctx, t.name, taxX, ty, 8.5); left(ctx, `${t.rate}%`, taxX + 130, ty, 8.5); right(ctx, money(t.amount), W - M - 6, ty, 8.5); ty -= 13; }
    left(ctx, "Total taxes", taxX, ty, 8.5, ctx.b); right(ctx, money(inv.totalTax), W - M - 6, ty, 8.5, ctx.b); ty -= 18;
  } else { left(ctx, "No tax charged on this supply", taxX - 20, ty, 8.5, ctx.b); ty -= 20; }
  left(ctx, "Invoice Total", taxX, ty, 9, ctx.b); right(ctx, money(inv.total), W - M - 6, ty, 9, ctx.b);
  ty -= 10;
  // tax note
  wrap(inv.taxNote, ctx.f, 7.5, taxX - M - 20).forEach((ln, i) => left(ctx, ln, M + 10, ctx.y - 18 - i * 10, 7.5, ctx.f, grey));
  let by = ty - 8; hline(ctx, by);
  // words + signature
  const wordsH = 20; left(ctx, "Invoice total in words", M + 4, by - 13, 8.5, ctx.b);
  const wl = wrap(inv.totalInWords, ctx.b, 8.5, W / 2 - M - 14); wl.forEach((ln, i) => right(ctx, ln, W - M - 6, by - 13 - i * 10, 8.5, ctx.b));
  by -= Math.max(wordsH, wl.length * 10 + 8); hline(ctx, by);
  const sigH = 62; left(ctx, "Authorized Signature", M + 4, by - 36, 9, ctx.b); vline(ctx, W / 2 - 4, by, by - sigH);
  const signText = ["Digitally Signed by", inv.seller.legalName, formatDate(inv.issuedOn)];
  signText.forEach((t, i) => { const tw = ctx.f.widthOfTextAtSize(safe(t), 7); left(ctx, t, (W / 2 - 4 + W - M) / 2 - tw / 2, by - 24 - i * 9, 7, ctx.f, grey); });
  by -= sigH; hline(ctx, by);
  // seller details (the e-commerce operator, as on the marketplace invoice format)
  const eco = [`Details of ECO under GST`, `Name: ${inv.seller.legalName}`, `Address: ${inv.seller.address}`, `GSTIN: ${inv.seller.gstin || "-"}${inv.seller.pan ? `    PAN: ${inv.seller.pan}` : ""}`, `Support: ${inv.seller.phone} | ${inv.seller.email}`];
  let ey = by - 14;
  eco.forEach((t, i) => { const lines = wrap(t, i ? ctx.f : ctx.b, 8.5, W - 2 * M - 24); lines.forEach((ln) => { const tw = (i ? ctx.f : ctx.b).widthOfTextAtSize(ln, 8.5); ctx.page.drawText(ln, { x: (W - tw) / 2, y: ey, size: 8.5, font: i ? ctx.f : ctx.b, color: ink }); ey -= 11.5; }); });
  const pageCount = ctx.pdf.getPageCount();
  for (let i = 0; i < pageCount; i++) { const p = ctx.pdf.getPage(i); p.drawText(`Page ${i + 1} of ${pageCount}`, { x: W - M - 60, y: M - 12, size: 7, font: ctx.f, color: grey }); }
  ctx.pdf.setTitle(`${inv.title} ${inv.invoiceNo}`); ctx.pdf.setProducer("Sheplates"); ctx.pdf.setCreator("Sheplates");
  return ctx.pdf.save();
}

// ---------------------------------------------------------------------------------------------------------------- settlement statement
export async function renderSettlementPdf(st: SettlementStatement): Promise<Uint8Array> {
  const ctx = await start();
  const title = "SETTLEMENT STATEMENT";
  header(ctx, title);
  const colX = M + 12, midX = W / 2 + 4, top = ctx.y;
  const v = st.vendor;
  const h1 = block(ctx, [["Vendor:", v.name], ["GSTIN:", v.gstin || "Unregistered"], ["Address:", v.address || "-"], ["Category:", st.category]], colX, top, 70, midX - colX - 70 - 12);
  const h2 = block(ctx, [["Statement No:", st.statementNo], ["Date:", formatDate(st.generatedOn)], ["Period:", `${formatDate(st.weekStart)} to ${formatDate(st.weekEnd)}`], ["Paid on:", `${formatDate(st.payoutDate)} (Wednesday)`]], midX, top, 80, W - M - midX - 80 - 8);
  let y = top - Math.max(h1, h2) - 2; hline(ctx, y);
  // commission rule
  ctx.page.drawRectangle({ x: M + 8, y: y - 34, width: W - 2 * M - 16, height: 26, color: tint });
  left(ctx, `Commission rate applied: ${st.commissionPercent}%  ·  ${st.commissionSource === "vendor" ? "set for your store" : st.commissionSource === "plan" ? "nil on your plan" : `${st.category} category rate`}  ·  GST: ${st.gstMode === "vendor" ? "you issue the tax invoices" : st.gstMode === "platform" ? "paid by Sheplates (Sec 9(5))" : "none charged"}`, M + 16, y - 24, 8.5, ctx.b, teal);
  y -= 46;
  // table
  const cols = [{ t: "Order", w: 96, a: "l" }, { t: "Date", w: 62, a: "l" }, { t: "Food", w: 62, a: "r" }, { t: "Delivery", w: 58, a: "r" }, { t: "GST (yours)", w: 66, a: "r" }, { t: "Commission", w: 72, a: "r" }, { t: "Net payout", w: 0, a: "r" }];
  const inner = W - 2 * M; cols[cols.length - 1].w = inner - cols.slice(0, -1).reduce((s, c) => s + c.w, 0);
  const xs: number[] = []; let acc = M; for (const c of cols) { xs.push(acc); acc += c.w; }
  const head = () => { const t = ctx.y; ctx.page.drawRectangle({ x: M, y: t - 20, width: inner, height: 20, color: tint }); cols.forEach((c, i) => { const tw = ctx.b.widthOfTextAtSize(c.t, 8); left(ctx, c.t, c.a === "r" ? xs[i] + c.w - 6 - tw : xs[i] + 6, t - 13, 8, ctx.b); }); hline(ctx, t - 20); ctx.y = t - 20; };
  ctx.y = y; head();
  for (const r of st.rows) {
    if (ctx.y - 18 < M + 24) { newPage(ctx, title); head(); }
    const yy = ctx.y;
    [r.orderNumber, formatDate(r.date), money(r.food), money(r.delivery), money(r.gstForVendor), `-${money(r.commission)}`, money(r.net)].forEach((cell, i) => { const tw = (i === 6 ? ctx.b : ctx.f).widthOfTextAtSize(safe(cell), 8); left(ctx, cell, cols[i].a === "r" ? xs[i] + cols[i].w - 6 - tw : xs[i] + 6, yy - 12, 8, i === 6 ? ctx.b : ctx.f); });
    hline(ctx, yy - 18); ctx.y = yy - 18;
  }
  if (!st.rows.length) { left(ctx, "No orders were paid out in this period.", M + 8, ctx.y - 14, 8.5, ctx.f, grey); ctx.y -= 24; }
  // totals
  if (ctx.y - 330 < M) newPage(ctx, title);
  const t = st.totals; let ty = ctx.y - 16; const lx = W - M - 230;
  const rowsOut: Array<[string, string, boolean]> = [["Orders in this statement", String(t.orders), false], ["Food sales", money(t.food), false], ["Delivery fees (yours)", money(t.delivery), false], ["GST collected for you", money(t.gstForVendor), false], ["Less: Sheplates commission", `-${money(t.commission)}`, false]];
  if (st.commissionGstPercent > 0) rowsOut.push([`Less: GST on commission (${st.commissionGstPercent}%)`, `-${money(t.commissionGst)}`, false]);
  if (t.adjustments) rowsOut.push(["Less: refunds / recoveries", `-${money(t.adjustments)}`, false]);
  for (const [label, value, bold] of rowsOut) { left(ctx, label, lx, ty, 8.5, bold ? ctx.b : ctx.f); right(ctx, value, W - M - 8, ty, 8.5, bold ? ctx.b : ctx.f); ty -= 13; }
  hline(ctx, ty + 6, lx, W - M - 6);
  left(ctx, "Net payable to you", lx, ty - 8, 10, ctx.b); right(ctx, money(t.net), W - M - 8, ty - 8, 10, ctx.b);
  ty -= 22; hline(ctx, ty);
  left(ctx, "Net payable in words", M + 8, ty - 13, 8.5, ctx.b);
  const wl = wrap(st.totalInWords, ctx.b, 8.5, W / 2 - M - 14); wl.forEach((ln, i) => right(ctx, ln, W - M - 8, ty - 13 - i * 10, 8.5, ctx.b));
  ty -= Math.max(22, wl.length * 10 + 10); hline(ctx, ty);
  // notes
  let ny = ty - 14; left(ctx, "How this was worked out", M + 8, ny, 8.5, ctx.b); ny -= 12;
  for (const note of st.notes) { wrap(`- ${note}`, ctx.f, 8, W - 2 * M - 24).forEach((ln) => { left(ctx, ln, M + 12, ny, 8, ctx.f, grey); ny -= 10.5; }); ny -= 2; }
  // seller
  ny -= 6; hline(ctx, ny); ny -= 14;
  [`Issued by: ${st.seller.legalName}`, `Address: ${st.seller.address}`, `GSTIN: ${st.seller.gstin || "-"}${st.seller.pan ? `    PAN: ${st.seller.pan}` : ""}`, `Questions about this statement: ${st.seller.email} | ${st.seller.phone}`].forEach((tline, i) => {
    wrap(tline, i ? ctx.f : ctx.b, 8, W - 2 * M - 24).forEach((ln) => { const tw = (i ? ctx.f : ctx.b).widthOfTextAtSize(safe(ln), 8); ctx.page.drawText(safe(ln), { x: (W - tw) / 2, y: ny, size: 8, font: i ? ctx.f : ctx.b, color: ink }); ny -= 11; });
  });
  const pageCount = ctx.pdf.getPageCount();
  for (let i = 0; i < pageCount; i++) { const p = ctx.pdf.getPage(i); p.drawText(`Page ${i + 1} of ${pageCount}`, { x: W - M - 60, y: M - 12, size: 7, font: ctx.f, color: grey }); }
  ctx.pdf.setTitle(`Settlement statement ${st.statementNo}`); ctx.pdf.setProducer("Sheplates"); ctx.pdf.setCreator("Sheplates");
  return ctx.pdf.save();
}
