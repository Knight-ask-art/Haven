//! Pure CSS extraction for bounded HTML rules. No HTTP, persistence, or implicit fetches.
//! Callers must bind pages to one Registry snapshot and validate every network hop.
use haven_application::services::html_rule::*;
use haven_common::{
    AppError,
    network::{HttpUrlPolicy, parse_http_url},
};
use scraper::{ElementRef, Html, Selector, node::Node};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[derive(Clone, PartialEq, Eq, serde::Serialize)]
#[serde(transparent)]
pub struct SameOriginLocator(String);
impl std::fmt::Debug for SameOriginLocator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SameOriginLocator").finish_non_exhaustive()
    }
}
impl SameOriginLocator {
    /// Origin-relative canonical path/query only. Revalidate after decoding persisted values.
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn decode(rule: &CompiledHtmlSource, value: &str) -> Result<Self, AppError> {
        if !value.starts_with('/') || value.starts_with("//") {
            return Err(rule_error("locator", "必须是来源内的规范路径"));
        }
        let locator = resolve(rule, &rule.origin, value)?;
        if locator.0 != value {
            return Err(rule_error("locator", "路径不是规范形式"));
        }
        Ok(locator)
    }
    pub fn absolute_url(&self, rule: &CompiledHtmlSource) -> Result<String, AppError> {
        let validated = Self::decode(rule, &self.0)?;
        Ok(format!("{}{}", rule.origin, validated.0))
    }
    pub fn stable_id(&self) -> String {
        let digest = Sha256::digest(self.0.as_bytes());
        let encoded: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        format!("chapter_{encoded}")
    }
}
pub struct SearchEntry {
    pub title: String,
    pub detail: SameOriginLocator,
    pub author: Option<String>,
    pub cover: Option<SameOriginLocator>,
}
pub struct Detail {
    pub title: String,
    pub author: Option<String>,
    pub intro: Option<String>,
    pub cover: Option<SameOriginLocator>,
    pub toc: SameOriginLocator,
}
#[derive(Clone, PartialEq, Eq)]
pub struct ChapterEntry {
    pub title: String,
    pub locator: SameOriginLocator,
}
macro_rules! redacted { ($($t:ty),+) => { $(impl std::fmt::Debug for $t { fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result { f.debug_struct(stringify!($t)).finish_non_exhaustive() } })+ }; }
redacted!(SearchEntry, Detail, ChapterEntry);

