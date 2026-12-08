import type { Metadata } from "next";

import { getDict } from "@/lib/content";
import { TERMS } from "@/lib/legal/terms";
import { getLocale } from "@/lib/locale";
import { localizedPage, samePath } from "@/lib/seo";

import { Footer } from "../components/Footer";
import { LegalDoc } from "../components/LegalDoc";
import { Nav } from "../components/Nav";

export async function generateMetadata(): Promise<Metadata> {
	const locale = await getLocale();
	const doc = TERMS[locale];
	return localizedPage(locale, { pathByLocale: samePath("/terms"), title: doc.title, description: doc.intro });
}

export default async function TermsPage() {
	const locale = await getLocale();
	const dict = getDict(locale);
	return (
		<>
			<Nav dict={dict} locale={locale} />
			<main>
				<LegalDoc doc={TERMS[locale]} />
			</main>
			<Footer dict={dict} />
		</>
	);
}
