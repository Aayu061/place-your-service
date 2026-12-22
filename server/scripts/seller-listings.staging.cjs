// Two-seller test of the seller listings on STAGING (S14 R2.2, Task 7 steps 3 and 4), through a LOCAL PYS that runs against
// staging with SELLER_PORTAL_ENABLED=true (local only). Real GoTrue sessions, real storage uploads.
//   P  photos: signed links, the seller's own folder, no direct writes, no use of another seller's photo
//   W  workflow: draft, submit, approve, change, stock, take-down, put-back, reject, withdraw
//   X  isolation: seller B against every id of seller A; seller tokens straight against Supabase REST
//   C  ESS closes a draft and takes over a take-down; its details are used again (R2.2b)
//   D  the photo file is really checked; storage not answering gives 503 and writes nothing (R2.2b)
//   G  long lists come in pages (R2.2b)
//   S  a suspended seller reads only
// D needs a second LOCAL PYS on the same staging database whose storage file check always fails:
//   PYS_STORAGE_DOWN_URL=http://127.0.0.1:<port>. Without it the script refuses to start.
// The set-up, the environment and the guard are those of seller-sessions.staging.cjs (same variables).
// THIS SCRIPT WRITES TO STAGING. Every row is marked: emails r22tl-...@example.com, sellers R22TL-....
// CLEAN-UP (at the start and at the end; no guard or trigger is bypassed): test users banned with a new unknown password; seller
// users, role grants, sessions, products, open drafts and uploaded test photos deleted; sellers SUSPENDED.
// KEPT (guards forbid deleting; counts printed): the sellers, finished revisions, profiles, banned users, activity rows.
// Output never contains a password, token, link or email.
//   node server/scripts/seller-listings.staging.cjs --confirm-staging-writes --email-domain example.com [--cleanup-only]
const crypto = require('crypto');
const { guard, makePys, makeAuth, tokenHashOf, connect } = require('./seller-sessions.staging.cjs');

const BUCKET = 'ess-product-photos';
const PEOPLE = "(SELECT id FROM public.profiles WHERE email LIKE 'r22tl-%@example.com')";
const USERS = "(SELECT id FROM auth.users WHERE email LIKE 'r22tl-%@example.com')";
const SELLERS = "(SELECT id FROM public.sellers WHERE seller_code LIKE 'R22TL-%')";
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const password = () => `R22tl-${crypto.randomBytes(18).toString('base64url')}`;

let failed = 0; let total = 0;
function check(name, ok, detail) {
  total += 1; if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
}
function must(what, r, status) {
  if (r.status !== status) throw new Error(`step failed: ${what} (status=${r.status} ${r.code || ''})`);
  return r.data;
}
const is = (r, status, code) => r.status === status && (!code || r.code === code);
const say = (r) => `${r.status} ${r.code || ''}`.trim();

