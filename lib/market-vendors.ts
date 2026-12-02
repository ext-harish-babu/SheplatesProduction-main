// Pure helpers behind the vendor-first Marketplace (kept free of React so they can be tested directly).
import type { Product, V3State } from "@/components/sheplates-v3";

/** Sample reviews the app generates for empty catalogues are never shown as a vendor's rating. */
const isSampleReview = (review: { customerEmail: string }) => /@sheplates\.demo$/i.test(review.customerEmail);

export function realVendorRating(state: V3State, vendorId: string) {
  const reviews = state.reviews.filter((review) => review.vendorId === vendorId && !isSampleReview(review));
  if (!reviews.length) return null;
  return { average: reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length, count: reviews.length };
}

export type SubCategory = { key: string; count: number };

/** Sub-categories of the products in view: the SKU group each vendor listed the item under. */
export function subCategoriesOf(products: Product[]): SubCategory[] {
  const counts = new Map<string, number>();
  let other = 0;
  for (const product of products) {
    const name = product.skuGroupName?.trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1); else other += 1;
  }
  const list = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => ({ key, count }));
  if (other) list.push({ key: OTHER_SUB, count: other });
  return list;
}

export const OTHER_SUB = "Other";

export function matchesSub(product: Product, sub: string) {
  if (sub === "All") return true;
  const name = product.skuGroupName?.trim();
  return sub === OTHER_SUB ? !name : name === sub;
}

