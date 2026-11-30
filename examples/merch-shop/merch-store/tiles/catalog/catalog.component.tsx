import { useEffect, useMemo, useState } from 'react';
import { defineComponentSide, useSettings } from '@mosetta/react';
import type { ICatalogSettings } from './catalog.settings';
import './catalog.styles.css';

export type TProductCategory = 'Apparel' | 'Stickers' | 'Desk';

export interface IMerchProduct {
  readonly id: string;
  readonly name: string;
  readonly category: TProductCategory;
  readonly priceCents: number;
  readonly badge: string;
  readonly description: string;
  readonly accent: string;
}

interface IStoredCartItem {
  readonly productId: string;
  readonly name: string;
  readonly category: string;
  readonly priceCents: number;
  readonly quantity: number;
}

const CART_STORAGE_KEY = 'mosetta_merch_cart_v1';
const CART_EVENT_NAME = 'mosetta-merch-cart';
const CATEGORIES = ['All', 'Apparel', 'Stickers', 'Desk'] as const;

const DEFAULT_PRODUCTS: readonly IMerchProduct[] = [
  {
    id: 'tee-protocol-obsidian',
    name: 'Open Protocol Heavyweight Tee',
    category: 'Apparel',
    priceCents: 3200,
    badge: '240gsm Cotton',
    description: 'Boxy-fit combed cotton tee screen-printed with the Mosetta tile graph schematic.',
    accent: '#0f172a',
  },
  {
    id: 'hoodie-island-slate',
    name: 'Isolated Runtime Hoodie',
    category: 'Apparel',
    priceCents: 6800,
    badge: 'Embroidered',
    description: 'Brushed fleece pullover hoodie with tonal chest embroidery and double-lined hood.',
    accent: '#1d4ed8',
  },
  {
    id: 'tee-sri-chalk',
    name: 'SRI Verified Tee — Chalk',
    category: 'Apparel',
    priceCents: 3000,
    badge: 'Limited Run',
    description: 'Off-white organic cotton tee featuring clean typographic integrity hash artwork.',
    accent: '#0f766e',
  },
  {
    id: 'stickers-palette-pack',
    name: 'Tile Palette Sticker Pack (12x)',
    category: 'Stickers',
    priceCents: 1200,
    badge: 'Die-Cut Vinyl',
    description: 'Weatherproof matte vinyl laptop stickers covering palettes, SSR, SPA, and .tar.gz export.',
    accent: '#7c3aed',
  },
  {
    id: 'stickers-holo-badge',
    name: 'Zero Lock-In Holographic Sheet',
    category: 'Stickers',
    priceCents: 1500,
    badge: 'Holographic',
    description: 'Prismatic kiss-cut sticker sheet built for dev laptops, water bottles, and server racks.',
    accent: '#be123c',
  },
  {
    id: 'desk-mat-grid',
    name: 'Mosaic Blueprint Desk Mat',
    category: 'Desk',
    priceCents: 4400,
    badge: '900 × 400mm',
    description: 'Stitched-edge microfiber desk mat with subtle tile grid markings and non-slip rubber base.',
    accent: '#0369a1',
  },
];

function isProductCategory(value: unknown): value is TProductCategory {
  return value === 'Apparel' || value === 'Stickers' || value === 'Desk';
}

function parseProducts(productsJson: string): readonly IMerchProduct[] {
  const trimmed = productsJson.trim();
  if (!trimmed) return DEFAULT_PRODUCTS;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_PRODUCTS;
    const valid: IMerchProduct[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      if (
        typeof item.id === 'string'
        && typeof item.name === 'string'
        && isProductCategory(item.category)
        && typeof item.priceCents === 'number'
        && Number.isFinite(item.priceCents)
      ) {
        valid.push({
          id: item.id,
          name: item.name,
          category: item.category,
          priceCents: Math.max(0, Math.round(item.priceCents)),
          badge: typeof item.badge === 'string' ? item.badge : item.category,
          description: typeof item.description === 'string' ? item.description : '',
          accent: typeof item.accent === 'string' ? item.accent : '#0f172a',
        });
      }
    }
    return valid.length > 0 ? valid : DEFAULT_PRODUCTS;
  } catch {
    return DEFAULT_PRODUCTS;
  }
}

function readCart(): IStoredCartItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is IStoredCartItem => {
      if (!entry || typeof entry !== 'object') return false;
      const item = entry as Record<string, unknown>;
      return typeof item.productId === 'string'
        && typeof item.name === 'string'
        && typeof item.priceCents === 'number'
        && typeof item.quantity === 'number'
        && item.quantity > 0;
    });
  } catch {
    return [];
  }
}

function writeCart(items: readonly IStoredCartItem[]): void {
  if (typeof window === 'undefined') return;
  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  try {
    window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors in restricted browsing contexts.
  }
  window.dispatchEvent(new CustomEvent(CART_EVENT_NAME, {
    detail: { items, totalQuantity },
  }));
}

function formatMoney(cents: number, currency: string): string {
  const amount = (cents / 100).toFixed(2);
  if (currency.toUpperCase() === 'USD') return `$${amount}`;
  if (currency.toUpperCase() === 'EUR') return `€${amount}`;
  return `${amount} ${currency.toUpperCase()}`;
}

