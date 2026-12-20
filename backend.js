/* 等一顆星星降落 — 獨立網站版的資料連線（Supabase）
   網頁原本呼叫 claude.use('db' / 'user' / 'assets')，這裡用 Supabase 做出同樣的功能。 */
(() => {
  const CFG = window.SITE_CONFIG || {};
  const ok = CFG.url && CFG.key && !/貼上|PASTE/i.test(CFG.url + CFG.key) && window.supabase;
  const BUCKET = 'uploads';
  const sb = ok ? window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true } }) : null;
  window.assetURL = id => ok ? `${CFG.url.replace(/\/$/, '')}/storage/v1/object/public/${BUCKET}/${String(id).split('/').map(encodeURIComponent).join('/')}` : '';

  /* ---------- 登入：訪客自動匿名登入；網址加 #owner 是管理者登入 ---------- */
  let sessionP = null;
  const session = () => sessionP || (sessionP = (async () => {
    const { data } = await sb.auth.getSession();
    if (data.session) return data.session;
    const r = await sb.auth.signInAnonymously();
    if (r.error) { sessionP = null; throw r.error }
    return r.data.session;
  })());
  let adminP = null;
  const isAdmin = () => adminP || (adminP = (async () => {
    const s = await session();
    if (!s || !s.user || s.user.is_anonymous) return false;
    const { data, error } = await sb.rpc('is_admin');
    return !error && data === true;
  })());

  /* ---------- 資料：docs 表，一列一份文件 ---------- */
  const parent = p => p.split('/').slice(0, -1).join('/');
  const leaf = p => p.split('/').pop();
  const listeners = new Map();          // coll -> Set(fn)
  const on = (coll, fn) => { (listeners.get(coll) || listeners.set(coll, new Set()).get(coll)).add(fn); return () => listeners.get(coll).delete(fn) };
  const refresh = coll => (listeners.get(coll) || []).forEach(fn => fn());
  const mapErr = e => { const x = new Error(e && e.message || '寫入失敗'); x.code = (e && (e.code == '42501' || /row-level security|permission/i.test(e.message))) ? 'permission_denied' : (e && e.code) || 'unknown'; return x };

  let rtStarted = false;
  function startRealtime() {
    if (rtStarted) return; rtStarted = true;
    try {
      sb.channel('docs-live').on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, p => {
        const row = p.new && p.new.coll ? p.new : p.old;
        if (row && row.coll) refresh(row.coll); else listeners.forEach((_, c) => refresh(c));
      }).subscribe();
    } catch (_) {}
    setInterval(() => listeners.forEach((_, c) => refresh(c)), 45000);
  }
  const snapDoc = (path, row) => ({ id: leaf(path), exists: !!row, data: () => row ? Object.freeze({ ...(row.data || {}) }) : undefined, metadata: { fromCache: false } });

  const db = {
    collection(coll) {
      return {
        onSnapshot(cb, err) {
          let alive = true;
          const load = async () => {
            const { data, error } = await sb.from('docs').select('path,data').eq('coll', coll);
            if (!alive) return;
            if (error) { err && err(mapErr(error)); return }
            cb({ docs: data.map(r => snapDoc(r.path, r)), metadata: { fromCache: false } });
          };
          const off = on(coll, load); startRealtime(); session().catch(() => {}).finally(load);
          return () => { alive = false; off() };
        }
      };
    },
    doc(path) {
      const coll = parent(path);
      return {
        onSnapshot(cb, err) {
          let alive = true;
          const load = async () => {
            const { data, error } = await sb.from('docs').select('path,data').eq('path', path).maybeSingle();
            if (!alive) return;
            if (error) { err && err(mapErr(error)); return }
            cb(snapDoc(path, data));
          };
          const off = on(coll, load); startRealtime(); session().catch(() => {}).finally(load);
          return () => { alive = false; off() };
        },
        async get() {
          const { data, error } = await sb.from('docs').select('path,data').eq('path', path).maybeSingle();
          if (error) throw mapErr(error); return snapDoc(path, data);
        },
        async set(obj) {
          await session();
          const { error } = await sb.from('docs').upsert({ path, coll, data: obj, updated_at: new Date().toISOString() });
          if (error) throw mapErr(error); refresh(coll);
        },
        async update(obj) {
          await session();
          const { data: cur, error: e1 } = await sb.from('docs').select('data').eq('path', path).maybeSingle();
          if (e1) throw mapErr(e1);
          const { error } = await sb.from('docs').upsert({ path, coll, data: { ...((cur && cur.data) || {}), ...obj }, updated_at: new Date().toISOString() });
          if (error) throw mapErr(error); refresh(coll);
        },
        async delete() {
          await session();
          const { error } = await sb.from('docs').delete().eq('path', path);
          if (error) throw mapErr(error); refresh(coll);
        }
      };
    }
  };

  /* ---------- 檔案：uploads 儲存桶，每個人放在自己的資料夾 ---------- */
  const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };
  const assets = {
    async upload(file) {
      const s = await session();
      const ext = EXT[file.type] || (file.name && file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : 'bin');
      const id = `${s.user.id}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const { error } = await sb.storage.from(BUCKET).upload(id, file, { contentType: file.type || undefined, cacheControl: '31536000', upsert: false });
      if (error) { const x = mapErr(error); if (/mime|type/i.test(error.message)) { x.code = 'unsupported_type'; x.message = '這種檔案不能上傳，請換成照片。' } if (/size|large/i.test(error.message)) x.message = '檔案太大了，請換小一點的。'; throw x }
      return { id, url: window.assetURL(id), sizeBytes: file.size, contentType: file.type };
    },
    async delete(id) { await session(); const { error } = await sb.storage.from(BUCKET).remove([id]); if (error) throw mapErr(error) },
    async list() { return { assets: [], usage: {} } }
  };

  const user = {
    async id() { const s = await session(); return s && s.user ? s.user.id : null },
    async isOwner() { return isAdmin() },
    async can() { try { return !!(await session()) } catch (_) { return false } }
  };

  window.claude = { use: async name => { if (!ok) return null; try { await session() } catch (_) { return null } return name == 'db' ? db : name == 'user' ? user : name == 'assets' ? assets : null } };

  /* ---------- 管理者登入畫面（網址後面加 #owner） ---------- */
  function ownerPanel() {
    if (!ok) { alert('網站還沒連上資料庫（config.js 還沒填好）。'); return }
    const old = document.getElementById('ownerPanel'); if (old) old.remove();
    const box = document.createElement('div'); box.id = 'ownerPanel';
    box.innerHTML = `<style>#ownerPanel{position:fixed;inset:0;z-index:999;display:grid;place-items:center;background:#2b1a15aa;font-family:inherit}
#ownerPanel form{width:min(88vw,340px);background:#fffaf4;border-radius:18px;padding:22px;display:flex;flex-direction:column;gap:12px;box-shadow:0 12px 40px #0005;color:#5a3a2e}
#ownerPanel h3{margin:0;text-align:center;color:#a8344d;font-weight:400;font-size:20px}
#ownerPanel input{font:inherit;font-size:16px;padding:10px 12px;border:1px solid #e2cfa6;border-radius:12px}
#ownerPanel button{font:inherit;font-size:16px;padding:10px;border-radius:30px;border:1px solid #a8344d;cursor:pointer}
#ownerPanel .go{background:#a8344d;color:#fff}#ownerPanel .no{background:none;color:#a8344d}
#ownerPanel p{margin:0;font-size:13px;text-align:center;min-height:1em;color:#a8344d}</style>
<form><h3>網頁主人登入</h3><div id="opBody"></div><p id="opMsg"></p></form>`;
    document.body.appendChild(box);
    const body = box.querySelector('#opBody'), msg = box.querySelector('#opMsg'), form = box.querySelector('form');
    const close = () => { box.remove(); history.replaceState(null, '', location.pathname + location.search) };
    (async () => {
      const { data } = await sb.auth.getSession(); const u = data.session && data.session.user;
      if (u && !u.is_anonymous) {
        body.innerHTML = `<div style="display:flex;flex-direction:column;gap:10px"><div style="text-align:center;font-size:14px">目前登入：${u.email.replace(/[<>&]/g, '')}</div><button type="button" class="no" id="opOut">登出</button><button type="button" class="go" id="opBack">回到網站</button></div>`;
        body.querySelector('#opOut').onclick = async () => { await sb.auth.signOut(); close(); location.reload() };
        body.querySelector('#opBack').onclick = close; return;
      }
      body.innerHTML = `<div style="display:flex;flex-direction:column;gap:10px"><input type="email" id="opE" placeholder="Email" autocomplete="username" required><input type="password" id="opP" placeholder="密碼" autocomplete="current-password" required><button class="go">登入</button><button type="button" class="no" id="opC">取消</button></div>`;
      body.querySelector('#opC').onclick = close;
      form.onsubmit = async e => {
        e.preventDefault(); msg.textContent = '登入中……';
        const anon = (await sb.auth.getSession()).data.session;
        if (anon && anon.user && anon.user.is_anonymous) await sb.auth.signOut();
        const { error } = await sb.auth.signInWithPassword({ email: body.querySelector('#opE').value.trim(), password: body.querySelector('#opP').value });
        if (error) { msg.textContent = 'Email 或密碼不對，再試一次。'; return }
        close(); location.reload();
      };
    })();
  }
  const checkHash = () => { if (location.hash == '#owner') ownerPanel() };
  addEventListener('hashchange', checkHash);
  if (document.readyState == 'loading') addEventListener('DOMContentLoaded', checkHash); else checkHash();
})();
