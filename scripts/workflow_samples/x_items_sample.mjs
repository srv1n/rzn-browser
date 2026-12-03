// Hand-built X samples through the capture path: the workflows' own mapping step run against a
// hand-built fixture of what capture_responses keeps (UserTweets / SearchTimeline batches and the
// post page's TweetResultByRestId / TweetDetail, shaped like X's GraphQL responses) plus the few
// cards still in the DOM. Not a recording:
// replace with real runs (`source: "recorded"`).
//
//   node scripts/workflow_samples/x_items_sample.mjs            # check samples are current
//   node scripts/workflow_samples/x_items_sample.mjs --write    # rewrite them
import { finish, sample } from './sample_lib.mjs';
import { cards, listTimeline, postPage, searchTimeline, userTweets } from './x_fixtures.mjs';

const article = ([sn, id, name, text, time]) => {
  const el = (attrs) => ({ getAttribute: (n) => attrs[n] ?? null, textContent: attrs.text || '', innerText: attrs.text || '', closest: () => el({ href: '/' + sn + '/status/' + id }) });
  return { querySelector: (sel) => {
    if (sel.includes("/status/'] time")) return el({});
    if (sel.includes('/status/')) return el({ href: '/' + sn + '/status/' + id });
    if (sel.includes('User-Name')) return el({ text: name });
    if (sel.includes('tweetText')) return el({ text });
    if (sel === 'time') return el({ datetime: time });
    if (sel.includes("'like'")) return el({ 'aria-label': '7 Likes. Like' });
    return null;
  } };
};
globalThis.document = { querySelectorAll: () => cards.map(article) };
// The capture path makes no request: any fetch here fails the build.
globalThis.fetch = () => { throw new Error('a read workflow must not fetch'); };

const note = 'Built by scripts/workflow_samples/x_items_sample.mjs from the workflow\'s own mapping step, a hand-built '
  + 'fixture of captured timeline responses and invented DOM cards; replace with a recorded run.';
await sample('workflows/x/x_profile_posts.json', ['jack', '20'], 'x_items_sample.mjs', { params: { captured_responses: userTweets }, note });
await sample('workflows/x/x_search_posts.json', ['jack', '40'], 'x_items_sample.mjs', { params: { captured_responses: searchTimeline }, note });
await sample('workflows/x/x_list_timeline.json', ['1234567890', '40'], 'x_items_sample.mjs', { params: { captured_responses: listTimeline }, note });

globalThis.location = { pathname: '/jack/status/1790000000000000002' };
await sample('workflows/x/x_open.json', ['https://x.com/jack/status/1790000000000000002'], 'x_items_sample.mjs', { params: { captured_responses: postPage },
  note: note.replace('captured timeline responses and invented DOM cards', 'captured post-page responses') });
finish();
