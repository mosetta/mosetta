import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentSide, useSettings } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import {
  CART_EVENT_NAME,
  CART_STORAGE_KEY,
  DEMO_ORDERS_STORAGE_KEY,
  listOrdersToken,
  submitOrderToken,
} from './cartCheckoutCommon';
import type { ICartItem, IOrderRecord, ISubmitOrderInput } from './cartCheckoutCommon';
import type { ICartCheckoutSettings } from './cartCheckout.settings';
import './cartCheckout.styles.css';

function readCart(): ICartItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is ICartItem => {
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

function writeCart(items: readonly ICartItem[]): void {
  if (typeof window === 'undefined') return;
  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  try {
    window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors.
  }
  window.dispatchEvent(new CustomEvent(CART_EVENT_NAME, {
    detail: { items, totalQuantity },
  }));
}

function readDemoOrders(): IOrderRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(DEMO_ORDERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as IOrderRecord[]) : [];
  } catch {
    return [];
  }
}

function writeDemoOrders(orders: readonly IOrderRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DEMO_ORDERS_STORAGE_KEY, JSON.stringify(orders.slice(0, 10)));
  } catch {
    // Ignore storage quota errors.
  }
}

function createDemoOrder(payload: ISubmitOrderInput): IOrderRecord {
  const randomPart = Math.random().toString(36).slice(2, 10);
  const totalCents = payload.items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
  return {
    id: `demo_${randomPart}`,
    customerName: payload.customerName,
    customerEmail: payload.customerEmail,
    note: payload.note ?? '',
    currency: payload.currency,
    totalCents,
    items: payload.items,
    createdAt: new Date().toISOString(),
    mode: 'demo',
  };
}

function formatMoney(cents: number, currency: string): string {
  const amount = (cents / 100).toFixed(2);
  if (currency.toUpperCase() === 'USD') return `$${amount}`;
  if (currency.toUpperCase() === 'EUR') return `€${amount}`;
  return `${amount} ${currency.toUpperCase()}`;
}

