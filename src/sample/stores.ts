/**
 * The sample sources. The three Shopify stores' catalogs and prices are those of
 * three Shopify development stores built alongside this project (the same ones
 * shop-metrics-mcp's sample data uses); the Coffee Club is Hearthwood's
 * subscription, billed through Stripe. Order volumes, payment mix, tax rates,
 * refund rates and everything that goes wrong are generated.
 */

export interface Product {
  title: string;
  /** Cents. */
  price: number;
  weight: number;
}

export interface ShopifyStore {
  id: string;
  name: string;
  ordersPerDay: number;
  /** Monday-first multipliers. */
  weekday: number[];
  products: Product[];
  /** Cents; orders at or over this ship free. */
  freeShippingOver: number;
  shippingFee: number;
  discountRate: number;
  refundRate: number;
  /** Share of orders rung up in person (card present, no shipping). */
  posShare: number;
  /** Destination sales tax rates and how often each appears. */
  taxRates: [rate: number, weight: number][];
}

const HEARTHWOOD: Product[] = [
  { title: 'Ethiopia Guji Hambela', price: 2200, weight: 14 },
  { title: 'Kenya Nyeri Gatomboya AA', price: 2400, weight: 10 },
  { title: 'Colombia Huila El Mirador', price: 1900, weight: 13 },
  { title: 'Guatemala Huehuetenango La Libertad', price: 1800, weight: 9 },
  { title: 'Hearthside House Blend', price: 1700, weight: 22 },
  { title: 'The Tasting Flight', price: 2400, weight: 6 },
  { title: 'The Pour-Over Kit', price: 6400, weight: 3 },
  { title: 'Hand Burr Grinder', price: 6500, weight: 2.5 },
  { title: 'Unbleached Cone Filters, 100', price: 800, weight: 7 },
  { title: 'Fern Hill Stoneware Mug', price: 2200, weight: 4 },
];

const DEW_THEORY: Product[] = [
  { title: 'Oat Milk Cleanser', price: 2800, weight: 16 },
  { title: 'Ceramide Serum', price: 4600, weight: 18 },
  { title: 'Barrier Cream', price: 3800, weight: 15 },
  { title: 'SPF 40 Fluid', price: 3400, weight: 9 },
  { title: 'Overnight Mask', price: 4200, weight: 7 },
  { title: 'The Routine', price: 12400, weight: 4 },
  { title: 'The Repair Duo', price: 7400, weight: 4 },
  { title: 'Ceramide Serum Travel Size', price: 1600, weight: 5 },
  { title: '7-Day Trial Kit', price: 2400, weight: 6 },
];

const TANGENT_TONIC: Product[] = [
  { title: 'Blood Orange Yuzu', price: 1900, weight: 14 },
  { title: 'Grapefruit Rosemary', price: 1900, weight: 12 },
  { title: 'Lime Ginger', price: 1900, weight: 13 },
  { title: 'Cherry Cola Bitters', price: 1900, weight: 9 },
  { title: 'Variety pack', price: 3600, weight: 12 },
  { title: 'Build-a-box (12 cans)', price: 3600, weight: 8 },
  { title: '4-can sampler', price: 1400, weight: 7 },
  { title: 'The can glass', price: 1400, weight: 2 },
];

/** Roughly the spread of combined state and local rates on US online orders. */
const US_TAX: [number, number][] = [
  [0, 12],
  [0.04, 6],
  [0.06, 14],
  [0.0625, 8],
  [0.07, 12],
  [0.0725, 10],
  [0.08, 10],
  [0.08875, 8],
  [0.095, 6],
];

export const SHOPIFY_STORES: ShopifyStore[] = [
  {
    id: 'hearthwood',
    name: 'Hearthwood Coffee',
    ordersPerDay: 34,
    weekday: [1.1, 1.05, 1.0, 1.0, 0.95, 0.9, 1.0],
    products: HEARTHWOOD,
    freeShippingOver: 4000,
    shippingFee: 595,
    discountRate: 0.12,
    refundRate: 0.015,
    posShare: 0.1,
    taxRates: US_TAX,
  },
  {
    id: 'dew-theory',
    name: 'Dew Theory',
    ordersPerDay: 26,
    weekday: [1.08, 1.02, 0.98, 0.97, 0.95, 0.94, 1.06],
    products: DEW_THEORY,
    freeShippingOver: 5000,
    shippingFee: 695,
    discountRate: 0.18,
    refundRate: 0.032,
    posShare: 0,
    taxRates: US_TAX,
  },
  {
    id: 'tangent-tonic',
    name: 'Tangent Tonic',
    ordersPerDay: 19,
    weekday: [0.96, 0.95, 0.98, 1.06, 1.1, 1.0, 0.95],
    products: TANGENT_TONIC,
    freeShippingOver: 4500,
    shippingFee: 795,
    discountRate: 0.1,
    refundRate: 0.02,
    posShare: 0,
    taxRates: US_TAX,
  },
];

/** Hearthwood Coffee Club: monthly coffee subscriptions billed by Stripe. */
export const CLUB = {
  id: 'hearthwood-club',
  name: 'Hearthwood Coffee Club',
  members: 380,
  newPerDay: 1.1,
  monthlyChurn: 0.03,
  plans: [
    { name: 'Club, one bag', price: 1900, shipping: 450, weight: 7 },
    { name: 'Club, two bags', price: 3600, shipping: 0, weight: 3 },
  ],
  /** First invoice for a new member. */
  welcomeDiscount: 0.2,
  taxRates: US_TAX,
};
