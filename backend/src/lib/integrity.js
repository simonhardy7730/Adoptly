// Contrôle d'intégrité quotidien : détecte AVANT les refuges/visiteurs
//  - des photos/vidéos référencées par une fiche mais absentes du storage (images cassées)
//  - une baisse du nombre d'adoptions ou d'animaux (suppression en masse, bug)
//  - un stockage qui approche du quota du plan Supabase
// État mémorisé dans le bucket (integrity-state/state.json) pour comparer d'un jour à l'autre.
import { supabase } from './supabase.js';

const BUCKET = 'animal-photos';
const STATE_PATH = 'integrity-state/state.json';
const STORAGE_QUOTA_BYTES = 100 * 1024 ** 3; // plan Pro : 100 Go
const ANIMALS_DROP_ALERT = 5;                // baisse d'animaux en un jour jugée anormale

async function loadState() {
  try {
    const { data } = await supabase.storage.from(BUCKET).download(STATE_PATH);
    if (!data) return null;
    return JSON.parse(await data.text());
  } catch { return null; }
}

async function saveState(state) {
  await supabase.storage.from(BUCKET).upload(STATE_PATH, Buffer.from(JSON.stringify(state)), {
    contentType: 'application/json', upsert: true,
  });
}

async function listFolder(folder) {
  let files = [];
  for (let offset = 0; ; offset += 1000) {
    const { data } = await supabase.storage.from(BUCKET).list(folder, { limit: 1000, offset });
    if (!data?.length) break;
    files = files.concat(data);
    if (data.length < 1000) break;
  }
  return files.filter((f) => f.metadata);
}

const pathOf = (u) => decodeURIComponent(String(u).split(`/${BUCKET}/`)[1] || '').split('?')[0];

export async function runIntegrityCheck() {
  const problems = [];
  const info = {};

  const { data: shelters } = await supabase.from('shelters').select('id, name');
  const { data: animals } = await supabase
    .from('animals').select('id, name, status, shelter_id, photos, video_url').limit(10000);

  // 1) Médias référencés mais absents du storage
  const present = new Set();
  let totalBytes = 0;
  for (const sh of shelters || []) {
    for (const f of await listFolder(sh.id)) {
      present.add(`${sh.id}/${f.name}`);
      totalBytes += f.metadata?.size || 0;
    }
  }
  const shelterIds = new Set((shelters || []).map((s) => s.id));
  const missing = [];
  for (const a of animals || []) {
    for (const u of [...(a.photos || []), a.video_url].filter(Boolean)) {
      const p = pathOf(u);
      if (shelterIds.has(p.split('/')[0]) && !present.has(p)) missing.push(`${(a.name || '?').trim()} (${a.status})`);
    }
  }
  info.mediasManquants = missing.length;
  if (missing.length) {
    problems.push(`${missing.length} photo(s)/vidéo(s) référencée(s) par des fiches n'existent plus dans le storage (images cassées) : ${[...new Set(missing)].slice(0, 15).join(', ')}`);
  }

  // 2) Adoptions / animaux : jamais de baisse
  const adopted = (animals || []).filter((a) => a.status === 'adopted').length;
  const total = (animals || []).length;
  info.adoptes = adopted; info.animaux = total;
  const prev = await loadState();
  if (prev) {
    if (adopted < prev.adopted) problems.push(`Le nombre d'adoptions a BAISSÉ : ${prev.adopted} → ${adopted}`);
    if (prev.total - total >= ANIMALS_DROP_ALERT) problems.push(`${prev.total - total} fiches animaux ont disparu depuis le dernier contrôle (${prev.total} → ${total})`);
  }

  // 3) Stockage vs quota du plan
  info.stockageMo = Math.round(totalBytes / 1048576);
  if (totalBytes > STORAGE_QUOTA_BYTES * 0.8) problems.push(`Stockage à ${Math.round((totalBytes / STORAGE_QUOTA_BYTES) * 100)} % du quota du plan (${info.stockageMo} Mo)`);

  // État de référence : on garde le maximum d'adoptions vu (une baisse ne l'abaisse pas)
  try {
    await saveState({
      adopted: Math.max(adopted, prev?.adopted || 0),
      total: problems.some((p) => p.includes('disparu')) ? (prev?.total ?? total) : total,
      checkedAt: new Date().toISOString(),
    });
  } catch (e) { console.error('[Integrity] Sauvegarde état échouée:', e.message); }

  return { ok: problems.length === 0, problems, info, checkedAt: new Date().toISOString() };
}
