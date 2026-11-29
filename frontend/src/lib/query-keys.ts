import type { QueryClient } from '@tanstack/react-query';

/**
 * Tempo de vida padrão (ver providers.tsx) e tempo maior para dados de
 * referência que só mudam por ações explícitas no próprio painel — e que são
 * invalidados por essas ações (helpers abaixo).
 */
export const DEFAULT_STALE_TIME = 60 * 1000;
export const REFERENCE_STALE_TIME = 5 * 60 * 1000;

/**
 * Famílias de chaves do React Query usadas pelo painel. As chaves continuam as
 * mesmas de antes; aqui elas ficam agrupadas para que cada mutação invalide
 * TODAS as telas afetadas (antes, várias mutações atualizavam só a lista local
 * e deixavam outras telas desatualizadas).
 */
const FINANCIAL_KEYS = [
  'charges',
  'dashboard-overview',
  'dashboard-revenue-doctor',
  'dashboard-revenue-supplier',
  'split-history',
  'split-revenue',
  'subaccount-history',
] as const;

const SUBACCOUNT_KEYS = [
  'subaccounts',
  'subaccounts-active',
  'product-suppliers',
  'subaccount-edit',
  'subaccount-history',
  // elegibilidade de produtos depende do fornecedor (ativo, wallet, modalidade)
  'products',
  'products-active',
  'dashboard-overview',
  'dashboard-revenue-doctor',
  'dashboard-revenue-supplier',
  'split-revenue',
] as const;

const PRODUCT_KEYS = ['products', 'products-active', 'product-phytocannabinoids'] as const;

const DOCTOR_KEYS = [
  'professional-doctors',
  'professional-doctor',
  'doctor-legacy-candidates',
  // vínculos financeiros/cadastro de médicos podem criar ou alterar subcontas
  ...SUBACCOUNT_KEYS,
] as const;

function invalidateFamilies(queryClient: QueryClient, families: readonly string[]) {
  const set = new Set<string>(families);
  return queryClient.invalidateQueries({
    predicate: (query) => typeof query.queryKey[0] === 'string' && set.has(query.queryKey[0]),
  });
}

/** Cobranças criadas/canceladas afetam listagem, dashboard e splits. */
export const invalidateFinancialData = (queryClient: QueryClient) =>
  invalidateFamilies(queryClient, FINANCIAL_KEYS);

/** Subcontas criadas/vinculadas/editadas/ativadas/excluídas. */
export const invalidateSubaccountData = (queryClient: QueryClient) =>
  invalidateFamilies(queryClient, SUBACCOUNT_KEYS);

/** Produtos criados/editados/ativados/excluídos. */
export const invalidateProductData = (queryClient: QueryClient) =>
  invalidateFamilies(queryClient, PRODUCT_KEYS);

/** Cadastro profissional de médicos (inclui efeitos em subcontas). */
export const invalidateDoctorData = (queryClient: QueryClient) =>
  invalidateFamilies(queryClient, DOCTOR_KEYS);
