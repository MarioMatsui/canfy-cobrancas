import { HttpStatus } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { WebhooksController } from './webhooks.controller';

describe('WebhooksController', () => {
  it('returns explicit HTTP 200 for Asaas webhook delivery', () => {
    const status = Reflect.getMetadata(
      HTTP_CODE_METADATA,
      WebhooksController.prototype.handleWebhook,
    );

    expect(status).toBe(HttpStatus.OK);
  });

  describe('GET /webhooks/logs — paginação', () => {
    const getLogs = jest.fn();
    const controller = new WebhooksController({ getLogs } as never);
    beforeEach(() => getLogs.mockClear());

    it.each([
      [undefined, undefined, 1, 50],
      ['3', '20', 3, 20],
      ['abc', 'xyz', 1, 50],
      ['-1', '-5', 1, 50],
      ['0', '0', 1, 1],
      ['2', '999999', 2, 200],
      ['1e3', '1.5', 1, 50],
    ])('page=%p limit=%p → page %i, limit %i', (page, limit, expectedPage, expectedLimit) => {
      controller.getLogs(page, limit, 'summary');
      expect(getLogs).toHaveBeenCalledWith(expectedPage, expectedLimit, true);
    });
  });
});
