'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'react-hot-toast';
import { useState } from 'react';
import { DEFAULT_STALE_TIME } from '@/lib/query-keys';

function httpStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}
import { AuthProvider } from '@/contexts/auth';
import { NavigationProvider } from '@/contexts/navigation';
import { GlobalLoadingOverlay } from '@/components/global-loading-overlay';

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // Dados considerados atuais por 60s; depois disso são revalidados em
            // segundo plano (ao montar a tela ou ao voltar para a aba), mantendo
            // o conteúdo visível enquanto a revalidação acontece.
            staleTime: DEFAULT_STALE_TIME,
            // Mantém o cache entre navegações por 30 min (padrão: 5 min), para
            // que voltar a uma tela não recomece do zero.
            gcTime: 30 * 60 * 1000,
            // Repetir erros 4xx (401/403/404/429...) não muda o resultado e só
            // aumenta a carga; falhas de rede/5xx continuam com 1 nova tentativa.
            retry: (failureCount, error) => {
              const status = httpStatus(error);
              if (status !== undefined && status >= 400 && status < 500) return false;
              return failureCount < 1;
            },
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <NavigationProvider>
        <AuthProvider>
          {children}
        </AuthProvider>
        <GlobalLoadingOverlay />
      </NavigationProvider>
      <Toaster position="top-right" />
    </QueryClientProvider>
  );
}
