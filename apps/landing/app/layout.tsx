import type { Metadata } from "next";
import { Bricolage_Grotesque, Inter, JetBrains_Mono } from "next/font/google";
import Script from "next/script";
import type { ReactNode } from "react";

import { umamiScriptSrc } from "@/lib/analytics";
import { getDict } from "@/lib/content";
import { HTML_LANG, type Locale, REPO_URL } from "@/lib/i18n";
import { serializeJsonLd } from "@/lib/json-ld";
import { getLocale } from "@/lib/locale";
import { localeBase, localeContext } from "@/lib/locale-context";

import { AnimationRoot } from "./components/AnimationRoot";
import "./globals.css";

const bodyFont = Inter({
	subsets: ["latin"],
	variable: "--font-body",
	display: "swap",
});

const displayFont = Bricolage_Grotesque({
	subsets: ["latin"],
	variable: "--font-display",
	display: "swap",
});

const monoFont = JetBrains_Mono({
	subsets: ["latin"],
	variable: "--font-mono",
	display: "swap",
});

export async function generateMetadata(): Promise<Metadata> {
	const { locale, sister, selfBase, sisterBase } = await localeContext();
	const dict = getDict(locale);

	return {
		title: {
			default: dict.meta.landing.title,
			template: "%s · routess",
		},
		description: dict.meta.landing.description,
		metadataBase: new URL(selfBase),
		alternates: {
			canonical: `${selfBase}/`,
			languages: {
				[HTML_LANG[locale]]: `${selfBase}/`,
				[HTML_LANG[sister]]: `${sisterBase}/`,
				"x-default": "https://routess.com/",
			},
		},
		openGraph: {
			type: "website",
			locale: HTML_LANG[locale].replace("-", "_"),
			alternateLocale: HTML_LANG[sister].replace("-", "_"),
			url: `${selfBase}/`,
			siteName: "routess",
			title: dict.meta.landing.title,
			description: dict.meta.landing.description,
		},
		twitter: {
			card: "summary_large_image",
			title: dict.meta.landing.title,
			description: dict.meta.landing.description,
		},
	};
}

function jsonLd(locale: Locale) {
	const dict = getDict(locale);
	const base = localeBase(locale);
	return {
		"@context": "https://schema.org",
		"@graph": [
			{
				"@type": "Organization",
				"@id": `${base}/#org`,
				name: "routess",
				url: base,
				sameAs: [REPO_URL],
			},
			{
				"@type": "SoftwareApplication",
				name: "routess",
				applicationCategory: "LifestyleApplication",
				operatingSystem: "Web",
				url: base,
				description: dict.meta.landing.description,
				offers: { "@type": "Offer", price: "0", priceCurrency: "EUR" },
				publisher: { "@id": `${base}/#org` },
			},
		],
	};
}

export default async function RootLayout({ children }: { children: ReactNode }) {
	const locale = await getLocale();
	const umamiUrl = process.env.UMAMI_URL;
	const umamiId = process.env.UMAMI_WEBSITE_ID;
	return (
		<html lang={HTML_LANG[locale]} suppressHydrationWarning>
			<body className={`${bodyFont.variable} ${displayFont.variable} ${monoFont.variable}`}>
				<AnimationRoot />
				{children}
				<Script
					id="ld-json"
					type="application/ld+json"
					// biome-ignore lint/security/noDangerouslySetInnerHtml: serialized JSON-LD
					dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd(locale)) }}
				/>
				{umamiUrl && umamiId ? (
					<Script defer src={umamiScriptSrc(umamiUrl)} data-website-id={umamiId} strategy="afterInteractive" />
				) : null}
			</body>
		</html>
	);
}
