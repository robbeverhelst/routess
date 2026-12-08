import { localeContext } from "@/lib/locale-context";
import { SITEMAP_SEGMENTS, sitemapIndexXml, xmlResponse } from "@/lib/sitemap-xml";

// The sitemap index (docs/agents/seo.md): one segment per page type, per host.
// /sitemap.xml stays the URL submitted in Search Console.
export async function GET() {
	const { selfBase: base } = await localeContext();
	return xmlResponse(sitemapIndexXml(SITEMAP_SEGMENTS.map((segment) => `${base}/sitemaps/${segment}.xml`)));
}
