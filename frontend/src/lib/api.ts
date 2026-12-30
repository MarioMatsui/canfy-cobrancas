import axios from 'axios';

const api = axios.create({
  baseURL: process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api',
  headers: { 'Content-Type': 'application/json' },
});

api.interceptors.request.use((config) => {
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401 && typeof window !== 'undefined') {
      // 401 do próprio login = credenciais inválidas: a tela de login mostra o
      // erro. Não mexe na sessão nem recarrega a página.
      const isLoginRequest = String(error.config?.url ?? '').includes('/auth/login');
      if (!isLoginRequest) {
        localStorage.removeItem('token');
        // Já na tela de login não há para onde redirecionar; recarregar só
        // apagaria a mensagem de erro em exibição.
        if (!window.location.pathname.startsWith('/login')) {
          window.location.href = '/login';
        }
      }
    }
    return Promise.reject(error);
  },
);

export default api;
