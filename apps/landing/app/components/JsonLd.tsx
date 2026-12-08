import Script from "next/script";

import { serializeJsonLd } from "@/lib/json-ld";

// The one application/ld+json block (docs/agents/seo.md "Structured data").
// serializeJsonLd escapes `<`, so user-supplied names cannot close the script.
export function JsonLd({ id, data }: { id: string; data: object }) {
	return (
		<Script
			id={id}
			type="application/ld+json"
			// biome-ignore lint/security/noDangerouslySetInnerHtml: serialized JSON-LD
			dangerouslySetInnerHTML={{ __html: serializeJsonLd(data) }}
		/>
	);
}
