import { localeContext } from "@/lib/locale-context";
import { fetchIndexablePublicRoutes } from "@/lib/route-api";
import { samePath } from "@/lib/seo";
import { sitemapAlternates, type SitemapUrl, urlsetXml, xmlResponse } from "@/lib/sitemap-xml";

// Indexable public route pages (the API applies the gate). The slugId from
// the API is canonical for both kinds: '{slug}-{id}' user Routes and
// '{slug}-x{id}' ExternalRoutes (ADR 0025 amendment, ADR 0035).
export async function GET() {
	const { selfBase: base } = await localeContext();

	const entries: SitemapUrl[] = (await fetchIndexablePublicRoutes()).map((route) => {
		const path = `/r/${route.slugId}`;
		return {
			loc: `${base}${path}`,
			lastModified: route.updatedAt,
			changeFrequency: "monthly",
			priority: 0.7,
			alternates: sitemapAlternates(samePath(path)),
		};
	});

	return xmlResponse(urlsetXml(entries));
}
