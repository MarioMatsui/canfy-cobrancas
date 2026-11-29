import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { sumSplitResultsByReceiver } from '../splits/split-revenue';

@Injectable()
export class DashboardService {
  constructor(private prisma: PrismaService) {}

  async getOverview() {
    // Todas as consultas sao independentes: executadas em paralelo.
    const [
      totalCharges,
      customCharges,
      reusableCharges,
      paidCharges,
      pendingCharges,
      overdueCharges,
      totalSubaccounts,
      totalDoctors,
      totalSuppliers,
      // Fase de transição: os fluxos atuais de criação/sincronização ainda gravam
      // status/value/netValue nos campos legados de Charge. Enquanto esses fluxos não
      // forem migrados integralmente para Payment, o dashboard deve continuar lendo
      // esses campos para não perder cobranças novas nem quebrar o histórico.
      totalValue,
      paidValue,
      // Receita distribuída para médicos
      doctorRevenue,
      // Receita distribuída para fornecedores
      supplierRevenue,
      // Receita da conta principal = valor líquido (após taxas) - splits reais
      totalSplitValue,
    ] = await Promise.all([
      this.prisma.charge.count(),
      this.prisma.charge.count({ where: { chargeType: 'CUSTOM' } }),
      this.prisma.charge.count({ where: { chargeType: 'REUSABLE' } }),
      this.prisma.charge.count({ where: { status: { in: ['CONFIRMED', 'RECEIVED'] } } }),
      this.prisma.charge.count({ where: { status: 'PENDING' } }),
      this.prisma.charge.count({ where: { status: 'OVERDUE' } }),
      this.prisma.subaccount.count({ where: { active: true } }),
      this.prisma.subaccount.count({ where: { type: 'DOCTOR', active: true } }),
      this.prisma.subaccount.count({ where: { type: 'SUPPLIER', active: true } }),
      this.prisma.charge.aggregate({ _sum: { value: true } }),
      this.prisma.charge.aggregate({
        where: { status: { in: ['CONFIRMED', 'RECEIVED'] } },
        _sum: { value: true, netValue: true },
      }),
      this.prisma.splitResult.aggregate({
        where: {
          status: 'COMPLETED',
          receiver: { type: 'DOCTOR' },
        },
        _sum: { value: true },
      }),
      this.prisma.splitResult.aggregate({
        where: {
          status: 'COMPLETED',
          receiver: { type: 'SUPPLIER' },
        },
        _sum: { value: true },
      }),
      this.prisma.splitResult.aggregate({
        where: { status: 'COMPLETED' },
        _sum: { value: true },
      }),
    ]);

    // Usa netValue (descontando taxas Asaas) se disponível, senão usa value bruto
    const paidNetValue = Number(paidValue._sum.netValue || paidValue._sum.value || 0);
    const mainAccountRevenue = paidNetValue - Number(totalSplitValue._sum.value || 0);

    return {
      charges: {
        total: totalCharges,
        customCount: customCharges,
        reusableCount: reusableCharges,
        paid: paidCharges,
        pending: pendingCharges,
        overdue: overdueCharges,
        totalValue: totalValue._sum.value || 0,
        paidValue: paidValue._sum.value || 0,
      },
      subaccounts: {
        total: totalSubaccounts,
        active: totalSubaccounts,
        doctorCount: totalDoctors,
        supplierCount: totalSuppliers,
      },
      revenue: {
        doctorRevenue: doctorRevenue._sum.value || 0,
        supplierRevenue: supplierRevenue._sum.value || 0,
        mainAccountRevenue,
      },
    };
  }

  async getRevenueBySubaccount(type?: string) {
    const where: Record<string, unknown> = { active: true };
    if (type) where.type = type;

    const subaccounts = await this.prisma.subaccount.findMany({
      where,
      select: {
        id: true,
        name: true,
        type: true,
        balance: true,
        createdAt: true,
        _count: { select: { chargeSplits: true } },
      },
    });

    // Antes, todas as linhas de split_results de cada subconta eram carregadas e
    // somadas em memória. A soma agora é feita no banco (mesmo filtro por status).
    const totals = await sumSplitResultsByReceiver(
      this.prisma,
      subaccounts.map((sub) => sub.id),
    );

    return subaccounts.map((sub) => ({
      id: sub.id,
      name: sub.name,
      type: sub.type,
      balance: sub.balance,
      createdAt: sub.createdAt,
      totalCharges: sub._count.chargeSplits,
      totalReceived: totals.get(sub.id)?.completed ?? 0,
      totalPending: totals.get(sub.id)?.pending ?? 0,
    }));
  }

  async getRecentActivity() {
    const [recentCharges, recentWebhooks] = await Promise.all([
      this.prisma.charge.findMany({
        take: 10,
        orderBy: { createdAt: 'desc' },
        include: {
          splits: {
            include: { subaccount: { select: { name: true, type: true } } },
          },
        },
      }),
      this.prisma.webhookLog.findMany({
        take: 10,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return { recentCharges, recentWebhooks };
  }
}
