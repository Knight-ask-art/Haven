//! Bounded fixed-site book rules. This is deliberately not a JavaScript/Legado runtime.
//! The resulting artifact remains one immutable Article HTML snapshot with H2 chapters.
use crate::online_sources::{html_to_plain_paragraphs, safe_article_html};
use haven_common::{AppError, ErrorKind};
use quick_xml::{Reader, events::Event};
use std::{collections::HashSet, future::Future};

fn invalid(message: &'static str) -> AppError {
    AppError::new("SOURCE_UNAVAILABLE", ErrorKind::Network, message, true)
}

#[derive(Clone, Copy)]
pub(crate) struct LinkRule {
    pub prefix: &'static str,
    pub suffix: &'static str,
    pub valid_id: fn(&str) -> bool,
}

#[derive(Clone, Copy)]
pub(crate) enum NextPageRule {
    None,
    /// Only `rel=next` on the exact chapter path, with one numeric page query.
    /// Never follow arbitrary same-origin links into another chapter or endpoint.
    #[allow(dead_code)]
    SameChapter {
        query_key: &'static str,
        max_pages: usize,
    },
}

pub(crate) struct BookRule {
    pub origin: &'static str,
    pub catalog_path: &'static str,
    pub books: LinkRule,
    pub chapters: LinkRule,
    pub body_div_class: &'static str,
    pub next_page: NextPageRule,
    pub max_catalog: usize,
    pub max_chapters: usize,
    pub max_page_bytes: usize,
    pub max_input_bytes: usize,
    pub max_output_bytes: usize,
}

fn attr(
    e: &quick_xml::events::BytesStart<'_>,
    key: &[u8],
    reader: &Reader<&[u8]>,
) -> Option<String> {
    e.attributes()
        .flatten()
        .find(|a| a.key.as_ref() == key)
        .and_then(|a| {
            a.decoded_and_normalized_value(quick_xml::XmlVersion::Implicit1_0, reader.decoder())
                .ok()
                .map(|v| v.into_owned())
        })
}

impl BookRule {
    fn check_page(&self, html: &str) -> Result<(), AppError> {
        if html.len() > self.max_page_bytes {
            return Err(invalid("书源页面超出上限"));
        }
        Ok(())
    }

    pub fn url(&self, rule: LinkRule, id: &str) -> Result<String, AppError> {
        if !(rule.valid_id)(id) {
            return Err(invalid("书源标识无效"));
        }
        Ok(format!(
            "{}{}{}{}",
            self.origin, rule.prefix, id, rule.suffix
        ))
    }

