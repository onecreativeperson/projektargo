/* Hotlap service worker: appka na plochu, offline otvorenie, nova verzia a upozornenia (push).
   Cez kes ide len stranka appky a jej subory z vlastnej domeny. Ine domeny (Firestore, prihlasenie, pisma,
   meranie, server upozorneni) a vsetko okrem GET prehliadac posiela rovno, bez service workera. */
const VER = 'hotlap-20261226-autoverzia01';
const SCOPE = new URL('./', self.location).pathname;            // /hotlap/app/
const SHELL = ['./', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/badge-96.png'];
const NAV_WAIT = 4000;
const OCR_KEEP = 'hotlap-ocr-1';                                 // citacka fotiek (30 MB) prezije vydanie novej verzie; nazov musi sediet s OCR_CACHE v appke

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VER).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('hotlap-') && k !== VER && k !== OCR_KEEP).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
    .then(() => { oldPages().catch(() => {}); }));               // bez cakania: nacitanie stranky caka na koniec aktivacie
});

/* Stranky, ktore bezia so starsou verziou. Novsie appky odpovedia a obnovia sa samy, ked jazdec nic nevyplna.
   Verzie spred 26. 12. 2026 odpovedat nevedia, preto ich obnovi service worker. */
async function oldPages() {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  await Promise.all(all.filter(c => new URL(c.url).pathname.startsWith(SCOPE)).map(async c => {
    const knows = await new Promise(ok => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => ok(true);
      setTimeout(() => ok(false), 5000);
      c.postMessage({ t: 'kto', v: VER.slice(7) }, [ch.port2]);
    });
    if (!knows) await reopen(c);
  }));
}
/* adresa bez parametrov a kotvy, aby sa stary navrat z prihlasenia nespracoval druhykrat */
async function reopen(c) {
  try { await c.navigate(new URL('./', self.location).href); } catch (err) { /* prehliadac to nevie, ostane lista Obnovit */ }
}

self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.t === 'skip') {                                           // tlacidlo Obnovit v starsej verzii caka na prepnutie, ktore uz prebehlo
    self.skipWaiting();
    if (self.registration.active && !self.registration.waiting && e.source && e.source.navigate) e.waitUntil(reopen(e.source));
    return;
  }
  if (d.t === 'ver' && e.ports && e.ports[0]) { e.ports[0].postMessage(VER.slice(7)); return; }
  if (d.t === 'warm' && Array.isArray(d.urls)) e.waitUntil(warm(d.urls.slice(0, 40)));
});

/* subory, ktore stranka uz nacitala skor, nez ju service worker ovladal (jazyk, obrazky) */
async function warm(urls) {
  const c = await caches.open(VER);
  for (const u of urls) {
    try {
      const url = new URL(u, self.location);
      if (url.origin !== self.location.origin || !/^(i18n|img|icons)\//.test(url.pathname.slice(SCOPE.length))) continue;
      if (!(await c.match(url.href))) await c.add(url.href);
    } catch (err) { /* jeden subor nevadi */ }
  }
}

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const url = new URL(r.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE)) return;
  const p = url.pathname.slice(SCOPE.length);
  if (r.mode === 'navigate') {
    if (p === '' || p === 'index.html') e.respondWith(page(e));
    return;
  }
  if (/^ocr\/.+\.js$/.test(p)) { e.respondWith(firstUse(r)); return; }   // modely si uklada sama appka (OCR_KEEP)
  if (/^(i18n|img|icons)\//.test(p) || p === 'manifest.webmanifest') e.respondWith(fresh(e, r));
});

/* zo servera vzdy overene: GitHub Pages dovoli prehliadacu drzat stary subor este 10 minut po vydani */
const again = r => { let q = r; try { q = new Request(r, { cache: 'no-cache' }); } catch (err) { q = r; } return fetch(q); };

/* stranka: najprv siet (najviac 4 s), potom posledna ulozena verzia */
async function page(e) {
  const r = e.request, c = await caches.open(VER);
  const net = again(r).then(res => {
    if (res && res.ok && res.type === 'basic') c.put(SCOPE, res.clone());
    return res;
  });
  const timer = new Promise(ok => setTimeout(() => ok(null), NAV_WAIT));
  const res = await Promise.race([net.catch(() => null), timer]);
  if (res) return res;
  const old = await c.match(SCOPE);
  if (old) { if (e.resultingClientId) e.waitUntil(tellOffline(e.resultingClientId)); return old; }
  return net;
}
/* stranka z kese: appka ukaze listu offline (aj ked system hlasi pripojenie) */
async function tellOffline(id) {
  for (let i = 0; i < 10; i++) {
    await new Promise(ok => setTimeout(ok, 500));
    const w = await self.clients.get(id);
    if (w) { w.postMessage({ t: 'offline' }); return; }
  }
}

