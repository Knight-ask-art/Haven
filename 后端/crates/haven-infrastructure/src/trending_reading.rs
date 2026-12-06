//! Public ranking metadata only. This does not grant access to book/comic bodies.
use super::{
    ContentCategory, RemoteArtworkCandidate, TrendingBoardCandidate, TrendingItemCandidate,
};
use scraper::{Html, Selector};

fn selector(value: &str) -> Selector {
    Selector::parse(value).expect("constant selector")
}
fn text(node: scraper::ElementRef<'_>) -> String {
    node.text()
        .collect::<Vec<_>>()
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) fn book_board(html: &str) -> Option<TrendingBoardCandidate> {
    let doc = Html::parse_document(html);
    let title = text(doc.select(&selector("h1")).next()?);
    // Fail closed on a security/login page or a changed upstream chart meaning.
    if !title.contains("月热门图书榜") {
        return None;
    }
    let mut items = Vec::new();
    for row in doc
        .select(&selector("ul.chart-dashed-list > li.media"))
        .take(10)
    {
        let title = text(row.select(&selector("h2 a")).next()?);
        if title.is_empty() {
            continue;
        }
        let subtitle = row
            .select(&selector(".subject-abstract"))
            .next()
            .map(text)
            .unwrap_or_default();
        let rating = row
            .select(&selector(".subject-rating .font-small"))
            .next()
            .map(text)
            .filter(|s| s.parse::<f64>().is_ok());
        let poster = row
            .select(&selector("img.subject-cover"))
            .next()
            .and_then(|n| n.value().attr("src"))
            .filter(|u| super::is_douban_artwork_url(u))
            .map(|u| RemoteArtworkCandidate {
                source_id: "douban".into(),
                target_url: u.into(),
            });
        items.push(TrendingItemCandidate {
            title,
            subtitle,
            description: String::new(),
            poster,
            status_badge: rating.map(|s| format!("{s}分")),
        });
    }
    (!items.is_empty()).then_some(TrendingBoardCandidate {
        board_id: "book_hot_monthly".into(),
        category: ContentCategory::Book,
        source_id: "douban".into(),
        title,
        subtitle: "豆瓣 · 月度榜单 · TOP 10".into(),
        items,
    })
}

pub(super) fn comic_board(html: &str) -> Option<TrendingBoardCandidate> {
    let nuxt = crate::kuaikan_nuxt::parse_html(html).ok()?;
    comic_payload(&nuxt)
}

fn comic_payload(nuxt: &serde_json::Value) -> Option<TrendingBoardCandidate> {
    let boards = nuxt["data"][0]["rankLists"].as_array()?;
    let board = boards
        .iter()
        .find(|b| b["rank_id"].as_u64() == Some(9) && b["title"].as_str() == Some("人气榜"))?;
    let mut items = Vec::new();
    for raw in board["list"].as_array()?.iter().take(10) {
        let Some(title) = raw["title"].as_str().filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let poster = raw["vertical_image_url"]
            .as_str()
            .or_else(|| raw["cover_image_url"].as_str())
            .filter(|u| {
                reqwest::Url::parse(u).ok().is_some_and(|u| {
                    u.scheme() == "https"
                        && u.username().is_empty()
                        && u.password().is_none()
                        && u.host_str()
                            .is_some_and(|h| h == "kkmh.com" || h.ends_with(".kkmh.com"))
                })
            })
            .map(|u| RemoteArtworkCandidate {
                source_id: "kuaikan".into(),
                target_url: u.into(),
            });
        items.push(TrendingItemCandidate {
            title: title.into(),
            subtitle: raw["user"]["nickname"].as_str().unwrap_or_default().into(),
            description: raw["description"].as_str().unwrap_or_default().into(),
            poster,
            status_badge: raw["latest_comic"]["title"].as_str().map(str::to_owned),
        });
    }
    (!items.is_empty()).then_some(TrendingBoardCandidate {
        board_id: "comic_popularity".into(),
        category: ContentCategory::Comic,
        source_id: "kuaikan".into(),
        title: "快看漫画人气榜".into(),
        subtitle: "快看 · 综合人气 · TOP 10".into(),
        items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn book_preserves_month_and_rejects_challenge() {
        let b = book_board(r#"<h1>10月热门图书榜</h1><ul class="chart-dashed-list"><li class="media"><h2><a>真实书名</a></h2><p class="subject-abstract">作者 / 出版社</p><img class="subject-cover" src="https://evil.example/cover.jpg"></li></ul>"#).unwrap();
        assert_eq!(b.title, "10月热门图书榜");
        assert_eq!(b.category, ContentCategory::Book);
        assert!(b.items[0].poster.is_none());
        assert!(book_board("<h1>安全验证</h1>").is_none());
    }
    #[test]
    fn comic_selects_explicit_rank_and_does_not_claim_free_body() {
        let v = serde_json::json!({"data":[{"rankLists":[{"rank_id":4,"title":"畅销榜","list":[]},{"rank_id":9,"title":"人气榜","list":[{"title":"作品","latest_comic":{"title":"第5话","locked_code":1},"vertical_image_url":"https://f2.kkmh.com/cover.jpg"}]}]}]});
        let b = comic_payload(&v).unwrap();
        assert_eq!(b.category, ContentCategory::Comic);
        assert_eq!(b.items[0].title, "作品");
        assert_eq!(b.source_id, "kuaikan");
        assert!(b.items[0].poster.is_some());
    }
    #[test]
    #[ignore = "explicit public network smoke"]
    fn public_ranking_pages_parse_real_rows() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let p = super::super::DoubanTrendingProvider::new().unwrap();
            let boards = super::super::TrendingProvider::fetch_boards(
                &p,
                &["book_hot_monthly".into(), "comic_popularity".into()],
            )
            .await
            .unwrap();
            assert_eq!(boards.len(), 2);
            assert!(boards.iter().all(|b| !b.items.is_empty()));
            for b in boards {
                println!(
                    "{} {:?} {} rows={}",
                    b.board_id,
                    b.category,
                    b.title,
                    b.items.len()
                );
            }
        });
    }
}
