import type { MonKey } from './i18n/mon.en';
import subscription from '../private-assets/monetising/subscription.avif';
import credits from '../private-assets/monetising/credits.avif';
import groupCredits from '../private-assets/monetising/group-credits.avif';
import putYourself from '../private-assets/monetising/put-yourself.avif';
import ads from '../private-assets/monetising/ads.avif';
import sponsoredIntro from '../private-assets/monetising/sponsored-intro.avif';
import productPlacement from '../private-assets/monetising/product-placement.avif';
import brandedSeries from '../private-assets/monetising/branded-series.avif';
import shoppable from '../private-assets/monetising/shoppable.avif';


/**
 * Data of the Monetising concept page (owner template `~/Downloads/monetising-4.html`, DECISIONS "Cerințe noi").
 * The page describes ideas only: no payment, no claim that any of this exists. Images are the template's 9 stock
 * photos (Magnific / Freepik, approved and downloaded 2026-12-12) converted to AVIF in `src/private-assets/monetising/`
 * (not `public/`: they are built to `dist-private/` and served to a site session only, REVIEW-PAGES item 2).
 * Icons: the template's own inline SVG shapes (viewBox 0 0 32 32, stroke only).
 */
export type MonCard = {
  id: 'subscription' | 'credits' | 'group' | 'yourself' | 'ads' | 'intro' | 'placement' | 'series' | 'shoppable';
  img: string;
  /** SVG children of the icon, as in the template. */
  icon: { rect?: { x: number; y: number; width: number; height: number; rx?: number }[]; circle?: { cx: number; cy: number; r: number }[]; path?: string[] };
};

export const MON_VIEWERS: MonCard[] = [
  { id: 'subscription', img: subscription, icon: { rect: [{ x: 3, y: 5, width: 26, height: 18, rx: 2 }], path: ['M13 10l7 4-7 4zM10 28h12'] } },
  { id: 'credits', img: credits, icon: { circle: [{ cx: 16, cy: 16, r: 13 }], path: ['M16 9l2 5 5 2-5 2-2 5-2-5-5-2 5-2z'] } },
  {
    id: 'group',
    img: groupCredits,
    icon: {
      circle: [
        { cx: 16, cy: 10, r: 5 },
        { cx: 5, cy: 13, r: 3 },
        { cx: 27, cy: 13, r: 3 },
      ],
      path: ['M7 27c0-12 18-12 18 0', 'M1 24c0-4 2-5 5-5M31 24c0-4-2-5-5-5'],
    },
  },
  { id: 'yourself', img: putYourself, icon: { circle: [{ cx: 16, cy: 12, r: 5 }], path: ['M3 9V3h6M23 3h6v6M29 23v6h-6M9 29H3v-6', 'M8 25c1-9 15-9 16 0'] } },
];

export const MON_BRANDS: MonCard[] = [
  { id: 'ads', img: ads, icon: { path: ['M4 12v8h5l12 7V5L9 12zM25 11c3 2 3 8 0 10'] } },
  { id: 'intro', img: sponsoredIntro, icon: { path: ['M6 30V4M6 5h20l-5 7 5 7H6'] } },
  { id: 'placement', img: productPlacement, icon: { circle: [{ cx: 10, cy: 10, r: 2 }], path: ['M4 4h11l13 13-11 11L4 15z'] } },
  { id: 'series', img: brandedSeries, icon: { rect: [{ x: 3, y: 12, width: 26, height: 17, rx: 2 }], path: ['M3 12l24-8 2 6M10 10l5-4M18 8l5-5M13 17l8 4-8 4z'] } },
  { id: 'shoppable', img: shoppable, icon: { path: ['M7 11h18l2 18H5zM11 14V9c0-8 10-8 10 0v5'] } },
];

export const monKey = (c: MonCard, part: 'title' | 'short' | 'long') => `mon.${c.id}.${part}` as MonKey;
