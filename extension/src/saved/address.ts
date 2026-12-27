// What counts as one page.
import { sha256Hex } from '../fleet/release_verify';

/** A page's address: `#/…` and `#!…` name another page of the site, `#section` a place on the same one. */
export const pageAddress = (url: string) => url.replace(/#(?![/!]).*$/, '');
export const addressHash = (url: string) => sha256Hex(new TextEncoder().encode(pageAddress(url)));
