/**
 * S14 R2.2 Task 3, test 14 (SDD ruling R22-2): approve, reject and setDisplayOrder never run for a seller.
 *
 * A compile-time lock, not a runtime test. They take an `EssActor` and there is no seller route to them; this file makes
 * `npx tsc --noEmit` fail ("Unused '@ts-expect-error' directive") the day any of them starts accepting a seller
 * `ListingActor`. It lives under `src/` because tsconfig.json checks only `src/**` (tests are excluded). The function is
 * never called and nothing imports this module; it holds no runtime behaviour.
 */
import type { EssActor } from '../../middleware/essActor.js';
import type { SellerActor } from '../../middleware/sellerActor.js';
import { listingsService, sellerListingActor, staffListingActor } from './listings.service.js';

export function sellerCannotReachStaffOnlyListingActions(seller: SellerActor, staff: EssActor): void {
  const asSeller = sellerListingActor(seller);
  const asStaffListingActor = staffListingActor(staff);

  // @ts-expect-error a seller ListingActor cannot approve
  void listingsService.approve(asSeller, 'rev', '2026-12-19T00:00:00+00:00');
  // @ts-expect-error a seller ListingActor cannot reject
  void listingsService.reject(asSeller, 'rev', 'reason', '2026-12-19T00:00:00+00:00');
  // @ts-expect-error a seller ListingActor cannot set the display order
  void listingsService.setDisplayOrder(asSeller, 'product', 1);
  // @ts-expect-error a bare SellerActor cannot approve either
  void listingsService.approve(seller, 'rev', '2026-12-19T00:00:00+00:00');
  // @ts-expect-error nor can any ListingActor: these three take the ESS staff person only
  void listingsService.approve(asStaffListingActor, 'rev', '2026-12-19T00:00:00+00:00');

  // Control: the same calls with an EssActor compile, so the errors above come from the actor alone.
  void listingsService.approve(staff, 'rev', '2026-12-19T00:00:00+00:00');
  void listingsService.reject(staff, 'rev', 'reason', '2026-12-19T00:00:00+00:00');
  void listingsService.setDisplayOrder(staff, 'product', 1);
}
