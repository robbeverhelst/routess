import { articlePath, ARTICLES, SECTION_PATHS } from "@/lib/articles";
import type { ArticleSection } from "@/lib/articles/types";
import { localeContext } from "@/lib/locale-context";
import { samePath } from "@/lib/seo";
import { sitemapAlternates, type SitemapUrl, urlsetXml, xmlResponse } from "@/lib/sitemap-xml";

const LAST_MODIFIED = "2026-06-02";

// Static pages, article sections, and articles.
export async function GET() {
	const { locale, selfBase: base } = await localeContext();

	const staticEntries: SitemapUrl[] = [
		{
			loc: `${base}/`,
			lastModified: LAST_MODIFIED,
			changeFrequency: "weekly",
			priority: 1,
			alternates: sitemapAlternates(samePath("/")),
		},
		{
			loc: `${base}/developers`,
			lastModified: LAST_MODIFIED,
			changeFrequency: "monthly",
			priority: 0.7,
			alternates: sitemapAlternates(samePath("/developers")),
		},
		{
			loc: `${base}/privacy`,
			lastModified: LAST_MODIFIED,
			changeFrequency: "yearly",
			priority: 0.3,
			alternates: sitemapAlternates(samePath("/privacy")),
		},
		{
			loc: `${base}/terms`,
			lastModified: LAST_MODIFIED,
			changeFrequency: "yearly",
			priority: 0.3,
			alternates: sitemapAlternates(samePath("/terms")),
		},
	];

	const sectionEntries: SitemapUrl[] = (Object.keys(SECTION_PATHS) as ArticleSection[]).map((section) => ({
		loc: `${base}/${SECTION_PATHS[section][locale]}`,
		lastModified: LAST_MODIFIED,
		changeFrequency: "weekly",
		priority: 0.6,
		alternates: sitemapAlternates({ en: `/${SECTION_PATHS[section].en}`, nl: `/${SECTION_PATHS[section].nl}` }),
	}));

	const articleEntries: SitemapUrl[] = ARTICLES.map((article) => ({
		loc: `${base}${articlePath(article, locale)}`,
		lastModified: article.dateModified,
		changeFrequency: "monthly",
		priority: 0.8,
		alternates: sitemapAlternates({ en: articlePath(article, "en"), nl: articlePath(article, "nl") }),
	}));

	return xmlResponse(urlsetXml([...staticEntries, ...sectionEntries, ...articleEntries]));
}
