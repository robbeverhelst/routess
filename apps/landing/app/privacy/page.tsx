import type { Metadata } from "next";

import { getDict } from "@/lib/content";
import { HTML_LANG } from "@/lib/i18n";
import { PRIVACY } from "@/lib/legal/privacy";
import { getLocale } from "@/lib/locale";
import { localeContext } from "@/lib/locale-context";

import { Footer } from "../components/Footer";
import { LegalDoc } from "../components/LegalDoc";
import { Nav } from "../components/Nav";

export async function generateMetadata(): Promise<Metadata> {
	const { locale, sister, selfBase, sisterBase } = await localeContext();
	const url = `${selfBase}/privacy`;
	const doc = PRIVACY[locale];
	return {
		title: doc.title,
		description: doc.intro,
		alternates: {
			canonical: url,
			languages: {
				[HTML_LANG[locale]]: url,
				[HTML_LANG[sister]]: `${sisterBase}/privacy`,
				"x-default": "https://routess.com/privacy",
			},
		},
		openGraph: { type: "website", url, siteName: "routess", title: doc.title, description: doc.intro },
	};
}

export default async function PrivacyPage() {
	const locale = await getLocale();
	const dict = getDict(locale);
	return (
		<>
			<Nav dict={dict} locale={locale} />
			<main>
				<LegalDoc doc={PRIVACY[locale]} />
			</main>
			<Footer dict={dict} />
		</>
	);
}
