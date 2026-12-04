/* Coletor da cotação do cacau — roda fora do navegador.
 *
 * Por que fora do navegador: aqui não existe CORS, não existe celular sem
 * sinal e não existe cada aparelho repetindo o mesmo trabalho. Ele lê os
 * sites de cotação, escolhe o número mais confiável e grava UMA linha na
 * tabela precos_cacau do Supabase. Todo aplicativo só lê de lá.
 *
 * Segurança: entra com a conta de administrador (e-mail e senha guardados
 * como segredos no GitHub) usando a CHAVE PUBLICÁVEL. A chave secreta do
 * projeto não é usada aqui e não deve sair do Supabase.
 *
 * Se a coleta falhar, ele sai com erro e NÃO grava nada — preço errado é
 * pior do que preço velho. O Alex recebe o aviso do GitHub e publica o
 * número à mão pelo próprio aplicativo, que chega a todos na hora.
 */

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY;      // chave publicável
const EMAIL = process.env.ADMIN_EMAIL;
const SENHA = process.env.ADMIN_SENHA;

if (!SUPABASE_URL || !SUPABASE_KEY || !EMAIL || !SENHA) {
  console.error('Faltam segredos: SUPABASE_URL, SUPABASE_ANON_KEY, ADMIN_EMAIL, ADMIN_SENHA.');
  process.exit(1);
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
           '(KHTML, like Gecko) Chrome/131.0 Safari/537.36';

async function pegar(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'pt-BR,pt;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000)
  });
  if (!r.ok) throw new Error(`${url} respondeu ${r.status}`);
  return r.text();
}

const numeroBR = (s) => {
  if (s == null) return null;
  const n = Number(String(s).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

/* o preço da arroba de cacau na Bahia fica entre estes limites. Qualquer
   coisa fora disso é leitura errada, não cotação — e leitura errada não
   pode virar decisão de venda na lavoura de ninguém. */
const MIN = 50, MAX = 2000;
const plausivel = (v) => v != null && v >= MIN && v <= MAX;

/* ---------- fonte 1: dados estruturados (schema.org) ---------- */
async function doSchemaOrg() {
  const html = await pegar('https://precodocacau.com.br/');
  const blocos = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const b of blocos) {
    let j;
    try { j = JSON.parse(b[1].trim()); } catch { continue; }
    const lista = Array.isArray(j) ? j : [j];
    for (const item of lista) {
      const vars = item && item.variableMeasured;
      if (!vars) continue;
      for (const v of (Array.isArray(vars) ? vars : [vars])) {
        const valor = typeof v.value === 'number' ? v.value : numeroBR(v.value);
        if (plausivel(valor)) {
          const data = String(item.dateModified || item.datePublished || '').slice(0, 10);
          return { conv: valor, data: /^\d{4}-\d{2}-\d{2}$/.test(data) ? data : null,
                   origem: 'precodocacau.com.br (dados estruturados)' };
        }
      }
    }
  }
  throw new Error('schema.org: nenhum valor plausível');
}

/* ---------- fonte 2: o texto da página ---------- */
async function doTexto() {
  const html = await pegar('https://precodocacau.com.br/');
  const texto = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;?/g, ' ').replace(/\s+/g, ' ');
  const m = texto.match(/R\$\s*([\d.]{2,7},\d{2})\s*(?:por\s*)?(?:\/\s*)?(?:arroba|@)/i)
         || texto.match(/(?:arroba|@)[^R]{0,40}R\$\s*([\d.]{2,7},\d{2})/i);
  const v = m && numeroBR(m[1]);
  if (!plausivel(v)) throw new Error('texto: nenhum valor plausível');
  return { conv: v, data: null, origem: 'precodocacau.com.br (texto da página)' };
}

/* ---------- o dólar, que entra junto quando dá ---------- */
async function dolar() {
  try {
    const r = await fetch('https://economia.awesomeapi.com.br/json/last/USD-BRL',
      { signal: AbortSignal.timeout(12000) });
    const j = await r.json();
    const v = Number(j?.USDBRL?.bid);
    return Number.isFinite(v) && v > 1 && v < 50 ? v : null;
  } catch { return null; }
}

/* ---------- Supabase ---------- */
async function entrar() {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: SENHA })
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('não entrei na conta: ' + (j.error_description || j.msg || r.status));
  return j.access_token;
}

async function gravar(token, linha) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/precos_cacau?on_conflict=data`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: JSON.stringify(linha)
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`não gravei (${r.status}): ${txt.slice(0, 300)}`);
  return txt;
}

/* ---------- o dia ---------- */
function hojeNaBahia() {
  // a Bahia é UTC-3 o ano inteiro
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

async function main() {
  const falhas = [];
  let achado = null;
  for (const fonte of [doSchemaOrg, doTexto]) {
    try {
      achado = await fonte();
      console.log(`✓ ${achado.origem}: R$ ${achado.conv.toFixed(2)}/@`);
      break;
    } catch (e) {
      falhas.push(`${fonte.name}: ${e.message}`);
      console.log(`· ${fonte.name} não deu: ${e.message}`);
    }
  }

  if (!achado) {
    console.error('\nNenhuma fonte entregou um preço plausível:\n  ' + falhas.join('\n  '));
    console.error('\nNada foi gravado — preço errado é pior do que preço velho.');
    console.error('Publique o preço à mão no aplicativo: Mercado › Publicar a cotação para todos.');
    process.exit(1);
  }

  const linha = {
    data: achado.data || hojeNaBahia(),
    ba_convencional: Number(achado.conv.toFixed(2)),
    dolar: await dolar(),
    cidade: 'Bahia',
    fonte: 'coleta',
    origem: achado.origem
  };

  const token = await entrar();
  await gravar(token, linha);
  console.log('\n✓ gravado em precos_cacau:', JSON.stringify(linha));
}

main().catch((e) => { console.error('erro:', e.message); process.exit(1); });
