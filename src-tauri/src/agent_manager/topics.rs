//! An event is a specific release, finding or announcement, not a broad subject.
use serde_json::Value;

pub(super) fn groups(raw: &str, count: usize) -> Result<Vec<Vec<usize>>, String> {
    let raw = raw
        .trim()
        .trim_start_matches("```json")
        .trim_end_matches("```")
        .trim();
    let groups: Vec<Vec<usize>> = serde_json::from_str(raw).map_err(|_| "主题分组格式错误")?;
    let mut ids: Vec<_> = groups.iter().flatten().copied().collect();
    ids.sort_unstable();
    if groups.iter().any(Vec::is_empty) || !ids.into_iter().eq(0..count) {
        return Err("主题分组缺失、重复或越界".into());
    }
    Ok(groups)
}

pub(super) fn evidence(event: &Value) -> String {
    ["title", "summary", "text"]
        .iter()
        .filter_map(|key| event[*key].as_str())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(400)
        .collect()
}

#[test]
fn groups_require_exact_partition() {
    assert_eq!(groups("[[2,0],[1]]", 3).unwrap()[0], vec![2, 0]);
    for raw in ["[[0,1],[1]]", "[[],[0,1]]", "[[0]]", "[[0,2]]", "bad"] {
        assert!(groups(raw, 2).is_err());
    }
}
