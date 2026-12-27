// Every state of the Saved page, for the unit tests and the screenshots. Made-up pages.
import type { SavedItem } from '../../ui/savedPages';
import type { SavedView } from './view';

/** Noon, so "Today" and "Yesterday" hold in every time zone. */
export const NOW = new Date(2026, 11, 27, 12).getTime();
const daysAgo = (n: number) => NOW - n * 86_400_000;

export const items: SavedItem[] = [
  { id: 'a', title: 'How to grow tomatoes on a small balcony', url: 'https://garden.example.com/tomatoes', site: 'garden.example.com', saved_at: daysAgo(0), text: 'Choose a pot at least 30 cm deep, put it where the sun shines for six hours, and water in the morning.' },
  { id: 'b', title: 'Easy apple cake', url: 'https://recipes.example.org/apple-cake', site: 'recipes.example.org', saved_at: daysAgo(1), text: 'Four apples, two eggs, a cup of flour. Bake for 45 minutes until the top is golden.' },
  { id: 'c', title: 'The night train to Vienna is back, with new sleeping cars, a dining car and one change fewer than before for travellers from the north', url: 'https://travel.example.com/night-train', site: 'travel.example.com', saved_at: daysAgo(15), text: 'Tickets for the summer go on sale in January.' },
  { id: 'd', title: 'Ten walks for a rainy day', url: 'https://walks.example.net/rain', site: 'walks.example.net', saved_at: daysAgo(400), text: 'Good shoes matter more than a good umbrella.' },
];

export const savedFixtures: Record<string, SavedView> = {
  'signed-out': { state: 'signed_out' },
  loading: { state: 'loading', query: '' },
  empty: { state: 'empty' },
  newest: { state: 'list', query: '', items, more: true },
  waiting: { state: 'list', query: '', items: [{ ...items[0], saved_at: undefined, waiting: true }, { ...items[1], partial: true }, items[2]], more: false },
  here: { state: 'list', query: '', items, more: false, here: true },
  results: { state: 'list', query: 'apple', items: [items[1]], more: false },
  'nothing-found': { state: 'nothing_found', query: 'bicycle' },
  'nothing-found-yet': { state: 'nothing_found', query: 'bicycle', soon: true },
  error: { state: 'error', query: '' },
  'remove-asked': { state: 'list', query: '', items, more: false, asking: 'b' },
  'remove-failed': { state: 'list', query: '', items, more: false, failed: 'b' },
};
