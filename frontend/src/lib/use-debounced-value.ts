import { useEffect, useState } from 'react';

/**
 * Retorna `value` somente depois de `delayMs` sem alterações. O campo de busca
 * continua controlado pelo valor imediato; apenas a consulta usa o valor
 * estabilizado (evita uma requisição por tecla).
 */
export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
