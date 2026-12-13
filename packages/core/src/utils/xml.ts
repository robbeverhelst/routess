// XML text and attribute escaping for the documents Routess writes (GPX,
// sitemaps) and the matching decode for the GPX it reads. All five
// predefined entities, so the output is safe in text and in either quote style.

export function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

// The inverse of escapeXml. `&amp;` decodes last, so an escaped entity such
// as `&amp;lt;` comes back as the text `&lt;`, not `<`.
export function unescapeXml(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}
