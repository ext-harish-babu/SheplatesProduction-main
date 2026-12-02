// Signs the agreement end to end as the throwaway "pending" vendor (runs in the staging container) and checks the stored files.
import crypto from "node:crypto";
import zlib from "node:zlib";
const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const { email, password, userId, vendorId } = JSON.parse(process.env.CREDS);
const sh = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };
const results = []; const check = (n, ok, x = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${x ? "  -> " + x : ""}`); };
const t = await fetch(`${URL_}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((x) => x.json());
const call = (method, path, body) => fetch(`http://127.0.0.1:3000${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.access_token}` }, body: body ? JSON.stringify(body) : undefined });
function png() { // a 120x40 PNG with a drawn-looking scribble
  const w = 120, h = 40, raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; for (let x = 0; x < w; x++) { const on = Math.abs(y - (20 + 12 * Math.sin(x / 7))) < 2; const o = y * (w * 4 + 1) + 1 + x * 4; raw[o] = 10; raw[o + 1] = 20; raw[o + 2] = 110; raw[o + 3] = on ? 255 : 0; } }
  const crcT = (() => { const tb = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; tb[n] = c >>> 0; } return tb; })();
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td)); return Buffer.concat([len, td, cr]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const sig = "data:image/png;base64," + png().toString("base64");
const pepper = process.env.SIGNING_PEPPER || SERVICE || "dev";
const plant = async (code) => fetch(`${URL_}/rest/v1/signing_codes`, { method: "POST", headers: sh, body: JSON.stringify({ user_id: userId, vendor_id: vendorId, code_hash: crypto.createHash("sha256").update(`${pepper}:${userId}:${code}`).digest("hex"), expires_at: new Date(Date.now() + 600000).toISOString() }) });

const status0 = await (await call("GET", `/api/vendor/sign?vendorId=${vendorId}`)).json();
check("before signing: version 1.1, not signed, nothing missing", status0.documents?.[0]?.version === "1.1" && status0.documents?.[0]?.signed === false && (status0.missing || []).length === 0, JSON.stringify({ v: status0.documents?.[0]?.version, missing: status0.missing }));

await plant("424242");
const wrong = await call("POST", "/api/vendor/sign", { action: "sign", vendorId, signerName: "Pending Owner", signerRole: "Proprietor", code: "111111", signaturePng: sig, consent: true, documents: ["partnership_agreement"] });
check("a wrong code does not sign", wrong.status === 400, `status ${wrong.status}`);
const ok = await call("POST", "/api/vendor/sign", { action: "sign", vendorId, signerName: "Pending Owner", signerRole: "Proprietor", code: "424242", signaturePng: sig, consent: true, documents: ["partnership_agreement"] });
const okj = await ok.json().catch(() => ({}));
check("the right code signs it", ok.status === 200 && Boolean(okj.reference), `status ${ok.status} ${JSON.stringify(okj).slice(0, 120)}`);
const row = (await (await fetch(`${URL_}/rest/v1/vendor_signatures?vendor_id=eq.${vendorId}&select=reference,document_version,document_sha256,signed_pdf_path`, { headers: sh })).json())[0];
check("it is recorded as version 1.1", row?.document_version === "1.1", JSON.stringify(row).slice(0, 160));
const stored = async (path) => { const r = await fetch(`${URL_}/storage/v1/object/signed-agreements/${path}`, { headers: sh }); return Buffer.from(await r.arrayBuffer()); };
const signedPdf = await stored(row.signed_pdf_path);
const filledPath = row.signed_pdf_path.replace(/\.pdf$/, "-filled.pdf");
const filled = await stored(filledPath);
check("the fingerprint is of the filled copy (not the blank file) that was stored beside the signed one", crypto.createHash("sha256").update(filled).digest("hex") === row.document_sha256, `${filled.length} bytes`);
const blank = await fetch("http://127.0.0.1:3000/docs/sheplates-vendor-partnership-agreement-v1.1.pdf").then((r) => r.arrayBuffer());
check("and it differs from the blank template", crypto.createHash("sha256").update(Buffer.from(blank)).digest("hex") !== row.document_sha256);
check("the signed PDF is the filled copy plus the signature page and is larger", signedPdf.subarray(0, 4).toString() === "%PDF" && signedPdf.length > filled.length, `${signedPdf.length} vs ${filled.length}`);
const again = await call("POST", "/api/vendor/sign", { action: "sign", vendorId, signerName: "Pending Owner", signerRole: "Proprietor", code: "424242", signaturePng: sig, consent: true, documents: ["partnership_agreement"] });
check("a used code cannot sign again", again.status === 400, `status ${again.status}`);
const status1 = await (await call("GET", `/api/vendor/sign?vendorId=${vendorId}`)).json();
check("the agreement now shows as signed", status1.documents?.[0]?.signed === true && status1.allDone === true);
console.log(results.every(Boolean) ? "ALL PASSED" : "SOME FAILED");
