'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Sidebar } from '@/components/sidebar';
import { useAuth } from '@/contexts/auth';

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { user, loading, sessionError, refetchUser } = useAuth();
  const router = useRouter();
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    // Falha transitória ao verificar a sessão não desloga: mantém o token e
    // oferece nova tentativa (abaixo).
    if (!loading && !user && !sessionError) {
      localStorage.removeItem('token');
      router.replace('/login');
    }
  }, [loading, user, sessionError, router]);

  const retrySession = async () => {
    setRetrying(true);
    try {
      await refetchUser();
    } finally {
      setRetrying(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="text-gray-500">Carregando...</div>
      </div>
    );
  }

  if (!user && sessionError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 p-6">
        <div role="alert" className="max-w-md rounded-xl border border-red-100 bg-white p-6 text-center shadow-sm">
          <h1 className="font-semibold text-gray-900">Não foi possível verificar sua sessão</h1>
          <p className="mt-2 text-sm text-gray-500">
            O servidor não respondeu. Sua sessão foi mantida; verifique a conexão e tente novamente.
          </p>
          <button
            type="button"
            onClick={retrySession}
            disabled={retrying}
            className="mt-4 rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-800 disabled:opacity-50"
          >
            {retrying ? 'Tentando...' : 'Tentar novamente'}
          </button>
        </div>
      </div>
    );
  }

  if (!user) {
    return null;
  }

  return (
    <div className="flex min-h-screen items-start">
      <Sidebar />
      <main className="flex-1 min-w-0 bg-gray-50 p-8">{children}</main>
    </div>
  );
}
