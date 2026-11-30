import { ServerActionToken } from '@mosetta/server-action/core';

export const CART_STORAGE_KEY = 'mosetta_merch_cart_v1';
export const CART_EVENT_NAME = 'mosetta-merch-cart';
export const DEMO_ORDERS_STORAGE_KEY = 'mosetta_merch_demo_orders_v1';

export interface ICartItem {
  readonly productId: string;
  readonly name: string;
  readonly category: string;
  readonly priceCents: number;
  readonly quantity: number;
}

export interface IOrderLineItem {
  readonly productId: string;
  readonly name: string;
  readonly priceCents: number;
  readonly quantity: number;
}

export interface ISubmitOrderInput {
  readonly customerName: string;
  readonly customerEmail: string;
  readonly note?: string;
  readonly currency: string;
  readonly items: readonly IOrderLineItem[];
}

export interface IOrderRecord {
  readonly id: string;
  readonly customerName: string;
  readonly customerEmail: string;
  readonly note: string;
  readonly currency: string;
  readonly totalCents: number;
  readonly items: readonly IOrderLineItem[];
  readonly createdAt: string;
  readonly mode: 'server' | 'demo';
}

export interface IListOrdersInput {
  readonly limit?: number;
}

export interface IListOrdersOutput {
  readonly orders: readonly IOrderRecord[];
}

export const submitOrderToken = new ServerActionToken<ISubmitOrderInput, IOrderRecord>({
  actionName: 'submitOrder',
  invalidates: ['merch-orders'],
});

export const listOrdersToken = new ServerActionToken<IListOrdersInput, IListOrdersOutput>({
  actionName: 'listOrders',
  tags: ['merch-orders'],
});
