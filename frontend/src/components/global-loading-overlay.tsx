'use client';

import { useEffect, useState } from 'react';
import { useIsMutating } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useNavigation } from '@/contexts/navigation';

// Atraso antes de exibir o overlay: navegações para telas já em cache e
// respostas rápidas não chegam a cobrir a tela.
const SHOW_DELAY_MS = 200;

export function GlobalLoadingOverlay() {
  // Só bloqueia a tela durante a troca de rota e enquanto uma alteração
  // (mutação) está sendo enviada. Consultas NÃO bloqueiam: cada tela mostra o
  // próprio estado de carregamento, então a primeira visita a uma página ou a
  // primeira abertura de um formulário continua utilizável.
  const mutating = useIsMutating();
  const { isNavigating } = useNavigation();
  const busy = isNavigating || mutating > 0;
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
