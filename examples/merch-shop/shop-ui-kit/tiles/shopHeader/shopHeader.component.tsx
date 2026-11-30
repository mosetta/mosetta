import { useEffect, useState } from 'react';
import { defineComponentSide, useSettings } from '@mosetta/react';
import type { IShopHeaderSettings } from './shopHeader.settings';
import './shopHeader.styles.css';

interface ICartItemShape {
  readonly quantity?: number;
}

interface ICartEventDetail {
  readonly totalQuantity?: number;
  readonly items?: readonly ICartItemShape[];
}

function readCartCount(storageKey: string): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return 0;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return 0;
    let total = 0;
    for (const item of parsed) {
      if (item && typeof item === 'object' && 'quantity' in item) {
        const qty = Number((item as ICartItemShape).quantity);
        if (Number.isFinite(qty) && qty > 0) total += Math.floor(qty);
      }
    }
    return total;
  } catch {
    return 0;
  }
}

function countFromEvent(event: Event, storageKey: string): number {
  const custom = event as CustomEvent<ICartEventDetail>;
  if (custom.detail && typeof custom.detail.totalQuantity === 'number') {
    return Math.max(0, Math.floor(custom.detail.totalQuantity));
  }
  if (custom.detail && Array.isArray(custom.detail.items)) {
    return custom.detail.items.reduce((sum, item) => {
      const qty = Number(item.quantity);
      return sum + (Number.isFinite(qty) && qty > 0 ? Math.floor(qty) : 0);
    }, 0);
  }
  return readCartCount(storageKey);
}

export default defineComponentSide<IShopHeaderSettings>({
  Component() {
    const {
      brandTitle,
      tagline,
      homeLabel,
      catalogLabel,
      checkoutLabel,
      cartStorageKey,
      cartEventName,
    } = useSettings<IShopHeaderSettings>();
    const [cartCount, setCartCount] = useState(0);

    useEffect(() => {
      setCartCount(readCartCount(cartStorageKey));

      const onCartUpdated = (event: Event): void => {
        setCartCount(countFromEvent(event, cartStorageKey));
      };
      const onStorage = (event: StorageEvent): void => {
        if (event.key === null || event.key === cartStorageKey) {
          setCartCount(readCartCount(cartStorageKey));
        }
      };

      window.addEventListener(cartEventName, onCartUpdated);
      window.addEventListener('storage', onStorage);
      return () => {
        window.removeEventListener(cartEventName, onCartUpdated);
        window.removeEventListener('storage', onStorage);
      };
    }, [cartEventName, cartStorageKey]);

    return (
      <header className="shop-header">
        <div className="shop-header__inner">
          <a className="shop-header__brand"
             href="/">
            <span className="shop-header__mark"
                  aria-hidden="true">M</span>
            <span className="shop-header__brand-copy">
              <strong className="shop-header__title">{brandTitle}</strong>
              {tagline ? <span className="shop-header__tagline">{tagline}</span> : null}
            </span>
          </a>

          <nav className="shop-header__nav"
               aria-label="Store navigation">
            <a className="shop-header__link"
               href="/">{homeLabel}</a>
            <a className="shop-header__link"
               href="/catalog">{catalogLabel}</a>
            <a className="shop-header__cart"
               href="/checkout">
              <span>{checkoutLabel}</span>
              <span className="shop-header__badge"
                    aria-label={`${cartCount} items in cart`}>
                {cartCount}
              </span>
            </a>
          </nav>
        </div>
      </header>
    );
  },
  bindable: {
    brandTitle: 'text',
    tagline: 'text',
  },
  defaultSettings() {
    return {
      brandTitle: 'Mosetta Merch',
      tagline: 'Modular open-protocol gear',
      homeLabel: 'Home',
      catalogLabel: 'Catalog',
      checkoutLabel: 'Checkout',
      cartStorageKey: 'mosetta_merch_cart_v1',
      cartEventName: 'mosetta-merch-cart',
    };
  },
});
