'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AxiosError } from 'axios';
import { ClipboardCopy, Plus, Trash2, X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { QueryError } from '@/components/query-error';
import {
  computeChargePreview,
  parseShippingField,
  type PreviewFulfillment,
  type ShippingFieldParse,
} from '@/lib/charge-preview';
import { invalidateFinancialData } from '@/lib/query-keys';
import { useDebouncedValue } from '@/lib/use-debounced-value';

type OrderKind = 'PRODUCT' | 'CONSULTATION';
type FulfillmentType = 'NATIONAL' | 'INTERNATIONAL';
type ProductType = 'OIL' | 'GUMMY' | 'CAPSULE' | 'CREAM' | 'NASAL_SPRAY';
type DiscountType = 'NONE' | 'PERCENTAGE' | 'FIXED';
type SplitCalculationType = 'PERCENTAGE' | 'FIXED';
type RecipientType = 'SUPPLIER' | 'DOCTOR';

type Subaccount = {
  id: string;
  name: string;
  type: 'DOCTOR' | 'SUPPLIER' | 'OTHER';
  walletId: string | null;
  fulfillmentType: FulfillmentType | null;
};

type Product = {
  id: string;
  name: string;
  sku: string | null;
  productType: ProductType | null;
  defaultPrice: number | string;
  priceCurrency: 'BRL' | 'USD';
  priceBrl: string | null;
  exchangeRate: string | null;
  supplierSubaccountId: string | null;
  supplier: {
    id: string;
    name: string;
    fulfillmentType: FulfillmentType | null;
  } | null;
};

type Setting = { key: string; value: string };

type Split = {
  id: string;
  recipientType: 'SUPPLIER' | 'DOCTOR' | 'PLATFORM';
  calculationType: SplitCalculationType;
  percentage: number | string | null;
  fixedValue: number | string | null;
  basisAmount: number | string | null;
  calculatedValue: number | string | null;
  subaccount: { id: string; name: string; type: string };
};

type Charge = {
  id: string;
  orderKind: OrderKind | null;
  customerName: string;
  description: string | null;
  totalAmount: number | string;
  value: number | string;
  shippingAmount: number | string;
  orderStatus: string;
  status: string;
  billingType: string;
  expiresAt: string | null;
  dueDate: string | null;
  maxInstallments: number;
  invoiceUrl: string | null;
  checkoutUrl: string | null;
  mainAccountValue: number | string;
  mainAccountPercentage: number;
  splits: Split[];
  latestPayment: { billingType: string; status: string } | null;
};

type PageResponse = { data: Charge[]; total: number; page: number; totalPages: number };
type ApiErrorBody = { message?: string | string[] };

type Item = {
  productId: string;
  productName: string;
  productType: ProductType | '';
  quantity: number;
  unitPrice: string;
  supplierSubaccountId: string;
  /** Item avulso da modalidade Canfy: sem fornecedor externo. */
  canfy: boolean;
};

/** Valor interno do seletor para a opção Canfy; nunca é enviado ao backend. */
const CANFY_OPTION = '__canfy__';

type SplitDraft = { mode: SplitCalculationType; value: string };
type SplitDraftMap = Record<string, SplitDraft>;

type SplitRow = {
  id: string;
  name: string;
  recipientType: RecipientType;
  basis: number;
  defaultPercentage: number;
  shippingAmount: number;
};

const blankProduct = (): Item => ({
  productId: '',
  productName: '',
  productType: '',
  quantity: 1,
  unitPrice: '',
  supplierSubaccountId: '',
  canfy: false,
});

const blankConsultation = (): Item => ({
  productId: '',
  productName: 'Consulta médica',
  productType: '',
  quantity: 1,
  unitPrice: '',
  supplierSubaccountId: '',
  canfy: false,
});

const money = (value: unknown) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(value || 0));

const date = (value: string | null) => (value ? new Date(value).toLocaleDateString('pt-BR') : '—');

const futureDate = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const inputNumber = (value: number) => String(Number(value.toFixed(2)));

const apiErrorMessage = (error: unknown, fallback: string) => {
  const apiError = error as AxiosError<ApiErrorBody>;
  const raw = apiError.response?.data?.message;
  if (Array.isArray(raw)) return raw[0] || fallback;
  return raw || fallback;
};

const statusLabel: Record<string, string> = {
  DRAFT: 'Rascunho',
  READY: 'Pronto',
  PENDING_PAYMENT: 'Aguardando pagamento',
  PAID: 'Pago',
  EXPIRED: 'Expirado',
  CANCELLED: 'Cancelado',
  REFUNDED: 'Estornado',
  PENDING: 'Pendente',
  CONFIRMED: 'Pago',
  RECEIVED: 'Pago',
  OVERDUE: 'Atrasado',
};

const statusClass: Record<string, string> = {
  READY: 'bg-blue-100 text-blue-800',
  PENDING_PAYMENT: 'bg-yellow-100 text-yellow-800',
  PAID: 'bg-green-100 text-green-800',
  EXPIRED: 'bg-orange-100 text-orange-800',
  CANCELLED: 'bg-gray-100 text-gray-500',
  REFUNDED: 'bg-purple-100 text-purple-800',
  PENDING: 'bg-yellow-100 text-yellow-800',
  CONFIRMED: 'bg-green-100 text-green-800',
  RECEIVED: 'bg-green-100 text-green-800',
  OVERDUE: 'bg-red-100 text-red-800',
};

const billingLabel: Record<string, string> = {
  PIX: 'Pix',
  BOLETO: 'Boleto',
  CREDIT_CARD: 'Cartão de crédito',
  DEBIT_CARD: 'Cartão de débito',
  UNDEFINED: 'Link / múltiplos',
};

function groupedSplits(charge: Charge) {
  const grouped = new Map<
    string,
    { id: string; name: string; type: string; value: number; rules: string[] }
  >();

  charge.splits
    .filter((split) => split.calculatedValue != null)
    .forEach((split) => {
      const rule =
        split.calculationType === 'FIXED'
          ? money(split.fixedValue) + ' fixo'
          : Number(split.percentage || 0) + '%';
      const current = grouped.get(split.subaccount.id);

      if (current) {
        current.value += Number(split.calculatedValue || 0);
        if (!current.rules.includes(rule)) current.rules.push(rule);
        return;
      }

      grouped.set(split.subaccount.id, {
        id: split.subaccount.id,
        name: split.subaccount.name,
        type: split.subaccount.type,
        value: Number(split.calculatedValue || 0),
        rules: [rule],
      });
    });

  return Array.from(grouped.values());
}

