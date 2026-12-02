const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const { email, password } = JSON.parse(process.env.CREDS);
const t = await fetch(`${URL_}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((x) => x.json());
async function stream(message, history) {
  const t0 = Date.now();
  const res = await fetch("http://127.0.0.1:3000/api/agent", { method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${t.access_token}` }, body: JSON.stringify({ message, task: "commerce", history }) });
  const text = await res.text();
  const events = text.split("\n\n").filter(Boolean).map((b) => { try { return JSON.parse(b.replace(/^data: /, "")); } catch { return { raw: b.slice(0, 100) }; } });
  const result = events.find((e) => e.type === "result"), err = events.find((e) => e.type === "error");
  const r = result?.result || {};
  console.log(`${res.status} ${Date.now() - t0}ms events=${events.length} intent=${r.intent} err=${err?.error || "-"}\n   Q: ${message}\n   A: ${String(r.reply || "").replace(/\s+/g, " ").slice(0, 220)}`);
  history.push({ role: "user", text: message }); history.push({ role: "agent", text: r.reply || "", productIds: r.selectedProductIds || [] });
}
const h = [];
for (const q of ["help me book a mini tiffin", "mini tiffin", "breakfast", "2 idli"]) await stream(q, h);
const h2 = [];
for (const q of ["book daily for a week", "poori"]) await stream(q, h2);
