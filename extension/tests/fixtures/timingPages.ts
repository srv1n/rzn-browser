export function arxivHtml(query: string) {
  const card = '<ol class="breathe-horizontal"><li class="arxiv-result"><p class="list-title"><a href="/abs/1234.5678">arXiv:1234.5678</a></p>' +
    '<p class="title">Fixture paper</p><p class="authors"><a>Fixture Author</a></p><span class="abstract-full">Fixture abstract</span>' +
    '<span><a href="/pdf/1234.5678">PDF</a></span><span class="primary-subject">cs.IR</span></li></ol>';
  const populated = '<input name="query" value="fixture query">' + card;
  return '<!doctype html><main>' + (query === 'wrong-context' ? '<input name="query" value="previous">' + card : populated) + '</main>';
}

export function storeHtml(id: string, mode: string | null) {
  const review = '<article data-review-key="a"><h3>First review</h3><p>Fixture text A</p></article>';
  const next = '<article data-review-key="b"><h3>Second review</h3><p>Fixture text B</p></article>';
  if (mode === 'virtual') return '<!doctype html><section id="allProductReviews">' + review +
    '</section><div style="height:1900px"></div><script>addEventListener("scroll", () => {document.querySelector("article").dataset.reviewKey="b"})</script>';
  if (mode === 'target') return '<!doctype html><section id="allProductReviews">' + review + next + '</section>';
  if (mode === 'end') return '<!doctype html><section id="allProductReviews">' + review + '<p data-feed-end>End of list</p></section>';
  if (mode === 'stopped') return '<!doctype html><section id="allProductReviews">' + review + '</section><div style="height:1900px"></div>';
  return '<!doctype html><main><h1>Fixture app ' + id + '</h1><div id="productRatings">5 stars</div>' +
    '<div id="product_media_phone_"><img src="data:," alt="Fixture shot"></div>' +
    '<section id="allProductReviews">' + review + '</section><div style="height:1900px"></div></main><script>' +
    'window.addEventListener("scroll", function append() {' +
    'if (window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 3) return;' +
    'document.getElementById("allProductReviews").insertAdjacentHTML("beforeend", ' + JSON.stringify(next) + ');' +
    'window.removeEventListener("scroll", append); });</script>';
}