/* jazyk, obrazky, ikony: hned z kese a na pozadi obnovit */
async function fresh(e, r) {
  const c = await caches.open(VER);
  const old = await c.match(r);
  const net = fetch(r).then(res => { if (res && res.ok) c.put(r, res.clone()); return res; });
  if (old) { e.waitUntil(net.catch(() => {})); return old; }
  return net;
}

/* skripty citania z fotky: ulozit az pri prvom pouziti */
async function firstUse(r) {
  const c = await caches.open(VER);
  const old = await c.match(r);
  if (old) return old;
  const res = await again(r);
  if (res && res.ok && res.status === 200) c.put(r, res.clone());
  return res;
}

/* ================= upozornenie "prekonali ta" =================
   Sprava zo servera nesie len: t (typ), l (jazyk), n (meno), tr (trat), g (rozdiel v ms), p (miesto), k (kluc trate). */
const LOCS = { sk: 'sk-SK', en: 'en-GB', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', it: 'it-IT', pl: 'pl-PL', ru: 'ru-RU', el: 'el-GR', hi: 'hi-IN', zh: 'zh-CN', ar: 'ar' };
const TXT = {
  sk: ['Prekonali ťa', '{0} ťa prekonal na {1} o {2} s. Si {3}.'],
  en: ["You've been beaten", '{0} beat your time at {1} by {2} s. You are now in position {3}.'],
  de: ['Du wurdest überholt', '{0} hat deine Zeit auf der Strecke {1} um {2} s geschlagen. Du bist jetzt auf Platz {3}.'],
  el: ['Σε ξεπέρασαν', 'Ο χρόνος σου στην πίστα {1} ξεπεράστηκε από {0} κατά {2} δευτ. Η θέση σου τώρα: {3}.'],
  es: ['Te han superado', '{0} ha superado tu tiempo en {1} por {2} s. Ahora estás en la posición {3}.'],
  fr: ["On t'a dépassé", '{0} a battu ton temps sur {1} de {2} s. Ta position : {3}.'],
  hi: ['किसी ने आपको पीछे छोड़ दिया', '{0} ने {1} पर आपका समय {2} सेकंड से पीछे छोड़ दिया। अब आपका स्थान: {3}।'],
  it: ['Ti hanno superato', '{0} ha battuto il tuo tempo su {1} di {2} s. La tua posizione ora: {3}.'],
  pl: ['Ktoś cię wyprzedził', '{0} pobił twój czas na {1} o {2} s. Twoje miejsce teraz: {3}.'],
  ru: ['Тебя обогнали', '{0} побил твоё время на трассе {1} на {2} с. Теперь твоё место: {3}.'],
  zh: ['你被超越了', '{0} 在 {1} 比你快 {2} 秒。你现在排第 {3} 名。'],
  ar: ['تم تجاوز زمنك', 'تفوّق {0} على زمنك في {1} بفارق {2} ث. ترتيبك الآن: {3}.']
};
const fill = (s, a) => s.replace(/\{(\d)\}/g, (m, i) => String(a[+i]));
const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);

function beatText(d) {
  const L = TXT[d.l] ? d.l : 'sk', T = TXT[L];
  let gap = ((+d.g || 0) / 1000).toFixed(3);
  try { gap = new Intl.NumberFormat(LOCS[L], { minimumFractionDigits: 3, maximumFractionDigits: 3 }).format((+d.g || 0) / 1000); } catch (err) { }
  return { title: T[0], body: fill(T[1], [clip(d.n, 20) || '—', clip(d.tr, 60) || '—', gap, Math.max(1, +d.p | 0)]) };
}

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = {}; }
  const m = d && d.t === 'beat' ? beatText(d) : { title: 'Hotlap', body: '' };
  const k = clip(d && d.k, 200);
  e.waitUntil(self.registration.showNotification(m.title, {
    body: m.body, tag: k ? 'beat~' + k : 'hotlap', renotify: false,
    icon: 'icons/icon-192.png', badge: 'icons/badge-96.png',
    lang: TXT[d && d.l] ? d.l : 'sk', dir: d && d.l === 'ar' ? 'rtl' : 'auto',
    data: { k }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const k = (e.notification.data && e.notification.data.k) || '';
  const target = SCOPE + '?src=push' + (k ? '#rebricek=' + encodeURIComponent(k) : '');
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of all) {
      if (new URL(w.url).pathname.startsWith(SCOPE)) {
        try { w.postMessage({ t: 'open', k }); } catch (err) { }
        return w.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
