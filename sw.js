/* Service worker de la tournée PAV.
   Deux rôles, et un seul compte vraiment :

   1. Mettre la page en cache pour qu'elle s'ouvre au point suivant même sans
      réseau — en zone rurale c'est la règle, pas l'exception.
   2. Reprendre l'envoi des photos quand le téléphone est en veille ou la page
      fermée, via Background Sync.

   ⚠️ Background Sync n'existe que sur Chrome/Android. iOS ne l'implémente pas :
   là-bas, la file part au retour sur la page, pas avant. Le code le gère sans
   erreur, mais la promesse n'est pas la même selon le téléphone. */

const CACHE = "pav-v24";
/* config.json et le référentiel publié font partie du minimum vital :
   sans eux la tournée ne sait ni où sont les points ni où envoyer. */
const FICHIERS = ["./", "./index.html", "./qr.js", "./demenage.js", "./config.json", "./meteo/donnees.json"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FICHIERS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* Réseau d'abord : une nouvelle version déposée sur GitHub Pages doit arriver
   au prochain chargement. Le cache n'est qu'un filet pour le hors-ligne. */
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(r.mode === "navigate" ? r.url : r, { cache: "no-cache" })
      .then(rep => {
        const copie = rep.clone();
        caches.open(CACHE).then(c => c.put(r, copie)).catch(() => {});
        return rep;
      })
      .catch(() => caches.match(r).then(rep => rep || caches.match("./index.html")))
  );
});

/* ── accès à la file, partagée avec la page ─────────────────────────────── */

/* Même cloison que la page : sur l'adresse partagée pav-collecte.github.io, chaque
   commune (/pav-<commune>/) a sa propre base. */
const ESPACE = /\.github\.io$/i.test(self.location.hostname) ? (self.location.pathname.split("/")[1] || "") : "";
const DB = ESPACE ? "pav@" + ESPACE : "pav", ST = "file", CFG = "config";

const idb = () => new Promise((ok, ko) => {
  /* Sans numéro de version : la page a fait monter la base en version 3 (magasin
des vignettes). Ouvrir en version 2 échouait (VersionError) et l'envoi en
arrière-plan ne partait jamais. */
const r = indexedDB.open(DB);
  r.onupgradeneeded = () => {
    const d = r.result;
    if (!d.objectStoreNames.contains(ST))  d.createObjectStore(ST, { keyPath: "uuid" });
    if (!d.objectStoreNames.contains(CFG)) d.createObjectStore(CFG);
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => ko(r.error);
});

const lire = (magasin, cle) => idb().then(d => new Promise((ok, ko) => {
  const t = d.transaction(magasin, "readonly");
  const q = cle === undefined ? t.objectStore(magasin).getAll() : t.objectStore(magasin).get(cle);
  q.onsuccess = () => ok(q.result);
  q.onerror = () => ko(q.error);
}));

const supprimer = cle => idb().then(d => new Promise((ok, ko) => {
  const t = d.transaction(ST, "readwrite");
  t.objectStore(ST).delete(cle);
  t.oncomplete = ok;
  t.onerror = () => ko(t.error);
}));

/* Même registre que la page : les photos parties restent annulables. */
const ecrireCfg = (cle, val) => idb().then(d => new Promise((ok, ko) => {
  const t = d.transaction(CFG, "readwrite");
  t.objectStore(CFG).put(val, cle);
  t.oncomplete = ok;
  t.onerror = () => ko(t.error);
}));
async function noterEnvoyee(it) {
  try {
    const lot = (await lire(CFG, "lot")) || "sans-lot";
    let d = await lire(CFG, "dernier-envoi");
    if (!d || d.lot !== lot) d = { lot, items: [] };
    d.items = d.items.filter(x => x.uuid !== it.uuid);
    d.items.push(Object.assign({}, it, { envoyeLe: new Date().toISOString() }));
    await ecrireCfg("dernier-envoi", d);
    /* Journal des envois, comme la page (10 jours, 200 lignes). */
    const lim = Date.now() - 10 * 864e5;
    const j = ((await lire(CFG, "journal-envois")) || []).filter(x => x.uuid !== it.uuid && Date.parse(x.t) > lim);
    j.push({ uuid: it.uuid, code: it.site_code, h: it.horodatage || "", t: new Date().toISOString() });
    await ecrireCfg("journal-envois", j.slice(-200));
  } catch (e) {}
}

async function viderLaFile() {
  const endpoint = await lire(CFG, "endpoint");
  if (!endpoint) return;                       // rien de configuré : on ne tente rien
  /* Le code d'accès accompagne chaque dépôt. Sans lui, inutile de réveiller le
     réseau : le serveur refuserait, et Background Sync réessaierait en boucle. */
  const code = await lire(CFG, "code");
  if (!code) return;
  const file = (await lire(ST)) || [];
/* La commune accompagne chaque photo, comme depuis la page : n8n s'en sert
pour ranger la photo dans le classeur de la bonne commune. */
let commune = "";
try {
const rc = await fetch("./config.json", { cache: "no-cache" }).catch(() => caches.match("./config.json"));
const c = rc ? await rc.json() : null;
commune = (c && c.commune && (c.commune.nom || c.commune)) || "";
} catch (e) {}
  let envoyees = 0;
  for (const it of file) {
    const fd = new FormData();
    fd.append("photo", it.photo, it.uuid + ".jpg");
    for (const k of ["uuid", "horodatage", "site_code", "lat", "lon", "precision_m", "source", "plein", "sale", "propre"]) {
      if (it[k] !== undefined && it[k] !== null) fd.append(k, it[k]);
    }
    fd.append("code", code);
fd.append("commune", typeof commune === "string" ? commune : "");
const r = await fetch(endpoint, { method: "POST", body: fd });
    // Code refusé : réessayer ne servirait à rien tant qu'il n'a pas changé.
    // On s'arrête sans relancer d'erreur, et on prévient la page si elle est
    // ouverte — sinon l'agent le découvrira à sa prochaine visite.
    if (r.status === 401 || r.status === 403) {
      const cs = await self.clients.matchAll();
      cs.forEach(c => c.postMessage({ type: "pav-refuse", status: r.status }));
      return;
    }
    // On laisse l'élément en file et on relance l'erreur : Background Sync
    // réessaiera tout seul plus tard, avec son propre délai.
    if (!r.ok) throw new Error("envoi refusé " + r.status);
    await supprimer(it.uuid);
    await noterEnvoyee(it);
    envoyees++;
  }
  if (envoyees) {
    const cs = await self.clients.matchAll();
    cs.forEach(c => c.postMessage({ type: "pav-envoye", n: envoyees }));
  }
}

/* Verrou commun avec la page (20/12, sixtine : « ça double ») : la page envoyait la file ET demandait l'envoi en
   arrière-plan ; les deux partaient en même temps avec les mêmes photos. Un seul envoi à la fois pour tout le téléphone. */
function viderSeulement() {
  if (self.navigator && self.navigator.locks && self.navigator.locks.request)
    return self.navigator.locks.request("pav-envoi", { ifAvailable: true }, verrou => verrou ? viderLaFile() : undefined);
  return viderLaFile();
}

self.addEventListener("sync", e => {
  if (e.tag === "envoi-pav") e.waitUntil(viderSeulement());
});

// Déclenchement manuel depuis la page, utile quand Background Sync est absent.
self.addEventListener("message", e => {
  if (e.data && e.data.type === "pav-vider") e.waitUntil(viderSeulement());
});
