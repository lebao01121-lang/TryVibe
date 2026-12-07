import * as crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';
import { ApiDomainException } from '../common/api-exception';
import { DatabaseService } from '../infra/database.service';

interface WishlistRow {
  id: string;
  user_id: string;
  product_id: string;
  preferred_sku_id: string | null;
  price_at_save_vnd: number | string;
  product_name: string | null;
  product_slug: string | null;
  image_url: string | null;
  price_drop_alert_enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface CustomerWishlistItemView {
  id: string;
  userId: string;
  productId: string;
  preferredSkuId: string | null;
  priceAtSaveVnd: number;
  productName?: string;
  productSlug?: string;
  imageUrl: string | null;
  priceDropAlertEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertWishlistItemInput {
  productId: string;
  preferredSkuId?: string | null;
  priceAtSaveVnd?: number;
  productName?: string | null;
  productSlug?: string | null;
  imageUrl?: string | null;
  priceDropAlertEnabled?: boolean;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapWishlistRow(row: WishlistRow): CustomerWishlistItemView {
  return {
    id: row.id,
    userId: row.user_id,
    productId: row.product_id,
    preferredSkuId: row.preferred_sku_id,
    priceAtSaveVnd: Math.max(0, Math.round(Number(row.price_at_save_vnd ?? 0))),
    ...(row.product_name ? { productName: row.product_name } : {}),
    ...(row.product_slug ? { productSlug: row.product_slug } : {}),
    imageUrl: row.image_url,
    priceDropAlertEnabled: Boolean(row.price_drop_alert_enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class WishlistService {
  constructor(private readonly db: DatabaseService) {}

  async listWishlist(userId: string): Promise<CustomerWishlistItemView[]> {
    const res = await this.db.query<WishlistRow>(
      `SELECT * FROM customer_wishlists
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId],
    );
    return res.rows.map(mapWishlistRow);
  }

  async addOrUpdateWishlistItem(
    userId: string,
    input: UpsertWishlistItemInput,
  ): Promise<CustomerWishlistItemView> {
    if (!UUID_REGEX.test(input.productId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'productId không đúng định dạng UUID.',
      );
    }
    if (input.preferredSkuId && !UUID_REGEX.test(input.preferredSkuId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'preferredSkuId không đúng định dạng UUID.',
      );
    }
    const userCheck = await this.db.query<{ id: string }>(
      'SELECT id FROM users WHERE id = $1 LIMIT 1',
      [userId],
    );
    if (userCheck.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy tài khoản khách hàng.',
      );
    }

    const id = crypto.randomUUID();
    const priceAtSaveVnd = Math.max(0, Math.round(Number(input.priceAtSaveVnd ?? 0)));
    const res = await this.db.query<WishlistRow>(
      `INSERT INTO customer_wishlists (
         id, user_id, product_id, preferred_sku_id, price_at_save_vnd,
         product_name, product_slug, image_url, price_drop_alert_enabled,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         NOW(), NOW()
       )
       ON CONFLICT (user_id, product_id) DO UPDATE
       SET preferred_sku_id = COALESCE(EXCLUDED.preferred_sku_id, customer_wishlists.preferred_sku_id),
           price_at_save_vnd = CASE
             WHEN EXCLUDED.price_at_save_vnd > 0 THEN EXCLUDED.price_at_save_vnd
             ELSE customer_wishlists.price_at_save_vnd
           END,
           product_name = COALESCE(EXCLUDED.product_name, customer_wishlists.product_name),
           product_slug = COALESCE(EXCLUDED.product_slug, customer_wishlists.product_slug),
           image_url = COALESCE(EXCLUDED.image_url, customer_wishlists.image_url),
           price_drop_alert_enabled = COALESCE($10::boolean, customer_wishlists.price_drop_alert_enabled),
           updated_at = NOW()
       RETURNING *`,
      [
        id,
        userId,
        input.productId,
        input.preferredSkuId ?? null,
        priceAtSaveVnd,
        input.productName ?? null,
        input.productSlug ?? null,
        input.imageUrl ?? null,
        Boolean(input.priceDropAlertEnabled),
        input.priceDropAlertEnabled !== undefined ? Boolean(input.priceDropAlertEnabled) : null,
      ],
    );

    return mapWishlistRow(res.rows[0]!);
  }

  async removeWishlistItem(
    userId: string,
    productId: string,
  ): Promise<{ deleted: boolean; productId: string }> {
    const res = await this.db.query<{ id: string }>(
      `DELETE FROM customer_wishlists
       WHERE user_id = $1 AND product_id = $2
       RETURNING id`,
      [userId, productId],
    );
    return {
      deleted: res.rows.length > 0,
      productId,
    };
  }
}
