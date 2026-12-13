/** Set from `GET /api/auth/me`: the site has no password, so there is nothing to sign out of. */
let open = false;
export const setOpenSite = (v: boolean): void => {
  open = v;
};
export const isOpenSite = (): boolean => open;
