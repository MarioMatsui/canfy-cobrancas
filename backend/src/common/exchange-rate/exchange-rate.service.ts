import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

export type UsdBrlQuote = {
  pair: 'USD-BRL';
  /** Effective rate applied to all new charges, including the markup. */
  rate: Prisma.Decimal;
  /** Unmodified AwesomeAPI ask value. */
  marketRate: Prisma.Decimal;
  markup: Prisma.Decimal;
  quotedAt: Date;
  source: 'AWESOME_API';
};

type AwesomeApiResponse = {
  USDBRL?: {
    ask?: string;
    timestamp?: string;
  };
};

@Injectable()
export class ExchangeRateService {
  private readonly logger = new Logger(ExchangeRateService.name);
  private readonly endpoint = 'https://economia.awesomeapi.com.br/json/last/USD-BRL';

  /**
   * Janela do cache usado SOMENTE por leituras de exibição (listagem de produtos
   * e consulta da cotação no painel). Criação de cobrança e API de integração
   * continuam chamando getUsdBrlQuote(), que sempre consulta a cotação ao vivo.
   */
  static readonly DISPLAY_CACHE_MS = 30_000;

  /**
   * A partir desta idade a cotação em cache ainda é devolvida (continua dentro da
   * janela de 30s), mas uma renovação é disparada em segundo plano. Assim, com
   * tráfego contínuo, nenhuma leitura de exibição espera pela AwesomeAPI.
   */
  static readonly DISPLAY_REFRESH_AHEAD_MS = 20_000;

  private displayCache: { quote: UsdBrlQuote; fetchedAt: number } | null = null;
  /** Consulta ao vivo em andamento, compartilhada por chamadas simultâneas. */
  private liveInFlight: Promise<UsdBrlQuote> | null = null;

  constructor(private readonly config: ConfigService) {}

  /**
   * Cotação para exibição: reaproveita uma cotação obtida há menos de
   * DISPLAY_CACHE_MS e compartilha uma única requisição entre chamadas
   * simultâneas. Nunca deve ser usada para gravar valores financeiros.
   */
  async getDisplayUsdBrlQuote(): Promise<UsdBrlQuote> {
    const cached = this.displayCache;
    const age = cached ? Date.now() - cached.fetchedAt : Infinity;
    if (cached && age < ExchangeRateService.DISPLAY_CACHE_MS) {
      if (age >= ExchangeRateService.DISPLAY_REFRESH_AHEAD_MS) {
        // Renovação antecipada: a falha é registrada por getUsdBrlQuote() e não afeta
        // esta leitura; a cotação em cache expira normalmente ao fim da janela.
        void this.getUsdBrlQuote().catch(() => undefined);
      }
      return cached.quote;
    }
    return this.getUsdBrlQuote();
  }

  /**
   * Cotação ao vivo. Chamadas simultâneas compartilham a mesma consulta à AwesomeAPI
   * (a resposta é sempre de uma consulta em andamento durante a chamada, nunca de
   * cache); chamadas em sequência consultam de novo.
   */
  getUsdBrlQuote(): Promise<UsdBrlQuote> {
    if (!this.liveInFlight) {
      this.liveInFlight = this.fetchUsdBrlQuote().finally(() => {
        this.liveInFlight = null;
      });
    }
    return this.liveInFlight;
  }

  private async fetchUsdBrlQuote(): Promise<UsdBrlQuote> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);

    try {
      const apiKey = this.config.get<string>('AWESOME_API_KEY')?.trim();
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) headers['x-api-key'] = apiKey;

      const response = await fetch(this.endpoint, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      if (!response.ok) throw new Error('HTTP ' + response.status);

      const payload = (await response.json()) as AwesomeApiResponse;
      const rawAsk = payload.USDBRL?.ask;
      if (!rawAsk) throw new Error('Resposta sem cotação ask');

      const rate = new Prisma.Decimal(rawAsk);
      if (rate.lte(0)) throw new Error('Cotação ask inválida');

      const timestamp = Number(payload.USDBRL?.timestamp);
      const quotedAt =
        Number.isFinite(timestamp) && timestamp > 0
          ? new Date(timestamp * 1000)
          : new Date();

      const markup = new Prisma.Decimal('0.03');
      const quote: UsdBrlQuote = { pair: 'USD-BRL', rate: rate.add(markup), marketRate: rate, markup, quotedAt, source: 'AWESOME_API' };
      // Toda cotação ao vivo também renova o cache de exibição.
      this.displayCache = { quote, fetchedAt: Date.now() };
      return quote;
    } catch (error) {
      this.logger.error(
        'Falha ao obter cotação USD/BRL da AwesomeAPI: ' +
          (error instanceof Error ? error.message : String(error)),
      );
      throw new ServiceUnavailableException(
        'Não foi possível obter a cotação USD/BRL agora. Tente novamente antes de criar uma cobrança com produto importado.',
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Cotação para exibição (ver getDisplayUsdBrlQuote); null se indisponível. */
  async tryGetUsdBrlQuote(): Promise<UsdBrlQuote | null> {
    try {
      return await this.getDisplayUsdBrlQuote();
    } catch {
      return null;
    }
  }
}
