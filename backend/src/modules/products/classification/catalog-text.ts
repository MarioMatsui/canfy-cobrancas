/**
 * Texto do catálogo em forma canônica para as regras de classificação.
 *
 * Nada aqui altera o cadastro: nome, descrição e SKU são apenas lidos. A forma
 * canônica ("dobrada") é minúscula, sem acentos, com hífens e espaços
 * uniformizados e sem marcação HTML; as quebras de linha são preservadas porque
 * delimitam campos rotulados ("Espectro: Broad Spectrum").
 */

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  ndash: '-', mdash: '-', hellip: '...', middot: '·', bull: '•',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  acirc: 'â', ecirc: 'ê', ocirc: 'ô', atilde: 'ã', otilde: 'õ',
  agrave: 'à', ccedil: 'ç', deg: '°', micro: 'µ', le: '≤', ge: '≥',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** Remove marcação HTML preservando as quebras que separam blocos e linhas. */
export function htmlToText(raw: string): string {
  const withBreaks = raw
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|li|tr|ul|ol|h[1-6]|table|section|article)\s*>/gi, '\n')
    // Uma tag começa por letra ou "/" logo após "<": "THC <0,3% e CBD >10%" não é marcação.
    .replace(/<\/?[a-z][^<>]*>/gi, ' ');
  return decodeEntities(withBreaks);
}

/**
 * Forma canônica: minúsculas, sem acentos, hífens/aspas/espaços uniformizados.
 * As linhas são mantidas (sem linhas vazias nem espaços nas bordas).
 */
export function foldText(raw: string | null | undefined): string {
  if (!raw) return '';
  const text = htmlToText(raw)
    .replace(/[™®©]/g, ' ')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(/[‘’‚′`´]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/δ/g, 'delta ')
    .replace(/μ/g, 'u')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * Orações de um texto já canônico. Ponto só separa quando não está entre
 * dígitos ("0.3%") nem em abreviação de uma letra ("n.d.").
 */
export function splitClauses(folded: string): string[] {
  return folded
    .split(/\n|[;!?|•·]|(?<![\d.]|\b[a-z])\.(?!\d)/)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/** Trecho curto para relatórios de evidência. */
export function excerpt(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
