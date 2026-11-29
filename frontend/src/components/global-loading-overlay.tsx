'use client';

import { useEffect, useState } from 'react';
import { useIsFetching, useIsMutating, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useNavigation } from '@/contexts/navigation';

// Atraso antes de exibir o overlay: navegações para telas já em cache e
// respostas rápidas não chegam a cobrir a tela.
const SHOW_DELAY_MS = 200;

export function GlobalLoadingOverlay() {
  const queryClient = useQueryClient();
  // Só bloqueia a tela quando há uma carga SEM nenhum dado para exibir.
  // Revalidações em segundo plano (troca de aba, dados antigos sendo
  // atualizados, troca de página/filtro exibindo os resultados anteriores)
  // acontecem sem overlay — antes, qualquer revalidação cobria a tela inteira.
  const initialFetching = useIsFetching({
    predicate: (query) => {
      if (query.state.data !== undefined) return false;
      const family = query.queryKey[0];
      // Lista paginada/filtrada que já tem resultados de outra página/filtro
      // em tela (placeholderData) não bloqueia.
      return !queryClient
        .getQueriesData({ queryKey: [family] })
        .some(([, data]) => data !== undefined);
    },
  });
  const mutating = useIsMutating();
  const { isNavigating } = useNavigation();
  const busy = isNavigating || initialFetching + mutating > 0;
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (!busy) {
      setShow(false);
      return;
    }
    const t = setTimeout(() => setShow(true), SHOW_DELAY_MS);
    return () => clearTimeout(t);
  }, [busy]);

  if (!show) return null;

  return (
    <div
      className="fixed inset-0 z-[9999] bg-black/30 backdrop-blur-[1px] flex items-center justify-center pointer-events-auto"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="flex items-center gap-3 bg-white rounded-xl shadow-lg px-5 py-3">
        <Loader2 className="animate-spin text-blue-600" size={22} />
        <span className="text-sm font-medium text-gray-700">Carregando...</span>
      </div>
    </div>
  );
}
