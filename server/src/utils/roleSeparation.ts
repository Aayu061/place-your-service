/**
 * S14 R2.1: the database refuses a staff row or an ESS role for a person who is an active seller user (triggers
 * trg_staff_not_seller_user and trg_app_role_grants_not_seller_user, P0001 "PERSON_IS_SELLER_USER: ..."). This tells that
 * refusal apart, so the screen shows the plain reason and never the database text.
 */
export function isSellerUserRefusal(error: { code?: string; message?: string } | null | undefined): boolean {
  return error?.code === 'P0001' && /^PERSON_IS_SELLER_USER:/.test(error.message ?? '');
}

export const SELLER_USER_NO_ESS_ROLE = 'This person is a seller user and cannot have an ESS role.';
export const SELLER_USER_NO_STAFF = 'This person is a seller user and cannot be staff.';
