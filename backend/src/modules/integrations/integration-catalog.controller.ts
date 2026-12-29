import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ProductsService } from '../products/products.service';
import { ListProductsDto } from '../products/products.dto';
import { IntegrationApiKeyGuard } from './integration-api-key.guard';
import { IntegrationScopesGuard } from './integration-scopes.guard';
import { RequireIntegrationScopes } from './integration-scopes.decorator';
import { IntegrationThrottle } from './integration-throttle';

class CatalogQueryDto extends ListProductsDto {}

/** Contrato público: sigla e nome completo. A origem (AUTO/MANUAL) é dado administrativo e não sai daqui. */
const publicPhytocannabinoids = (items: Array<{ id: string; name: string; fullName: string | null }>) =>
  items.map(item => ({ id: item.id, name: item.name, fullName: item.fullName }));

@ApiTags('Integration catalog')
@ApiSecurity('canfy-integration-key')
@IntegrationThrottle()
@Controller('integrations/v1/catalog')
@UseGuards(IntegrationApiKeyGuard, IntegrationScopesGuard)
@RequireIntegrationScopes('catalog:read')
export class IntegrationCatalogController {
  constructor(private readonly products: ProductsService) {}

  @Get('products')
  @ApiOperation({ summary: 'Catálogo administrativo paginado, incluindo inativos e pendentes' })
  async list(@Query() query: CatalogQueryDto) {
    // `summary` e `facets` dependem só de `eligible` e vêm de uma única instrução SQL.
    const [result, { summary, facets }] = await Promise.all([
      this.products.findAll(query),
      this.products.catalogOverview(query.eligible === true),
    ]);
    return {
      data: result.data.map(product => ({
        id: product.id, name: product.name, sku: product.sku,
        description: product.description, brand: product.brand,
        // `spectrum`: FULL_SPECTRUM | BROAD_SPECTRUM | ISOLATE | null (não informado).
        spectrum: product.spectrum, phytocannabinoids: publicPhytocannabinoids(product.phytocannabinoids),
        imageUrl: product.imageUrl, coaUrl: product.coaUrl, coaBatch: product.coaBatch,
        coaAnalyzedAt: product.coaAnalyzedAt, coaValidUntil: product.coaValidUntil,
        createdAt: product.createdAt, updatedAt: product.updatedAt,
        defaultPrice: product.defaultPrice.toString(), priceCurrency: product.priceCurrency,
        productType: product.productType, active: product.active,
        eligible: product.active && product.eligible, eligibilityIssues: product.eligibilityIssues,
        priceBrl: product.priceBrl, marketRate: product.marketRate, exchangeRateMarkup: product.exchangeRateMarkup,
        appliedRate: product.appliedRate, exchangeRate: product.exchangeRate,
        exchangeRateQuotedAt: product.exchangeRateQuotedAt,
        supplier: product.supplier ? {
          id: product.supplier.id, name: product.supplier.name,
          fulfillmentType: product.supplier.fulfillmentType,
        } : null,
      })),
      pagination: { page: result.page, limit: result.limit, total: result.total, totalPages: result.totalPages },
      summary,
      facets,
    };
  }

  @Get('products/:id')
  async detail(@Param('id', new ParseUUIDPipe({version:'4'})) id: string) {
    const product = await this.products.findOne(id);
    return {
      id:product.id, name:product.name,sku:product.sku,description:product.description,brand:product.brand,
      spectrum:product.spectrum,phytocannabinoids:publicPhytocannabinoids(product.phytocannabinoids),
      imageUrl:product.imageUrl,coaUrl:product.coaUrl,coaBatch:product.coaBatch,
      coaAnalyzedAt:product.coaAnalyzedAt,coaValidUntil:product.coaValidUntil,
      createdAt:product.createdAt,updatedAt:product.updatedAt,
      defaultPrice:product.defaultPrice.toString(),priceCurrency:product.priceCurrency,productType:product.productType,
      active:product.active,eligible:product.active && product.eligible,eligibilityIssues:product.eligibilityIssues,
      priceBrl:product.priceBrl,marketRate:product.marketRate,exchangeRateMarkup:product.exchangeRateMarkup,
      appliedRate:product.appliedRate,exchangeRate:product.exchangeRate,
      exchangeRateQuotedAt:product.exchangeRateQuotedAt,
      supplier:product.supplier ? {id:product.supplier.id,name:product.supplier.name,fulfillmentType:product.supplier.fulfillmentType}:null,
    };
  }
}
