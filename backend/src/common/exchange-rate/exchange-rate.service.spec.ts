import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { ExchangeRateService } from './exchange-rate.service';

describe('ExchangeRateService', () => {
  const oldFetch = global.fetch;
  let service: ExchangeRateService;
  beforeEach(() => {
    service = new ExchangeRateService({get:jest.fn().mockReturnValue(undefined)} as unknown as ConfigService);
  });
  afterEach(() => {global.fetch = oldFetch; jest.restoreAllMocks();});

  it('aplica R$ 0,03 à cotação ask por dólar sem modificar a cotação de mercado', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true, json: async () => ({USDBRL:{ask:'5.2000',timestamp:'1792368000'}}),
    }) as unknown as typeof fetch;
    const quote = await service.getUsdBrlQuote();
    expect(quote.marketRate.toString()).toBe('5.2');
    expect(quote.markup.toString()).toBe('0.03');
    expect(quote.rate.toString()).toBe('5.23');
    expect(quote.rate.mul('100').toDecimalPlaces(2).toFixed(2)).toBe('523.00');
  });

  it('não inventa uma cotação quando o provedor está indisponível', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('provider offline')) as unknown as typeof fetch;
    await expect(service.getUsdBrlQuote()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(service.tryGetUsdBrlQuote()).resolves.toBeNull();
  });

  describe('cache de exibição', () => {
    const ok = (ask: string) => ({ ok: true, json: async () => ({ USDBRL: { ask, timestamp: '1792368000' } }) });

    it('reaproveita a cotação por até 30s e compartilha requisições simultâneas', async () => {
      const fetchMock = jest.fn().mockResolvedValue(ok('5.2000'));
      global.fetch = fetchMock as unknown as typeof fetch;
      const quotes = await Promise.all([service.getDisplayUsdBrlQuote(), service.tryGetUsdBrlQuote(), service.getDisplayUsdBrlQuote()]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(quotes.every((q) => q?.rate.toString() === '5.23')).toBe(true);
      await service.tryGetUsdBrlQuote();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('expira após a janela e consulta de novo', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const fetchMock = jest.fn().mockResolvedValueOnce(ok('5.2000')).mockResolvedValueOnce(ok('5.3000'));
      global.fetch = fetchMock as unknown as typeof fetch;
      await service.getDisplayUsdBrlQuote();
      now.mockReturnValue(1_000_000 + ExchangeRateService.DISPLAY_CACHE_MS + 1);
      const quote = await service.getDisplayUsdBrlQuote();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(quote.rate.toString()).toBe('5.33');
    });

    it('a cotação usada para valores financeiros (getUsdBrlQuote) é sempre ao vivo', async () => {
      const fetchMock = jest.fn().mockResolvedValueOnce(ok('5.2000')).mockResolvedValueOnce(ok('5.4000'));
      global.fetch = fetchMock as unknown as typeof fetch;
      await service.getDisplayUsdBrlQuote();
      const live = await service.getUsdBrlQuote();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(live.rate.toString()).toBe('5.43');
      // a cotação ao vivo renova o cache de exibição
      expect((await service.getDisplayUsdBrlQuote()).rate.toString()).toBe('5.43');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('não armazena falhas: a próxima leitura tenta de novo', async () => {
      const fetchMock = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(ok('5.2000'));
      global.fetch = fetchMock as unknown as typeof fetch;
      await expect(service.tryGetUsdBrlQuote()).resolves.toBeNull();
      await expect(service.tryGetUsdBrlQuote()).resolves.not.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