export default function ChargesPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search);
  const [status, setStatus] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [createdLink, setCreatedLink] = useState('');
  const [orderKind, setOrderKind] = useState<OrderKind>('PRODUCT');
  const [customerName, setCustomerName] = useState('');
  const [customerCpfCnpj, setCustomerCpfCnpj] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [items, setItems] = useState<Item[]>([blankProduct()]);
  const [doctorSubaccountId, setDoctorSubaccountId] = useState('');
  const [splitDrafts, setSplitDrafts] = useState<SplitDraftMap>({});
  const [discountType, setDiscountType] = useState<DiscountType>('NONE');
  const [discountValue, setDiscountValue] = useState('');
  const [nationalShippingAmount, setNationalShippingAmount] = useState('');
  const [internationalShippingAmount, setInternationalShippingAmount] = useState('');
  const [canfyShippingAmount, setCanfyShippingAmount] = useState('');
  const [maxInstallments, setMaxInstallments] = useState(1);
  const [expiresAt, setExpiresAt] = useState('');
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');

  const charges = useQuery<PageResponse>({
    queryKey: ['charges', page, debouncedSearch, status],
    queryFn: () =>
      api
        .get('/charges', {
          params: {
            page,
            limit: 20,
            search: debouncedSearch || undefined,
            orderStatus: status || undefined,
            // a listagem não usa QR Code/copia-e-cola nem o array de pagamentos
            compact: true,
          },
        })
        .then((response) => response.data),
    // troca de página/filtro mantém a tabela anterior até a nova chegar
    placeholderData: keepPreviousData,
  });

  // Dados do formulário: só são carregados quando o formulário é aberto.
  const subaccounts = useQuery<{ data: Subaccount[] }>({
    queryKey: ['subaccounts-active'],
    queryFn: () =>
      api
        .get('/subaccounts', {
          // o seletor não exibe o status Asaas: evita consultá-lo a cada abertura
          params: { limit: 100, active: true, includeAsaasStatus: false },
        })
        .then((response) => response.data),
    enabled: showForm,
  });

  const productQuery = useQuery<{ data: Product[] }>({
    queryKey: ['products-active'],
    queryFn: () =>
      api
        .get('/products', { params: { limit: 200, active: true, eligible: true } })
        .then((response) => response.data),
    enabled: showForm,
  });

  // Carregado de imediato: a validade padrão do link é calculada no clique em
  // "Nova Cobrança".
  const settingsQuery = useQuery<Setting[]>({
    queryKey: ['settings-charge-form'],
    queryFn: () => api.get('/settings').then((response) => response.data),
  });
  // Os percentuais e o frete padrão só são confiáveis depois que /settings
  // respondeu com sucesso. Enquanto a consulta estiver pendente ou tiver
  // falhado, os valores abaixo são apenas os padrões embutidos e a cobrança
  // NÃO pode ser enviada (nenhum valor financeiro presumido sai do painel).
  const settingsReady = settingsQuery.isSuccess;

  const doctors = useMemo(
    () => subaccounts.data?.data.filter((subaccount) => subaccount.type === 'DOCTOR') ?? [],
    [subaccounts.data],
  );
  const suppliers = useMemo(
    () => subaccounts.data?.data.filter((subaccount) => subaccount.type === 'SUPPLIER') ?? [],
    [subaccounts.data],
  );
  const products = useMemo(() => productQuery.data?.data ?? [], [productQuery.data]);
  const suppliersById = useMemo(
    () => new Map(suppliers.map((supplier) => [supplier.id, supplier])),
    [suppliers],
  );

  const itemFulfillment = (item: Item): PreviewFulfillment | null =>
    item.canfy ? 'CANFY' : (suppliersById.get(item.supplierSubaccountId)?.fulfillmentType ?? null);

  const settingValue = (key: string) =>
    settingsQuery.data?.find((entry) => entry.key === key)?.value;

  const setting = (key: string, fallback: number) => {
    const parsed = Number(settingValue(key));
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  // A opção Canfy só é oferecida com a modalidade ativada no backend.
  const canfyEnabled = settingValue('canfy_fulfillment_enabled')?.trim() === 'true';

  const supplierDefaultPct = setting('product_supplier_percentage', 70);
  const productDoctorDefaultPct = setting('product_doctor_percentage', 5);
  const consultationDoctorDefaultPct = setting('consultation_doctor_percentage', 85);
  const internationalShippingDefault = setting('international_shipping_default', 150);

  // Vazio = não informado; "0" = zero explícito (o padrão internacional só vale
  // quando o campo fica vazio).
  const nationalShippingField = parseShippingField(nationalShippingAmount);
  const internationalShippingField = parseShippingField(internationalShippingAmount);
  const canfyShippingField = parseShippingField(canfyShippingAmount);
  const shippingValue = (field: ShippingFieldParse) =>
    field.kind === 'value' ? field.value : undefined;

  // Mesmas regras do backend, em centavos exatos (ver lib/charge-preview.ts).
  const preview = computeChargePreview({
    orderKind,
    items: items.map((item) => ({
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      fulfillment: orderKind === 'PRODUCT' ? itemFulfillment(item) : null,
      supplierId: orderKind === 'PRODUCT' && !item.canfy ? item.supplierSubaccountId || null : null,
    })),
    doctorId: doctorSubaccountId || null,
    splitDrafts,
    percentages: {
      productSupplier: supplierDefaultPct,
      productDoctor: productDoctorDefaultPct,
      consultationDoctor: consultationDoctorDefaultPct,
    },
    shipping: {
      national: shippingValue(nationalShippingField),
      international: shippingValue(internationalShippingField),
      canfy: shippingValue(canfyShippingField),
      internationalDefault: internationalShippingDefault,
    },
    discount: { type: discountType, value: discountValue || 0 },
  });

  const { subtotal, hasNational, hasInternational, hasCanfy } = preview;
  const shipping = preview.shipping.total;
  const canfyShipping = preview.shipping.canfy;

  const splitRows: SplitRow[] = preview.splits.map((split) => ({
    id: split.id,
    name:
      split.recipientType === 'DOCTOR'
        ? doctors.find((doctor) => doctor.id === split.id)?.name || 'Médico'
        : suppliers.find((supplier) => supplier.id === split.id)?.name || 'Fornecedor',
    recipientType: split.recipientType,
    basis: split.basis,
    defaultPercentage: split.defaultPercentage,
    shippingAmount: split.shippingValue,
  }));

  const computedSplits = preview.splits.map((split, index) => ({
    ...splitRows[index],
    draft: splitDrafts[split.id] ?? {
      mode: 'PERCENTAGE' as const,
      value: String(split.defaultPercentage),
    },
    rawValue: split.rawValue,
    commercialValue: split.commercialValue,
    shippingValue: split.shippingValue,
    calculatedValue: split.calculatedValue,
  }));

  // Remove rascunhos de destinatários que deixaram a cobrança (ex.: item que
  // passou a ser Canfy), para não reaparecerem com valores antigos.
  const splitRowIdsKey = splitRows.map((row) => row.id).join('|');
  useEffect(() => {
    const activeIds = new Set(splitRowIdsKey ? splitRowIdsKey.split('|') : []);
    setSplitDrafts((current) => {
      const stale = Object.keys(current).filter((id) => !activeIds.has(id));
      if (stale.length === 0) return current;
      const next = { ...current };
      stale.forEach((id) => delete next[id]);
      return next;
    });
  }, [splitRowIdsKey]);

  const commercialDistributed = preview.commercialDistributed;
  const maxDiscountWithoutReducingSplits = preview.maxDiscount;
  const discountRaw = Number(discountValue) || 0;
  const discountAmount = preview.discountAmount;
  const total = preview.total;
  const mainValue = preview.mainValue;

  const reset = () => {
    setShowForm(false);
    setOrderKind('PRODUCT');
    setCustomerName('');
    setCustomerCpfCnpj('');
    setCustomerEmail('');
    setCustomerPhone('');
    setItems([blankProduct()]);
    setDoctorSubaccountId('');
    setSplitDrafts({});
    setDiscountType('NONE');
    setDiscountValue('');
    setNationalShippingAmount('');
    setInternationalShippingAmount('');
    setCanfyShippingAmount('');
    setMaxInstallments(1);
    setExpiresAt('');
    setDescription('');
    setNotes('');
  };

  const changeKind = (kind: OrderKind) => {
    setOrderKind(kind);
    setItems([kind === 'PRODUCT' ? blankProduct() : blankConsultation()]);
    setSplitDrafts({});
    setDiscountType('NONE');
    setDiscountValue('');
    setNationalShippingAmount('');
    setInternationalShippingAmount('');
    setCanfyShippingAmount('');
  };

  const updateItem = (index: number, patch: Partial<Item>) => {
    setItems((list) =>
      list.map((item, itemIndex) => (itemIndex === index ? { ...item, ...patch } : item)),
    );
  };

  const selectProduct = (index: number, id: string) => {
    if (!id) {
      updateItem(index, {
        productId: '',
        productName: '',
        unitPrice: '',
        supplierSubaccountId: '',
        productType: '',
        canfy: false,
      });
      return;
    }

    const product = products.find((entry) => entry.id === id);
    if (!product) return;

    updateItem(index, {
      productId: product.id,
      productName: product.name,
      unitPrice: product.priceBrl == null ? '' : String(product.priceBrl),
      supplierSubaccountId: product.supplierSubaccountId || '',
      productType: product.productType || '',
      // Produto do catálogo nunca é Canfy.
      canfy: false,
    });
  };

  const getSplitDraft = (row: SplitRow): SplitDraft =>
    splitDrafts[row.id] ?? {
      mode: 'PERCENTAGE',
      value: String(row.defaultPercentage),
    };

  const updateSplitDraft = (row: SplitRow, patch: Partial<SplitDraft>) => {
    setSplitDrafts((current) => ({
      ...current,
      [row.id]: {
        ...(current[row.id] ?? {
          mode: 'PERCENTAGE',
          value: String(row.defaultPercentage),
        }),
        ...patch,
      },
    }));
  };

  const changeSplitMode = (row: SplitRow, mode: SplitCalculationType) => {
    const current = getSplitDraft(row);
    if (current.mode === mode) return;

    const rawValue = Number(current.value) || 0;
    const currentPayout =
      current.mode === 'PERCENTAGE' ? (row.basis * rawValue) / 100 : rawValue;
    const nextValue =
      mode === 'PERCENTAGE'
        ? row.basis > 0
          ? (currentPayout / row.basis) * 100
          : 0
        : currentPayout;

    updateSplitDraft(row, { mode, value: inputNumber(nextValue) });
  };

  const copy = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success('Link copiado');
    } catch {
      toast.error('Não foi possível copiar automaticamente');
    }
  }, []);

  const create = useMutation({
    mutationFn: (payload: Record<string, unknown>) => api.post('/charges', payload),
    onSuccess: (response) => {
      setCreatedLink(response.data.checkoutUrl || '');
      toast.success('Pedido criado sem criar pagamento no Asaas');
      reset();
      void invalidateFinancialData(queryClient);
    },
    onError: (error: unknown) => {
      toast.error(apiErrorMessage(error, 'Erro ao criar pedido'));
    },
  });

  const submit = () => {
    if (!settingsReady) {
      toast.error(
        'As configurações de repasse e frete não foram carregadas. Tente novamente antes de criar a cobrança.',
      );
      return;
    }

    const cpf = customerCpfCnpj.replace(/\D/g, '');

    if (!customerName.trim() || (cpf.length !== 11 && cpf.length !== 14)) {
      toast.error('Preencha nome e um CPF/CNPJ válido');
      return;
    }
    if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      toast.error('Email inválido');
      return;
    }
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item.productId && !item.productName.trim()) {
        toast.error('Informe o item ' + (index + 1));
        return;
      }
      if ((Number(item.unitPrice) || 0) <= 0 || item.quantity < 1) {
        toast.error('Valor ou quantidade inválidos no item ' + (index + 1));
        return;
      }
      if (orderKind === 'PRODUCT' && !item.productType) {
        toast.error('Selecione o tipo de produto do item ' + (index + 1));
        return;
      }
      if (orderKind === 'PRODUCT' && item.canfy) {
        // Item Canfy: sem fornecedor externo; o backend valida a modalidade.
        continue;
      }
      if (orderKind === 'PRODUCT' && !item.supplierSubaccountId) {
        toast.error('Selecione o fornecedor ou a modalidade Canfy do item ' + (index + 1));
        return;
      }
      if (orderKind === 'PRODUCT') {
        const supplier = suppliersById.get(item.supplierSubaccountId);
        if (!supplier) {
          toast.error('O fornecedor do item ' + (index + 1) + ' não está disponível');
          return;
        }
        if (!supplier.fulfillmentType) {
          toast.error(
            'O fornecedor "' +
              supplier.name +
              '" ainda não possui modalidade Nacional/Internacional configurada. ' +
              'Edite a subconta antes de criar a cobrança.',
          );
          return;
        }
      }
    }

    const invalidShipping = [
      hasNational && nationalShippingField.kind === 'invalid' ? 'nacional' : null,
      hasInternational && internationalShippingField.kind === 'invalid' ? 'internacional' : null,
      hasCanfy && canfyShippingField.kind === 'invalid' ? 'Canfy' : null,
    ].find(Boolean);
    if (invalidShipping) {
      toast.error(
        'Frete ' + invalidShipping + ' inválido: informe um valor não negativo com até 2 casas decimais',
      );
      return;
    }

    for (const split of computedSplits) {
      if (!Number.isFinite(split.rawValue) || split.rawValue < 0) {
        toast.error('Repasse inválido para ' + split.name);
        return;
      }
      if (split.draft.mode === 'PERCENTAGE' && split.rawValue > 100) {
        toast.error('O repasse percentual de ' + split.name + ' não pode passar de 100%');
        return;
      }
      if (split.commercialValue > split.basis + 0.005) {
        toast.error(
          'O repasse de ' + split.name + ' não pode ultrapassar sua base de ' + money(split.basis),
        );
        return;
      }
    }

    if (commercialDistributed > subtotal + 0.005) {
      toast.error('A soma dos repasses comerciais não pode ultrapassar o subtotal');
      return;
    }
    if (discountType !== 'NONE' && discountRaw <= 0) {
      toast.error('Informe o desconto');
      return;
    }
    if (discountType === 'PERCENTAGE' && discountRaw > 100) {
      toast.error('Desconto percentual inválido');
      return;
    }
    if (discountAmount > maxDiscountWithoutReducingSplits + 0.005) {
      toast.error(
        'O desconto máximo sem reduzir os repasses desta cobrança é ' +
          money(maxDiscountWithoutReducingSplits),
      );
      return;
    }
    if (total <= 0 || mainValue < -0.005) {
      toast.error('Revise os valores: o pedido deixou a conta principal com valor inválido');
      return;
    }

    create.mutate({
      orderKind,
      customerName: customerName.trim(),
      customerCpfCnpj: cpf,
      customerEmail: customerEmail.trim() || undefined,
      customerPhone: customerPhone.trim() || undefined,
      items: items.map((item) => ({
        productId: item.productId || undefined,
        productName: item.productId ? undefined : item.productName.trim(),
        quantity: item.quantity,
        unitPrice: item.productId ? undefined : Number(item.unitPrice),
        productType:
          orderKind === 'PRODUCT' && !item.productId ? item.productType : undefined,
        supplierSubaccountId:
          orderKind === 'PRODUCT' && !item.productId && !item.canfy
            ? item.supplierSubaccountId
            : undefined,
        fulfillmentType: orderKind === 'PRODUCT' && item.canfy ? 'CANFY' : undefined,
      })),
      splits: computedSplits.map((split) => ({
        subaccountId: split.id,
        calculationType: split.draft.mode,
        value: split.rawValue,
      })),
      doctorSubaccountId: doctorSubaccountId || undefined,
      discountType,
      discountValue: discountType === 'NONE' ? 0 : discountRaw,
      nationalShippingAmount: hasNational ? preview.shipping.national : undefined,
      // Zero explícito é respeitado; vazio usa o padrão configurado.
      internationalShippingAmount: hasInternational ? preview.shipping.international : undefined,
      canfyShippingAmount: hasCanfy ? canfyShipping : undefined,
      maxInstallments,
      expiresAt: expiresAt || undefined,
      description: description.trim() || undefined,
      notes: notes.trim() || undefined,
    });
  };

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.delete('/charges/' + id),
    // Sucesso só é exibido depois da confirmação do servidor.
    onSuccess: () => {
      toast.success('Cobrança cancelada');
      // atualiza a listagem e também dashboard/splits, que dependem do status;
      // a mutação só termina quando a listagem reflete o cancelamento
      return invalidateFinancialData(queryClient);
    },
    onError: (error: unknown) => {
      toast.error(apiErrorMessage(error, 'Erro ao cancelar'));
    },
  });
  const { mutate: cancelCharge } = cancelMutation;
  // Trava síncrona: um segundo clique antes do re-render não dispara outro cancelamento.
  const cancellingRef = useRef(false);
  const cancellingId = cancelMutation.isPending ? (cancelMutation.variables ?? null) : null;

  const cancel = useCallback(
    (charge: Charge) => {
      if (cancellingRef.current) return;
      const confirmed = window.confirm(
        'Cancelar a cobrança de "' +
          charge.customerName +
          '" no valor de ' +
          money(charge.totalAmount ?? charge.value) +
          '?\n\nO link de pagamento deixará de funcionar. Esta ação não pode ser desfeita.',
      );
      if (!confirmed) return;
      cancellingRef.current = true;
      cancelCharge(charge.id, {
        onSettled: () => {
          cancellingRef.current = false;
        },
      });
    },
    [cancelCharge],
  );


  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Cobranças</h1>
          <p className="text-gray-500 mt-1">
            Pedidos com link CanFy; o pagamento nasce somente no checkout
          </p>
        </div>
        <button
          onClick={() => {
            setShowForm((visible) => !visible);
            // Sem as configurações carregadas a validade fica em branco e o
            // backend aplica o padrão configurado.
            if (!expiresAt && settingsReady) {
              setExpiresAt(futureDate(setting('charge_link_expiration_days', 7)));
            }
          }}
          className="flex items-center gap-2 bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700"
        >
          <Plus size={20} />
          Nova Cobrança
        </button>
      </div>

      {createdLink && (
        <div className="bg-green-50 border border-green-200 rounded-xl p-4 flex justify-between gap-3 items-center">
          <div className="min-w-0">
            <div className="font-semibold text-green-900">Link criado</div>
            <div className="text-sm text-green-800 break-all">{createdLink}</div>
          </div>
          <button
            onClick={() => copy(createdLink)}
            className="shrink-0 flex items-center gap-2 border rounded-lg bg-white px-3 py-2 text-sm"
          >
            <ClipboardCopy size={16} />
            Copiar
          </button>
        </div>
      )}

      {showForm && (
        <div className="bg-white rounded-xl border p-6 space-y-6">
          <div className="flex justify-between">
            <div>
              <h2 className="text-lg font-semibold">Nova Cobrança</h2>
              <p className="text-sm text-gray-500">
                Cria o pedido e trava os valores/repasses antes do checkout.
              </p>
            </div>
            <button onClick={reset}>
              <X size={20} />
            </button>
          </div>

          {settingsQuery.isError ? (
            <QueryError
              className="rounded-lg border border-red-200 bg-red-50"
              message="Não foi possível carregar as configurações de repasse e frete. A criação de cobranças fica bloqueada para não enviar valores presumidos."
              onRetry={() => void settingsQuery.refetch()}
              retrying={settingsQuery.isFetching}
            />
          ) : (
            !settingsReady && (
              <p role="status" className="rounded-lg bg-gray-50 p-3 text-sm text-gray-500">
                Carregando configurações de repasse e frete... O envio será liberado em seguida.
              </p>
            )
          )}

          {subaccounts.isError || productQuery.isError ? (
            <QueryError
              className="rounded-lg border border-red-200 bg-red-50"
              message="Não foi possível carregar produtos, fornecedores ou médicos para o formulário."
              onRetry={() => {
                if (subaccounts.isError) void subaccounts.refetch();
                if (productQuery.isError) void productQuery.refetch();
              }}
              retrying={subaccounts.isFetching || productQuery.isFetching}
            />
          ) : (
            (subaccounts.isLoading || productQuery.isLoading) && (
              <p role="status" className="rounded-lg bg-gray-50 p-3 text-sm text-gray-500">
                Carregando produtos, fornecedores e médicos...
              </p>
            )
          )}

          <div className="inline-flex border rounded-lg overflow-hidden">
            <button
              onClick={() => changeKind('PRODUCT')}
              className={
                'px-4 py-2 text-sm ' +
                (orderKind === 'PRODUCT' ? 'bg-blue-600 text-white' : '')
              }
            >
              Produto
            </button>
            <button
              onClick={() => changeKind('CONSULTATION')}
              className={
                'px-4 py-2 text-sm ' +
                (orderKind === 'CONSULTATION' ? 'bg-blue-600 text-white' : '')
              }
            >
              Consulta
            </button>
          </div>

          <section className="border-t pt-5">
            <h3 className="font-semibold mb-3">Cliente</h3>
            <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-3">
              <input
                className="border rounded-lg px-3 py-2 text-sm"
                placeholder="Nome *"
                value={customerName}
                onChange={(event) => setCustomerName(event.target.value)}
              />
              <input
                className="border rounded-lg px-3 py-2 text-sm"
                placeholder="CPF/CNPJ *"
                value={customerCpfCnpj}
                onChange={(event) => setCustomerCpfCnpj(event.target.value)}
              />
              <input
                className="border rounded-lg px-3 py-2 text-sm"
                placeholder="Email"
                value={customerEmail}
                onChange={(event) => setCustomerEmail(event.target.value)}
              />
              <input
                className="border rounded-lg px-3 py-2 text-sm"
                placeholder="Telefone"
                value={customerPhone}
                onChange={(event) => setCustomerPhone(event.target.value)}
              />
            </div>
          </section>

          <section className="border-t pt-5 space-y-3">
            <div className="flex justify-between">
              <div>
                <h3 className="font-semibold">Itens</h3>
                <p className="text-xs text-gray-500">O total é calculado pelos itens.</p>
              </div>
              <button
                onClick={() =>
                  setItems((list) => [
                    ...list,
                    orderKind === 'PRODUCT' ? blankProduct() : blankConsultation(),
                  ])
                }
                className="bg-gray-100 rounded-lg px-3 py-1.5 text-sm"
              >
                + Item
              </button>
            </div>

            {items.map((item, index) => {
              const catalog = products.find((product) => product.id === item.productId);
              return (
                <div key={index} className="border rounded-xl bg-gray-50 p-4 space-y-3">
                  <div className="flex justify-between">
                    <strong className="text-sm">Item {index + 1}</strong>
                    {items.length > 1 && (
                      <button
                        onClick={() =>
                          setItems((list) => list.filter((_, itemIndex) => itemIndex !== index))
                        }
                        className="text-red-500"
                      >
                        <Trash2 size={17} />
                      </button>
                    )}
                  </div>

                  {orderKind === 'PRODUCT' && (
                    <select
                      className="w-full border rounded-lg px-3 py-2 text-sm bg-white"
                      value={item.productId}
                      onChange={(event) => selectProduct(index, event.target.value)}
                    >
                      <option value="">Item avulso / manual</option>
                      {products.map((product) => (
                        <option key={product.id} value={product.id}>
                          {product.name}
                          {product.sku ? ' — ' + product.sku : ''}
                        </option>
                      ))}
                    </select>
                  )}

                  <div className="grid md:grid-cols-2 xl:grid-cols-6 gap-3">
                    <input
                      className="border rounded-lg px-3 py-2 text-sm xl:col-span-2"
                      placeholder="Nome *"
                      disabled={Boolean(catalog)}
                      value={item.productName}
                      onChange={(event) =>
                        updateItem(index, { productName: event.target.value })
                      }
                    />
                    <input
                      className="border rounded-lg px-3 py-2 text-sm"
                      type="number"
                      min={1}
                      value={item.quantity}
                      onChange={(event) =>
                        updateItem(index, {
                          quantity: Math.max(1, Number(event.target.value) || 1),
                        })
                      }
                    />
                    <input
                      className="border rounded-lg px-3 py-2 text-sm"
                      type="number"
                      min="0.01"
                      step="0.01"
                      placeholder="Valor unitário *"
                      value={item.unitPrice}
                      onChange={(event) =>
                        updateItem(index, { unitPrice: event.target.value })
                      }
                    />
                    {orderKind === 'PRODUCT' && (
                      <>
                        <select
                          className="border rounded-lg px-3 py-2 text-sm bg-white disabled:bg-gray-100 disabled:text-gray-600"
                          disabled={Boolean(catalog)}
                          value={item.productType}
                          onChange={(event) =>
                            updateItem(index, {
                              productType: event.target.value as ProductType | '',
                            })
                          }
                        >
                          <option value="">Tipo de produto *</option>
                          <option value="OIL">Óleo</option>
                          <option value="GUMMY">Gummy</option>
                          <option value="CAPSULE">Cápsula</option>
                          <option value="CREAM">Creme</option>
                          <option value="NASAL_SPRAY">Spray nasal</option>
                        </select>
                        <select
                          className="border rounded-lg px-3 py-2 text-sm disabled:bg-gray-100 disabled:text-gray-600"
                          disabled={Boolean(catalog)}
                          value={item.canfy ? CANFY_OPTION : item.supplierSubaccountId}
                          onChange={(event) =>
                            updateItem(
                              index,
                              event.target.value === CANFY_OPTION
                                ? { canfy: true, supplierSubaccountId: '' }
                                : { canfy: false, supplierSubaccountId: event.target.value },
                            )
                          }
                        >
                          <option value="">Fornecedor *</option>
                          {(canfyEnabled || item.canfy) && !catalog && (
                            <option value={CANFY_OPTION}>Canfy — sem fornecedor externo</option>
                          )}
                          <optgroup label="Fornecedores">
                            {suppliers.map((supplier) => (
                              <option key={supplier.id} value={supplier.id}>
                                {supplier.name}
                                {!supplier.fulfillmentType ? ' — modalidade pendente' : ''}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <div className="text-xs text-gray-500">
                      {item.canfy && !catalog
                        ? 'Modalidade: Canfy (sem fornecedor externo, conta principal)'
                        : catalog?.supplier?.fulfillmentType === 'NATIONAL'
                        ? 'Modalidade: 🇧🇷 Nacional'
                        : catalog?.supplier?.fulfillmentType === 'INTERNATIONAL'
                          ? 'Modalidade: 🌎 Internacional'
                          : ''}
                    </div>
                    <div>
                      Total do item:{' '}
                      <strong>{money((Number(item.unitPrice) || 0) * item.quantity)}</strong>
                    </div>
                  </div>
                </div>
              );
            })}
          </section>

          <section className="border-t pt-5 grid md:grid-cols-3 gap-3">
            <select
              className="border rounded-lg px-3 py-2 text-sm"
              value={doctorSubaccountId}
              onChange={(event) => setDoctorSubaccountId(event.target.value)}
            >
              <option value="">Sem médico (sem split)</option>
              {doctors.map((doctor) => (
                <option key={doctor.id} value={doctor.id}>
                  {doctor.name}
                </option>
              ))}
            </select>
            <select
              className="border rounded-lg px-3 py-2 text-sm"
              value={maxInstallments}
              onChange={(event) => setMaxInstallments(Number(event.target.value))}
            >
              {Array.from({ length: 12 }, (_, index) => index + 1).map((installments) => (
                <option key={installments} value={installments}>
                  até {installments}x
                </option>
              ))}
            </select>
            <input
              className="border rounded-lg px-3 py-2 text-sm"
              type="date"
              min={futureDate(1)}
              value={expiresAt}
              onChange={(event) => setExpiresAt(event.target.value)}
            />
          </section>

          <section className="border-t pt-5 space-y-3">
            <div>
              <h3 className="font-semibold">Repasses desta cobrança</h3>
              <p className="text-xs text-gray-500 mt-1">
                Ajuste cada destinatário em % ou R$. Os percentuais de fornecedor usam
                apenas os itens daquele fornecedor; o médico usa o subtotal e é opcional.
                Os fretes Nacional e Internacional são somados ao repasse do(s)
                fornecedor(es); o frete Canfy permanece na conta principal. Itens Canfy
                não geram repasse a fornecedor.
              </p>
            </div>

            {splitRows.length === 0 ? (
              <div className="rounded-lg bg-gray-50 p-3 text-sm text-gray-500">
                {orderKind !== 'PRODUCT'
                  ? 'Médico opcional. Sem seleção, não haverá split médico.'
                  : items.every((item) => item.canfy || item.supplierSubaccountId)
                    ? 'Nenhum repasse a terceiros nesta cobrança.'
                    : 'Selecione o fornecedor ou a modalidade Canfy do(s) item(ns). O médico é opcional.'}
              </div>
            ) : (
              <div className="space-y-2">
                {splitRows.map((row) => {
                  const draft = getSplitDraft(row);
                  const current = computedSplits.find((split) => split.id === row.id);
                  return (
                    <div
                      key={row.id}
                      className="grid lg:grid-cols-[minmax(220px,1fr)_150px_160px_180px] gap-3 items-center rounded-xl border bg-gray-50 p-3"
                    >
                      <div>
                        <div
                          className={
                            'font-medium text-sm ' +
                            (row.recipientType === 'DOCTOR'
                              ? 'text-blue-700'
                              : 'text-orange-700')
                          }
                        >
                          {row.name}
                        </div>
                        <div className="text-xs text-gray-500">
                          {row.recipientType === 'DOCTOR' ? 'Médico' : 'Fornecedor'} · base{' '}
                          {money(row.basis)}
                          {row.shippingAmount > 0 ? ' · frete ' + money(row.shippingAmount) : ''}
                        </div>
                      </div>

                      <div className="flex rounded-lg border overflow-hidden bg-white">
                        <button
                          type="button"
                          onClick={() => changeSplitMode(row, 'PERCENTAGE')}
                          className={
                            'flex-1 px-3 py-2 text-sm ' +
                            (draft.mode === 'PERCENTAGE'
                              ? 'bg-blue-600 text-white'
                              : 'text-gray-600')
                          }
                        >
                          %
                        </button>
                        <button
                          type="button"
                          onClick={() => changeSplitMode(row, 'FIXED')}
                          className={
                            'flex-1 px-3 py-2 text-sm ' +
                            (draft.mode === 'FIXED'
                              ? 'bg-blue-600 text-white'
                              : 'text-gray-600')
                          }
                        >
                          R$
                        </button>
                      </div>

                      <div className="relative">
                        <input
                          className="w-full border rounded-lg px-3 py-2 pr-9 text-sm bg-white"
                          type="number"
                          min="0"
                          max={draft.mode === 'PERCENTAGE' ? 100 : undefined}
                          step="0.01"
                          value={draft.value}
                          onChange={(event) =>
                            updateSplitDraft(row, { value: event.target.value })
                          }
                        />
                        <span className="absolute right-3 top-2 text-sm text-gray-400">
                          {draft.mode === 'PERCENTAGE' ? '%' : 'R$'}
                        </span>
                      </div>

                      <div className="text-sm lg:text-right">
                        Repasse:{' '}
                        <strong
                          className={
                            row.recipientType === 'DOCTOR'
                              ? 'text-blue-700'
                              : 'text-orange-700'
                          }
                        >
                          {money(current?.calculatedValue || 0)}
                        </strong>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="border-t pt-5 grid md:grid-cols-2 xl:grid-cols-4 gap-3">
            <select
              className="border rounded-lg px-3 py-2 text-sm"
              value={discountType}
              onChange={(event) => setDiscountType(event.target.value as DiscountType)}
            >
              <option value="NONE">Sem desconto</option>
              <option value="PERCENTAGE">Desconto %</option>
              <option value="FIXED">Desconto R$</option>
            </select>

            <div>
              <input
                className="w-full border rounded-lg px-3 py-2 text-sm"
                disabled={discountType === 'NONE'}
                type="number"
                min="0"
                step="0.01"
                value={discountValue}
                onChange={(event) => setDiscountValue(event.target.value)}
                placeholder="Desconto"
              />
              <p className="text-xs text-gray-500 mt-1">
                Máx. sem reduzir repasses: {money(maxDiscountWithoutReducingSplits)}
              </p>
            </div>

            {hasNational && (
              <input
                className="border rounded-lg px-3 py-2 text-sm"
                type="number"
                min="0"
                step="0.01"
                value={nationalShippingAmount}
                onChange={(event) => setNationalShippingAmount(event.target.value)}
                placeholder="Frete nacional R$"
              />
            )}

            {hasInternational && (
              <input
                className="border rounded-lg px-3 py-2 text-sm"
                type="number"
                min="0"
                step="0.01"
                value={internationalShippingAmount}
                onChange={(event) => setInternationalShippingAmount(event.target.value)}
                placeholder={
                  'Frete internacional (padrão ' +
                  money(internationalShippingDefault) +
                  ')'
                }
              />
            )}

            {hasCanfy && (
              <input
                className="border rounded-lg px-3 py-2 text-sm"
                type="number"
                min="0"
                step="0.01"
                value={canfyShippingAmount}
                onChange={(event) => setCanfyShippingAmount(event.target.value)}
                placeholder="Frete Canfy R$ (padrão R$ 0,00)"
                title="O frete Canfy permanece integralmente na conta principal"
              />
            )}
          </section>

          <section className="border-t pt-5 grid md:grid-cols-2 gap-3">
            <input
              className="border rounded-lg px-3 py-2 text-sm"
              placeholder="Descrição"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
            <input
              className="border rounded-lg px-3 py-2 text-sm"
              placeholder="Observações internas"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
          </section>

          <section className="border-t pt-5">
            <h3 className="font-semibold mb-3">Resumo</h3>
            <div className="bg-gray-50 rounded-xl p-4 grid lg:grid-cols-2 gap-5 text-sm">
              <div className="space-y-2">
                <div className="flex justify-between">
                  <span>Subtotal</span>
                  <strong>{money(subtotal)}</strong>
                </div>
                <div className="flex justify-between text-red-600">
                  <span>Desconto</span>
                  <strong>- {money(discountAmount)}</strong>
                </div>
                <div className="flex justify-between">
                  <span>Frete</span>
                  <strong>{money(shipping)}</strong>
                </div>
                {hasCanfy && (
                  <div className="flex justify-between text-xs text-gray-500">
                    <span>Frete Canfy (fica na conta principal)</span>
                    <span>{money(canfyShipping)}</span>
                  </div>
                )}
                <div className="flex justify-between border-t pt-2 text-base">
                  <span>Total</span>
                  <strong>{money(total)}</strong>
                </div>
              </div>

              <div className="space-y-2">
                {computedSplits.map((split) => (
                  <div
                    key={split.id}
                    className={
                      'flex justify-between ' +
                      (split.recipientType === 'DOCTOR'
                        ? 'text-blue-700'
                        : 'text-orange-700')
                    }
                  >
                    <span>
                      {split.name} (
                      {split.draft.mode === 'PERCENTAGE'
                        ? inputNumber(split.rawValue) + '%'
                        : money(split.rawValue) + ' fixo'}
                      )
                      {split.shippingValue > 0
                        ? ' + ' + money(split.shippingValue) + ' frete'
                        : ''}
                    </span>
                    <strong>{money(split.calculatedValue)}</strong>
                  </div>
                ))}
                <div
                  className={
                    'flex justify-between border-t pt-2 ' +
                    (mainValue < -0.005 ? 'text-red-700' : 'text-green-700')
                  }
                >
                  <span>CanFy / conta principal</span>
                  <strong>{money(mainValue)}</strong>
                </div>
                <p className="text-xs text-gray-500">
                  Os fretes Nacional e Internacional vão integralmente ao(s) fornecedor(es).
                  Se houver mais de um fornecedor na mesma modalidade de envio, o frete é
                  rateado pelo valor dos itens. O frete Canfy permanece na conta principal.
                  O desconto reduz apenas a margem da CanFy.
                </p>
              </div>
            </div>
          </section>

          <div className="flex items-center justify-end gap-3">
            {!settingsReady && (
              <span className="text-sm text-red-600">
                {settingsQuery.isError
                  ? 'Envio bloqueado: configurações de repasse e frete não carregadas.'
                  : 'Aguardando configurações de repasse e frete...'}
              </span>
            )}
            <button onClick={reset} className="px-4 py-2">
              Cancelar
            </button>
            <button
              onClick={submit}
              disabled={create.isPending || !settingsReady}
              className="bg-blue-600 text-white rounded-lg px-6 py-2 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {create.isPending ? 'Criando...' : 'Criar pedido e link'}
            </button>
          </div>
        </div>
      )}

      <div className="flex gap-3 flex-col md:flex-row">
        <input
          className="border rounded-lg px-3 py-2 text-sm md:w-80"
          placeholder="Buscar cliente ou CPF/CNPJ"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(1);
          }}
        />
        <select
          className="border rounded-lg px-3 py-2 text-sm"
          value={status}
          onChange={(event) => {
            setStatus(event.target.value);
            setPage(1);
          }}
        >
          <option value="">Todos os status</option>
          <option value="READY">Pronto</option>
          <option value="PENDING_PAYMENT">Aguardando pagamento</option>
          <option value="PAID">Pago</option>
          <option value="EXPIRED">Expirado</option>
          <option value="CANCELLED">Cancelado</option>
          <option value="REFUNDED">Estornado</option>
        </select>
      </div>

      <ChargesTable
        data={charges.data}
        isLoading={charges.isLoading}
        isError={charges.isError}
        isFetching={charges.isFetching}
        onRetry={charges.refetch}
        page={page}
        onPageChange={setPage}
        onCopy={copy}
        onCancel={cancel}
        cancellingId={cancellingId}
      />
    </div>
  );
}

type ChargesTableProps = {
  data: PageResponse | undefined;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
  page: number;
  onPageChange: (page: number) => void;
  onCopy: (value: string) => void;
  onCancel: (charge: Charge) => void;
  /** Cobrança com cancelamento em andamento (null = nenhuma). */
  cancellingId: string | null;
};

/**
 * Tabela de cobranças isolada e memoizada: digitar no formulário de nova
 * cobrança (que vive no mesmo componente de página) não re-renderiza a tabela.
 */
const ChargesTable = memo(function ChargesTable({
  data,
  isLoading,
  isError,
  isFetching,
  onRetry,
  page,
  onPageChange,
  onCopy,
  onCancel,
  cancellingId,
}: ChargesTableProps) {
  return (
    <>
        <div className="bg-white rounded-xl border overflow-x-auto">
          <table className="w-full min-w-[1050px]">
            <thead className="bg-gray-50 border-b">
              <tr>
                {[
                  'Tipo',
                  'Cliente',
                  'Valor',
                  'Pagamento',
                  'Validade / venc.',
                  'Splits',
                  'Status',
                  'Ações',
                ].map((heading) => (
                  <th
                    key={heading}
                    className="text-left px-4 py-3 text-sm font-medium text-gray-500"
                  >
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              {isLoading ? (
                <tr>
                  <td colSpan={8} className="text-center py-8">
                    Carregando...
                  </td>
                </tr>
              ) : isError ? (
                <tr>
                  <td colSpan={8}>
                    <QueryError
                      message="Não foi possível carregar as cobranças."
                      onRetry={onRetry}
                      retrying={isFetching}
                    />
                  </td>
                </tr>
              ) : data?.data.length === 0 ? (
                <tr>
                  <td colSpan={8} className="text-center py-8">
                    Nenhuma cobrança
                  </td>
                </tr>
              ) : (
                data?.data.map((charge) => {
                  const newSplits = groupedSplits(charge);
                  const displayStatus = charge.orderStatus || charge.status;
                  const paymentType = charge.latestPayment?.billingType || charge.billingType;
                  const canCancel =
                    ['READY', 'PENDING_PAYMENT'].includes(displayStatus) ||
                    (!charge.orderKind && ['PENDING', 'OVERDUE'].includes(charge.status));

                  return (
                    <tr key={charge.id} className="align-top hover:bg-gray-50">
                      <td className="px-4 py-3">
                        <span
                          className={
                            'text-xs rounded-full px-2 py-1 ' +
                            (charge.orderKind === 'PRODUCT'
                              ? 'bg-emerald-100 text-emerald-800'
                              : charge.orderKind === 'CONSULTATION'
                                ? 'bg-blue-100 text-blue-800'
                                : 'bg-gray-100')
                          }
                        >
                          {charge.orderKind === 'PRODUCT'
                            ? 'Produto'
                            : charge.orderKind === 'CONSULTATION'
                              ? 'Consulta'
                              : 'Legado'}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-sm">{charge.customerName}</div>
                        <div className="text-xs text-gray-400 max-w-[220px] truncate">
                          {charge.description}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-semibold text-sm">
                        {money(charge.totalAmount ?? charge.value)}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600">
                        {charge.orderKind && !charge.latestPayment
                          ? 'Checkout CanFy'
                          : billingLabel[paymentType] || paymentType || '—'}
                        {charge.maxInstallments > 1 && (
                          <div className="text-xs">até {charge.maxInstallments}x</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {date(charge.orderKind ? charge.expiresAt : charge.dueDate)}
                      </td>
                      <td className="px-4 py-3 text-xs min-w-[230px]">
                        {newSplits.length ? (
                          <>
                            {newSplits.map((split) => (
                              <div
                                key={split.id}
                                className={
                                  split.type === 'DOCTOR'
                                    ? 'text-blue-600'
                                    : 'text-orange-600'
                                }
                              >
                                {split.name}: {split.rules.join(' + ')} → {money(split.value)}
                              </div>
                            ))}
                            <div className="text-green-700 font-medium">
                              Principal: {money(charge.mainAccountValue)}
                            </div>
                          </>
                        ) : charge.splits.length ? (
                          <>
                            {charge.splits.map((split) => (
                              <div key={split.id}>
                                {split.subaccount.name}:{' '}
                                {split.fixedValue != null
                                  ? money(split.fixedValue)
                                  : Number(split.percentage || 0) + '%'}
                              </div>
                            ))}
                            <div className="text-green-700">
                              Principal: {charge.mainAccountPercentage}%
                            </div>
                          </>
                        ) : (
                          <div className="text-green-700">100% Conta Principal</div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={
                            'text-xs rounded-full px-2 py-1 ' +
                            (statusClass[displayStatus] || 'bg-gray-100')
                          }
                        >
                          {statusLabel[displayStatus] || displayStatus}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <div className="flex flex-wrap gap-2">
                          {charge.checkoutUrl && (
                            <button
                              onClick={() => onCopy(charge.checkoutUrl!)}
                              className="text-blue-600"
                            >
                              Copiar link
                            </button>
                          )}
                          {!charge.orderKind && charge.invoiceUrl && (
                            <a
                              href={charge.invoiceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="text-blue-500"
                            >
                              Link Asaas
                            </a>
                          )}
                          {canCancel && (
                            <button
                              onClick={() => onCancel(charge)}
                              disabled={cancellingId !== null}
                              className="text-red-500 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              {cancellingId === charge.id ? 'Cancelando...' : 'Cancelar'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {data && data.totalPages > 1 && (
          <div className="flex justify-center gap-2">
            {Array.from({ length: data.totalPages }, (_, index) => index + 1).map(
              (pageNumber) => (
                <button
                  key={pageNumber}
                  onClick={() => onPageChange(pageNumber)}
                  className={
                    'px-3 py-1 rounded-lg text-sm ' +
                    (pageNumber === page ? 'bg-blue-600 text-white' : 'bg-gray-100')
                  }
                >
                  {pageNumber}
                </button>
              ),
            )}
          </div>
        )}
    </>
  );
});
