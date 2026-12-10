//! Provider 标题投影的唯一入口，供搜索与导入使用同一份中文标题和明确别名。
use serde_json::Value;

pub(crate) struct MangaTitles {
    pub display: String,
    pub original: Option<String>,
    pub alternatives: Vec<String>,
}

fn valid(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    (!text.is_empty() && text.len() <= 4096 && !text.chars().any(char::is_control))
        .then(|| text.to_owned())
}

fn preferred(value: &Value, languages: &[&str]) -> Option<String> {
    languages
        .iter()
        .find_map(|language| value.get(*language).and_then(valid))
}

pub(crate) fn manga_titles(attributes: &Value) -> Option<MangaTitles> {
    let primary = &attributes["title"];
    let aliases = attributes["altTitles"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let original = preferred(
        primary,
        &["zh", "zh-hans", "zh-hant", "en", "ja", "ja-ro", "zh-ro"],
    )
    .or_else(|| primary.as_object()?.values().find_map(valid));
    let chinese = ["zh", "zh-hans", "zh-hant", "zh-tw", "zh-hk"];
    let display = preferred(primary, &chinese)
        .or_else(|| {
            aliases
                .iter()
                .take(64)
                .find_map(|alias| preferred(alias, &chinese))
        })
        .or_else(|| original.clone())
        .or_else(|| {
            aliases
                .iter()
                .take(64)
                .find_map(|alias| alias.as_object()?.values().find_map(valid))
        })?;
    let mut alternatives = Vec::new();
    for localized in std::iter::once(primary).chain(aliases.iter().take(64)) {
        if let Some(values) = localized.as_object() {
            for title in values.values().filter_map(valid) {
                if title != display
                    && !alternatives
                        .iter()
                        .any(|item: &String| item.eq_ignore_ascii_case(&title))
                    && alternatives.len() < 32
                {
                    alternatives.push(title);
                }
            }
        }
    }
    Some(MangaTitles {
        original: original.filter(|title| title != &display),
        display,
        alternatives,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chinese_alias_survives_romanized_primary_and_keeps_international_names() {
        let value = serde_json::json!({"title":{"zh-ro":"Dòupò Cāngqióng"},"altTitles":[{"en":"Battle Through the Heavens"},{"zh":"斗破苍穹"}]});
        let title = manga_titles(&value).unwrap();
        assert_eq!(title.display, "斗破苍穹");
        assert_eq!(title.original.as_deref(), Some("Dòupò Cāngqióng"));
        assert!(
            title
                .alternatives
                .contains(&"Battle Through the Heavens".to_owned())
        );
    }
    #[test]
    fn malformed_or_unbounded_aliases_do_not_replace_a_valid_title() {
        let value = serde_json::json!({"title":{"en":"A real title"},"altTitles":[{"zh":"\u{0000}bad"},{"zh":"界".repeat(2000)}]});
        assert_eq!(manga_titles(&value).unwrap().display, "A real title");
    }
}
