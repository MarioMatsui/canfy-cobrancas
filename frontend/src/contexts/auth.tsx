'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import api from '@/lib/api';

interface User {
  id: string;
  email: string;
  name: string;
  role: 'ADMIN' | 'ATTENDANT';
}

interface AuthContextType {
  user: User | null;
  loading: boolean;
  isAdmin: boolean;
  /**
   * A sessão não pôde ser verificada por falha transitória (rede/5xx). O token
   * é mantido e a verificação pode ser repetida com refetchUser().
   */
  sessionError: boolean;
  refetchUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  isAdmin: false,
  sessionError: false,
  refetchUser: async () => {},
});

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionError, setSessionError] = useState(false);
  const queryClient = useQueryClient();
  // Token com o qual o usuário em memória foi carregado.
  const userTokenRef = useRef<string | null>(null);

  const fetchUser = useCallback(async () => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;
    if (!token) {
      setSessionError(false);
      setLoading(false);
      return;
    }
    try {
      const { data } = await api.get('/auth/me');
      setUser(data);
      userTokenRef.current = token;
      setSessionError(false);
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      if (status === 401 || status === 403) {
        // Sessão realmente inválida: encerra e descarta os dados em cache
        // deste usuário.
        queryClient.clear();
        setUser(null);
        setSessionError(false);
      } else {
        // Falha transitória (rede/5xx): mantém o token; o painel oferece nova
        // tentativa. O usuário em memória só é mantido se pertence a este
        // mesmo token (nunca exibe o usuário de um login anterior).
        if (userTokenRef.current !== token) setUser(null);
        setSessionError(true);
      }
    } finally {
      setLoading(false);
    }
  }, [queryClient]);

  useEffect(() => {
    fetchUser();
  }, [fetchUser]);

  return (
    <AuthContext.Provider
      value={{ user, loading, isAdmin: user?.role === 'ADMIN', sessionError, refetchUser: fetchUser }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
