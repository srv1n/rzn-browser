// What counts as one page.

/** A page's address: `#/…` and `#!…` name another page of the site, `#section` a place on the same one. */
export const pageAddress = (url: string) => url.replace(/#(?![/!]).*$/, '');
