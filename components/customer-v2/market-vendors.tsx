"use client";
// Vendor-first Marketplace: a category banner, sub-category chips taken from the SKU groups
// vendors listed (Milk, Curd, Paneer ...), and one card per vendor who supplies what was picked.
import type * as React from "react";
import { BadgeCheck, MapPin, Star, Truck, Store } from "@/components/icons";
import { MARKET_GROUPS } from "@/lib/market-groups";
import type { Product, V3State, Vendor } from "@/components/sheplates-v3";
import { PhotoTile, money, priceOf, vendorPhoto } from "./kit";
import { OTHER_SUB, realVendorRating, type SubCategory } from "@/lib/market-vendors";

/** One line under the category name on the banner. */
const GROUP_BLURB: Record<string, string> = {
  "Ready to Cook": "Marinated, chopped and batter-ready, straight from local kitchens.",
  "Home Meals": "Home-style meals cooked by neighbourhood cooks near you.",
  "Cloud Kitchens": "Meals and party food from cloud kitchens and caterers near you.",
  "Meat & Seafood": "Fresh meat, fish and eggs from trusted local sellers.",
  "Vegetables & Fruits": "Farm-fresh vegetables and fruit from nearby sellers.",
  "Grocery & Staples": "Rice, dals, flours and daily groceries from local stores.",
  "Home Bakery": "Breads, cakes and sweets baked fresh by home bakers near you.",
  "Beverages & Dairy": "Fresh, daily milk and dairy essentials from trusted local dairies near you.",
  Snacks: "Savoury and sweet snacks from local makers.",
  "Premium & Artisan": "Small-batch and artisan food from specialist makers.",
};

export function MarketBanner({ category, vendorCount }: { category: string; vendorCount: number }) {
  const group = MARKET_GROUPS.find((item) => item.key === category);
  const title = category === "All" ? "Everything near you" : category;
  const blurb = group ? GROUP_BLURB[group.key] : category === "All" ? "Local kitchens, dairies and stores that deliver to your area." : `Vendors who supply ${category.toLowerCase()} near you.`;
  return <section className="sh k-mbanner" aria-label={`${title} category`}>
    <div className="k-mbanner-ic" aria-hidden>{group?.emoji ?? "🛍️"}</div>
    <div className="min-w-0">
      <h2>{title}</h2>
      <p>{blurb}</p>
    </div>
    <span className="k-mbanner-n" title="Vendors that are open, verified, within delivery range and have this in stock">{vendorCount} vendor{vendorCount === 1 ? "" : "s"} near you</span>
  </section>;
}

export function SubCategoryChips({ category, subs, sub, total, onSelect }: { category: string; subs: SubCategory[]; sub: string; total: number; onSelect: (key: string) => void }) {
  if (subs.length < 1) return null;
  const allLabel = category === "All" ? "All items" : `All ${category}`;
  return <section className="sh k-subchips" aria-label="Sub-categories">
    <button type="button" aria-pressed={sub === "All"} className={`k-sub${sub === "All" ? " on" : ""}`} onClick={() => onSelect("All")}>{allLabel}<span>{total}</span></button>
    {subs.map((item) => <button key={item.key} type="button" aria-pressed={sub === item.key} className={`k-sub${sub === item.key ? " on" : ""}`} onClick={() => onSelect(item.key)} title={item.key === OTHER_SUB ? "Items their vendors have not placed in a product group such as Milk or Curd" : undefined}>{item.key === OTHER_SUB ? "Other items" : item.key}<span>{item.count}</span></button>)}
  </section>;
}

export function ResultsToggle({ mode, onChange }: { mode: "vendors" | "products"; onChange: (mode: "vendors" | "products") => void }) {
  return <div className="sh k-toggle" role="tablist" aria-label="Show vendors or products">
    <button type="button" role="tab" aria-selected={mode === "vendors"} className={mode === "vendors" ? "on" : ""} onClick={() => onChange("vendors")}><Store className="size-4" />Vendors <small>(Recommended)</small></button>
    <button type="button" role="tab" aria-selected={mode === "products"} className={mode === "products" ? "on" : ""} onClick={() => onChange("products")}><Star className="size-4" />Products</button>
  </div>;
}

export type VendorResult = { vendor: Vendor; products: Product[]; distance: number | null; score: number };

export function VendorResultCard({ state, result, onOpen }: { state: V3State; result: VendorResult; onOpen: (vendorId: string) => void }) {
  const { vendor, products, distance } = result;
  const rating = realVendorRating(state, vendor.id);
  const previews = products.slice(0, 4);
  const more = products.length - previews.length;
  return <article className="sh k-vcard">
    <button type="button" className="k-vcard-photo" onClick={() => onOpen(vendor.id)} aria-label={`Open ${vendor.businessName}`}>
      <PhotoTile imageUrl={vendorPhoto(state, vendor)} category={vendor.category} initial={vendor.businessName?.[0]} className="k-vcard-img" emojiSize={44} />
      <span className="rate k-vcard-rate"><Star className="size-4" />{rating ? `${rating.average.toFixed(1)} (${rating.count} review${rating.count === 1 ? "" : "s"})` : "New"}</span>
    </button>
    <div className="k-vcard-main">
      <h3>{vendor.businessName}{vendor.verification === "Verified" && <BadgeCheck className="size-4 text-[#155F65]" aria-label="Verified" />}</h3>
      <span className="pill k-vcard-cat"><Store className="size-4" />{vendor.category}</span>
      {vendor.bio?.trim() && <p className="k-vcard-bio">{vendor.bio.trim()}</p>}
      <div className="k-vcard-meta">
        {distance !== null && <span><MapPin className="size-4" />{distance.toFixed(1)} km</span>}
        <span>{products.length} item{products.length === 1 ? "" : "s"} available</span>
      </div>
      <div className="k-vcard-badges">
        {vendor.delivery && <span className="pill ok"><Truck className="size-4" />Home delivery</span>}
        {vendor.pickup && <span className="pill ok"><Store className="size-4" />Self pickup</span>}
      </div>
    </div>
    <ul className="k-vcard-items" aria-label={`Items from ${vendor.businessName}`}>
      {previews.map((product) => <li key={product.id}>
        <PhotoTile imageUrl={product.imageUrl} category={product.category} className="k-vcard-pimg" emojiSize={26} />
        <b title={product.name}>{product.name}</b>
        <span>{money(priceOf(product, state))} / {product.baseUnit}</span>
      </li>)}
      {more > 0 && <li className="k-vcard-more"><span>+{more} more</span></li>}
    </ul>
    <button type="button" className="btn sm k-vcard-go" onClick={() => onOpen(vendor.id)}>View store →</button>
  </article>;
}

export function VendorResultList({ state, results, onOpen }: { state: V3State; results: VendorResult[]; onOpen: (vendorId: string) => void }): React.ReactNode {
  return <div className="k-vlist" data-testid="vendor-results">{results.map((result) => <VendorResultCard key={result.vendor.id} state={state} result={result} onOpen={onOpen} />)}</div>;
}
