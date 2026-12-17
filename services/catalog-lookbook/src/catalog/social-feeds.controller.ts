import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  CATALOG_CONFIG_TOKEN,
  type CatalogLookbookConfig,
} from '../config/env';
import { CatalogService } from './catalog.service';
import {
  formatGoogleShoppingXml,
  formatMetaCatalogCsv,
  formatTikTokCatalogJson,
} from './social-feeds.formatter';

@Controller(['v1/catalog/feeds', 'internal/catalog/feeds'])
export class SocialFeedsController {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN) private readonly config: CatalogLookbookConfig,
    @Inject(CatalogService) private readonly catalog: CatalogService,
  ) {}

  @Get('google-shopping.xml')
  async getGoogleShoppingXml(@Res() res: Response): Promise<void> {
    const feed = await this.catalog.getSocialFeedProducts();
    const xml = formatGoogleShoppingXml(feed, this.config.infra.storefrontUrl);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.status(HttpStatus.OK).type('application/xml; charset=utf-8').send(xml);
  }

  @Get('meta-catalog.csv')
  async getMetaCatalogCsv(@Res() res: Response): Promise<void> {
    const feed = await this.catalog.getSocialFeedProducts();
    const csv = formatMetaCatalogCsv(feed, this.config.infra.storefrontUrl);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.setHeader('Content-Disposition', 'inline; filename="tryvibe-meta-catalog.csv"');
    res.status(HttpStatus.OK).type('text/csv; charset=utf-8').send(csv);
  }

  @Get('tiktok-catalog.json')
  async getTikTokCatalogJson(@Res() res: Response): Promise<void> {
    const feed = await this.catalog.getSocialFeedProducts();
    const payload = formatTikTokCatalogJson(feed, this.config.infra.storefrontUrl);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.status(HttpStatus.OK).type('application/json; charset=utf-8').json(payload);
  }
}