export default defineComponentSide<ICatalogSettings>({
  Component() {
    const {
      heading,
      subheading,
      currency,
      productsJson,
    } = useSettings<ICatalogSettings>();

    const products = useMemo(() => parseProducts(productsJson), [productsJson]);
    const [selectedCategory, setSelectedCategory] = useState<(typeof CATEGORIES)[number]>('All');
    const [query, setQuery] = useState('');
    const [cartItems, setCartItems] = useState<IStoredCartItem[]>([]);
    const [justAddedId, setJustAddedId] = useState<string | null>(null);

    useEffect(() => {
      setCartItems(readCart());

      const sync = (): void => {
        setCartItems(readCart());
      };
      const onStorage = (event: StorageEvent): void => {
        if (event.key === null || event.key === CART_STORAGE_KEY) sync();
      };

      window.addEventListener(CART_EVENT_NAME, sync);
      window.addEventListener('storage', onStorage);
      return () => {
        window.removeEventListener(CART_EVENT_NAME, sync);
        window.removeEventListener('storage', onStorage);
      };
    }, []);

    const filteredProducts = useMemo(() => {
      const normalized = query.trim().toLowerCase();
      return products.filter((product) => {
        if (selectedCategory !== 'All' && product.category !== selectedCategory) {
          return false;
        }
        if (!normalized) return true;
        return (
          product.name.toLowerCase().includes(normalized)
          || product.description.toLowerCase().includes(normalized)
          || product.category.toLowerCase().includes(normalized)
          || product.badge.toLowerCase().includes(normalized)
        );
      });
    }, [products, query, selectedCategory]);

    const quantityById = useMemo(() => {
      const map = new Map<string, number>();
      for (const item of cartItems) {
        map.set(item.productId, item.quantity);
      }
      return map;
    }, [cartItems]);

    const handleAddToCart = (product: IMerchProduct): void => {
      const current = readCart();
      const existingIndex = current.findIndex((item) => item.productId === product.id);
      const next: IStoredCartItem[] = existingIndex >= 0
        ? current.map((item, idx) => (idx === existingIndex
          ? { ...item, quantity: item.quantity + 1 }
          : item))
        : [
          ...current,
          {
            productId: product.id,
            name: product.name,
            category: product.category,
            priceCents: product.priceCents,
            quantity: 1,
          },
        ];
      setCartItems(next);
      writeCart(next);
      setJustAddedId(product.id);
    };

    return (
      <section className="merch-catalog">
        <div className="merch-catalog__header">
          <div>
            <h2 className="merch-catalog__heading">{heading}</h2>
            {subheading ? <p className="merch-catalog__subheading">{subheading}</p> : null}
          </div>

          <div className="merch-catalog__controls">
            <div className="merch-catalog__pills"
                 role="group"
                 aria-label="Filter by category">
              {CATEGORIES.map((category) => (
                <button key={category}
                        type="button"
                        className={selectedCategory === category
                          ? 'merch-catalog__pill merch-catalog__pill--active'
                          : 'merch-catalog__pill'}
                        onClick={() => setSelectedCategory(category)}>
                  {category}
                </button>
              ))}
            </div>

            <input type="search"
                   className="merch-catalog__search"
                   placeholder="Search tees, hoodies, stickers..."
                   aria-label="Search merch catalog"
                   value={query}
                   onChange={(event) => setQuery(event.target.value)} />
          </div>
        </div>

        {filteredProducts.length === 0 ? (
          <div className="merch-catalog__empty">
            No merch matched "{query}". Try clearing your search or switching category.
          </div>
        ) : (
          <div className="merch-catalog__grid">
            {filteredProducts.map((product) => {
              const inCart = quantityById.get(product.id) ?? 0;
              const isAdded = justAddedId === product.id;
              return (
                <article key={product.id}
                         className="merch-catalog__card">
                  <div className="merch-catalog__artwork"
                       style={{ backgroundColor: product.accent }}>
                    <span className="merch-catalog__category">{product.category}</span>
                    <span className="merch-catalog__badge">{product.badge}</span>
                  </div>

                  <div className="merch-catalog__body">
                    <div className="merch-catalog__title-row">
                      <h3 className="merch-catalog__title">{product.name}</h3>
                      <strong className="merch-catalog__price">
                        {formatMoney(product.priceCents, currency)}
                      </strong>
                    </div>
                    <p className="merch-catalog__desc">{product.description}</p>
                    <div className="merch-catalog__footer">
                      <button type="button"
                              className="merch-catalog__add"
                              onClick={() => handleAddToCart(product)}>
                        {isAdded ? 'Added to cart' : 'Add to cart'}
                      </button>
                      {inCart > 0 ? (
                        <span className="merch-catalog__qty">In cart: {inCart}</span>
                      ) : null}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    );
  },
  bindable: {
    heading: 'text',
    subheading: 'text',
  },
  defaultSettings() {
    return {
      heading: 'Featured Merch Drop',
      subheading: 'Pick your favorites below — your cart stays synced across tiles and routes.',
      currency: 'USD',
      productsJson: '',
    };
  },
});
