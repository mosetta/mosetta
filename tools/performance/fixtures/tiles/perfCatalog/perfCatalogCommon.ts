import { ServerActionToken } from '@mosetta/server-action/core';

export interface IProduct {
  id: number;
  catalog: string;
  name: string;
  price: number;
  sold: number;
  stock: number;
}

export interface ICatalog {
  products: IProduct[];
  dbMs: number;
}

export const catalogToken = new ServerActionToken<{ i: number }, ICatalog>({ actionName: 'listCatalog' });
