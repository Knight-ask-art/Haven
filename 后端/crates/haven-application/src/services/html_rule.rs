//! Bounded declarative HTML rules. Registry owns persistence; this module owns no state.
//! Legado compatibility is deliberately restricted to CSS extraction and GET query keys.
use haven_common::{
    AppError, ErrorKind,
    network::{HttpUrlPolicy, parse_http_url},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const MAX_RULE_BYTES: usize = 64 * 1024;
pub const MAX_SELECTOR_BYTES: usize = 1024;
pub const MAX_PAGE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_ITEMS: usize = 200;
pub const MAX_CHAPTERS: usize = 500;
pub const MAX_COMIC_PAGES: usize = 500;
pub const MAX_TEXT_BYTES: usize = 1024 * 1024;
pub const MAX_METADATA_TEXT_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_DOCUMENT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_TOTAL_INPUT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_LOCATOR_BYTES: usize = 2048;

pub fn rule_error(field: &str, reason: &str) -> AppError {
    // Callers pass fixed schema field paths/reasons, never rule values or HTML.
    AppError::new(
        "HTML_RULE_INVALID",
        ErrorKind::Validation,
        format!("HTML 规则 {field}: {reason}"),
        false,
    )
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HtmlSourceKind {
    Book,
    Comic,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Output {
    Text,
    Href,
    Src,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "target",
    content = "selector",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum Selection {
    CurrentElement,
    Css(String),
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Extraction {
    pub selection: Selection,
    pub output: Output,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    content = "value",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum QueryValue {
    Literal(String),
    SearchKey,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryPart {
    pub name: String,
    pub value: QueryValue,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchRequest {
    pub path: String,
    pub query: Vec<QueryPart>,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchRule {
    pub request: SearchRequest,
    pub items: String,
    pub title: Extraction,
    pub detail_link: Extraction,
    pub author: Option<Extraction>,
    pub cover: Option<Extraction>,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetailRule {
    pub title: Extraction,
    pub author: Option<Extraction>,
    pub intro: Option<Extraction>,
    pub cover: Option<Extraction>,
    pub toc_link: Option<Extraction>,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TocRule {
    pub items: String,
    pub title: Extraction,
    pub chapter_link: Extraction,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum ContentRule {
    Book { paragraphs: String },
    Comic { images: String },
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompiledHtmlSource {
    pub schema_version: u32,
    pub origin: String,
    pub kind: HtmlSourceKind,
    pub search: SearchRule,
    pub detail: DetailRule,
    pub toc: TocRule,
    pub content: ContentRule,
}
macro_rules! redacted_debug { ($($t:ty),+) => { $(impl std::fmt::Debug for $t {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.debug_struct(stringify!($t)).finish_non_exhaustive() }
})+ }; }
redacted_debug!(
    Selection,
    Extraction,
    QueryValue,
    QueryPart,
    SearchRequest,
    SearchRule,
    DetailRule,
    TocRule,
    ContentRule,
    CompiledHtmlSource
);

fn bounded(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}
pub fn validate_selector(value: &str) -> Result<(), AppError> {
    if !bounded(value, MAX_SELECTOR_BYTES)
        || [
            "@",
            "{{",
            "}}",
            "##",
            "&&",
            "||",
            "%%",
            "<js",
            "javascript:",
            "xpath:",
            "json:",
        ]
        .iter()
        .any(|x| value.to_ascii_lowercase().contains(x))
    {
        return Err(rule_error(
            "selector",
            "仅支持有界 CSS；不支持脚本、组合规则、模板或正则",
        ));
    }
    Ok(())
}
fn validate_extraction(value: &Extraction, expected: Output) -> Result<(), AppError> {
    if value.output != expected {
        return Err(rule_error("extraction", "提取类型与字段不符"));
    }
    if let Selection::Css(css) = &value.selection {
        validate_selector(css)?;
    }
    Ok(())
}
impl CompiledHtmlSource {
    /// Structural/dialect validation. Infrastructure additionally parses CSS syntax.
    pub fn validate(&self) -> Result<(), AppError> {
        if self.schema_version != 1 || self.origin.len() > 2048 {
            return Err(rule_error("schemaVersion", "版本或来源地址无效"));
        }
        let origin = parse_http_url(&self.origin, HttpUrlPolicy::UserProvidedSource)
            .map_err(|_| rule_error("origin", "来源地址无效"))?
            .into_url();
        if origin.origin().ascii_serialization() != self.origin {
            return Err(rule_error("origin", "必须是规范化来源 origin"));
        }
        validate_selector(&self.search.items)?;
        validate_selector(&self.toc.items)?;
        for text in [&self.search.title, &self.detail.title, &self.toc.title] {
            validate_extraction(text, Output::Text)?;
        }
        for text in [&self.search.author, &self.detail.author, &self.detail.intro]
            .into_iter()
            .flatten()
        {
            validate_extraction(text, Output::Text)?;
        }
        for link in [&self.search.detail_link, &self.toc.chapter_link] {
            validate_extraction(link, Output::Href)?;
        }
        if let Some(link) = &self.detail.toc_link {
            validate_extraction(link, Output::Href)?;
        }
        for image in [&self.search.cover, &self.detail.cover]
            .into_iter()
            .flatten()
        {
            validate_extraction(image, Output::Src)?;
        }
        match (&self.kind, &self.content) {
            (HtmlSourceKind::Book, ContentRule::Book { paragraphs }) => {
                validate_selector(paragraphs)?
            }
            (HtmlSourceKind::Comic, ContentRule::Comic { images }) => validate_selector(images)?,
            _ => return Err(rule_error("content", "媒介种类与正文规则不符")),
        }
        let request = &self.search.request;
        if !bounded(&request.path, MAX_LOCATOR_BYTES)
            || !request.path.starts_with('/')
            || request.path.starts_with("//")
            || request.path.contains(['?', '#', '\\', '{', '}'])
            || request.query.len() > 32
        {
            return Err(rule_error(
                "search.request",
                "只允许同源 GET 路径与有界查询参数",
            ));
        }
        if !request
            .query
            .iter()
            .any(|part| part.value == QueryValue::SearchKey)
        {
            return Err(rule_error("search.request", "必须包含查询参数 {{key}}"));
        }
        for part in &request.query {
            if !bounded(&part.name, 128) || part.name.contains(['{', '}']) {
                return Err(rule_error("search.query", "参数名无效"));
            }
            if let QueryValue::Literal(value) = &part.value {
                if value.len() > 2048
                    || value.chars().any(char::is_control)
                    || value.contains(['{', '}'])
                {
                    return Err(rule_error("search.query", "参数值无效"));
                }
            }
        }
        if serde_json::to_vec(self)
            .map_err(|_| rule_error("schema", "规则无效"))?
            .len()
            > MAX_RULE_BYTES
        {
            return Err(rule_error("schema", "规则超过 64 KiB"));
        }
        Ok(())
    }
    pub fn search_url(&self, key: &str) -> Result<String, AppError> {
        self.validate()?;
        if !bounded(key, 512) {
            return Err(rule_error("search.key", "查询内容无效"));
        }
        let base = parse_http_url(&self.origin, HttpUrlPolicy::UserProvidedSource)
            .map_err(|_| rule_error("origin", "来源地址无效"))?
            .into_url();
        let mut url = base
            .join(&self.search.request.path)
            .map_err(|_| rule_error("search.path", "路径无效"))?;
        if url.origin() != base.origin() {
            return Err(rule_error("search.path", "不允许跨源"));
        }
        {
            let mut pairs = url.query_pairs_mut();
            for part in &self.search.request.query {
                pairs.append_pair(
                    &part.name,
                    match &part.value {
                        QueryValue::Literal(value) => value,
                        QueryValue::SearchKey => key,
                    },
                );
            }
        }
        Ok(url.to_string())
    }
}

pub fn decode_compiled(json: &str) -> Result<CompiledHtmlSource, AppError> {
    if json.len() > MAX_RULE_BYTES {
        return Err(rule_error("schema", "规则超过 64 KiB"));
    }
    let result: CompiledHtmlSource =
        serde_json::from_str(json).map_err(|_| rule_error("schema", "规则字段或形状无效"))?;
    result.validate()?;
    Ok(result)
}
fn object<'a>(value: &'a Value, field: &str) -> Result<&'a Map<String, Value>, AppError> {
    value
        .as_object()
        .ok_or_else(|| rule_error(field, "必须是对象"))
}
fn meaningful(value: &Value) -> bool {
    !value.is_null() && !value.as_str().is_some_and(|s| s.trim().is_empty())
}
fn fields(map: &Map<String, Value>, allowed: &[&str], field: &str) -> Result<(), AppError> {
    if let Some((key, _)) = map
        .iter()
        .find(|(key, value)| !allowed.contains(&key.as_str()) && meaningful(value))
    {
        // Report recognized schema names, never arbitrary input keys or values.
        let known_unsupported = [
            "webJs",
            "nextContentUrl",
            "nextTocUrl",
            "replaceRegex",
            "sourceRegex",
            "headers",
            "header",
            "loginUrl",
            "bookUrlPattern",
        ];
        let path = if known_unsupported.contains(&key.as_str()) {
            format!("{field}.{key}")
        } else {
            field.to_owned()
        };
        return Err(rule_error(
            &path,
            "含未支持字段（脚本、分页、正则等不可忽略）",
        ));
    }
    Ok(())
}
fn text<'a>(map: &'a Map<String, Value>, key: &str, field: &str) -> Result<&'a str, AppError> {
    map.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| rule_error(field, "缺少必需规则"))
}
fn css(value: &str) -> Result<String, AppError> {
    let value = value.trim();
    if ["class.", "tag.", "id."]
        .iter()
        .any(|prefix| value.starts_with(prefix))
    {
        return Err(rule_error(
            "selector",
            "不支持默认 JSoup 规则语法，请使用明确 CSS 选择器",
        ));
    }
    let stripped = if value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("@css:"))
    {
        &value[5..]
    } else {
        value.strip_prefix("@@").unwrap_or(value)
    };
    validate_selector(stripped)?;
    Ok(stripped.to_owned())
}
fn extraction(value: &str, output: Output) -> Result<Extraction, AppError> {
    let (selector, suffix) = value
        .trim()
        .rsplit_once('@')
        .ok_or_else(|| rule_error("extraction", "必须明确 @text、@href 或 @src"))?;
    let actual = match suffix {
        "text" => Output::Text,
        "href" => Output::Href,
        "src" => Output::Src,
        _ => return Err(rule_error("extraction", "提取方式不受支持")),
    };
    let result = Extraction {
        selection: if selector.is_empty() {
            Selection::CurrentElement
        } else {
            Selection::Css(css(selector)?)
        },
        output: actual,
    };
    validate_extraction(&result, output)?;
    Ok(result)
}
fn optional(
    map: &Map<String, Value>,
    key: &str,
    output: Output,
) -> Result<Option<Extraction>, AppError> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.trim().is_empty() => Ok(None),
        Some(Value::String(s)) => extraction(s, output).map(Some),
        _ => Err(rule_error("extraction", "可选规则必须为字符串")),
    }
}
fn search_request(origin: &str, template: &str) -> Result<SearchRequest, AppError> {
    if template.len() > 4096 || template.contains([',', '\\', '#']) {
        return Err(rule_error(
            "searchUrl",
            "只支持 GET URL，不支持选项或 fragment",
        ));
    }
    let (path, query) = template
        .split_once('?')
        .ok_or_else(|| rule_error("searchUrl", "{{key}} 必须位于查询参数值"))?;
    if path.contains(['{', '}']) {
        return Err(rule_error("searchUrl", "不允许 host 或 path 模板"));
    }
    // URL decoding happens before matching; only a complete query value can be a key.
    let base = parse_http_url(origin, HttpUrlPolicy::UserProvidedSource)
        .map_err(|_| rule_error("origin", "来源地址无效"))?
        .into_url();
    let resolved = base
        .join(path)
        .map_err(|_| rule_error("searchUrl", "URL 无效"))?;
    if resolved.origin() != base.origin()
        || !resolved.username().is_empty()
        || resolved.password().is_some()
    {
        return Err(rule_error("searchUrl", "搜索地址必须同源"));
    }
    let mut url = resolved.clone();
    url.set_query(Some(query));
    let mut parts = Vec::new();
    for (name, value) in url.query_pairs() {
        let value = if value == "{{key}}" {
            QueryValue::SearchKey
        } else {
            if value.contains(['{', '}']) {
                return Err(rule_error("searchUrl", "仅支持完整参数值 {{key}}"));
            }
            QueryValue::Literal(value.into_owned())
        };
        parts.push(QueryPart {
            name: name.into_owned(),
            value,
        });
    }
    Ok(SearchRequest {
        path: resolved.path().to_owned(),
        query: parts,
    })
}
/// Explicit kind is selected by the import action; never infer media from a Legado integer.
pub fn compile_legado_json(
    json: &str,
    kind: HtmlSourceKind,
) -> Result<CompiledHtmlSource, AppError> {
    if json.len() > MAX_RULE_BYTES {
        return Err(rule_error("source", "输入超过 64 KiB"));
    }
    let value: Value = serde_json::from_str(json).map_err(|_| rule_error("source", "JSON 无效"))?;
    let root = object(&value, "source")?;
    fields(
        root,
        &[
            "bookSourceName",
            "bookSourceGroup",
            "bookSourceUrl",
            "searchUrl",
            "ruleSearch",
            "ruleBookInfo",
            "ruleToc",
            "ruleContent",
            "comment",
            "enabled",
            "enabledExplore",
            "bookSourceType",
            "customOrder",
            "lastUpdateTime",
            "weight",
            "respondTime",
            "bookSourceComment",
        ],
        "source",
    )?;
    for field in [
        "bookSourceName",
        "bookSourceGroup",
        "bookSourceComment",
        "comment",
    ] {
        if let Some(value) = root.get(field).filter(|value| !value.is_null()) {
            if value.as_str().is_none_or(|text| {
                text.len()
                    > if field.ends_with("Comment") || field == "comment" {
                        4096
                    } else {
                        256
                    }
            }) {
                return Err(rule_error(field, "元数据必须是有界字符串"));
            }
        }
    }
    for field in ["customOrder", "weight"] {
        if let Some(value) = root.get(field) {
            if value.as_i64().is_none_or(|n| i32::try_from(n).is_err()) {
                return Err(rule_error(field, "排序元数据必须是 32 位整数"));
            }
        }
    }
    for field in ["lastUpdateTime", "respondTime"] {
        if let Some(value) = root.get(field) {
            if value.as_i64().is_none_or(|n| n < 0) {
                return Err(rule_error(field, "统计元数据必须是非负 64 位整数"));
            }
        }
    }
    for field in ["enabled", "enabledExplore"] {
        if root.get(field).is_some_and(|value| !value.is_boolean()) {
            return Err(rule_error(field, "元数据必须是布尔值"));
        }
    }
    if root
        .get("bookSourceType")
        .is_some_and(|value| value.as_i64() != Some(0))
    {
        return Err(rule_error(
            "bookSourceType",
            "仅支持文本规则；音频和未知来源类型不受支持",
        ));
    }
    let source = parse_http_url(
        text(root, "bookSourceUrl", "bookSourceUrl")?,
        HttpUrlPolicy::UserProvidedSource,
    )
    .map_err(|_| rule_error("bookSourceUrl", "来源地址无效"))?
    .into_url();
    if source.query().is_some() || source.fragment().is_some() {
        return Err(rule_error(
            "bookSourceUrl",
            "来源地址不允许 query 或 fragment",
        ));
    }
    let origin = source.origin().ascii_serialization();
    let search = object(
        root.get("ruleSearch")
            .ok_or_else(|| rule_error("ruleSearch", "缺少规则"))?,
        "ruleSearch",
    )?;
    fields(
        search,
        &["bookList", "name", "bookUrl", "author", "coverUrl"],
        "ruleSearch",
    )?;
    let detail = object(
        root.get("ruleBookInfo")
            .ok_or_else(|| rule_error("ruleBookInfo", "缺少规则"))?,
        "ruleBookInfo",
    )?;
    fields(
        detail,
        &["name", "author", "intro", "coverUrl", "tocUrl"],
        "ruleBookInfo",
    )?;
    let toc = object(
        root.get("ruleToc")
            .ok_or_else(|| rule_error("ruleToc", "缺少规则"))?,
        "ruleToc",
    )?;
    fields(
        toc,
        &["chapterList", "chapterName", "chapterUrl"],
        "ruleToc",
    )?;
    let content = object(
        root.get("ruleContent")
            .ok_or_else(|| rule_error("ruleContent", "缺少规则"))?,
        "ruleContent",
    )?;
    fields(content, &["content"], "ruleContent")?;
    let content_rule = text(content, "content", "ruleContent.content")?;
    let compiled_content = match kind {
        HtmlSourceKind::Book => {
            let extracted = extraction(content_rule, Output::Text)?;
            let Selection::Css(paragraphs) = extracted.selection else {
                return Err(rule_error("ruleContent.content", "正文需要明确 CSS 容器"));
            };
            ContentRule::Book { paragraphs }
        }
        HtmlSourceKind::Comic => {
            let extracted = extraction(content_rule, Output::Src)?;
            let Selection::Css(images) = extracted.selection else {
                return Err(rule_error(
                    "ruleContent.content",
                    "漫画需要明确 CSS 图片选择器",
                ));
            };
            ContentRule::Comic { images }
        }
    };
    let rule = CompiledHtmlSource {
        schema_version: 1,
        origin: origin.clone(),
        kind,
        search: SearchRule {
            request: search_request(source.as_str(), text(root, "searchUrl", "searchUrl")?)?,
            items: css(text(search, "bookList", "ruleSearch.bookList")?)?,
            title: extraction(text(search, "name", "ruleSearch.name")?, Output::Text)?,
            detail_link: extraction(text(search, "bookUrl", "ruleSearch.bookUrl")?, Output::Href)?,
            author: optional(search, "author", Output::Text)?,
            cover: optional(search, "coverUrl", Output::Src)?,
        },
        detail: DetailRule {
            title: extraction(text(detail, "name", "ruleBookInfo.name")?, Output::Text)?,
            author: optional(detail, "author", Output::Text)?,
            intro: optional(detail, "intro", Output::Text)?,
            cover: optional(detail, "coverUrl", Output::Src)?,
            toc_link: optional(detail, "tocUrl", Output::Href)?,
        },
        toc: TocRule {
            items: css(text(toc, "chapterList", "ruleToc.chapterList")?)?,
            title: extraction(
                text(toc, "chapterName", "ruleToc.chapterName")?,
                Output::Text,
            )?,
            chapter_link: extraction(text(toc, "chapterUrl", "ruleToc.chapterUrl")?, Output::Href)?,
        },
        content: compiled_content,
    };
    rule.validate()?;
    Ok(rule)
}
