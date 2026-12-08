import { localeContext } from "@/lib/locale-context";
import { fetchIndexableProfiles } from "@/lib/profile-api";
import { samePath } from "@/lib/seo";
import { sitemapAlternates, type SitemapUrl, urlsetXml, xmlResponse } from "@/lib/sitemap-xml";

// Indexable Profiles (>= 3 Indexable routes; the API applies the gate).
export async function GET() {
	const { selfBase: base } = await localeContext();

	const entries: SitemapUrl[] = (await fetchIndexableProfiles()).map((profile) => {
		const path = `/u/${profile.handle}`;
		return {
			loc: `${base}${path}`,
			lastModified: profile.updatedAt,
			changeFrequency: "monthly",
			priority: 0.5,
			alternates: sitemapAlternates(samePath(path)),
		};
	});

	return xmlResponse(urlsetXml(entries));
}