fn selector(value: &str) -> Result<Selector, AppError> {
    validate_selector(value)?;
    Selector::parse(value).map_err(|_| rule_error("selector", "CSS 语法无效或不受支持"))
}
fn check_extraction(extraction: &Extraction) -> Result<(), AppError> {
    if let Selection::Css(css) = &extraction.selection {
        selector(css)?;
    }
    Ok(())
}
/// Both the compiler adapter and runtime use this gate, including CSS parser validation.
pub fn validate_rules(rule: &CompiledHtmlSource) -> Result<(), AppError> {
    rule.validate()?;
    selector(&rule.search.items)?;
    selector(&rule.toc.items)?;
    for extraction in [
        &rule.search.title,
        &rule.search.detail_link,
        &rule.detail.title,
        &rule.toc.title,
        &rule.toc.chapter_link,
    ] {
        check_extraction(extraction)?;
    }
    for extraction in [
        &rule.search.author,
        &rule.search.cover,
        &rule.detail.author,
        &rule.detail.intro,
        &rule.detail.cover,
        &rule.detail.toc_link,
    ]
    .into_iter()
    .flatten()
    {
        check_extraction(extraction)?;
    }
    match &rule.content {
        ContentRule::Book { paragraphs } => {
            selector(paragraphs)?;
        }
        ContentRule::Comic { images } => {
            selector(images)?;
        }
    }
    Ok(())
}
pub fn compile_legado(json: &str, kind: HtmlSourceKind) -> Result<CompiledHtmlSource, AppError> {
    let rule = compile_legado_json(json, kind)?;
    validate_rules(&rule)?;
    Ok(rule)
}
pub fn compile_native(json: &str) -> Result<CompiledHtmlSource, AppError> {
    let rule = decode_compiled(json)?;
    validate_rules(&rule)?;
    Ok(rule)
}
fn page(rule: &CompiledHtmlSource, html: &str) -> Result<Html, AppError> {
    validate_rules(rule)?;
    if html.is_empty() || html.len() > MAX_PAGE_BYTES {
        return Err(rule_error("page", "页面为空或超过 2 MiB"));
    }
    Ok(Html::parse_document(html))
}
fn checked_text(value: String, required: bool) -> Result<String, AppError> {
    if value.len() > MAX_TEXT_BYTES
        || value
            .chars()
            .any(|ch| ch.is_control() && !ch.is_whitespace())
        || (required && value.trim().is_empty())
    {
        return Err(rule_error("text", "提取文本为空或超过上限"));
    }
    Ok(value)
}
fn visible_text(element: ElementRef<'_>) -> Result<String, AppError> {
    let mut parts = Vec::new();
    let mut bytes = 0usize;
    for node in element.descendants() {
        let Node::Text(text) = node.value() else {
            continue;
        };
        if node.ancestors().any(|ancestor| matches!(ancestor.value(), Node::Element(el) if matches!(el.name(), "script"|"style"|"template"|"noscript"|"iframe"))) { continue; }
        for part in text.split_whitespace() {
            bytes = bytes.saturating_add(part.len() + 1);
            if bytes > MAX_TEXT_BYTES {
                return Err(rule_error("text", "提取文本超过上限"));
            }
            parts.push(part);
        }
    }
    checked_text(parts.join(" "), false)
}
fn extract(
    root: ElementRef<'_>,
    extraction: &Extraction,
    required: bool,
) -> Result<Option<String>, AppError> {
    let selected = match &extraction.selection {
        Selection::CurrentElement => Some(root),
        Selection::Css(css) => root.select(&selector(css)?).next(),
    };
    let Some(element) = selected else {
        return if required {
            Err(rule_error("extraction", "必需字段未匹配"))
        } else {
            Ok(None)
        };
    };
    let value = match extraction.output {
        Output::Text => visible_text(element)?,
        Output::Href => element.value().attr("href").unwrap_or("").trim().to_owned(),
        Output::Src => element.value().attr("src").unwrap_or("").trim().to_owned(),
    };
    if value.is_empty() {
        return if required {
            Err(rule_error("extraction", "必需字段为空"))
        } else {
            Ok(None)
        };
    }
    if value.len()
        > if extraction.output == Output::Text {
            MAX_TEXT_BYTES
        } else {
            MAX_LOCATOR_BYTES
        }
    {
        return Err(rule_error("extraction", "字段超过上限"));
    }
    Ok(Some(value))
}
fn required(root: ElementRef<'_>, extraction: &Extraction) -> Result<String, AppError> {
    extract(root, extraction, true)?.ok_or_else(|| rule_error("extraction", "必需字段为空"))
}
fn optional(
    root: ElementRef<'_>,
    extraction: &Option<Extraction>,
) -> Result<Option<String>, AppError> {
    extraction
        .as_ref()
        .map(|extraction| extract(root, extraction, false))
        .transpose()
        .map(Option::flatten)
}
fn resolve(
    rule: &CompiledHtmlSource,
    current: &str,
    raw: &str,
) -> Result<SameOriginLocator, AppError> {
    if raw.is_empty()
        || raw.len() > MAX_LOCATOR_BYTES
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return Err(rule_error("locator", "链接无效"));
    }
    let origin = parse_http_url(&rule.origin, HttpUrlPolicy::UserProvidedSource)
        .map_err(|_| rule_error("origin", "来源无效"))?
        .into_url();
    let current = origin
        .join(current)
        .map_err(|_| rule_error("locator", "页面地址无效"))?;
    if current.origin() != origin.origin()
        || !current.username().is_empty()
        || current.password().is_some()
        || current.fragment().is_some()
    {
        return Err(rule_error("locator", "当前页面不属于登记来源"));
    }
    let url = current
        .join(raw)
        .map_err(|_| rule_error("locator", "链接无效"))?;
    if url.origin() != origin.origin()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(rule_error("locator", "不允许跨源、凭据或 fragment 链接"));
    }
    parse_http_url(url.as_str(), HttpUrlPolicy::UserProvidedSource)
        .map_err(|_| rule_error("locator", "链接不符合来源策略"))?;
    let locator = format!(
        "{}{}",
        url.path(),
        url.query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default()
    );
    if locator.len() > MAX_LOCATOR_BYTES {
        return Err(rule_error("locator", "链接超过上限"));
    }
    Ok(SameOriginLocator(locator))
}
fn optional_link(
    rule: &CompiledHtmlSource,
    current: &str,
    value: Option<String>,
) -> Result<Option<SameOriginLocator>, AppError> {
    value.map(|raw| resolve(rule, current, &raw)).transpose()
}
fn check_current(rule: &CompiledHtmlSource, current: &str) -> Result<(), AppError> {
    resolve(rule, current, current).map(|_| ())
}
fn metadata_budget(total: &mut usize, values: &[&str]) -> Result<(), AppError> {
    for value in values {
        *total = total.saturating_add(value.len());
    }
    if *total > MAX_METADATA_TEXT_BYTES {
        return Err(rule_error("metadata", "提取结果总量超过 2 MiB"));
    }
    Ok(())
}
pub fn search(
    rule: &CompiledHtmlSource,
    current: &str,
    html: &str,
) -> Result<Vec<SearchEntry>, AppError> {
    let doc = page(rule, html)?;
    check_current(rule, current)?;
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut bytes = 0usize;
    for item in doc.select(&selector(&rule.search.items)?) {
        if entries.len() >= MAX_ITEMS {
            return Err(rule_error("search", "搜索结果超过上限"));
        }
        let detail = resolve(rule, current, &required(item, &rule.search.detail_link)?)?;
        if !seen.insert(detail.0.clone()) {
            return Err(rule_error("search", "搜索结果链接重复"));
        }
        let entry = SearchEntry {
            title: required(item, &rule.search.title)?,
            detail,
            author: optional(item, &rule.search.author)?,
            cover: optional_link(rule, current, optional(item, &rule.search.cover)?)?,
        };
        metadata_budget(
            &mut bytes,
            &[
                &entry.title,
                entry.author.as_deref().unwrap_or(""),
                entry.detail.as_str(),
                entry
                    .cover
                    .as_ref()
                    .map(SameOriginLocator::as_str)
                    .unwrap_or(""),
            ],
        )?;
        entries.push(entry);
    }
    Ok(entries)
}
pub fn detail(rule: &CompiledHtmlSource, current: &str, html: &str) -> Result<Detail, AppError> {
    let doc = page(rule, html)?;
    check_current(rule, current)?;
    let root = doc.root_element();
    let detail = Detail {
        title: required(root, &rule.detail.title)?,
        author: optional(root, &rule.detail.author)?,
        intro: optional(root, &rule.detail.intro)?,
        cover: optional_link(rule, current, optional(root, &rule.detail.cover)?)?,
        toc: match optional(root, &rule.detail.toc_link)? {
            Some(raw) => resolve(rule, current, &raw)?,
            None => resolve(rule, current, current)?,
        },
    };
    metadata_budget(
        &mut 0,
        &[
            &detail.title,
            detail.author.as_deref().unwrap_or(""),
            detail.intro.as_deref().unwrap_or(""),
            detail.toc.as_str(),
            detail
                .cover
                .as_ref()
                .map(SameOriginLocator::as_str)
                .unwrap_or(""),
        ],
    )?;
    Ok(detail)
}
pub fn toc(
    rule: &CompiledHtmlSource,
    current: &str,
    html: &str,
) -> Result<Vec<ChapterEntry>, AppError> {
    let doc = page(rule, html)?;
    check_current(rule, current)?;
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut bytes = 0usize;
    for item in doc.select(&selector(&rule.toc.items)?) {
        if entries.len() >= MAX_CHAPTERS {
            return Err(rule_error("toc", "章节超过上限"));
        }
        let locator = resolve(rule, current, &required(item, &rule.toc.chapter_link)?)?;
        if !seen.insert(locator.0.clone()) {
            return Err(rule_error("toc", "章节链接重复"));
        }
        let title = required(item, &rule.toc.title)?;
        metadata_budget(&mut bytes, &[&title, locator.as_str()])?;
        entries.push(ChapterEntry { title, locator });
    }
    if entries.is_empty() {
        return Err(rule_error("toc", "章节目录为空"));
    }
    Ok(entries)
}
pub fn book_paragraphs(rule: &CompiledHtmlSource, html: &str) -> Result<Vec<String>, AppError> {
    let doc = page(rule, html)?;
    let ContentRule::Book { paragraphs } = &rule.content else {
        return Err(rule_error("content", "不是连续正文规则"));
    };
    let mut result = Vec::new();
    let mut bytes = 0usize;
    for element in doc.select(&selector(paragraphs)?) {
        if result.len() >= 10000 {
            return Err(rule_error("content", "正文段落超过上限"));
        }
        let text = visible_text(element)?;
        if text.is_empty() {
            continue;
        }
        bytes = bytes.saturating_add(text.len());
        if bytes > MAX_TEXT_BYTES {
            return Err(rule_error("content", "正文超过上限"));
        }
        result.push(text);
    }
    if result.is_empty() {
        return Err(rule_error("content", "正文为空"));
    }
    Ok(result)
}
fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
/// Produces a complete immutable Article HTML snapshot, never an EPUB/BookReader claim.
/// The supplied pages must exactly cover the ordered TOC; no partial document is returned.
pub fn article_document(
    rule: &CompiledHtmlSource,
    title: &str,
    chapters: &[ChapterEntry],
    pages: &[(SameOriginLocator, String)],
) -> Result<Vec<u8>, AppError> {
    validate_rules(rule)?;
    checked_text(title.to_owned(), true)?;
    if chapters.is_empty() || chapters.len() > MAX_CHAPTERS || pages.len() != chapters.len() {
        return Err(rule_error("document", "必须提供完整章节正文"));
    }
    let mut output = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><h1>{}</h1>",
        escape(title)
    );
    let mut input = 0usize;
    let mut seen = HashSet::new();
    for (chapter, (locator, html)) in chapters.iter().zip(pages) {
        SameOriginLocator::decode(rule, locator.as_str())?;
        if &chapter.locator != locator || !seen.insert(locator.as_str()) {
            return Err(rule_error("document", "章节正文与目录不一致"));
        }
        checked_text(chapter.title.clone(), true)?;
        input = input.saturating_add(html.len());
        if input > MAX_TOTAL_INPUT_BYTES {
            return Err(rule_error("document", "全文输入超过上限"));
        }
        output.push_str(&format!("<h2>{}</h2>", escape(&chapter.title)));
        for text in book_paragraphs(rule, html)? {
            output.push_str("<p>");
            output.push_str(&escape(&text));
            output.push_str("</p>");
            if output.len() > MAX_DOCUMENT_BYTES {
                return Err(rule_error("document", "全文输出超过上限"));
            }
        }
    }
    output.push_str("</body></html>");
    if output.len() > MAX_DOCUMENT_BYTES {
        return Err(rule_error("document", "全文输出超过上限"));
    }
    Ok(output.into_bytes())
}
pub fn comic_pages(
    rule: &CompiledHtmlSource,
    current: &str,
    html: &str,
) -> Result<Vec<SameOriginLocator>, AppError> {
    let doc = page(rule, html)?;
    check_current(rule, current)?;
    let ContentRule::Comic { images } = &rule.content else {
        return Err(rule_error("content", "不是漫画页规则"));
    };
    let mut pages = Vec::new();
    let mut seen = HashSet::new();
    for element in doc.select(&selector(images)?) {
        if pages.len() >= MAX_COMIC_PAGES {
            return Err(rule_error("content", "漫画页超过上限"));
        }
        let src = element
            .value()
            .attr("src")
            .ok_or_else(|| rule_error("content", "漫画页缺少 src"))?;
        let locator = resolve(rule, current, src)?;
        if !seen.insert(locator.0.clone()) {
            return Err(rule_error("content", "漫画页链接重复"));
        }
        pages.push(locator);
    }
    if pages.is_empty() {
        return Err(rule_error("content", "漫画页为空"));
    }
    Ok(pages)
}

#[cfg(test)]
mod tests;