async function cleanup(C, cfg, auth) {
  let banFailures = 0;
  for (const { id } of (await C.query(`SELECT id FROM auth.users WHERE id IN ${USERS} AND (banned_until IS NULL OR banned_until <= now())`)).rows) {
    if ((await auth.admin().updateUserById(id, { ban_duration: '876000h', password: password() })).error) banFailures += 1;
  }
  const photos = (await C.query(`SELECT name FROM storage.objects WHERE bucket_id = '${BUCKET}' AND name LIKE 'sellers/R22TL-%'`)).rows.map((r) => r.name);
  if (photos.length) await fetch(`${cfg.supaUrl}/storage/v1/object/${BUCKET}`, { method: 'DELETE', headers: { apikey: cfg.serviceKey, authorization: `Bearer ${cfg.serviceKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: photos }) });
  await C.query('BEGIN');
  try {
    await C.query(`DELETE FROM public.seller_users WHERE profile_id IN ${PEOPLE} OR seller_id IN ${SELLERS}`);
    await C.query(`DELETE FROM public.app_role_grants WHERE profile_id IN ${PEOPLE}`);
    await C.query(`DELETE FROM auth.sessions WHERE user_id IN ${USERS}`);
    await C.query(`DELETE FROM public.ess_product_revisions WHERE seller_id IN ${SELLERS} AND status IN ('DRAFT', 'SUBMITTED')`);
    await C.query(`DELETE FROM public.ess_products WHERE seller_id IN ${SELLERS}`);
    await C.query(`UPDATE public.sellers SET status = 'SUSPENDED' WHERE id IN ${SELLERS} AND status <> 'SUSPENDED'`);
    await C.query('COMMIT');
  } catch (e) { await C.query('ROLLBACK').catch(() => {}); throw e; }
  const left = (await C.query(`SELECT (SELECT count(*)::int FROM public.seller_users) "sellerUsers",
    (SELECT count(*)::int FROM public.app_role_grants WHERE profile_id IN ${PEOPLE}) grants, (SELECT count(*)::int FROM auth.sessions WHERE user_id IN ${USERS}) sessions,
    (SELECT count(*)::int FROM public.ess_products WHERE seller_id IN ${SELLERS}) products,
    (SELECT count(*)::int FROM public.ess_product_revisions WHERE seller_id IN ${SELLERS} AND status IN ('DRAFT', 'SUBMITTED')) "openDrafts",
    (SELECT count(*)::int FROM storage.objects WHERE bucket_id = '${BUCKET}' AND name LIKE 'sellers/R22TL-%') photos,
    (SELECT count(*)::int FROM public.sellers WHERE id IN ${SELLERS} AND status <> 'SUSPENDED') "activeSellers",
    (SELECT count(*)::int FROM auth.users WHERE id IN ${USERS} AND (banned_until IS NULL OR banned_until <= now())) "unbannedUsers"`)).rows[0];
  const kept = (await C.query(`SELECT (SELECT string_agg(seller_code, ', ' ORDER BY seller_code) FROM public.sellers WHERE id IN ${SELLERS}) sellers,
    (SELECT count(*)::int FROM public.ess_product_revisions WHERE seller_id IN ${SELLERS}) "finishedRevisions", (SELECT count(*)::int FROM auth.users WHERE id IN ${USERS}) "bannedUsers",
    (SELECT count(*)::int FROM public.activity_logs WHERE actor_profile_id IN ${PEOPLE} OR seller_id IN ${SELLERS}) "activityRows"`)).rows[0];
  return { left: { ...left, banFailures }, kept };
}

async function main() {
  const g = guard(process.env, process.argv.slice(2));
  if (!g.ok) { console.error(g.text); process.exit(1); }
  const cfg = g.cfg;
  const downUrl = String(process.env.PYS_STORAGE_DOWN_URL || '').trim();
  if (!/^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/.test(downUrl)) { console.error('Refusing to run: PYS_STORAGE_DOWN_URL must be a LOCAL PYS.'); process.exit(1); }
  const pysDown = makePys({ ...cfg, pysUrl: downUrl });
  const pys = makePys(cfg);
  const auth = makeAuth(cfg);
  const run = crypto.randomBytes(3).toString('hex');
  const C = await connect(cfg.dbUrl);
  const S = '/api/v1/ess/seller';
  const A = '/api/v1/ess/admin';
  const ends = async (when) => {
    const { left, kept } = await cleanup(C, cfg, auth);
    check(`clean-up ${when}: every count is 0`, Object.values(left).every((n) => n === 0), JSON.stringify(left));
    if (when !== 'before') console.log(`kept on purpose: ${JSON.stringify(kept)}`);
  };
  const one = async (sql, params) => (await C.query(sql, params)).rows[0];
  const objectAt = async (name) => (await one(`SELECT count(*)::int n FROM storage.objects WHERE bucket_id = '${BUCKET}' AND name = $1`, [name])).n === 1;
  const supa = async (method, path, token, body, type = 'application/json') => {
    const res = await fetch(`${cfg.supaUrl}${path}`, { method, headers: { apikey: cfg.anonKey, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': type } : {}) }, body });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, code: json && !Array.isArray(json) ? String(json.code || json.error || '').slice(0, 40) : '' };
  };
  try {
    await ends(process.argv.includes('--cleanup-only') ? 'only' : 'before');
    if (process.argv.includes('--cleanup-only')) return;

    // --- An ESS Admin, sellers A and B, and one user each (invited through PYS)
    const adminEmail = `r22tl-${run}-admin@example.com`; const adminPw = password();
    const made = await auth.admin().createUser({ email: adminEmail, password: adminPw, email_confirm: true });
    if (made.error) throw new Error(`step failed: create the test admin (${made.error.code || made.error.status})`);
    const adminId = made.data.user.id;
    await C.query('INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET full_name = $2', [adminId, 'R22 Secret Staff Name', adminEmail]);
    await C.query("INSERT INTO public.app_role_grants (profile_id, role, granted_by) VALUES ($1, 'ESS_ADMIN', $1)", [adminId]);
    const admin = (await auth.signIn(adminEmail, adminPw)).s.access;
    const ad = (m, p, body) => pys(m, A + p, { token: admin, body });
    const sellers = {};
    for (const k of ['a', 'b']) {
      const code = `R22TL-${run}-${k}`.toUpperCase();
      const id = (await one("INSERT INTO public.sellers (seller_code, legal_name, status) VALUES ($1, $2, 'ACTIVE') RETURNING id", [code, `R22 test seller ${k.toUpperCase()}`])).id;
      const email = `r22tl-${run}-${k}@example.com`; const pw = password();
      const inv = must(`invite user ${k}`, await ad('POST', `/sellers/${id}/users`, { email, fullName: `R22 user ${k.toUpperCase()}`, role: 'OWNER' }), 201);
      const v = await auth.verify(tokenHashOf(inv.setPasswordLink));
      if (!v.s) throw new Error(`step failed: open the invite link ${k} (${v.err})`);
      if (k === 'a') check('W01 before the first password no listing route works', is(await pys('GET', `${S}/products`, { token: v.s.access }), 403, 'PASSWORD_CHANGE_REQUIRED'));
      must(`first password ${k}`, await pys('POST', `${S}/password`, { token: v.s.access, body: { password: pw } }), 200);
      const token = (await auth.signIn(email, pw)).s.access;
      sellers[k] = { id, code, token, call: (m, p, body) => pys(m, S + p, { token, body }) };
    }
    const { a, b } = sellers;
    const essId = (await one('SELECT id FROM public.sellers WHERE is_first_party')).id;
    const refusedEss = await ad('POST', `/sellers/${essId}/users`, { email: `r22tl-${run}-x@example.com`, fullName: 'R22 user X', role: 'OWNER' });
    check("W02 ESS's own seller cannot get a user (409)", is(refusedEss, 409), say(refusedEss));

    // --- P: photos
    const link = async (s, extra = {}) => must('upload link', await s.call('POST', '/product-photos/upload-link', { contentType: 'image/png', sizeBytes: PNG.length, ...extra }), 201);
    const put = (path, token, body = PNG, type = 'image/png') => supa('PUT', `/storage/v1/object/upload/sign/${BUCKET}/${path}?token=${token}`, null, body, type);
    const la = await link(a, { path: `sellers/${b.code}/x.png`, sellerCode: b.code, folder: `sellers/${b.code}` });
    check("P01 A's link is in A's own folder, whatever the request asks for", la.path.startsWith(`sellers/${a.code}/`));
    const target = `sellers/${b.code}/2026-12-22/${crypto.randomUUID()}.png`;
    let r = await put(target, la.token);
    check("P02 A's token with a path in B's folder is refused, nothing is stored", r.status >= 400 && !(await objectAt(target)), say(r));
    const sneaky = la.path.replace(`sellers/${a.code}/`, `sellers/${a.code}/..%2F${b.code}/`);
    r = await put(sneaky, la.token);
    const bCount = async () => (await one(`SELECT count(*)::int n FROM storage.objects WHERE bucket_id = '${BUCKET}' AND name LIKE $1`, [`%${b.code}%`])).n;
    check("P03 A's link with '../' into B's folder is refused, nothing is stored for B", r.status >= 400 && (await bCount()) === 0, say(r));
    r = await put(la.path, `${la.token.slice(0, -3)}abc`);
    check('P04 a changed token is refused', r.status >= 400 && !(await objectAt(la.path)), say(r));
    r = await put(la.path, la.token);
    check("P05 A's own link uploads the photo", r.status === 200 && (await objectAt(la.path)), say(r));
    r = await put(la.path, la.token);
    check('P06 the same link cannot replace the photo', r.status >= 400, say(r));
    const lt = await link(a);
    r = await put(lt.path, lt.token, Buffer.from('<html></html>'), 'text/html');
    check('P07 a file that is not a photo is refused by the bucket', r.status >= 400 && !(await objectAt(lt.path)), say(r));
    const MAX = 5 * 1024 * 1024;
    const l1 = await a.call('POST', '/product-photos/upload-link', { contentType: 'image/png', sizeBytes: MAX + 1 });
    const l2 = await a.call('POST', '/product-photos/upload-link', { contentType: 'text/html', sizeBytes: 10 });
    check('P07a no upload link for a file over 5 MB or of another type (422)', is(l1, 422) && is(l2, 422), `${say(l1)}; ${say(l2)}`);
    r = await put(lt.path, lt.token, Buffer.concat([PNG, Buffer.alloc(MAX)]));
    check('P07b a file over 5 MB sent with a good link is refused by the bucket', r.status >= 400 && !(await objectAt(lt.path)), say(r));
    const lb = await link(b); r = await put(lb.path, lb.token);
    check("P08 B's own link uploads to B's folder", r.status === 200 && lb.path.startsWith(`sellers/${b.code}/`), say(r));
    for (const [who, token] of [['the public key', null], ["A's sign-in token", a.token]]) {
      const own = `sellers/${a.code}/2026-12-22/${crypto.randomUUID()}.png`;
      const r1 = await supa('POST', `/storage/v1/object/${BUCKET}/${own}`, token, PNG, 'image/png');
      const r2 = await supa('POST', `/storage/v1/object/${BUCKET}/${target}`, token, PNG, 'image/png');
      check(`P09 ${who}: a direct upload without a link is refused (own and B's folder), nothing is stored`, r1.status >= 400 && r2.status >= 400 && !(await objectAt(own)) && !(await objectAt(target)), `${say(r1)}; ${say(r2)}`);
      const r3 = await supa('PUT', `/storage/v1/object/${BUCKET}/${lb.path}`, token, PNG, 'image/png');
      const r4 = await supa('DELETE', `/storage/v1/object/${BUCKET}/${lb.path}`, token);
      check(`P10 ${who}: B's photo cannot be replaced or deleted`, r3.status >= 400 && r4.status >= 400 && (await objectAt(lb.path)), `${say(r3)}; ${say(r4)}`);
      const r5 = await supa('POST', `/storage/v1/object/list/${BUCKET}`, token, JSON.stringify({ prefix: `sellers/${b.code}`, limit: 10 }));
      check(`P11 ${who}: B's folder cannot be listed`, r5.status >= 400 || (Array.isArray(r5.json) && r5.json.length === 0), `${r5.status}, ${Array.isArray(r5.json) ? r5.json.length : 0} rows`);
    }

    // --- W: workflow
    const full = { name: `R22 test AC ${run}`, category: 'new_ac', brand: 'TestBrand', modelNumber: 'T-1', starRating: '5 Star', price: 40000, mrp: 45000, warranty: '1 year', countryOfOrigin: 'India', manufacturerName: 'Test Maker', manufacturerAddress: '1 Test Road, Ahmedabad', consumerCare: 'care@example.com', imageUrl: la.publicUrl };
    r = await a.call('POST', '/listings', { payload: full, sellerId: b.id });
    check('W03 a seller id in the request is refused (422)', is(r, 422), say(r));
    r = await a.call('POST', '/listings', { payload: { ...full, displayOrder: 1 } });
    check('W04 a display order in the request is refused (422)', is(r, 422), say(r));
    r = await a.call('POST', '/listings', { payload: { ...full, imageUrl: lb.publicUrl } });
    check("W05 A cannot save a draft with B's photo (422)", is(r, 422), say(r));
    const never = await link(a); // a link that is never used: the address is right, the file is not there
    r = await a.call('POST', '/listings', { payload: { ...full, imageUrl: never.publicUrl } });
    check('W05a A cannot save a photo that was never uploaded (422)', is(r, 422), say(r));
    const bad = must('draft', await a.call('POST', '/listings', { payload: full }), 201);
    const setPhoto = (rev, url) => C.query('UPDATE public.ess_product_revisions SET payload = jsonb_set(payload, \'{imageUrl}\', to_jsonb($2::text)) WHERE id = $1', [rev, url]);
    for (const [what, url] of [["B's photo", lb.publicUrl], ['a missing photo', never.publicUrl]]) {
      await setPhoto(bad.id, url);
      r = await a.call('POST', `/listings/${bad.id}/submit`);
      check(`W05b submit checks the photo again: ${what} is refused (422)`, is(r, 422), say(r));
    }
    await setPhoto(bad.id, la.publicUrl);
    bad.updatedAt = must('reload the draft', await a.call('GET', `/listings/${bad.id}`), 200).updatedAt;
    r = await a.call('PATCH', `/listings/${bad.id}`, { payload: full, expectedUpdatedAt: bad.updatedAt });
    check('W06 the seller corrects the draft', is(r, 200), say(r));
    const draft = r.data;
    r = await a.call('PATCH', `/listings/${bad.id}`, { payload: full, expectedUpdatedAt: bad.updatedAt });
    check('W07 saving over a newer version is refused (409)', is(r, 409), say(r));
    r = await a.call('POST', `/listings/${draft.id}/submit`);
    check('W08 submit: waiting for review, not on the website', is(r, 200) && r.data.status === 'SUBMITTED' && r.data.live === null, say(r));
    let sub = r.data;
    const pid = sub.productId;
    for (const what of ['approve', 'reject']) {
      const x = await a.call('POST', `/listings/${sub.id}/${what}`, { expectedUpdatedAt: sub.updatedAt, reason: 'x' });
      const y = await pys('POST', `${A}/listings/${sub.id}/${what}`, { token: a.token, body: { expectedUpdatedAt: sub.updatedAt, ...(what === 'reject' ? { reason: 'x' } : {}) } });
      check(`W09 A cannot ${what} its own listing (seller route 404, admin route 403)`, x.status === 404 && y.status === 403, `${say(x)}; ${say(y)}`);
    }
    await setPhoto(sub.id, lb.publicUrl);
    let seen = must('admin reads the listing', await ad('GET', `/listings/${sub.id}`), 200);
    r = await ad('POST', `/listings/${sub.id}/approve`, { expectedUpdatedAt: seen.updatedAt });
    check("W10 the photo is checked again at approval: B's photo in A's listing is refused (409)", is(r, 409, 'PHOTO_NOT_SELLERS'), say(r));
    await setPhoto(sub.id, never.publicUrl);
    seen = must('admin reads the listing', await ad('GET', `/listings/${sub.id}`), 200);
    r = await ad('POST', `/listings/${sub.id}/approve`, { expectedUpdatedAt: seen.updatedAt });
    check('W10a a photo that is not there is refused at approval (409)', is(r, 409, 'PHOTO_MISSING'), say(r));
    await setPhoto(sub.id, la.publicUrl);
    seen = must('admin reads the listing', await ad('GET', `/listings/${sub.id}`), 200);
    r = await ad('POST', `/listings/${sub.id}/approve`, { expectedUpdatedAt: seen.updatedAt });
    const live = async () => one('SELECT price::float price, stock, is_published pub, taken_down_by_kind kind, seller_id sid, manufacturer_name m FROM public.ess_products WHERE id = $1', [pid]);
    let L = await live();
    check('W11 ESS approves: live, for seller A, legal details included', is(r, 200) && L && L.sid === a.id && L.pub && L.price === 40000 && L.m === 'Test Maker', say(r));
    r = await a.call('GET', `/listings/${sub.id}`);
    check('W12 the seller sees "ESS team", never the staff name', is(r, 200) && r.data.reviewedByName === 'ESS team' && !JSON.stringify(r.data).includes('Secret Staff'), r.data && r.data.reviewedByName);

    r = await a.call('POST', `/products/${pid}/revisions`, { payload: { price: 39000 } });
    const ch = must('change draft', r, 201);
    r = await a.call('PUT', `/products/${pid}/stock`, { stock: 7 });
    L = await live();
    check('W13 stock changes at once, without approval', is(r, 200) && L.stock === 7, say(r));
    sub = must('submit the change', await a.call('POST', `/listings/${ch.id}/submit`), 200);
    L = await live();
    check('W14 a change keeps the live version until approval', L.price === 40000 && L.pub);
    r = await ad('POST', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt });
    L = await live();
    check('W15 approved after the stock change: the new price is live, the stock is kept', is(r, 200) && L.price === 39000 && L.stock === 7, say(r));

    r = await a.call('POST', `/products/${pid}/take-down`); L = await live();
    check('W16 A takes its product down at once (owner SELLER)', is(r, 200) && !L.pub && L.kind === 'SELLER', say(r));
    r = await a.call('POST', `/products/${pid}/put-back`); L = await live();
    check('W17 A puts it back (no owner)', is(r, 200) && L.pub && L.kind === null, say(r));
    r = await ad('POST', `/products/${pid}/take-down`); L = await live();
    check('W18 ESS takes it down (owner STAFF)', is(r, 200) && !L.pub && L.kind === 'STAFF', say(r));
    r = await a.call('POST', `/products/${pid}/put-back`);
    check('W19 A cannot put back what ESS took down (409)', is(r, 409, 'TAKEN_DOWN_BY_ESS') && !(await live()).pub, say(r));
    await a.call('POST', `/products/${pid}/take-down`); r = await a.call('POST', `/products/${pid}/put-back`);
    check('W20 not even after taking it down again itself', is(r, 409, 'TAKEN_DOWN_BY_ESS') && (await live()).kind === 'STAFF', say(r));
    await C.query('UPDATE public.ess_products SET taken_down_by_kind = NULL WHERE id = $1', [pid]);
    r = await a.call('POST', `/products/${pid}/put-back`);
    check('W21 hidden by the OLD API (no owner recorded) counts as ESS (finding I-1)', is(r, 409, 'TAKEN_DOWN_BY_ESS'), say(r));
    r = await ad('POST', `/products/${pid}/put-back`);
    check('W22 ESS puts it back', is(r, 200) && (await live()).pub, say(r));

    const rj = must('second change', await a.call('POST', `/products/${pid}/revisions`, { payload: { price: 38000 } }), 201);
    const rjs = must('submit it', await a.call('POST', `/listings/${rj.id}/submit`), 200);
    r = await ad('POST', `/listings/${rj.id}/reject`, { reason: 'Wrong price', expectedUpdatedAt: rjs.updatedAt });
    const list = must('A\'s products', await a.call('GET', '/products'), 200).products;
    const mine = list.find((p) => p.productId === pid);
    check('W23 ESS rejects: the reason reaches the seller, the live price stays', is(r, 200) && mine && mine.lastRejection && mine.lastRejection.reason === 'Wrong price' && (await live()).price === 39000, say(r));
    const wd = must('third change', await a.call('POST', `/products/${pid}/revisions`, { payload: { price: 37000 } }), 201);
    r = await a.call('POST', `/listings/${wd.id}/withdraw`);
    check('W24 A withdraws its own draft', is(r, 200) && r.data.status === 'WITHDRAWN', say(r));

    // --- C: ESS closes a draft and takes over a take-down (R2.2b)
    let cd = must('a draft to close', await a.call('POST', `/products/${pid}/revisions`, { payload: { price: 35000 } }), 201);
    r = await a.call('POST', `/listings/${cd.id}/close`, { reason: 'x', expectedUpdatedAt: cd.updatedAt });
    const c1 = await pys('POST', `${A}/listings/${cd.id}/close`, { token: a.token, body: { reason: 'x', expectedUpdatedAt: cd.updatedAt } });
    check('C01 a seller cannot close (seller route 404, admin route 403)', r.status === 404 && c1.status === 403, `${say(r)}; ${say(c1)}`);
    const oldStamp = cd.updatedAt;
    cd = must('the seller saves again', await a.call('PATCH', `/listings/${cd.id}`, { payload: { price: 35500 }, expectedUpdatedAt: oldStamp }), 200);
    r = await ad('POST', `/listings/${cd.id}/close`, { reason: 'Left open', expectedUpdatedAt: oldStamp });
    check('C02 the draft changed meanwhile: refused (409)', is(r, 409), say(r));
    r = await ad('POST', `/listings/${cd.id}/close`, { reason: '  ', expectedUpdatedAt: cd.updatedAt });
    check('C03 no reason: refused (422)', is(r, 422), say(r));
    r = await ad('POST', `/listings/${cd.id}/close`, { reason: 'Left open', expectedUpdatedAt: cd.updatedAt });
    const told = await a.call('GET', `/products/${pid}`);
    check('C04 closed: kept as withdrawn, the seller sees the reason and the product is free', is(r, 200) && r.data.status === 'WITHDRAWN' && r.data.closedByEss && told.data.product.openRevision === null && told.data.product.lastClosed.reason === 'Left open', say(r));
    const again = must('reuse the details', await a.call('POST', `/products/${pid}/revisions`, { payload: { price: 35500 } }), 201);
    const old = must('the closed draft', await a.call('GET', `/listings/${cd.id}`), 200);
    check('C06 the details go into a NEW draft; the closed one and its reason stay', again.id !== cd.id && again.status === 'DRAFT' && old.status === 'WITHDRAWN' && old.closedByEss && old.reviewReason === 'Left open');
    r = await a.call('POST', `/listings/${again.id}/withdraw`);
    check("C07 the seller's own withdrawal is not shown as closed by ESS", is(r, 200) && r.data.status === 'WITHDRAWN' && !r.data.closedByEss, say(r));
    await a.call('POST', `/products/${pid}/take-down`);
    r = await ad('POST', `/products/${pid}/take-down`); L = await live();
    const back = await a.call('POST', `/products/${pid}/put-back`);
    check('C05 ESS takes over the take-down: hidden, owner STAFF, the seller cannot put it back', is(r, 200) && !L.pub && L.kind === 'STAFF' && is(back, 409, 'TAKEN_DOWN_BY_ESS'), `${say(r)}; ${say(back)}`);
    must('ESS puts it back', await ad('POST', `/products/${pid}/put-back`), 200);

    // --- D: the stored file, for real; and storage not answering (R2.2b)
    const upload = async () => { const l = await link(a); const u = await put(l.path, l.token); if (u.status !== 200) throw new Error(`step failed: upload (${say(u)})`); return l; };
    const drafts = async () => (await one("SELECT count(*)::int n FROM public.ess_product_revisions WHERE product_id = $1", [pid])).n;
    const statusOf = async (id) => (await one('SELECT status FROM public.ess_product_revisions WHERE id = $1', [id])).status;
    const imageNow = async () => (await one('SELECT image_url u FROM public.ess_products WHERE id = $1', [pid])).u;
    const p1 = await upload(); const p2 = await upload(); const p3 = await upload();
    const info = await fetch(`${cfg.supaUrl}/storage/v1/object/info/${BUCKET}/${never.path}`, { headers: { apikey: cfg.serviceKey, authorization: `Bearer ${cfg.serviceKey}` } });
    const infoBody = await info.json().catch(() => ({}));
    console.log(`OBSERVED  storage answers a missing file with HTTP ${info.status}, statusCode ${infoBody.statusCode}, error ${infoBody.error}`);
    const n0 = await drafts();
    r = await pysDown('POST', `${S}/products/${pid}/revisions`, { token: a.token, body: { payload: { imageUrl: p1.publicUrl } } });
    check('D01 storage not answering: a draft with a new photo is not saved (503), no row', is(r, 503, 'PHOTO_CHECK_UNAVAILABLE') && (await drafts()) === n0, say(r));
    const dd = must('the same draft, storage answering', await a.call('POST', `/products/${pid}/revisions`, { payload: { imageUrl: p1.publicUrl } }), 201);
    r = await pysDown('PATCH', `${S}/listings/${dd.id}`, { token: a.token, body: { payload: { imageUrl: p2.publicUrl }, expectedUpdatedAt: dd.updatedAt } });
    const kept = must('read it again', await a.call('GET', `/listings/${dd.id}`), 200);
    check('D02 storage not answering: changing the photo is not saved (503)', is(r, 503, 'PHOTO_CHECK_UNAVAILABLE') && kept.payload.imageUrl === p1.publicUrl && kept.updatedAt === dd.updatedAt, say(r));
    r = await pysDown('POST', `${S}/listings/${dd.id}/submit`, { token: a.token });
    check('D03 storage not answering: not sent (503), still a draft', is(r, 503, 'PHOTO_CHECK_UNAVAILABLE') && (await statusOf(dd.id)) === 'DRAFT', say(r));
    const ds = must('submit, storage answering', await a.call('POST', `/listings/${dd.id}/submit`), 200);
    const imageBefore = await imageNow();
    r = await pysDown('POST', `${A}/listings/${dd.id}/approve`, { token: admin, body: { expectedUpdatedAt: ds.updatedAt } });
    check('D04 storage not answering: not approved (503), the live photo stays', is(r, 503, 'PHOTO_CHECK_UNAVAILABLE') && (await statusOf(dd.id)) === 'SUBMITTED' && (await imageNow()) === imageBefore, say(r));
    const recorded = (path, key, value) => C.query(`UPDATE storage.objects SET metadata = jsonb_set(metadata, ARRAY[$2::text], $3::jsonb) WHERE bucket_id = '${BUCKET}' AND name = $1`, [path, key, JSON.stringify(value)]);
    const realSize = (await one(`SELECT (metadata->>'size')::int s FROM storage.objects WHERE bucket_id = '${BUCKET}' AND name = $1`, [p1.path])).s;
    await recorded(p1.path, 'mimetype', 'text/html');
    r = await ad('POST', `/listings/${dd.id}/approve`, { expectedUpdatedAt: ds.updatedAt });
    check('D05 a stored file recorded as another type is refused at approval (409)', is(r, 409, 'PHOTO_BAD_FILE'), say(r));
    await recorded(p1.path, 'mimetype', 'image/png'); await recorded(p1.path, 'size', MAX + 1);
    r = await ad('POST', `/listings/${dd.id}/approve`, { expectedUpdatedAt: ds.updatedAt });
    check('D06 a stored file recorded as over 5 MB is refused at approval (409)', is(r, 409, 'PHOTO_BAD_FILE'), say(r));
    await recorded(p1.path, 'size', realSize);
    r = await ad('POST', `/listings/${dd.id}/approve`, { expectedUpdatedAt: ds.updatedAt });
    check('D07 the same photo, as it really is, is approved and live', is(r, 200) && (await imageNow()) === p1.publicUrl, say(r));
    const dm = must('a draft with a photo to delete', await a.call('POST', `/products/${pid}/revisions`, { payload: { imageUrl: p3.publicUrl } }), 201);
    await fetch(`${cfg.supaUrl}/storage/v1/object/${BUCKET}`, { method: 'DELETE', headers: { apikey: cfg.serviceKey, authorization: `Bearer ${cfg.serviceKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: [p3.path] }) });
    r = await a.call('POST', `/listings/${dm.id}/submit`);
    check('D08 a photo deleted after the draft was saved: not sent (422)', !(await objectAt(p3.path)) && is(r, 422) && (await statusOf(dm.id)) === 'DRAFT', say(r));
    must('withdraw it', await a.call('POST', `/listings/${dm.id}/withdraw`), 200);

    // --- X: isolation
    const openA = must('an open draft of A', await a.call('POST', `/products/${pid}/revisions`, { payload: { price: 36000 } }), 201);
    const tries = [['GET', `/listings/${openA.id}`], ['PATCH', `/listings/${openA.id}`, { payload: { price: 1 }, expectedUpdatedAt: openA.updatedAt }], ['POST', `/listings/${openA.id}/submit`], ['POST', `/listings/${openA.id}/withdraw`],
      ['GET', `/products/${pid}`], ['GET', `/products/${pid}/history`], ['POST', `/products/${pid}/revisions`, { payload: { price: 1 } }], ['PUT', `/products/${pid}/stock`, { stock: 0 }], ['POST', `/products/${pid}/take-down`], ['POST', `/products/${pid}/put-back`]];
    const got = []; for (const [m, p, body] of tries) got.push((await b.call(m, p, body)).status);
    L = await live();
    check("X01 B gets 404 on all 10 routes with A's ids, and nothing changed", got.every((s) => s === 404) && L.stock === 7 && L.pub && L.price === 39000, got.join(' '));
    const bl = must('B lists', await b.call('GET', `/listings?sellerId=${a.id}`), 200); const bp = must('B products', await b.call('GET', '/products'), 200);
    check("X02 B's lists never show A's rows, even when B asks for A", bl.revisions.length === 0 && bp.products.length === 0, `${bl.revisions.length} listings, ${bp.products.length} products`);
    const adminTries = []; for (const p of ['/listings', '/products', '/sellers', `/listings/${openA.id}`]) adminTries.push((await pys('GET', A + p, { token: a.token })).status);
    check('X03 a seller gets 403 on the ESS admin routes', adminTries.every((s) => s === 403), adminTries.join(' '));
    for (const t of ['ess_products', 'ess_product_revisions', 'sellers', 'seller_users']) {
      const col = t === 'ess_products' ? 'is_published' : t === 'ess_product_revisions' ? 'status' : t === 'sellers' ? 'status' : 'role';
      const rd = await supa('GET', `/rest/v1/${t}?select=*&limit=5`, a.token);
      const wr = await supa('PATCH', `/rest/v1/${t}?id=not.is.null`, a.token, JSON.stringify({ [col]: null }));
      const ins = await supa('POST', `/rest/v1/${t}`, a.token, JSON.stringify({}));
      check(`X04 A's token straight at the database (${t}): no read, no change, no insert`, [rd, wr, ins].every((x) => x.status === 401 || x.status === 403), [rd, wr, ins].map(say).join('; '));
    }
    const rpc = await supa('POST', '/rest/v1/rpc/add_seller_user', a.token, JSON.stringify({ p_seller: b.id, p_profile: adminId, p_role: 'OWNER', p_actor: adminId }));
    const rpc2 = await supa('POST', '/rest/v1/rpc/approve_ess_product_revision', a.token, JSON.stringify({ p_revision: openA.id, p_actor: adminId, p_expected_updated_at: openA.updatedAt }));
    check("X05 A's token cannot call the invite or approve functions", [rpc, rpc2].every((x) => [401, 403, 404].includes(x.status)), `${say(rpc)}; ${say(rpc2)}`);

    // --- G: pages (R2.2b). Hidden products, all with the same name, so only the id decides their order.
    await C.query("INSERT INTO public.ess_products (id, name, seller_id, is_published, taken_down_by_kind) SELECT 'r22tl-' || $1::text || '-p' || lpad(n::text, 3, '0'), 'R22 page test', $2, false, 'STAFF' FROM generate_series(1, 119) n", [run, a.id]);
    await C.query("INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, status, author_kind, created_by) SELECT 'r22tl-' || $1::text || '-n' || lpad(n::text, 3, '0'), $2, 'NEW', jsonb_build_object('name', 'R22 page draft ' || n), 'DRAFT', 'SELLER', $3 FROM generate_series(1, 120) n", [run, a.id, adminId]);
    const pages = async (call, path, key) => { const out = []; const sizes = []; for (let p = 0; p < 6; p += 1) { const d = must(`page ${p} of ${path}`, await call('GET', `${path}${path.includes('?') ? '&' : '?'}page=${p}`), 200); out.push(...d[key].map((x) => (key === 'products' ? x.productId : x.id))); sizes.push(d[key].length); if (!d.hasMore) break; } return { out, sizes: sizes.join('+') }; };
    const wantP = (await C.query('SELECT id FROM public.ess_products WHERE seller_id = $1 ORDER BY name, id', [a.id])).rows.map((x) => x.id);
    let pg = await pages(a.call, '/products', 'products');
    check('G01 120 seller products come in pages of 50: all there, none twice, fixed order', pg.sizes === '50+50+20' && pg.out.join() === wantP.join(), pg.sizes);
    pg = await pages(a.call, '/listings?view=new', 'revisions');
    check('G02 120 new listings come in pages of 100: all there, none twice; approved ones are not in it', pg.sizes === '100+20' && new Set(pg.out).size === 120 && !pg.out.includes(bad.id), pg.sizes);
    pg = await pages(ad, `/listings?status=DRAFT&sellerId=${a.id}`, 'revisions');
    check('G03 the ESS queue is not cut at 100 either', pg.sizes === '100+21' && new Set(pg.out).size === 121, pg.sizes);

    // --- S: suspended = read only
    must('suspend A', await ad('POST', `/sellers/${a.id}/status`, { to: 'SUSPENDED', reason: 'R22 test' }), 200);
    const reads = []; for (const p of ['/me', '/products', '/listings', `/listings/${openA.id}`, `/products/${pid}/history`]) reads.push((await a.call('GET', p)).status);
    check('S01 a suspended seller can still read', reads.every((s) => s === 200), reads.join(' '));
    const writes = [];
    for (const [m, p, body] of [['POST', '/listings', { payload: full }], ['POST', `/products/${pid}/revisions`, { payload: { price: 1 } }], ['PATCH', `/listings/${openA.id}`, { payload: { price: 1 }, expectedUpdatedAt: openA.updatedAt }], ['POST', `/listings/${openA.id}/submit`], ['POST', `/listings/${openA.id}/withdraw`], ['PUT', `/products/${pid}/stock`, { stock: 0 }], ['POST', `/products/${pid}/take-down`], ['POST', `/products/${pid}/put-back`], ['POST', '/product-photos/upload-link', { contentType: 'image/png', sizeBytes: 10 }]]) writes.push((await a.call(m, p, body)).status);
    check('S02 a suspended seller cannot write (all 9 routes 403)', writes.every((s) => s === 403) && (await live()).stock === 7, writes.join(' '));
    check('S03 B still works', is(await b.call('GET', '/products'), 200));
  } catch (e) {
    check('the run reached its end', false, (e.message || String(e)).split('\n')[0].slice(0, 200));
  } finally {
    if (!process.argv.includes('--cleanup-only')) await ends('after').catch((e) => check('clean-up after', false, e.message.split('\n')[0]));
    await C.end().catch(() => {});
    console.log(`${total - failed}/${total} PASS${failed ? `, ${failed} FAILED` : ''}`);
    process.exitCode = failed ? 1 : 0;
  }
}
if (require.main === module) main();
