/**
 * The apex URL for a www request: https, no port, same path and query. Behind the
 * tunnel the pod sees http://<host>:8080, so copying request.url's scheme and port
 * sent www.routess.com to routess.com:8080 (a dead link Google then had to skip).
 */
export function apexUrl(host: string, requestUrl: string): URL {
	const from = new URL(requestUrl);
	return new URL(`${from.pathname}${from.search}`, `https://${host.slice(4).replace(/:\d+$/, "")}`);
}
