import type { Metadata } from "next";

import { getDict } from "@/lib/content";
import { PRIVACY } from "@/lib/legal/privacy";
import { getLocale } from "@/lib/locale";
import { localizedPage, samePath } from "@/lib/seo";

import { Footer } from "../components/Footer";
import { LegalDoc } from "../components/LegalDoc";
import { Nav } from "../components/Nav";

export async function generateMetadata(): Promise<Metadata> {
	const locale = await getLocale();
	const doc = PRIVACY[locale];
	return localizedPage(locale, { pathByLocale: samePath("/privacy"), title: doc.title, description: doc.intro });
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
