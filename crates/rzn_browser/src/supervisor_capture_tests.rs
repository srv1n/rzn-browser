//! Capture of opened pages (BFL-T-0025): the switch, the in-place read and the batches.

use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

/// A door that counts its calls and keeps every batch; `fail` makes the next call fail.
#[derive(Default)]
struct CountingDoor {
    calls: AtomicUsize,
    batches: StdMutex<Vec<Vec<Value>>>,
    fail: AtomicBool,
    refuse: AtomicBool,
    pause: AtomicBool,
    started: tokio::sync::Notify,
    resume: tokio::sync::Notify,
}

#[async_trait]
impl Door for CountingDoor {
    async fn push(&self, _target: &CaptureTarget, items: &[Value]) -> Result<Pushed> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.pause.swap(false, Ordering::SeqCst) {
            self.started.notify_one();
            self.resume.notified().await;
        }
        if self.fail.swap(false, Ordering::SeqCst) {
            return Err(anyhow!("door down"));
        }
        if self.refuse.swap(false, Ordering::SeqCst) {
            return save_outcome(413);
        }
        lock(&self.batches).push(items.to_vec());
        Ok(Pushed::Accepted(json!({"job_id": "j1"})))
    }
}

/// A fixed target; `None` is a browser not signed in or with no index chosen.
struct Fixed(Option<CaptureTarget>);

#[async_trait]
impl Targets for Fixed {
    async fn target(&self, _owner: &Owner) -> Result<CaptureTarget> {
        self.0
            .clone()
            .ok_or_else(|| anyhow!("not signed in to RZN"))
    }
}

fn signed_in() -> Arc<dyn Targets> {
    Arc::new(Fixed(Some(CaptureTarget {
        browser: "browser".into(),
        index_id: "i".into(),
        source_key: "main".into(),
        device: "dev".into(),
    })))
}

fn base() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("rzn-capture-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn page_item(n: usize) -> Value {
    json!({"type": "rzn.item/v2", "key": format!("https://example.com/p{n}"), "kind": "page"})
}

fn activity(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("capture").join(ACTIVITY_FILE))
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).expect("activity line"))
        .collect()
}

#[test]
fn a1_a_site_is_read_only_when_switched_on() {
    let site = site_of("https://www.VoiceBrainDump.com/blog/post?x=1").expect("site");
    assert_eq!(site, "voicebraindump.com");
    assert!(!switched_on(&[], &site), "default: every site off");
    assert!(!switched_on(&["lambda.ai".into()], &site));
    assert!(switched_on(&["voicebraindump.com".into()], &site));
    assert!(switched_on(&["WWW.voicebraindump.com".into()], &site));
    assert!(switched_on(
        &["voicebraindump.com".into()],
        "blog.voicebraindump.com"
    ));
    assert!(
        !switched_on(&["dump.com".into()], &site),
        "a suffix is not a domain"
    );
    assert_eq!(site_of("chrome://extensions"), None);
    assert_eq!(site_of("file:///tmp/a.html"), None);
}