    pub fn links(
        &self,
        html: &str,
        rule: LinkRule,
        limit: usize,
    ) -> Result<Vec<(String, String)>, AppError> {
        self.check_page(html)?;
        let mut reader = Reader::from_str(html);
        reader.config_mut().check_end_names = false;
        let mut current = None;
        let mut found = Vec::new();
        let mut seen = HashSet::new();
        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) if e.name().as_ref() == b"a" => {
                    current = None;
                    if let Some(raw) = attr(&e, b"href", &reader) {
                        let path = raw.strip_prefix(self.origin).unwrap_or(&raw);
                        if let Some(id) = path
                            .strip_prefix(rule.prefix)
                            .and_then(|p| p.strip_suffix(rule.suffix))
                        {
                            if (rule.valid_id)(id) {
                                current = Some((id.to_owned(), reader.buffer_position() as usize));
                            }
                        }
                    }
                }
                Ok(Event::End(e)) if e.name().as_ref() == b"a" => {
                    if let Some((id, start)) = current.take() {
                        let end = reader.buffer_position() as usize - 4;
                        let title = html_to_plain_paragraphs(&html[start..end]).join(" ");
                        if !title.is_empty() && seen.insert(id.clone()) {
                            if title.len() > 2048 || found.len() >= limit {
                                return Err(invalid("书源目录超出上限"));
                            }
                            found.push((id, title));
                        }
                    }
                }
                Ok(Event::Eof) => break,
                Err(_) => return Err(invalid("书源 HTML 无效")),
                _ => {}
            }
        }
        Ok(found)
    }

    pub fn catalog(&self, html: &str) -> Result<Vec<(String, String)>, AppError> {
        let entries = self.links(html, self.books, self.max_catalog)?;
        if entries.is_empty() {
            return Err(invalid("书源公开目录为空"));
        }
        Ok(entries)
    }

    pub fn toc(&self, html: &str) -> Result<Vec<(String, String)>, AppError> {
        let entries = self.links(html, self.chapters, self.max_chapters)?;
        if entries.is_empty() {
            return Err(invalid("书源公开章节目录为空"));
        }
        Ok(entries)
    }

    pub fn body(&self, html: &str) -> Result<Vec<String>, AppError> {
        self.check_page(html)?;
        let mut reader = Reader::from_str(html);
        reader.config_mut().check_end_names = false;
        let mut capture = None;
        let mut depth = 0usize;
        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) if e.name().as_ref() == b"div" => {
                    if capture.is_some() {
                        depth += 1;
                    } else if attr(&e, b"class", &reader)
                        .is_some_and(|v| v.split_whitespace().any(|c| c == self.body_div_class))
                    {
                        capture = Some(reader.buffer_position() as usize);
                        depth = 1;
                    }
                }
                Ok(Event::End(e)) if e.name().as_ref() == b"div" && capture.is_some() => {
                    depth -= 1;
                    if depth == 0 {
                        let paragraphs = html_to_plain_paragraphs(
                            &html[capture.unwrap()..reader.buffer_position() as usize - 6],
                        );
                        if paragraphs.is_empty() {
                            return Err(invalid("书源章节正文为空"));
                        }
                        return Ok(paragraphs);
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
        }
        Err(invalid("书源没有公开章节正文"))
    }

    fn next(
        &self,
        html: &str,
        current: &str,
        chapter_url: &str,
    ) -> Result<Option<String>, AppError> {
        let NextPageRule::SameChapter { query_key, .. } = self.next_page else {
            return Ok(None);
        };
        let base = reqwest::Url::parse(current).map_err(|_| invalid("书源分页地址无效"))?;
        let chapter = reqwest::Url::parse(chapter_url).map_err(|_| invalid("书源章节地址无效"))?;
        let mut reader = Reader::from_str(html);
        reader.config_mut().check_end_names = false;
        let mut next = None;
        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) | Ok(Event::Empty(e)) if e.name().as_ref() == b"a" => {
                    if !attr(&e, b"rel", &reader)
                        .is_some_and(|v| v.split_whitespace().any(|r| r == "next"))
                    {
                        continue;
                    }
                    let href =
                        attr(&e, b"href", &reader).ok_or_else(|| invalid("书源分页链接无效"))?;
                    let url = base.join(&href).map_err(|_| invalid("书源分页链接无效"))?;
                    let pairs: Vec<_> = url.query_pairs().collect();
                    if url.origin() != chapter.origin()
                        || url.path() != chapter.path()
                        || !url.username().is_empty()
                        || url.password().is_some()
                        || url.fragment().is_some()
                        || pairs.len() != 1
                        || pairs[0].0 != query_key
                        || pairs[0].1.is_empty()
                        || !pairs[0].1.bytes().all(|b| b.is_ascii_digit())
                        || pairs[0].1.parse::<u32>().ok().is_none_or(|n| n == 0)
                        || next.is_some()
                    {
                        return Err(invalid("书源分页超出章节边界"));
                    }
                    next = Some(url.to_string());
                }
                Ok(Event::Eof) => break,
                Err(_) => return Err(invalid("书源分页 HTML 无效")),
                _ => {}
            }
        }
        Ok(next)
    }

    /// Fetch errors (including cancellation) propagate unchanged; no partial artifact is returned.
    pub async fn document<F, Fut>(&self, id: &str, mut fetch: F) -> Result<Vec<u8>, AppError>
    where
        F: FnMut(String) -> Fut,
        Fut: Future<Output = Result<String, AppError>>,
    {
        let toc = fetch(self.url(self.books, id)?).await?;
        let chapters = self.toc(&toc)?;
        let mut input = toc.len();
        if input > self.max_input_bytes {
            return Err(invalid("书源全文输入超出上限"));
        }
        let mut output =
            String::from("<!doctype html><html><head><meta charset=\"utf-8\"></head><body>");
        for (chapter, title) in chapters {
            let first = self.url(self.chapters, &chapter)?;
            let mut current = first.clone();
            let mut seen = HashSet::new();
            let mut text = Vec::new();
            let max_pages = match self.next_page {
                NextPageRule::None => 1,
                NextPageRule::SameChapter { max_pages, .. } => max_pages,
            };
            loop {
                if seen.len() >= max_pages || !seen.insert(current.clone()) {
                    return Err(invalid("书源分页循环或超出上限"));
                }
                let html = fetch(current.clone()).await?;
                input = input
                    .checked_add(html.len())
                    .ok_or_else(|| invalid("书源全文输入超出上限"))?;
                if input > self.max_input_bytes {
                    return Err(invalid("书源全文输入超出上限"));
                }
                if !self
                    .links(&html, self.books, self.max_catalog)?
                    .iter()
                    .any(|(book, _)| book == id)
                {
                    return Err(invalid("书源章节身份不匹配"));
                }
                text.extend(self.body(&html)?);
                match self.next(&html, &current, &first)? {
                    Some(url) => current = url,
                    None => break,
                }
            }
            let safe = safe_article_html(&title, &text);
            let body = safe
                .split_once("<body>")
                .and_then(|(_, s)| s.split_once("</body>"))
                .map(|(s, _)| s)
                .ok_or_else(|| invalid("书源正文转换失败"))?;
            output.push_str(&body.replace("<h1>", "<h2>").replace("</h1>", "</h2>"));
            if output.len() + "</body></html>".len() > self.max_output_bytes {
                return Err(invalid("书源全文超出上限"));
            }
        }
        output.push_str("</body></html>");
        Ok(output.into_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::book_sources::GUWEN_RULE;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    const BOOK: &str = "1bd76a1c3d01";
    const TOC: &str = r#"<a href="/guwen/bookv_ef5866d11f0a.aspx">学而</a>"#;
    const BODY: &str = r#"<a href="/guwen/book_1bd76a1c3d01.aspx">论语</a><div class="contson"><p>学而时习之</p><script>bad()</script></div>"#;

    async fn snapshot(rule: &BookRule, pages: Vec<String>) -> Result<Vec<u8>, AppError> {
        let mut pages = pages.into_iter();
        rule.document(BOOK, |_| {
            std::future::ready(pages.next().ok_or_else(|| invalid("unexpected fetch")))
        })
        .await
    }

    fn paged(max_pages: usize) -> BookRule {
        BookRule {
            next_page: NextPageRule::SameChapter {
                query_key: "page",
                max_pages,
            },
            ..GUWEN_RULE
        }
    }

    #[test]
    fn catalog_toc_identity_and_limits() {
        let catalog = format!(
            r#"<a href="/guwen/book_{BOOK}.aspx">论语</a><a href="https://evil.invalid/guwen/book_{BOOK}.aspx">伪造</a><a href="//m.guwendao.net/guwen/book_{BOOK}.aspx">协议相对链接</a>"#
        );
        assert_eq!(
            GUWEN_RULE.catalog(&catalog).unwrap(),
            vec![(BOOK.to_owned(), "论语".to_owned())]
        );
        assert!(GUWEN_RULE.catalog(TOC).is_err());
        assert!(GUWEN_RULE.toc("").is_err());
        assert!(GUWEN_RULE.url(GUWEN_RULE.books, "../bad").is_err());
        assert!(GUWEN_RULE.links(TOC, GUWEN_RULE.chapters, 0).is_err());
        let small = BookRule {
            max_page_bytes: 3,
            ..GUWEN_RULE
        };
        assert!(small.body(BODY).is_err());
        assert!(
            GUWEN_RULE
                .body("<div class=\"contson\"><script>x</script></div>")
                .is_err()
        );
        assert!(GUWEN_RULE.body("<div class=\"contson\">unclosed").is_err());
    }

    #[tokio::test]
    async fn whole_book_snapshot_escapes_titles_and_preserves_h2_contract() {
        let bytes = snapshot(&GUWEN_RULE, vec![TOC.to_owned(), BODY.to_owned()])
            .await
            .unwrap();
        let html = String::from_utf8(bytes).unwrap();
        assert_eq!(html.matches("<h2>").count(), 1);
        assert!(html.contains("学而时习之"));
        assert!(!html.contains("<script") && !html.contains("href=") && !html.contains("<h1>"));
        assert!(
            snapshot(
                &GUWEN_RULE,
                vec![TOC.to_owned(), BODY.replace(BOOK, "aaaaaaaaaaaa")]
            )
            .await
            .is_err()
        );
        let limited = BookRule {
            max_output_bytes: 30,
            ..GUWEN_RULE
        };
        assert!(
            snapshot(&limited, vec![TOC.to_owned(), BODY.to_owned()])
                .await
                .is_err()
        );
        let limited = BookRule {
            max_input_bytes: TOC.len() + BODY.len() - 1,
            ..GUWEN_RULE
        };
        assert!(
            snapshot(&limited, vec![TOC.to_owned(), BODY.to_owned()])
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn pagination_is_explicit_and_bounded_and_keeps_one_chapter_heading() {
        let first = format!(r#"{BODY}<a rel="next" href="?page=2">下一页</a>"#);
        // None means no discovery or following of page links, even hostile ones.
        assert!(
            snapshot(&GUWEN_RULE, vec![TOC.to_owned(), first.clone()])
                .await
                .is_ok()
        );
        let html = String::from_utf8(
            snapshot(
                &paged(2),
                vec![TOC.to_owned(), first.clone(), BODY.to_owned()],
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert_eq!(html.matches("<h2>").count(), 1);
        assert_eq!(html.matches("学而时习之").count(), 2);
        assert!(
            snapshot(&paged(1), vec![TOC.to_owned(), first.clone()])
                .await
                .is_err()
        );
        assert!(
            snapshot(&paged(3), vec![TOC.to_owned(), first.clone(), first])
                .await
                .is_err()
        );
        for next in [
            "https://evil.invalid/x?page=2",
            "/guwen/bookv_aaaaaaaaaaaa.aspx?page=2",
            "?page=2&other=3",
            "?page=0",
            "?page=2#frag",
            "?page=abc",
        ] {
            let page = format!(r#"{BODY}<a rel="next" href="{next}">下一页</a>"#);
            assert!(
                snapshot(&paged(2), vec![TOC.to_owned(), page])
                    .await
                    .is_err(),
                "{next}"
            );
        }
    }

    #[tokio::test]
    async fn upstream_error_and_cancelled_future_never_return_partial_artifact() {
        let mut count = 0;
        let error = GUWEN_RULE
            .document(BOOK, |_| {
                count += 1;
                std::future::ready(if count == 1 {
                    Ok(TOC.to_owned())
                } else {
                    Err(AppError::new(
                        "CANCELLED",
                        ErrorKind::Cancelled,
                        "cancelled",
                        false,
                    ))
                })
            })
            .await
            .unwrap_err();
        assert_eq!(error.code().as_str(), "CANCELLED");
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        let task = tokio::spawn(async move {
            GUWEN_RULE
                .document(BOOK, move |_| {
                    let n = observed.fetch_add(1, Ordering::SeqCst);
                    async move {
                        if n == 0 {
                            Ok(TOC.to_owned())
                        } else {
                            std::future::pending().await
                        }
                    }
                })
                .await
        });
        while calls.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
