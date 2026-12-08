import { headers } from "next/headers";

import type { Locale } from "@/lib/i18n";
import { localeFromHeaders } from "@/lib/locale-context";

export async function getLocale(): Promise<Locale> {
	return localeFromHeaders(await headers());
}
