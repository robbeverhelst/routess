import type { MetadataRoute } from "next";

import { localeContext } from "@/lib/locale-context";

export default async function robots(): Promise<MetadataRoute.Robots> {
	const { selfBase: base } = await localeContext();
	return {
		rules: [{ userAgent: "*", allow: "/" }],
		sitemap: `${base}/sitemap.xml`,
		host: base,
	};
}