#[tokio::test]
async fn a2_thirty_pages_make_at_most_two_push_calls() {
    let dir = base();
    let door = Arc::new(CountingDoor::default());
    let capture = Capture::with_door(&dir, door.clone(), signed_in());
    let start = 1_700_000_000_000;
    // The owner opens 30 pages, one every two seconds, the timer ticking every 5 s.
    for n in 0..30 {
        let now = start + n as i64 * 2_000;
        capture
            .offer(&Owner::default(), vec![page_item(n)], now)
            .await;
        if n % 3 == 0 {
            capture.tick(now, false).await;
        }
    }
    // The timer runs on until the last batch is due.
    let mut now = start + 60_000;
    while now <= start + 240_000 {
        capture.tick(now, false).await;
        now += 5_000;
    }
    let calls = door.calls.load(Ordering::SeqCst);
    assert!(calls <= 2, "{calls} push calls for 30 pages");
    let sent: usize = lock(&door.batches).iter().map(Vec::len).sum();
    assert_eq!(sent, 30, "every page sent once");
    let batches: Vec<_> = activity(&dir)
        .into_iter()
        .filter(|e| e["event"] == "batch_sent")
        .collect();
    assert_eq!(batches.len(), calls, "one activity line per batch sent");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_failed_push_is_never_merged_with_the_next_batch() {
    let dir = base();
    let door = Arc::new(CountingDoor::default());
    let capture = Capture::with_door(&dir, door.clone(), signed_in());
    door.fail.store(true, Ordering::SeqCst);
    capture
        .offer(&Owner::default(), vec![page_item(1)], 0)
        .await;
    assert_eq!(capture.tick(BATCH_MAX_AGE_MS, false).await, 1);
    assert!(
        lock(&door.batches).is_empty(),
        "the failed batch was not taken"
    );
    // New reads form their own batch.
    capture
        .offer(
            &Owner::default(),
            vec![page_item(3), page_item(2)],
            BATCH_MAX_AGE_MS + 1,
        )
        .await;
    assert_eq!(
        capture.tick(BATCH_MAX_AGE_MS + 5_000, false).await,
        0,
        "retried a minute later"
    );
    assert_eq!(capture.tick(2 * BATCH_MAX_AGE_MS, false).await, 1);
    assert_eq!(capture.tick(2 * BATCH_MAX_AGE_MS + 1, false).await, 2);
    let batches = lock(&door.batches).clone();
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[0].len(), 1);
    assert_eq!(batches[1].len(), 2);
    assert!(activity(&dir).iter().any(|e| e["event"] == "batch_held"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn overlapping_reads_keep_the_newer_revision_after_a_waiting_send() {
    overlapping_reads(false).await;
}

#[tokio::test]
async fn overlapping_reads_drop_superseded_items_when_a_failed_send_returns() {
    overlapping_reads(true).await;
}

async fn overlapping_reads(fail: bool) {
    let dir = base();
    let door = Arc::new(CountingDoor::default());
    let capture = Capture::with_door(&dir, door.clone(), signed_in());
    let owner = Owner::default();
    door.pause.store(true, Ordering::SeqCst);
    door.fail.store(fail, Ordering::SeqCst);
    // The last page follows the first full batch. On failure also replace
    // a page inside that batch, leaving its other pages eligible for retry.
    let old = (0..=BATCH_MAX_ITEMS).map(page_item).collect();
    let mut newer = vec![page_item(BATCH_MAX_ITEMS)];
    if fail {
        newer.push(page_item(0));
    }
    for page in &mut newer {
        page["revision"] = json!(2);
    }
    tokio::join!(capture.offer(&owner, old, 0), async {
        door.started.notified().await;
        capture.offer(&owner, newer.clone(), 1).await;
        door.resume.notify_one();
    });
    capture.tick(2, true).await;
    let sent = lock(&door.batches);
    let pages: Vec<_> = sent.iter().flatten().collect();
    assert_eq!(pages.len(), BATCH_MAX_ITEMS + 1);
    for expected in &newer {
        assert!(pages.contains(&expected));
    }
    assert_eq!(capture.lost(), 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn newer_page_supersedes_a_sealed_retry_before_the_next_flush() {
    let dir = base();
    let door = Arc::new(CountingDoor::default());
    let capture = Capture::with_door(&dir, door.clone(), signed_in());
    let owner = Owner::default();
    door.fail.store(true, Ordering::SeqCst);
    capture.offer(&owner, vec![page_item(0)], 0).await;
    capture.tick(0, true).await;
    let mut pages: Vec<_> = (0..25).map(page_item).collect();
    pages[0]["revision"] = json!(2);
    capture.offer(&owner, pages, 1).await;
    assert_eq!(lock(&door.batches)[0][0]["revision"], 2);
    assert_eq!(capture.tick(2, true).await, 0);
    assert_eq!(capture.lost(), 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn outage_caps_held_items_and_size_refusal_only_discards_one_batch() {
    let dir = base();
    let door = Arc::new(CountingDoor::default());
    let capture = Capture::with_door(&dir, door.clone(), signed_in());
    for start in (0..225).step_by(25) {
        door.fail.store(true, Ordering::SeqCst);
        capture
            .offer(
                &Owner::default(),
                (start..start + 25).map(page_item).collect(),
                0,
            )
            .await;
    }
    assert_eq!(capture.lost(), 25);
    assert_eq!(lock(&capture.batch)[0].items[0], page_item(25));
    door.refuse.store(true, Ordering::SeqCst);
    assert_eq!(capture.tick(1, true).await, 200);
    assert_eq!(capture.lost(), 50);
    assert_eq!(lock(&door.batches).len(), 7);
    assert!(lock(&door.batches).iter().all(|b| b.len() == 25));
    assert_eq!(lock(&door.batches)[0][0], page_item(50));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn no_target_holds_the_batch() {
    let dir = base();
    let door = Arc::new(CountingDoor::default());
    let capture = Capture::with_door(&dir, door.clone(), Arc::new(Fixed(None)));
    capture
        .offer(&Owner::default(), vec![page_item(1)], 0)
        .await;
    capture.tick(0, true).await;
    assert_eq!(door.calls.load(Ordering::SeqCst), 0);
    assert_eq!(lock(&capture.batch)[0].items.len(), 1, "still waiting");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 29 Nov: lambda.ai pages 301 to lambda.com, a site that was off, and nothing said so.
#[test]
fn every_page_not_read_leaves_one_line_saying_why() {
    let dir = base();
    let capture = Capture::with_door(&dir, Arc::new(CountingDoor::default()), signed_in());
    let on = vec!["lambda.ai".to_string(), "x.com".to_string()];
    let moved = "https://lambda.com/superintelligence";
    let from = Some("https://lambda.ai/superintelligence");
    assert_eq!(
        capture.admit(&Owner::default(), &on, false, moved, from, false, 0),
        Err("site_off")
    );
    let post = "https://deeptalk.lambda.ai/t/slow/3743";
    assert_eq!(
        capture.admit(&Owner::default(), &on, true, post, None, false, 0),
        Err("automation_paused")
    );
    assert_eq!(
        capture.admit(
            &Owner::default(),
            &on,
            false,
            "https://x.com/messages",
            None,
            false,
            0
        ),
        Err("not_an_item_page")
    );
    assert_eq!(
        capture.admit(&Owner::default(), &on, false, post, None, false, 0),
        Ok(("deeptalk.lambda.ai".into(), web_page()))
    );
    assert_eq!(
        capture.admit(&Owner::default(), &on, false, post, None, false, 1),
        Err("read_recently")
    );
    let lines = activity(&dir);
    let reasons: Vec<&str> = lines
        .iter()
        .map(|l| l["reason"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(
        reasons,
        [
            "site_off",
            "automation_paused",
            "not_an_item_page",
            "read_recently"
        ]
    );
    assert!(lines.iter().all(|l| l["event"] == "page_skipped"));
    assert_eq!(lines[0]["site"], "lambda.com");
    assert_eq!(lines[0]["from"], "https://lambda.ai/superintelligence");
    assert_eq!(lines[1].get("from"), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_reload_is_not_read_twice() {
    let capture = Capture::with_door(&base(), Arc::new(CountingDoor::default()), signed_in());
    let w = REREAD_AFTER_MS;
    assert!(capture.fresh(&Owner::default(), "https://example.com/a", 0, w));
    assert!(!capture.fresh(&Owner::default(), "https://example.com/a", w - 1, w));
    assert!(capture.fresh(&Owner::default(), "https://example.com/a", w, w));
}

#[test]
fn in_place_runs_only_read_only_steps_and_never_a_write() {
    let ro = json!(["read_only"]);
    let mut manifest = json!({"side_effects": [{"class": "read_only"}], "steps": [
        {"id": "a", "action": {"kind": "navigate_to_url", "side_effects": ["browser_state"]}},
        {"id": "b", "action": {"kind": "scroll_element_into_view", "side_effects": ro}},
        {"id": "c", "action": {"kind": "infinite_scroll", "side_effects": ro}},
        {"id": "d", "action": {"kind": "dismiss_popups", "side_effects": ro}},
        {"id": "e", "action": {"kind": "execute_javascript", "side_effects": ["browser_state"],
            "inputs": {"script": "location.assign('/x')"}}},
        {"id": "f", "action": {"kind": "wait_for_navigation", "side_effects": ro}},
        {"id": "g", "action": {"kind": "wait_for_element", "side_effects": ro}},
        {"id": "h", "action": {"kind": "execute_javascript", "side_effects": ro,
            "inputs": {"script": "return 1", "captured_responses": true}}},
        {"id": "i", "action": {"kind": "execute_javascript"}},
    ]});
    in_place(&mut manifest).expect("in place");
    let kept: Vec<_> = manifest["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .map(|s| s["id"].clone())
        .collect();
    assert_eq!(kept, vec![json!("g"), json!("h")]);
    let script = &manifest["steps"][1]["action"]["inputs"];
    assert_eq!(script["params"]["in_place"], true, "the script knows");
    assert!(script.get("captured_responses").is_none(), "{script}");
    let mut writes = json!({"side_effects": [{"class": "external_write"}], "steps": [{"action": {"kind": "click"}}]});
    assert!(in_place(&mut writes).is_err());
    let mut only_navigation = json!({"steps": [{"action": {"kind": "navigate_to_url"}}]});
    assert!(in_place(&mut only_navigation).is_err());
}

#[test]
fn a_post_or_thread_is_read_by_its_site_reader() {
    let post = |w| {
        Some(Reader {
            workflow: w,
            param: "url",
            rendered: false,
        })
    };
    let list = |w| {
        Some(Reader {
            workflow: w,
            param: "url",
            rendered: true,
        })
    };
    let reddit = Some(Reader {
        workflow: "reddit/thread",
        param: "post",
        rendered: false,
    });
    for (url, reader) in [
        ("https://x.com/jack/status/20", post("x/open")),
        ("https://twitter.com/jack/status/20?s=20", post("x/open")),
        ("https://x.com/i/web/status/20", post("x/open")),
        ("https://x.com/a/article/1890", post("x/open")),
        ("https://x.com/home", list("x/open")),
        ("https://x.com/jack", list("x/open")),
        ("https://x.com/jack/with_replies", list("x/open")),
        ("https://x.com/search?q=offline%20notes", list("x/open")),
        ("https://x.com/i/lists/1234567890", list("x/open")),
        ("https://x.com/messages", None),
        ("https://x.com/messages/123-456", None),
        ("https://x.com/i/bookmarks", None),
        ("https://x.com/settings/account", None),
        ("https://x.com/notifications", None),
        ("https://x.com/jack/followers", None),
        (
            "https://www.linkedin.com/feed/update/urn:li:activity:7400000000000000000/",
            post("linkedin/open"),
        ),
        (
            "https://www.linkedin.com/posts/ada_notes-activity-7400000000000000000-AbCd",
            post("linkedin/open"),
        ),
        ("https://www.linkedin.com/feed/", list("linkedin/open")),
        (
            "https://www.linkedin.com/in/ada/recent-activity/all/",
            list("linkedin/open"),
        ),
        (
            "https://www.linkedin.com/company/stripe/posts/",
            list("linkedin/open"),
        ),
        (
            "https://www.linkedin.com/company/stripe/",
            list("linkedin/open"),
        ),
        (
            "https://www.linkedin.com/pulse/offline-notes-ada-example-abcde/",
            post(WEB_PAGE_WORKFLOW),
        ),
        ("https://www.linkedin.com/in/ada/", list("linkedin/open")),
        ("https://www.linkedin.com/messaging/thread/2-abc/", None),
        (
            "https://www.linkedin.com/newsletters/offline-notes-7000000000000000000/",
            None,
        ),
        ("https://www.linkedin.com/jobs/view/123/", None),
        (
            "https://www.reddit.com/r/rust/comments/1y2ifey/a_title/",
            reddit,
        ),
        ("https://old.reddit.com/r/rust/comments/1y2ifey/", reddit),
        ("https://www.reddit.com/comments/1y2ifey", reddit),
        ("https://www.reddit.com/r/rust/", None),
        (
            "https://voicebraindump.com/offline",
            post(WEB_PAGE_WORKFLOW),
        ),
        ("https://notx.com/a/status/1", post(WEB_PAGE_WORKFLOW)),
    ] {
        assert_eq!(reader_for(url), reader, "{url}");
    }
}

fn web_page() -> Reader {
    Reader {
        workflow: WEB_PAGE_WORKFLOW,
        param: "url",
        rendered: false,
    }
}

/// A scroll report reads a page of rendered posts again after a short wait and leaves no line
/// when it is dropped; a scroll on any other page is dropped.
#[test]
fn a_scrolled_list_is_read_again_and_other_scrolls_are_dropped() {
    let dir = base();
    let capture = Capture::with_door(&dir, Arc::new(CountingDoor::default()), signed_in());
    let on = vec!["x.com".to_string(), "example.com".to_string()];
    let home = "https://x.com/home";
    let read = |url, rendered, at| {
        capture
            .admit(&Owner::default(), &on, false, url, None, rendered, at)
            .map(|(_, r)| r.rendered)
    };
    assert_eq!(read(home, false, 0), Ok(true));
    assert_eq!(
        read(home, true, RENDERED_REREAD_AFTER_MS - 1),
        Err("not_new")
    );
    assert_eq!(read(home, true, RENDERED_REREAD_AFTER_MS), Ok(true));
    assert_eq!(
        read(home, false, RENDERED_REREAD_AFTER_MS + 1),
        Err("read_recently")
    );
    assert_eq!(read("https://example.com/a", false, 0), Ok(false));
    assert_eq!(
        read("https://example.com/a", true, REREAD_AFTER_MS * 2),
        Err("not_new")
    );
    let reasons: Vec<Value> = activity(&dir).iter().map(|l| l["reason"].clone()).collect();
    assert_eq!(
        reasons,
        vec![json!("read_recently")],
        "only the load inside the window left a line"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A post read again unchanged (its counts aside) is not queued again; a changed one is.
#[test]
fn a_post_read_again_unchanged_is_not_queued_again() {
    let capture = Capture::with_door(&base(), Arc::new(CountingDoor::default()), signed_in());
    let post = |text: &str, likes: u64| {
        json!({"type": "rzn.item/v2", "key": "x:post:1",
        "blocks": [{"id": "1", "kind": "post", "text": text}], "counts": {"likes": likes}})
    };
    assert_eq!(
        capture.unseen(&Owner::default(), vec![post("a", 1)]).len(),
        1
    );
    assert_eq!(
        capture
            .unseen(&("other".into(), "other-device".into()), vec![post("a", 1)])
            .len(),
        1
    );
    assert_eq!(
        capture.unseen(&Owner::default(), vec![post("a", 2)]).len(),
        0,
        "counts alone are no change"
    );
    assert_eq!(
        capture
            .unseen(&Owner::default(), vec![post("a b", 2)])
            .len(),
        1,
        "the thread grew"
    );
}

/// An item that breaks the item rules is held back with its error, not queued.
#[test]
fn an_invalid_item_is_held_back() {
    let good = json!({"type": "rzn.item/v2", "key": "x:post:1", "kind": "post",
        "url": "https://x.com/ada/status/1", "author": {"name": "Ada", "id": "ada"},
        "published_at": "2026-11-20T09:00:00Z", "published_in": {"name": "X", "id": "x.com"},
        "blocks": [{"id": "1", "kind": "post", "text": "hi"}]});
    let mut bad = good.clone();
    bad["key"] = json!("x:post:2");
    bad["blocks"] = json!([{"id": "2", "kind": "post"}]);
    let (valid, held) = valid_items(vec![good.clone(), bad]);
    assert_eq!(valid, vec![good]);
    assert_eq!(held.len(), 1);
    assert_eq!(held[0]["key"], "x:post:2");
    assert_eq!(held[0]["reason"], "invalid");
}

#[test]
fn a_truncated_item_is_held_back() {
    let whole = json!({"type": "rzn.item/v2", "key": "reddit:thread:a"});
    let cut = json!({"type": "rzn.item/v2", "key": "reddit:thread:b",
        "truncated": {"reason": "more_comments_not_fetched", "returned_blocks": 3}});
    let (queued, held) = whole_items(vec![whole.clone(), cut]);
    assert_eq!(queued, vec![whole]);
    assert_eq!(
        held,
        vec![json!({"key": "reddit:thread:b", "reason": "more_comments_not_fetched", "url": null})]
    );
}

/// 29 Nov live test: X home held 5 posts behind "Show more", LinkedIn activity lists held posts
/// as text_collapsed, and an opened X thread came back as far as the page had drawn it. Those
/// posts are read again whole in a background tab; a whole timeline post and an X Article are not.
#[test]
fn a_post_shown_cut_is_read_whole_in_the_background() {
    let x_list = reader_for("https://x.com/home").expect("x list");
    let x_post = reader_for("https://x.com/ada/status/1").expect("x post");
    let li_list = reader_for("https://www.linkedin.com/in/ada/recent-activity/all/").expect("li");
    let item = |url: &str| json!({"type": "rzn.item/v2", "key": "k", "url": url});
    let cut = |url: &str| json!({"key": "k", "reason": "text_collapsed", "url": url});
    assert_eq!(
        to_read_whole(
            x_list,
            &[item("https://x.com/ada/status/1")],
            &[cut("https://x.com/ada/status/2")]
        ),
        vec!["https://x.com/ada/status/2"],
        "a whole timeline post is not read again"
    );
    assert_eq!(
        to_read_whole(x_post, &[item("https://x.com/ada/status/1")], &[]),
        vec!["https://x.com/ada/status/1"],
        "an opened post: its thread and long texts, from X's own responses"
    );
    let mut article = item("https://x.com/ada/status/3");
    article["fields"] = json!({"is_article": true});
    assert!(to_read_whole(x_post, &[article], &[]).is_empty());
    assert_eq!(
        to_read_whole(
            li_list,
            &[item(
                "https://www.linkedin.com/feed/update/urn:li:activity:1/"
            )],
            &[cut(
                "https://www.linkedin.com/feed/update/urn:li:activity:2/"
            )]
        ),
        vec!["https://www.linkedin.com/feed/update/urn:li:activity:2/"]
    );
    let other = json!({"key": "k", "reason": "more_comments_not_fetched", "url": "https://x.com/ada/status/4"});
    assert!(to_read_whole(x_list, &[], &[other]).is_empty());
    let reddit = reader_for("https://www.reddit.com/r/rust/comments/1y2ifey/").expect("reddit");
    assert!(to_read_whole(
        reddit,
        &[],
        &[cut("https://www.reddit.com/r/rust/comments/1y2ifey/")]
    )
    .is_empty());
}

/// Each post is read whole at most once, one read at a time, with a bounded wait list.
#[test]
fn a_post_is_read_whole_at_most_once() {
    let capture = Capture::with_door(&base(), Arc::new(CountingDoor::default()), signed_in());
    let x = reader_for("https://x.com/home").expect("x");
    let url = |n: usize| format!("https://x.com/ada/status/{n}");
    assert!(
        capture.want_whole(x, vec![url(1), url(2)]),
        "idle: start the reader"
    );
    assert!(
        !capture.want_whole(x, vec![url(1), url(3)]),
        "running: no second reader"
    );
    assert_eq!(capture.next_whole().map(|(_, u)| u), Some(url(1)));
    assert_eq!(capture.next_whole().map(|(_, u)| u), Some(url(2)));
    assert_eq!(
        capture.next_whole().map(|(_, u)| u),
        Some(url(3)),
        "1 was asked once only"
    );
    assert_eq!(capture.next_whole(), None);
    assert!(
        !capture.want_whole(x, vec![url(2)]),
        "read already: not again"
    );
    assert!(
        capture.want_whole(x, (10..40).map(url).collect()),
        "stopped: start again"
    );
    let mut waiting = 0;
    while capture.next_whole().is_some() {
        waiting += 1;
    }
    assert_eq!(waiting, WHOLE_QUEUE_MAX);
    assert!(
        capture.want_whole(x, vec![url(39)]),
        "one past the wait list is asked again later"
    );
}

/// 29 Nov: a re-read failed with only "EVAL_ERROR: step s5 (execute_javascript) failed"; the
/// log now carries what the script said.
#[test]
fn a_failed_read_says_what_the_step_said() {
    let mut result = crate::workflow_runner::run_result_shell(
        rzn_contracts::workflow::RunStatus::Failed,
        None,
        "r",
        "x/open",
        Some(rzn_contracts::workflow::RunError {
            code: "EVAL_ERROR".into(),
            message: "EVAL_ERROR: step s5 (execute_javascript) failed".into(),
            step_id: None,
            retry_hint: None,
        }),
    );
    assert_eq!(
        failure_of(&result),
        "EVAL_ERROR: step s5 (execute_javascript) failed"
    );
    result.failure_summary = Some(crate::workflow_health::failure_summary(
        "",
        Some(5),
        "step_failed",
        "EVAL_ERROR: X did not load post 2 on this page (execute_javascript)",
    ));
    assert_eq!(
        failure_of(&result),
        "EVAL_ERROR: step s5 (execute_javascript) failed: EVAL_ERROR: X did not load post 2 on this page (execute_javascript)"
    );
}

#[test]
fn the_site_readers_are_valid_in_place() {
    for (file, param, url, left) in [
        (
            "x/x_open.json",
            "url",
            "https://x.com/jack/status/20",
            vec!["s3", "s4", "s5"],
        ),
        (
            "linkedin/linkedin_open.json",
            "url",
            "https://www.linkedin.com/feed/update/urn:li:activity:7400000000000000000/",
            vec!["s3", "s4"],
        ),
        (
            "reddit/reddit-thread.json",
            "post",
            "https://www.reddit.com/r/rust/comments/1y2ifey/",
            vec!["s4", "s5"],
        ),
    ] {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../workflows")
            .join(file);
        let mut manifest: Value =
            serde_json::from_slice(&std::fs::read(&path).expect("manifest")).expect("json");
        in_place(&mut manifest).expect("in place");
        let kept: Vec<_> = manifest["steps"]
            .as_array()
            .expect("steps")
            .iter()
            .filter_map(|s| s["id"].as_str())
            .collect();
        assert_eq!(kept, left, "{file}");
        let params = HashMap::from([(param.to_string(), url.to_string())]);
        load_workflow_value_for_run(manifest, &params).expect("valid manifest");
    }
}

#[test]
fn a_read_returns_one_item_or_a_page() {
    assert_eq!(items_of(Some(page_item(1))).expect("item").len(), 1);
    let page = json!({"type": "rzn.items/v2", "items": [page_item(1), page_item(2)]});
    assert_eq!(items_of(Some(page)).expect("page").len(), 2);
    assert!(items_of(Some(json!({"text": "x"}))).is_err());
    assert!(items_of(None).is_err());
}

#[test]
fn the_web_page_workflow_is_valid_and_runs_whole_in_place() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../workflows/web/web_page.json");
    let mut manifest: Value =
        serde_json::from_slice(&std::fs::read(&path).expect("web/page manifest")).expect("json");
    assert_eq!(manifest["id"], WEB_PAGE_WORKFLOW);
    let steps = manifest["steps"].as_array().map(Vec::len);
    in_place(&mut manifest).expect("in place");
    assert_eq!(
        manifest["steps"].as_array().map(Vec::len),
        steps,
        "nothing dropped"
    );
    let params = HashMap::from([("url".to_string(), "https://example.com/a".to_string())]);
    load_workflow_value_for_run(manifest, &params).expect("valid manifest");
}

/// BAC-T-0002 A2, BAC-T-0004 A3: a read made as another account is held, and the item the door
/// gets never carries the account.
#[test]
fn a_read_by_another_account_is_not_delivered() {
    let dir = base();
    let capture = Capture::with_door(&dir, Arc::new(CountingDoor::default()), signed_in());
    let read_as = |handle: &str| {
        let mut output = Some(json!({"type": "rzn.item/v2", "key": "x:post:1",
            "account": {"context": "account", "ref": format!("x:{handle}")}}));
        let account = take_account(&mut output).unwrap();
        assert_eq!(
            output,
            Some(json!({"type": "rzn.item/v2", "key": "x:post:1"}))
        );
        account
    };
    let known = vec!["x:alice".to_string()];
    assert_eq!(capture.account_drift("x", &read_as("alice"), &known), None);
    let drift = capture.account_drift("x", &read_as("bob"), &known).unwrap();
    assert!(drift.contains("read as x:bob, expected x:alice"), "{drift}");
    assert!(capture
        .account_drift("x", &ProducingAccount::Public, &known)
        .is_some());

    // No account known: the first read sets it, a later different one is held.
    assert_eq!(
        capture.account_drift("reddit", &ProducingAccount::Unknown, &[]),
        None
    );
    assert_eq!(
        capture.account_drift("reddit", &ProducingAccount::Public, &[]),
        None
    );
    assert!(capture
        .account_drift("reddit", &read_as("carol"), &[])
        .is_some());
}