export default defineComponentSide<ICartCheckoutSettings>({
  Component() {
    const {
      heading,
      currency,
      emptyMessage,
      submitLabel,
    } = useSettings<ICartCheckoutSettings>();

    const [items, setItems] = useState<ICartItem[]>([]);
    const [customerName, setCustomerName] = useState('');
    const [customerEmail, setCustomerEmail] = useState('');
    const [note, setNote] = useState('');
    const [validationError, setValidationError] = useState<string | null>(null);
    const [confirmedOrder, setConfirmedOrder] = useState<IOrderRecord | null>(null);
    const [demoOrders, setDemoOrders] = useState<IOrderRecord[]>([]);
    const pendingRef = useRef<ISubmitOrderInput | null>(null);

    const recentOrders = useServerAction({
      token: listOrdersToken,
      input: { limit: 10 },
      start: EServerActionStart.START_FROM_CLIENT,
    });
    const submitOrder = useServerAction({
      token: submitOrderToken,
      start: EServerActionStart.START_MANUAL,
    });

    useEffect(() => {
      setItems(readCart());
      setDemoOrders(readDemoOrders());

      const sync = (): void => {
        setItems(readCart());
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

    const isSubmitSuccess = submitOrder.isSuccess();
    const isSubmitError = submitOrder.isError();
    const submittedData = isSubmitSuccess ? submitOrder.serverData : null;

    useEffect(() => {
      if (submittedData && pendingRef.current !== null) {
        pendingRef.current = null;
        setConfirmedOrder(submittedData);
        setItems([]);
        writeCart([]);
        setCustomerName('');
        setCustomerEmail('');
        setNote('');
      }
    }, [submittedData]);

    useEffect(() => {
      if (isSubmitError && pendingRef.current !== null) {
        // Graceful static SPA fallback: record a local demo confirmation when no server backend is reachable.
        const fallbackOrder = createDemoOrder(pendingRef.current);
        pendingRef.current = null;
        setConfirmedOrder(fallbackOrder);
        setDemoOrders((prev) => {
          const next = [fallbackOrder, ...prev].slice(0, 10);
          writeDemoOrders(next);
          return next;
        });
        setItems([]);
        writeCart([]);
        setCustomerName('');
        setCustomerEmail('');
        setNote('');
      }
    }, [isSubmitError]);

    const totalCents = useMemo(
      () => items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0),
      [items],
    );

    const updateQuantity = (productId: string, delta: number): void => {
      const next = items
        .map((item) => (item.productId === productId
          ? { ...item, quantity: item.quantity + delta }
          : item))
        .filter((item) => item.quantity > 0);
      setItems(next);
      writeCart(next);
    };

    const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      setValidationError(null);

      if (items.length === 0) {
        setValidationError('Your cart is empty. Add at least one item from the catalog first.');
        return;
      }
      const trimmedName = customerName.trim();
      const trimmedEmail = customerEmail.trim();
      if (!trimmedName || !trimmedEmail.includes('@')) {
        setValidationError('Please enter your name and a valid email address.');
        return;
      }

      const payload: ISubmitOrderInput = {
        customerName: trimmedName,
        customerEmail: trimmedEmail,
        note: note.trim(),
        currency: currency || 'USD',
        items: items.map((item) => ({
          productId: item.productId,
          name: item.name,
          priceCents: item.priceCents,
          quantity: item.quantity,
        })),
      };

      if (typeof submitOrder.start === 'function') {
        pendingRef.current = payload;
        submitOrder.start(payload);
      } else {
        const fallbackOrder = createDemoOrder(payload);
        setConfirmedOrder(fallbackOrder);
        setDemoOrders((prev) => {
          const next = [fallbackOrder, ...prev].slice(0, 10);
          writeDemoOrders(next);
          return next;
        });
        setItems([]);
        writeCart([]);
        setCustomerName('');
        setCustomerEmail('');
        setNote('');
      }
    };

    const serverAvailable = recentOrders.isSuccess();
    const displayedOrders = serverAvailable ? recentOrders.serverData.orders : demoOrders;

    return (
      <section className="merch-checkout">
        <div className="merch-checkout__header">
          <h1 className="merch-checkout__heading">{heading}</h1>
          <span className={serverAvailable
            ? 'merch-checkout__mode merch-checkout__mode--server'
            : 'merch-checkout__mode merch-checkout__mode--demo'}>
            {serverAvailable ? 'SQLite Server Actions Connected' : 'Client-Only SPA Demo Mode'}
          </span>
        </div>

        {confirmedOrder ? (
          <div className="merch-checkout__banner"
               role="status">
            <strong>
              Order {confirmedOrder.id} confirmed ({formatMoney(confirmedOrder.totalCents, confirmedOrder.currency)})
            </strong>
            <span>
              {confirmedOrder.mode === 'server'
                ? `Saved in SQLite for ${confirmedOrder.customerName} (${confirmedOrder.customerEmail}).`
                : `Recorded locally in demo mode for ${confirmedOrder.customerName} (${confirmedOrder.customerEmail}). Deploy on a Mosetta server to persist in SQLite.`}
            </span>
          </div>
        ) : null}

        <div className="merch-checkout__layout">
          <div className="merch-checkout__panel">
            <h2 className="merch-checkout__subheading">Your Cart</h2>

            {items.length === 0 ? (
              <div className="merch-checkout__empty">
                <p>{emptyMessage}</p>
                <a className="merch-checkout__browse"
                   href="/catalog">Browse Merch Catalog</a>
              </div>
            ) : (
              <>
                <ul className="merch-checkout__list">
                  {items.map((item) => (
                    <li key={item.productId}
                        className="merch-checkout__item">
                      <div>
                        <div className="merch-checkout__item-name">{item.name}</div>
                        <div className="merch-checkout__item-meta">
                          {formatMoney(item.priceCents, currency)} each
                        </div>
                      </div>
                      <div className="merch-checkout__item-controls">
                        <button type="button"
                                className="merch-checkout__qty-btn"
                                aria-label={`Decrease quantity of ${item.name}`}
                                onClick={() => updateQuantity(item.productId, -1)}>
                          -
                        </button>
                        <span className="merch-checkout__qty-value">{item.quantity}</span>
                        <button type="button"
                                className="merch-checkout__qty-btn"
                                aria-label={`Increase quantity of ${item.name}`}
                                onClick={() => updateQuantity(item.productId, 1)}>
                          +
                        </button>
                        <strong className="merch-checkout__line-total">
                          {formatMoney(item.priceCents * item.quantity, currency)}
                        </strong>
                      </div>
                    </li>
                  ))}
                </ul>

                <div className="merch-checkout__total-row">
                  <span>Order Total</span>
                  <strong>{formatMoney(totalCents, currency)}</strong>
                </div>
              </>
            )}
          </div>

          <form className="merch-checkout__panel merch-checkout__form"
                onSubmit={handleSubmit}>
            <h2 className="merch-checkout__subheading">Shipping &amp; Order Details</h2>

            <label className="merch-checkout__field">
              <span>Full name</span>
              <input type="text"
                     required
                     value={customerName}
                     placeholder="Ada Lovelace"
                     onChange={(event) => setCustomerName(event.target.value)} />
            </label>

            <label className="merch-checkout__field">
              <span>Email address</span>
              <input type="email"
                     required
                     value={customerEmail}
                     placeholder="ada@example.org"
                     onChange={(event) => setCustomerEmail(event.target.value)} />
            </label>

            <label className="merch-checkout__field">
              <span>Order note (optional)</span>
              <textarea rows={3}
                        value={note}
                        placeholder="Size preference, sticker request, or delivery note..."
                        onChange={(event) => setNote(event.target.value)} />
            </label>

            {validationError ? (
              <p className="merch-checkout__error"
                 role="alert">{validationError}</p>
            ) : null}

            <button type="submit"
                    className="merch-checkout__submit"
                    disabled={submitOrder.isLoading() || items.length === 0}>
              {submitOrder.isLoading() ? 'Placing Order...' : submitLabel}
            </button>
          </form>
        </div>

        <div className="merch-checkout__orders">
          <h2 className="merch-checkout__subheading">Recent Orders</h2>
          {displayedOrders.length === 0 ? (
            <p className="merch-checkout__muted">No orders placed yet. Submit an order above to see it listed here.</p>
          ) : (
            <ul className="merch-checkout__order-list">
              {displayedOrders.map((order) => (
                <li key={order.id}
                    className="merch-checkout__order-row">
                  <div>
                    <strong>{order.id}</strong> — {order.customerName} ({order.customerEmail})
                    {order.note ? <div className="merch-checkout__muted">Note: {order.note}</div> : null}
                  </div>
                  <div className="merch-checkout__order-right">
                    <strong>{formatMoney(order.totalCents, order.currency)}</strong>
                    <span className="merch-checkout__order-tag">
                      {order.mode === 'server' ? 'SQLite' : 'Demo SPA'}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    );
  },
  bindable: {
    heading: 'text',
    emptyMessage: 'text',
    submitLabel: 'text',
  },
  defaultSettings() {
    return {
      heading: 'Checkout',
      currency: 'USD',
      emptyMessage: 'Your cart is currently empty. Pick out some Mosetta gear from the catalog.',
      submitLabel: 'Place Order',
    };
  },
});
