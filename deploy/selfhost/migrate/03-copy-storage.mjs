// Copies all objects of every bucket from the old Supabase project to the new one using the Storage REST API.
const need = (k) => process.env[k] || (console.error(`Missing ${k}`), process.exit(1));
const OLD = need("OLD_SUPABASE_URL").replace(/\/$/, ""), OKEY = need("OLD_SERVICE_ROLE_KEY");
const NEW = need("NEW_SUPABASE_URL").replace(/\/$/, ""), NKEY = need("NEW_SERVICE_ROLE_KEY");
const auth = (k) => ({ apikey: k, Authorization: `Bearer ${k}` });
const enc = (p) => p.split("/").map(encodeURIComponent).join("/");

async function call(url, opt = {}, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, opt);
      if (r.ok) return r;
      if (i >= tries || r.status < 500) throw new Error(`${r.status} ${await r.text()}`);
    } catch (e) { if (i >= tries) throw e; }
    await new Promise((s) => setTimeout(s, 700 * i));
  }
}
async function listAll(base, key, bucket, prefix = "") {
  const out = []; let offset = 0;
  for (;;) {
    const r = await call(`${base}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      method: "POST", headers: { ...auth(key), "content-type": "application/json" },
      body: JSON.stringify({ prefix, limit: 100, offset, sortBy: { column: "name", order: "asc" } }),
    });
    const items = await r.json();
    for (const it of items) {
      if (it.id === null) out.push(...(await listAll(base, key, bucket, `${prefix}${it.name}/`)));
      else out.push({ path: `${prefix}${it.name}`, type: it.metadata?.mimetype || "application/octet-stream" });
    }
    if (items.length < 100) return out;
    offset += 100;
  }
}
async function pool(items, n, fn) {
  let i = 0; const errors = [];
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const it = items[i++]; try { await fn(it); } catch (e) { errors.push(`${it.path}: ${e.message}`); } }
  }));
  return errors;
}

const buckets = await (await call(`${OLD}/storage/v1/bucket`, { headers: auth(OKEY) })).json();
let bad = 0, totalFiles = 0;
for (const b of buckets) {
  const have = await fetch(`${NEW}/storage/v1/bucket/${encodeURIComponent(b.id)}`, { headers: auth(NKEY) });
  if (!have.ok) {
    await call(`${NEW}/storage/v1/bucket`, { method: "POST", headers: { ...auth(NKEY), "content-type": "application/json" },
      body: JSON.stringify({ id: b.id, name: b.name, public: b.public, file_size_limit: b.file_size_limit, allowed_mime_types: b.allowed_mime_types }) });
    console.log(`created bucket ${b.id}`);
  }
  const files = await listAll(OLD, OKEY, b.id);
  const errors = await pool(files, 4, async (f) => {
    const src = await call(`${OLD}/storage/v1/object/${encodeURIComponent(b.id)}/${enc(f.path)}`, { headers: auth(OKEY) });
    const body = Buffer.from(await src.arrayBuffer());
    await call(`${NEW}/storage/v1/object/${encodeURIComponent(b.id)}/${enc(f.path)}`, {
      method: "POST", headers: { ...auth(NKEY), "content-type": f.type, "x-upsert": "true" }, body });
  });
  const after = await listAll(NEW, NKEY, b.id);
  totalFiles += files.length;
  const ok = errors.length === 0 && after.length === files.length;
  if (!ok) bad++;
  console.log(`${ok ? "OK " : "BAD"} ${b.id}: old ${files.length}, new ${after.length}${errors.length ? `, ${errors.length} failed` : ""}`);
  errors.slice(0, 10).forEach((e) => console.log("   ", e));
}
console.log(bad ? `\n${bad} bucket(s) need attention. Run this step again; it is safe to repeat.` : `\nAll ${totalFiles} files copied.`);
process.exit(bad ? 1 : 0);
