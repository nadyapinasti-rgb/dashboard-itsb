// Menyalin isi database Notion "Kalender Konten ITSB" ke Supabase (app_data, data_key "notion").
// Dijalankan oleh .github/workflows/notion-sync.yml. Semua kunci rahasia diambil dari GitHub Secrets,
// tidak pernah ditulis ke repo maupun ke website.
const env = k => (process.env[k] || "").trim();
const NOTION_TOKEN = env("NOTION_TOKEN");
const NOTION_DATABASE_ID = env("NOTION_DATABASE_ID");
const NOTION_DATA_SOURCE_ID = env("NOTION_DATA_SOURCE_ID");
const SUPABASE_URL = env("SUPABASE_URL").replace(/\/+$/, "");
const SUPABASE_ANON_KEY = env("SUPABASE_ANON_KEY");
const SYNC_EMAIL = env("NOTION_SYNC_EMAIL");
const SYNC_PASSWORD = env("NOTION_SYNC_PASSWORD");
const WORKSPACE_ID = env("WORKSPACE_ID");

const missing = Object.entries({ NOTION_TOKEN, SUPABASE_URL, SUPABASE_ANON_KEY, NOTION_SYNC_EMAIL: SYNC_EMAIL, NOTION_SYNC_PASSWORD: SYNC_PASSWORD, WORKSPACE_ID })
  .filter(([, v]) => !v).map(([k]) => k);
if (!NOTION_DATABASE_ID && !NOTION_DATA_SOURCE_ID) missing.push("NOTION_DATABASE_ID");
if (missing.length) { console.error("Secret belum diisi: " + missing.join(", ")); process.exit(1); }

async function notionQuery(path, version, body) {
  const res = await fetch("https://api.notion.com/v1/" + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + NOTION_TOKEN, "Notion-Version": version, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

async function fetchAllPages() {
  const routes = [];
  if (NOTION_DATA_SOURCE_ID) routes.push(["data_sources/" + NOTION_DATA_SOURCE_ID + "/query", "2025-09-03"]);
  if (NOTION_DATABASE_ID) routes.push(["databases/" + NOTION_DATABASE_ID + "/query", "2022-06-28"]);
  let lastErr = null;
  for (const [path, version] of routes) {
    const out = [];
    let cursor, failed = false;
    for (let i = 0; i < 20; i++) {
      const r = await notionQuery(path, version, { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      if (!r.ok) { lastErr = `Notion menjawab HTTP ${r.status}: ${r.json.message || ""}`; failed = true; break; }
      out.push(...(r.json.results || []));
      if (!r.json.has_more) break;
      cursor = r.json.next_cursor;
    }
    if (!failed) return out;
    console.warn(lastErr + " (rute " + path + ")");
  }
  throw new Error(lastErr || "Tidak bisa membaca database Notion");
}

const text = p => (p && (p.title || p.rich_text) || []).map(t => t.plain_text || "").join("").trim();
function toItem(page) {
  const P = page.properties || {};
  const d = P["Tanggal"] && P["Tanggal"].date;
  return {
    id: page.id,
    url: page.url,
    title: text(P["Judul"]) || "Tanpa judul",
    type: (P["Jenis"] && P["Jenis"].select && P["Jenis"].select.name) || "",
    status: (P["Status"] && P["Status"].status && P["Status"].status.name) || "",
    date: d && d.start ? d.start.slice(0, 10) : "",
    end: d && d.end ? d.end.slice(0, 10) : "",
    platforms: ((P["Platform"] && P["Platform"].multi_select) || []).map(o => o.name),
    note: text(P["Catatan"]).slice(0, 300)
  };
}

async function supabaseLogin() {
  const res = await fetch(SUPABASE_URL + "/auth/v1/token?grant_type=password", {
    method: "POST",
    headers: { apikey: SUPABASE_ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email: SYNC_EMAIL, password: SYNC_PASSWORD })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(`Login akun sinkron ke Supabase gagal (HTTP ${res.status}). Cek NOTION_SYNC_EMAIL dan NOTION_SYNC_PASSWORD.`);
  return json.access_token;
}

async function saveToSupabase(token, payload) {
  const res = await fetch(SUPABASE_URL + "/rest/v1/app_data?on_conflict=workspace_id,data_key", {
    method: "POST",
    headers: {
      apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + token, "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify({ workspace_id: WORKSPACE_ID, data_key: "notion", payload, updated_at: new Date().toISOString() })
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Gagal menyimpan ke Supabase (HTTP ${res.status}). Pastikan schema.sql terbaru sudah dijalankan dan akun sinkron terdaftar dengan role 'sync'. ${t.slice(0, 200)}`);
  }
}

try {
  const pages = await fetchAllPages();
  const items = pages.filter(p => !p.archived && !p.in_trash).map(toItem)
    .sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));
  const token = await supabaseLogin();
  await saveToSupabase(token, { synced_at: new Date().toISOString(), items });
  console.log(`Berhasil: ${items.length} baris dari Notion disalin ke dashboard.`);
} catch (e) {
  console.error(e.message || e);
  process.exit(1);
}
