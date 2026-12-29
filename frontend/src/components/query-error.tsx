'use client';

import { AlertTriangle } from 'lucide-react';

type QueryErrorProps = {
  /** O que não pôde ser carregado, ex.: "Não foi possível carregar as cobranças." */
  message: string;
  onRetry: () => void;
  /** Nova tentativa em andamento (desabilita o botão). */
  retrying?: boolean;
  className?: string;
};

/**
 * Estado de erro de uma consulta: deixa claro que os dados NÃO foram
 * carregados (em vez de exibir "sem dados") e permite tentar de novo.
 */
export function QueryError({ message, onRetry, retrying = false, className = '' }: QueryErrorProps) {
  return (
    <div role="alert" className={`flex flex-col items-center gap-3 py-6 text-center ${className}`}>
      <AlertTriangle className="text-amber-500" size={22} />
      <p className="text-sm text-red-600">{message}</p>
      <button
        type="button"
        onClick={() => onRetry()}
        disabled={retrying}
        className="rounded-lg border px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"
      >
        {retrying ? 'Tentando...' : 'Tentar novamente'}
      </button>
    </div>
  );
}
