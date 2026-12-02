/**
 * Cidades da Meta: busca por nome com país e estado, e escolha segura.
 * A Meta devolve vários resultados para o mesmo nome (ex.: "Santo André" existe em mais
 * de um estado). O Sistema não pega mais o primeiro: ou o nome bate sozinho, ou o rascunho
 * precisa dizer o estado ("Santo André, SP") ou a chave ("#2420395") que a busca mostra.
 */
const { metaRequest, publishError } = require('./metaApi');
const spec = require('../lib/campaignSpec');

const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

function ufOf(region, country) {
  if (country && country !== 'BR') return '';
  const n = norm(region);
  const hit = Object.entries(spec.BR_STATES).find(([, name]) => norm(name) === n);
  return hit ? hit[0] : '';
}

function toOption(o) {
  const country = o.country_code || '';
  return {
    key: String(o.key),
    name: o.name,
    region: o.region || '',
    uf: ufOf(o.region, country),
    country,
    label: `${o.name}${o.region ? `, ${o.region}` : ''}${country && country !== 'BR' ? ` (${country})` : ''}`,
  };
}

function regionMatches(option, wanted) {
  const w = norm(wanted);
  if (!w) return true;
  if (norm(option.region) === w) return true;
  if (option.uf && norm(option.uf) === w) return true;
  const full = spec.BR_STATES[String(wanted).trim().toUpperCase()];
  return !!(full && norm(option.region) === norm(full));
}

const listOptions = (opts) => opts.slice(0, 6).map((o) => `${o.label} (#${o.key})`).join('; ');

/**
 * ref: { name, region, key } vindo de spec.parseCityRef. options: resultado da busca (toOption).
 * Devolve { hit } ou { error } com a mensagem em português.
 */
function pickCity(ref, options) {
  const opts = options || [];
  if (!opts.length) return { error: `A Meta não encontrou a cidade "${ref.name}". Confira o nome no rascunho.` };
  const pool = ref.region ? opts.filter((o) => regionMatches(o, ref.region)) : opts;
  if (!pool.length) {
    return { error: `A Meta não encontrou "${ref.name}" no estado "${ref.region}". Encontrei: ${listOptions(opts)}. Corrija o estado ou use a chave com #.` };
  }
  const exact = pool.filter((o) => norm(o.name) === norm(ref.name));
  if (exact.length === 1) return { hit: exact[0] };
  if (exact.length > 1) {
    return { error: `A cidade "${ref.raw || ref.name}" aparece mais de uma vez na Meta: ${listOptions(exact)}. Escolha uma e escreva a chave com #, por exemplo "${exact[0].name}, ${exact[0].uf || exact[0].region} #${exact[0].key}".` };
  }
  return { error: `A Meta não achou "${ref.name}" com esse nome exato. Opções parecidas: ${listOptions(pool)}. Use o nome completo e o estado, por exemplo "${pool[0].name}, ${pool[0].uf || pool[0].region}".` };
}

// Busca na Meta (não cria nada). Sem estado, devolve tudo do país para a pessoa escolher.
async function searchCities(q, country = 'BR', region = '') {
  const term = String(q || '').trim();
  if (term.length < 2) return [];
  const r = await metaRequest('GET', 'search', { type: 'adgeolocation', q: term, location_types: ['city'], country_code: country, limit: 25 });
  const options = (r.data || []).filter((x) => !x.type || x.type === 'city').map(toOption);
  return region ? options.filter((o) => regionMatches(o, region)) : options;
}

/**
 * Resolve as cidades do rascunho para chaves da Meta. cities: textos do rascunho.
 * Devolve { keys: { texto: chave }, notes: ['Santo André ficou como ...'] }.
 */
async function resolveCities(cities, countryOf) {
  const keys = {};
  const notes = [];
  for (const text of cities) {
    const ref = spec.parseCityRef(text);
    if (ref.key) { keys[text] = ref.key; notes.push(`Cidade "${ref.name}" usada pela chave ${ref.key} que você informou.`); continue; }
    if (!ref.name) throw publishError('Há uma cidade em branco no rascunho.');
    const options = await searchCities(ref.name, countryOf(text));
    const picked = pickCity(ref, options);
    if (picked.error) throw publishError(picked.error);
    keys[text] = picked.hit.key;
    notes.push(`Cidade "${text}" ficou como ${picked.hit.label} (chave ${picked.hit.key}).`);
  }
  return { keys, notes };
}

module.exports = { pickCity, searchCities, resolveCities, toOption, regionMatches, norm };
