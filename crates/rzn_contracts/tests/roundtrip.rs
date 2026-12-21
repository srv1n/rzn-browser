use rzn_contracts::browser::*;
use std::collections::HashMap;

#[test]
fn snapshot_roundtrips() {
    let mut attrs = HashMap::new();
    attrs.insert("id".to_string(), "q".to_string());

    let snap = BrowserSnapshot {
        version: BROWSER_CONTRACT.to_string(),
        dom_hash: "abc123".to_string(),
        metadata: SnapshotMetadata {
            timestamp: 123456,
            url: "https://example.com".to_string(),
            title: "Example".to_string(),
            viewport: Viewport {
                width: 1200,
                height: 800,
            },
        },
        elements: vec![BrowserElement {
            encoded_id: "elem_0".to_string(),
            tag: "input".to_string(),
            text: None,
            attributes: attrs,
            selector: "#q".to_string(),
            spatial_info: Some(SpatialInfo {
                x: 10,
                y: 20,
                width: 100,
                height: 30,
                area: 3000,
                viewport_position: "top".to_string(),
            }),
        }],
        prompt: Some("PROMPT".to_string()),
        capabilities: None,
    };

    let json = serde_json::to_string(&snap).expect("serialize");
    let back: BrowserSnapshot = serde_json::from_str(&json).expect("deserialize");
    assert_eq!(snap, back);
}

#[test]
fn action_roundtrips() {
    let a = BrowserAction::FillInputField {
        target: BrowserTarget::from_encoded_id("elem_0"),
        value: "hello".to_string(),
        clear_first: Some(true),
        simulate_typing: Some(true),
        delay_ms: Some(25),
        timeout_ms: Some(5000),
    };

    let json = serde_json::to_string(&a).expect("serialize");
    let back: BrowserAction = serde_json::from_str(&json).expect("deserialize");
    assert_eq!(a, back);
}
