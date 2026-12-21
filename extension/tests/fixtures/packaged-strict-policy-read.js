// Reviewed fixture operation. This file is added to the private test bundle only.
// It reads four fixed DOM fields on one loopback top-frame route and has no inputs.
(() => {
  if (window !== window.top || location.protocol !== 'http:' ||
      location.hostname !== '127.0.0.1' || location.pathname !== '/feed/') {
    throw new Error('Packaged read called outside the strict-policy fixture');
  }
  const text = selector => document.querySelector(selector)?.textContent?.trim() ?? null;
  return {
    title: document.title,
    headline: text('main > h1'),
    author: text('main > article > a[rel="author"]'),
    publishedAt: document.querySelector('main > article > time')?.getAttribute('datetime') ?? null,
  };
})();
