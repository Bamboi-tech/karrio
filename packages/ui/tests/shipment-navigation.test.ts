import { describe, expect, it } from 'vitest';
import { shipmentListFilter, shipmentQueryFilter } from '../../lib/shipment-list';
import {
  isInNeedsAttention,
  isReplacedDraft,
  NEXT_IN_NEEDS_ATTENTION_FILTER,
  nextInWorklist,
  needsAttentionHref,
  rememberableShipmentsQuery,
  searchWithout,
  shipmentOrderLabel,
  shipmentsBackHref,
} from '../../lib/shipment-navigation';

describe('shipmentOrderLabel', () => {
  it('prefers the Shopify order name', () => {
    expect(shipmentOrderLabel({ metadata: { shopify_order_number: '#2026-33079', sales_order: 'SO-09893' }, reference: 'X' })).toBe('#2026-33079');
  });
  it('falls back to the sales order, then the reference', () => {
    expect(shipmentOrderLabel({ metadata: { sales_order: 'SO-09893' }, reference: 'X' })).toBe('SO-09893');
    expect(shipmentOrderLabel({ metadata: { shopify_order_number: '  ' }, reference: 'REF-1' })).toBe('REF-1');
  });
  it('returns null when nothing names the order', () => {
    expect(shipmentOrderLabel({ metadata: null, reference: null })).toBeNull();
    expect(shipmentOrderLabel({ metadata: { shopify_order_number: 123 } })).toBeNull();
  });
});

describe('shipmentsBackHref', () => {
  it('returns the plain board without a remembered filter', () => {
    expect(shipmentsBackHref(null)).toBe('/shipments');
    expect(shipmentsBackHref('')).toBe('/shipments');
  });
  it('keeps the filter but drops the preview sheet and rebuild marker', () => {
    expect(shipmentsBackHref('?status=draft%2C_address_review&metadata_key=address_review_required&modal=shp_1&rebuilt=1'))
      .toBe('/shipments?status=draft%2C_address_review&metadata_key=address_review_required');
  });
  it('returns the plain board when only transient params were remembered', () => {
    expect(rememberableShipmentsQuery('modal=shp_1')).toBe('');
    expect(shipmentsBackHref('modal=shp_1')).toBe('/shipments');
  });
});

describe('needsAttentionHref', () => {
  it('lands on the Needs Attention card filter', () => {
    const params = new URLSearchParams(needsAttentionHref().split('?')[1]);
    expect(params.get('status')).toBe('draft,_address_review');
    expect(params.get('metadata_key')).toBe('address_review_required');
  });
});

describe('isReplacedDraft', () => {
  it('is true for a cancelled draft linked to its replacement', () => {
    expect(isReplacedDraft({ status: 'cancelled', metadata: { replaced_by_shipment: 'shp_new' } })).toBe(true);
  });
  it('is false for a plain cancellation or a live draft', () => {
    expect(isReplacedDraft({ status: 'cancelled', metadata: {} })).toBe(false);
    expect(isReplacedDraft({ status: 'cancelled', metadata: { replaced_by_shipment: '' } })).toBe(false);
    expect(isReplacedDraft({ status: 'draft', metadata: { replaced_by_shipment: 'shp_new' } })).toBe(false);
    expect(isReplacedDraft({ status: 'cancelled', metadata: null })).toBe(false);
  });
});

describe('searchWithout', () => {
  it('drops the rebuilt marker and keeps the rest', () => {
    expect(searchWithout('?rebuilt=1', 'rebuilt')).toBe('');
    expect(searchWithout('?tab=logs&rebuilt=1', 'rebuilt')).toBe('?tab=logs');
    expect(searchWithout('tab=logs', 'rebuilt')).toBe('?tab=logs');
    expect(searchWithout(null, 'rebuilt')).toBe('');
  });
});

describe('nextInWorklist', () => {
  it('skips the shipment on screen', () => {
    expect(nextInWorklist(['shp_a', 'shp_b'], 'shp_a')).toBe('shp_b');
    expect(nextInWorklist(['shp_a', 'shp_b'], 'shp_x')).toBe('shp_a');
  });
  it('returns null when nothing else is waiting', () => {
    expect(nextInWorklist(['shp_a'], 'shp_a')).toBeNull();
    expect(nextInWorklist([], 'shp_a')).toBeNull();
  });
  it('asks the card filter for two rows', () => {
    expect(NEXT_IN_NEEDS_ATTENTION_FILTER).toMatchObject({ status: ['draft', '_address_review'], metadata_key: 'address_review_required', first: 2 });
  });
});

describe('isInNeedsAttention', () => {
  it('is true for a draft with the review flag, even when false', () => {
    expect(isInNeedsAttention({ status: 'draft', metadata: { address_review_required: false } })).toBe(true);
  });
  it('is false without the flag or once no longer a draft', () => {
    expect(isInNeedsAttention({ status: 'draft', metadata: {} })).toBe(false);
    expect(isInNeedsAttention({ status: 'cancelled', metadata: { address_review_required: true } })).toBe(false);
  });
});

describe('board hides replaced drafts', () => {
  const view = { preferences: { sort: '' } as never, first: 20 };
  it('asks the API to hide them by default', () => {
    expect(shipmentQueryFilter(shipmentListFilter(null, view))).toMatchObject({ hide_replaced: true });
  });
  it('lets the URL turn it off', () => {
    expect(shipmentListFilter({ hide_replaced: 'false' }, view)).toMatchObject({ hide_replaced: false });
  });
});
